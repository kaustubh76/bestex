/**
 * D0-c: tBTC/tUSDC pool on the PUBLIC Soroswap testnet factory; a contract pulls
 *       funds from a smart account via SEP-41 allowance and swaps on the pair;
 *       received amount measured by balance delta == our ceil-fee quote.
 * D0-d: same on our own Soroswap instance #2 (identical v1.0 wasm).
 */
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { Chain, TESTNET, deployContract, rulesArg, txUrl, uploadWasm } from "@bestex/sdk";
import { keyring, loadJson, saveJson, wasmPath } from "../lib/keys.js";
import { balance, ensureSac, ensureTrustlines, mintClassic, toUnits } from "../lib/assets.js";
import {
  PUBLIC_SOROSWAP_TESTNET,
  addLiquidity,
  amountOut,
  deploySoroswap,
  getPair,
  pairState,
  type SoroswapInstance,
} from "../lib/soroswap.js";

const chain = new Chain(TESTNET);
const k = keyring("spike-keys.json", ["deployer", "owner", "agent", "stranger", "issuer", "mm"]);
const { verifier } = loadJson<{ verifier: string }>("spike-d0a.json")!;
const log = (...a: unknown[]) => console.log("[d0c]", ...a);
const BTC_PRICE = 43_750; // seed price; realign() will track the oracle later

for (const n of ["issuer", "mm"]) await chain.fund(k[n]!.publicKey());
const tUSDC = await ensureSac(chain, k.deployer!, "tUSDC", k.issuer!.publicKey());
const tBTC = await ensureSac(chain, k.deployer!, "tBTC", k.issuer!.publicKey());
log("assets", { tUSDC: tUSDC.sac, tBTC: tBTC.sac });
await ensureTrustlines(chain, k.mm!, [tUSDC, tBTC]);
if ((await balance(chain, tBTC, k.mm!.publicKey())) < toUnits(150)) {
  await mintClassic(chain, k.issuer!, k.mm!.publicKey(), tBTC, toUnits(200));
  await mintClassic(chain, k.issuer!, k.mm!.publicKey(), tUSDC, toUnits(10_000_000));
}

const venue1: SoroswapInstance = { label: "soroswap-public", ...PUBLIC_SOROSWAP_TESTNET, selfDeployed: false };
const prev = loadJson<{ venue2?: SoroswapInstance }>("spike-d0c.json");
const venue2 = prev?.venue2 ?? (await deploySoroswap(chain, k.deployer!, "soroswap-2"));
log("venue2", venue2);

for (const [v, btc] of [[venue1, 100], [venue2, 33]] as const) {
  if (!(await getPair(chain, v, tUSDC.sac, tBTC.sac))) {
    const r = await addLiquidity(chain, k.mm!, v, tBTC.sac, tUSDC.sac, toUnits(btc), toUnits(btc * BTC_PRICE));
    log(`${v.label} liquidity`, txUrl(TESTNET, r.hash));
  }
}
const pair1 = (await getPair(chain, venue1, tUSDC.sac, tBTC.sac))!;
const pair2 = (await getPair(chain, venue2, tUSDC.sac, tBTC.sac))!;
log("pairs", { pair1, pair2 });

// Swapper + smart account
const swapperHash = await uploadWasm(chain, k.deployer!, wasmPath("spike_swapper"));
const accountHash = await uploadWasm(chain, k.deployer!, wasmPath("bestex_account"));
const swapper = await deployContract(chain, k.deployer!, swapperHash);
const account = await deployContract(chain, k.deployer!, accountHash, [
  rulesArg([
    { type: { kind: "Default" }, name: "owner", signers: [{ verifier, publicKey: k.owner!.rawPublicKey() }] },
    { type: { kind: "CallContract", contract: swapper }, name: "agent-swap", signers: [{ verifier, publicKey: k.agent!.rawPublicKey() }] },
  ]),
]);
log("swapper", swapper, "account", account);

// Fund the smart account (no trustline needed for a contract holder).
await chain.invoke({
  source: k.mm!, contract: tUSDC.sac, fn: "transfer",
  args: [Address.fromString(k.mm!.publicKey()).toScVal(), Address.fromString(account).toScVal(), nativeToScVal(toUnits(2000), { type: "i128" })],
});

// Owner approves the swapper (owner key, Default rule, context = SAC.approve).
const latest = await chain.latestLedger();
const appr = await chain.invoke({
  source: k.deployer!, contract: tUSDC.sac, fn: "approve",
  args: [
    Address.fromString(account).toScVal(), Address.fromString(swapper).toScVal(),
    nativeToScVal(toUnits(1500), { type: "i128" }), nativeToScVal(latest + 100_000, { type: "u32" }),
  ],
  smartAccounts: [{ account, signers: [{ verifier, keypair: k.owner! }], ruleFor: () => 0 }],
});
log("owner approve", txUrl(TESTNET, appr.hash));

const results: Record<string, unknown> = {};
for (const [label, pair] of [["venue1", pair1], ["venue2", pair2]] as const) {
  const st = await pairState(chain, pair);
  const inIs0 = st.token0 === tUSDC.sac;
  const amountIn = toUnits(500);
  const quote = amountOut(amountIn, inIs0 ? st.reserve0 : st.reserve1, inIs0 ? st.reserve1 : st.reserve0);
  const before = await balance(chain, tBTC, account);
  const r = await chain.invoke({
    source: k.deployer!, contract: swapper, fn: "swap",
    args: [
      Address.fromString(account).toScVal(), Address.fromString(pair).toScVal(),
      Address.fromString(tUSDC.sac).toScVal(), Address.fromString(tBTC.sac).toScVal(),
      nativeToScVal(amountIn, { type: "i128" }), nativeToScVal((quote * 99n) / 100n, { type: "i128" }),
    ],
    smartAccounts: [{ account, signers: [{ verifier, keypair: k.agent! }], ruleFor: () => 1 }],
  });
  const received = (await balance(chain, tBTC, account)) - before;
  results[label] = { pair, quote: quote.toString(), returned: String(r.returnValue), received: received.toString(), exact: received === quote, tx: r.hash, fee: r.feeCharged.toString() };
  log(label, results[label], txUrl(TESTNET, r.hash));
  if (received !== quote) throw new Error(`${label}: received ${received} != quote ${quote}`);
}
const allowance = await chain.read(tUSDC.sac, "allowance", [Address.fromString(account).toScVal(), Address.fromString(swapper).toScVal()]);
log("remaining allowance", String(allowance));

saveJson("spike-d0c.json", { tUSDC, tBTC, venue1, venue2, pair1, pair2, swapper, account, results });
log("D0-c + D0-d PASS");
