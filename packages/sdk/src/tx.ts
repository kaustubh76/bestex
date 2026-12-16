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
  xdr,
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

/** Returns a copy of an address-credential auth entry with a different nonce. */
export function withNonce(entry: xdr.SorobanAuthorizationEntry, nonce: xdr.Int64): xdr.SorobanAuthorizationEntry {
  const c: any = entry.credentials;
  const rebuild = (a: any) =>
    new xdr.SorobanAddressCredentials({
      address: a.address,
      nonce,
      signatureExpirationLedger: a.signatureExpirationLedger,
      signature: a.signature,
    });
  let creds: xdr.SorobanCredentials;
  if (c.type === "sorobanCredentialsAddress") creds = xdr.SorobanCredentials.sorobanCredentialsAddress(rebuild(c.address));
  else if (c.type === "sorobanCredentialsAddressV2") creds = xdr.SorobanCredentials.sorobanCredentialsAddressV2(rebuild(c.addressV2));
  else return entry;
  return new xdr.SorobanAuthorizationEntry({ credentials: creds, rootInvocation: entry.rootInvocation });
}

/** Copy of an auth entry whose root contract call carries different arguments. */
export function withRootArgs(entry: xdr.SorobanAuthorizationEntry, args: xdr.ScVal[]): xdr.SorobanAuthorizationEntry {
  const f: any = entry.rootInvocation.function;
  if (f.type !== "sorobanAuthorizedFunctionTypeContractFn") return entry;
  const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({ contractAddress: f.contractFn.contractAddress, functionName: f.contractFn.functionName, args }),
  );
  return new xdr.SorobanAuthorizationEntry({
    credentials: entry.credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: entry.rootInvocation.subInvocations }),
  });
}

const nonceOf = (entry: xdr.SorobanAuthorizationEntry): xdr.Int64 | null => {
  const c: any = entry.credentials;
  return c.type === "sorobanCredentialsAddress" ? c.address.nonce : c.type === "sorobanCredentialsAddressV2" ? c.addressV2.nonce : null;
};

export interface RejectedOnChain {
  hash: string;
  ledger: number | null;
  /** Ledger result, e.g. "trapped" (a contract/auth error inside the host). */
  result: string;
  /** Diagnostic events recorded with the failed transaction (when the RPC keeps them). */
  onChainDiagnostics: string[];
  /** Root-cause diagnostics from the enforcing simulation of the same transaction. */
  simulation: SimulationFailed;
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

  /**
   * Proves a refusal *on-chain*: submits a call that the account (or policy)
   * will reject, so the ledger records a failed transaction with a hash.
   *
   * A call that fails inside `__check_auth` cannot be simulated for a
   * footprint, so we simulate an honest `twin` (same account, contracts and
   * tokens — a superset of what the refused call reads), sign the refused call
   * with the twin's auth nonce (so its nonce key is in the footprint), attach
   * the twin's resources, and submit. The reason is decoded from the
   * enforcing simulation of the refused call itself.
   */
  async submitRejected(o: InvokeOptions, twin: InvokeOptions): Promise<RejectedOnChain> {
    // Reason (and confirmation that it really is refused).
    let reason: SimulationFailed;
    try {
      await this.invoke({ ...o, dryRun: true });
      throw new Error("submitRejected: the call was NOT refused in simulation");
    } catch (e) {
      if (!(e instanceof SimulationFailed)) throw e;
      reason = e;
    }
    // Twin: footprint + resources + nonces.
    const twinTx = await this.build(twin.source, Operation.invokeContractFunction({ contract: twin.contract, function: twin.fn, args: twin.args }));
    const twinRec = await this.server.simulateTransaction(twinTx, undefined, "record");
    if (rpc.Api.isSimulationError(twinRec)) throw new SimulationFailed("record", twinRec.error, diagnosticsToStrings(twinRec.events));
    const validUntil = twinRec.latestLedger + 120;
    const twinAuth: xdr.SorobanAuthorizationEntry[] = [];
    for (const entry of twinRec.result?.auth ?? []) twinAuth.push(await this.signEntry(entry, twin, validUntil));
    const twinTx2 = await this.build(twin.source, Operation.invokeContractFunction({ contract: twin.contract, function: twin.fn, args: twin.args, auth: twinAuth }));
    const twinSim = await this.server.simulateTransaction(twinTx2, undefined, "enforce");
    if (rpc.Api.isSimulationError(twinSim)) throw new SimulationFailed("enforce", twinSim.error, diagnosticsToStrings(twinSim.events));

    // The refused call, signed with the twin's nonces. Recording mode skips
    // __check_auth, so if the refused call would fail *after* authorization
    // (e.g. the executor finds no venue for a lookalike token) it cannot be
    // recorded; then we derive its entries from the twin's by substituting the
    // refused call's arguments (same contract, function and auth shape).
    const tx = await this.build(o.source, Operation.invokeContractFunction({ contract: o.contract, function: o.fn, args: o.args }));
    const rec = await this.server.simulateTransaction(tx, undefined, "record");
    let recAuth: xdr.SorobanAuthorizationEntry[];
    if (rpc.Api.isSimulationError(rec)) {
      if (twin.contract !== o.contract || twin.fn !== o.fn) {
        throw new SimulationFailed("record", rec.error, diagnosticsToStrings(rec.events));
      }
      recAuth = (twinRec.result?.auth ?? []).map((e) => withRootArgs(e, o.args));
    } else {
      recAuth = rec.result?.auth ?? [];
    }
    const auth: xdr.SorobanAuthorizationEntry[] = [];
    for (let i = 0; i < recAuth.length; i++) {
      const twinNonce = twinRec.result?.auth?.[i] ? nonceOf(twinRec.result.auth[i]!) : null;
      const entry = twinNonce ? withNonce(recAuth[i]!, twinNonce) : recAuth[i]!;
      auth.push(await this.signEntry(entry, o, validUntil));
    }
    const real = await this.build(o.source, Operation.invokeContractFunction({ contract: o.contract, function: o.fn, args: o.args, auth }));
    const assembled = rpc.assembleTransaction(real, twinSim).build();
    assembled.sign(o.source);
    const sent = await this.server.sendTransaction(assembled);
    if (sent.status === "ERROR") {
      // Refused before inclusion: still no state change.
      return { hash: sent.hash, ledger: null, result: "rejected_at_submission", onChainDiagnostics: [], simulation: reason };
    }
    const res: any = await this.server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: () => 1000 });
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`submitRejected: transaction ${sent.hash} SUCCEEDED — the refusal did not hold`);
    }
    let result = "failed";
    try {
      const op = res.resultXdr?.result?.results?.[0];
      result = JSON.stringify(op).match(/"invoke_host_function":"(\w+)"/)?.[1] ?? result;
    } catch {
      /* keep default */
    }
    return {
      hash: sent.hash,
      ledger: res.ledger ?? null,
      result,
      onChainDiagnostics: diagnosticsToStrings(res.diagnosticEventsXdr),
      simulation: reason,
    };
  }

  private async signEntry(entry: xdr.SorobanAuthorizationEntry, o: InvokeOptions, validUntil: number) {
    const addr = entryAddress(entry);
    if (addr === null) return entry;
    const sa = o.smartAccounts?.find((s) => s.account === addr);
    if (sa) return (await signSmartAccountEntry(entry, sa, validUntil, this.net.passphrase)).entry;
    const kp = o.classicSigners?.find((k) => k.publicKey() === addr);
    if (kp) return authorizeEntry(entry, kp, validUntil, this.net.passphrase);
    throw new Error(`no signer configured for auth address ${addr}`);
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
