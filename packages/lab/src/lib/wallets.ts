/**
 * The twin wallets. Both are `bestex-account` instances (same wasm); only the
 * rules differ — that is the whole point of the benchmark.
 */
import { Address, nativeToScVal, xdr, type Keypair } from "@stellar/stellar-sdk";
import {
  deployContract, fairSourceScVal, type Role, policyParamsScVal, rulesArg, testnetFeeds, testnetSources, venuesScVal,
  type BestexAccountRef, type Chain, type PolicyParamsInput, type RuleSpecInput,
} from "@bestex/sdk";
import { toUnits } from "./assets.js";
import type { Deployment, WalletRecord } from "./deployment.js";

export const WALLET_FUNDS = toUnits(10_000);
export const A_SPENDING_LIMIT = toUnits(2_000);

const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));

export function bestexPolicyParams(d: Pick<Deployment, "contracts" | "tokens">, overrides: Partial<PolicyParamsInput> = {}): PolicyParamsInput {
  return {
    executor: d.contracts.executor,
    sources: testnetSources(true),
    tokens: [
      { token: d.tokens.tBTC.sac, decimals: 7, feeds: testnetFeeds("BTC", true), maxAmountIn: toUnits(1) },
      { token: d.tokens.tUSDC.sac, decimals: 7, feeds: testnetFeeds("USDC", true), maxAmountIn: toUnits(10_000) },
    ],
    pairs: [[d.tokens.tBTC.sac, d.tokens.tUSDC.sac]],
    floorBps: 100,
    maxDevBps: 150,
    minSources: 2,
    maxDeadlineS: 120,
    ...overrides,
  };
}

/** Wallet B: owner (Default) + agent on CallContract(executor) with the Bestex policy. */
export function walletBRules(d: Deployment, owner: Keypair, agent: Keypair, params = bestexPolicyParams(d)): RuleSpecInput[] {
  const v = d.contracts.verifier;
  return [
    { type: { kind: "Default" }, name: "owner", signers: [{ verifier: v, publicKey: owner.rawPublicKey() }] },
    {
      type: { kind: "CallContract", contract: d.contracts.executor },
      name: "agent-intent",
      signers: [{ verifier: v, publicKey: agent.rawPublicKey() }],
      policies: [{ policy: d.contracts.policy, params: policyParamsScVal(params) }],
    },
  ];
}

/**
 * Wallet A — a fair, even generous, copy of today's caps + allow-list agent
 * wallets: the agent may call the Soroswap router, and may move tUSDC only
 * to factory-registered pools, under OZ's spending limit.
 */
export function walletARules(d: Deployment, owner: Keypair, agent: Keypair): RuleSpecInput[] {
  const v = d.contracts.verifier;
  const signer = [{ verifier: v, publicKey: agent.rawPublicKey() }];
  return [
    { type: { kind: "Default" }, name: "owner", signers: [{ verifier: v, publicKey: owner.rawPublicKey() }] },
    { type: { kind: "CallContract", contract: d.venues.v1.router }, name: "agent-router", signers: signer },
    {
      type: { kind: "CallContract", contract: d.tokens.tUSDC.sac },
      name: "agent-usdc",
      signers: signer,
      policies: [
        {
          policy: d.contracts.spendingLimit,
          params: struct({
            period_ledgers: xdr.ScVal.scvU32(17_280),
            spending_limit: nativeToScVal(A_SPENDING_LIMIT, { type: "i128" }),
          }),
        },
        { policy: d.contracts.baselinePolicy, params: struct({ factory: Address.fromString(d.venues.v1.factory).toScVal() }) },
      ],
    },
  ];
}

export async function deployWallet(chain: Chain, deployer: Keypair, accountWasmHash: string, rules: RuleSpecInput[]) {
  return deployContract(chain, deployer, accountWasmHash, [rulesArg(rules)]);
}

/** Owner of Wallet B: allowance to the executor + venue set + receipt fair-value source. */
export async function ownerSetupB(chain: Chain, feePayer: Keypair, d: Deployment, account: string, owner: Keypair) {
  const ownerCfg = { account, signers: [{ verifier: d.contracts.verifier, keypair: owner }], ruleFor: () => 0 };
  const liveUntil = (await chain.latestLedger()) + 500_000; // ≈ 29 days
  // Budget = SEP-41 allowance to the executor (constant-size, revocable: set it to 0).
  const allow = (token: string, amount: bigint) =>
    chain.invoke({
      source: feePayer, contract: token, fn: "approve", smartAccounts: [ownerCfg],
      args: [
        Address.fromString(account).toScVal(), Address.fromString(d.contracts.executor).toScVal(),
        nativeToScVal(amount, { type: "i128" }), nativeToScVal(liveUntil, { type: "u32" }),
      ],
    });
  const approve = await allow(d.tokens.tUSDC.sac, WALLET_FUNDS);
  await allow(d.tokens.tBTC.sac, toUnits(1));
  const configure = await chain.invoke({
    source: feePayer, contract: d.contracts.executor, fn: "configure", smartAccounts: [ownerCfg],
    args: [
      Address.fromString(account).toScVal(),
      venuesScVal([
        { label: "soroswap", pool: d.pools.v1 },
        { label: "soroswap_2", pool: d.pools.v2 },
      ]),
      fairSourceScVal({ policy: d.contracts.policy, ruleId: 1 }),
    ],
  });
  return { approve: approve.hash, configure: configure.hash };
}

/** Contract → role, so refusals are attributed to the contract that raised them. */
export function roles(d: Deployment): Record<string, Role> {
  return {
    [d.tokens.tUSDC.sac]: "token",
    [d.tokens.tBTC.sac]: "token",
    [d.pools.v1]: "amm",
    [d.pools.v2]: "amm",
    [d.contracts.policy]: "policy",
    [d.contracts.executor]: "executor",
    [d.contracts.baselinePolicy]: "baseline",
    [d.contracts.spendingLimit]: "spending-limit",
    [d.wallets.A.account]: "account",
    [d.wallets.B.account]: "account",
  };
}

export function bestexRef(d: Deployment, w: WalletRecord, agent: Keypair): BestexAccountRef {
  return {
    roles: roles(d),
    account: w.account,
    executor: d.contracts.executor,
    policy: d.contracts.policy,
    ruleId: w.rules["agent-intent"] ?? 1,
    agent: { verifier: d.contracts.verifier, keypair: agent },
  };
}
