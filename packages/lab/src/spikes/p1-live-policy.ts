/**
 * P1 live check: install bestex-policy on testnet pointing at the REAL
 * Reflector, RedStone and Chainlink contracts and query its views.
 * Proves the three adapters decode live on-chain data, and shows the floor
 * the policy would enforce for 500 tUSDC → tBTC right now.
 */
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import {
  Chain, TESTNET, decodeFairQuote, decodeReading, deployContract, policyParamsScVal,
  rulesArg, testnetFeeds, testnetSources, uploadWasm,
} from "@bestex/sdk";
import { keyring, loadJson, saveJson, wasmPath } from "../lib/keys.js";
import { toUnits } from "../lib/assets.js";

const chain = new Chain(TESTNET);
const k = keyring("spike-keys.json", ["deployer", "owner", "agent"]);
const { verifier } = loadJson<{ verifier: string }>("spike-d0a.json")!;
const { tUSDC, tBTC } = loadJson<any>("spike-d0c.json")!;
const log = (...a: unknown[]) => console.log("[p1]", ...a);

const policyHash = await uploadWasm(chain, k.deployer!, wasmPath("bestex_policy"));
const accountHash = await uploadWasm(chain, k.deployer!, wasmPath("bestex_account"));
const policy = await deployContract(chain, k.deployer!, policyHash);
const executorPlaceholder = verifier; // any contract id; only matters for scope checks
const params = policyParamsScVal({
  executor: executorPlaceholder,
  sources: testnetSources(true),
  tokens: [
    { token: tBTC.sac, decimals: 7, feeds: testnetFeeds("BTC", true), maxAmountIn: toUnits(1) },
    { token: tUSDC.sac, decimals: 7, feeds: testnetFeeds("USDC", true), maxAmountIn: toUnits(10_000) },
  ],
  pairs: [[tBTC.sac, tUSDC.sac]],
  floorBps: 100, maxDevBps: 100, minSources: 2, maxDeadlineS: 120,
});
const account = await deployContract(chain, k.deployer!, accountHash, [
  rulesArg([
    { type: { kind: "Default" }, name: "owner", signers: [{ verifier, publicKey: k.owner!.rawPublicKey() }] },
    {
      type: { kind: "CallContract", contract: executorPlaceholder }, name: "agent-intent",
      signers: [{ verifier, publicKey: k.agent!.rawPublicKey() }], policies: [{ policy, params }],
    },
  ]),
]);
log("policy", policy, "account", account);

const A = (a: string) => Address.fromString(a).toScVal();
const rule = nativeToScVal(1, { type: "u32" });
const rs = ((await chain.read(policy, "readings", [A(account), rule, A(tUSDC.sac), A(tBTC.sac)])) as any[]).map(decodeReading);
for (const r of rs) {
  log(`${r.label.padEnd(9)} fresh=${r.fresh} age=${r.ageS}s  BTC/USD=${(Number(r.priceOut) / 1e14).toFixed(2)}  USDC/USD=${(Number(r.priceIn) / 1e14).toFixed(5)}`);
}
for (const [label, tin, tout, amt] of [["500 tUSDC→tBTC", tUSDC.sac, tBTC.sac, toUnits(500)], ["0.01 tBTC→tUSDC", tBTC.sac, tUSDC.sac, toUnits(0.01)]] as const) {
  const q = decodeFairQuote(await chain.read(policy, "quote", [A(account), rule, A(tin), A(tout), nativeToScVal(amt, { type: "i128" })]));
  log(label, { fairOut: q.fairOut, floorOut: q.floorOut, freshSources: q.freshSources, devBps: q.devBps });
}
saveJson("p1-live.json", { policy, account });
log("P1 live adapters OK");
