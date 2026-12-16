/**
 * Transaction pipeline for contract calls that may need smart-account auth:
 *
 *   build (fee payer = tx source) → simulate[record] → sign every auth entry
 *   (OZ smart account / plain G-account) → simulate[enforce] (runs __check_auth,
 *   policies, oracle reads → full footprint) → assemble → sign envelope → send → poll
 *
 * The fee payer is a G-account; smart accounts are only ever auth addresses.
 */
import {
  Address,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  rpc,
  scValToNative,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import type { NetworkConfig } from "./network.js";
import { entryAddress, signSmartAccountEntry, type SmartAccountAuthConfig } from "./smart-account.js";

export interface DecodedEvent {
  contract: string | null;
  topics: unknown[];
  data: unknown;
}

export interface InvokeResult {
  hash: string;
  ledger: number;
  returnValue: unknown;
  events: DecodedEvent[];
  feeCharged: bigint;
  /** Per-entry signing info (for digest cross-checks and receipts). */
  signed: { address: string; contextRuleIds: number[]; digest: string; credentialType: string }[];
}

export class SimulationFailed extends Error {
  constructor(
    readonly phase: "record" | "enforce",
    readonly raw: string,
    readonly diagnostics: string[],
  ) {
    super(`simulation (${phase}) failed: ${raw.split("\n")[0]}`);
  }
}

export class SubmitFailed extends Error {
  constructor(readonly hash: string, readonly detail: string) {
    super(`transaction ${hash} failed: ${detail}`);
  }
}

export interface InvokeOptions {
  source: Keypair;
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  smartAccounts?: SmartAccountAuthConfig[];
  /** Classic G-accounts that must authorize (e.g. a market maker calling a router). */
  classicSigners?: Keypair[];
  /** Ledgers until auth signatures expire. */
  authTtlLedgers?: number;
  /** Only simulate (no submission). Returns the enforcing simulation's return value. */
  dryRun?: boolean;
}

/** SDK 17 wraps contract ids as `ContractId { value: bytes }`; older shapes were raw bytes. */
function contractIdToStr(id: unknown): string | null {
  if (!id) return null;
  const raw = (id as { value?: Uint8Array }).value ?? (id as Uint8Array);
  return Address.contract(Buffer.from(raw)).toString();
}

export function decodeContractEvent(ev: xdr.ContractEvent): DecodedEvent {
  const body = (ev.body as any).v0 ?? (ev.body as any);
  return {
    contract: contractIdToStr(ev.contractId),
    topics: (body.topics ?? []).map((t: xdr.ScVal) => safeNative(t)),
    data: body.data ? safeNative(body.data) : null,
  };
}

function safeNative(v: xdr.ScVal): unknown {
  try {
    return scValToNative(v);
  } catch {
    return v.toXDR("base64");
  }
}

function diagnosticsToStrings(events: xdr.DiagnosticEvent[] | undefined): string[] {
  return (events ?? []).map((d) => {
    try {
      const e = decodeContractEvent(d.event);
      return JSON.stringify({ c: e.contract, t: e.topics, d: e.data }, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v,
      );
    } catch {
      return "<undecodable diagnostic>";
    }
  });
}

export class Chain {
  readonly server: rpc.Server;
  constructor(readonly net: NetworkConfig) {
    this.server = new rpc.Server(net.rpcUrl);
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  private async build(source: Keypair, op: xdr.Operation): Promise<Transaction> {
    const account = await this.server.getAccount(source.publicKey());
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.net.passphrase })
      .addOperation(op)
      .setTimeout(120)
      .build();
  }

  /** Read-only call via simulation (no fees, no signatures). */
  async read(contract: string, fn: string, args: xdr.ScVal[], source?: string): Promise<unknown> {
    const src = source ?? Keypair.random().publicKey();
    const { Account } = await import("@stellar/stellar-sdk");
    const tx = new TransactionBuilder(new Account(src, "0"), { fee: BASE_FEE, networkPassphrase: this.net.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new SimulationFailed("record", sim.error, diagnosticsToStrings(sim.events));
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }

  async invoke(o: InvokeOptions): Promise<InvokeResult> {
    const baseOp = { contract: o.contract, function: o.fn, args: o.args };
    const tx1 = await this.build(o.source, Operation.invokeContractFunction(baseOp));
    const sim1 = await this.server.simulateTransaction(tx1, undefined, "record");
    if (rpc.Api.isSimulationError(sim1)) {
      throw new SimulationFailed("record", sim1.error, diagnosticsToStrings(sim1.events));
    }

    const validUntil = sim1.latestLedger + (o.authTtlLedgers ?? 120);
    const signedInfo: InvokeResult["signed"] = [];
    const auth: xdr.SorobanAuthorizationEntry[] = [];
    for (const entry of sim1.result?.auth ?? []) {
      const addr = entryAddress(entry);
      if (addr === null) {
        auth.push(entry); // source-account credentials: covered by the envelope signature
        continue;
      }
      const sa = o.smartAccounts?.find((s) => s.account === addr);
      if (sa) {
        const r = await signSmartAccountEntry(entry, sa, validUntil, this.net.passphrase);
        signedInfo.push({
          address: addr,
          contextRuleIds: r.contextRuleIds,
          digest: r.digest.toString("hex"),
          credentialType: r.credentialType,
        });
        auth.push(r.entry);
        continue;
      }
      const kp = o.classicSigners?.find((k) => k.publicKey() === addr);
      if (kp) {
        auth.push(await authorizeEntry(entry, kp, validUntil, this.net.passphrase));
        continue;
      }
      throw new Error(`no signer configured for auth address ${addr}`);
    }

    const tx2 = await this.build(o.source, Operation.invokeContractFunction({ ...baseOp, auth }));
    const sim2 = await this.server.simulateTransaction(tx2, undefined, "enforce");
    if (rpc.Api.isSimulationError(sim2)) {
      throw new SimulationFailed("enforce", sim2.error, diagnosticsToStrings(sim2.events));
    }
    if (o.dryRun) {
      return {
        hash: "",
        ledger: sim2.latestLedger,
        returnValue: sim2.result ? safeNative(sim2.result.retval) : undefined,
        events: [],
        feeCharged: BigInt(sim2.minResourceFee),
        signed: signedInfo,
      };
    }
    const prepared = rpc.assembleTransaction(tx2, sim2).build();
    prepared.sign(o.source);
    return this.submit(prepared, signedInfo);
  }

  /** Submits any prepared+signed transaction and waits for the result. */
  async submit(tx: Transaction, signed: InvokeResult["signed"] = []): Promise<InvokeResult> {
    const sent = await this.server.sendTransaction(tx);
    if (sent.status === "ERROR") {
      throw new SubmitFailed(sent.hash, JSON.stringify(sent.errorResult ?? sent));
    }
    const res = await this.server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: () => 1000 });
    if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new SubmitFailed(sent.hash, `status ${res.status}`);
    }
    const events = (res.events?.contractEventsXdr ?? []).flat().map(decodeContractEvent);
    const meta: any = res.resultMetaXdr;
    let feeCharged = 0n;
    try {
      feeCharged = BigInt(res.resultXdr.feeCharged as any);
    } catch {
      /* best effort */
    }
    void meta;
    return {
      hash: sent.hash,
      ledger: res.ledger,
      returnValue: res.returnValue ? safeNative(res.returnValue) : undefined,
      events,
      feeCharged,
      signed,
    };
  }

  /** Builds, simulates (for footprint), signs and submits a single non-auth Soroban op (upload/deploy/extend). */
  async sendOp(source: Keypair, op: xdr.Operation, extraSigners: Keypair[] = []): Promise<InvokeResult> {
    const tx = await this.build(source, op);
    const prepared = await this.server.prepareTransaction(tx);
    prepared.sign(source, ...extraSigners);
    return this.submit(prepared);
  }

  /** Classic (non-Soroban) operations, e.g. trustlines and payments. */
  async sendClassic(source: Keypair, ops: xdr.Operation[], extraSigners: Keypair[] = []): Promise<string> {
    const account = await this.server.getAccount(source.publicKey());
    const b = new TransactionBuilder(account, { fee: (Number(BASE_FEE) * 10).toString(), networkPassphrase: this.net.passphrase });
    for (const op of ops) b.addOperation(op);
    const tx = b.setTimeout(120).build();
    tx.sign(source, ...extraSigners);
    return (await this.submit(tx)).hash;
  }

  async fund(publicKey: string): Promise<void> {
    if (!this.net.friendbotUrl) throw new Error("friendbot unavailable on this network");
    try {
      await this.server.getAccount(publicKey);
      return; // already exists
    } catch {
      /* not found → fund */
    }
    const r = await fetch(`${this.net.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`);
    if (!r.ok) throw new Error(`friendbot ${r.status}: ${await r.text()}`);
  }
}
