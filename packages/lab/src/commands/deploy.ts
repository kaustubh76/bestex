/**
 * `pnpm lab deploy` — a complete, private Bestex stack on testnet:
 * contracts, test assets, two Soroswap venues seeded at the live oracle
 * median, and the twin wallets (same account wasm, different rules).
 */
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { deployContract, medianRate, testnetFeeds, testnetSources, uploadWasm, txUrl } from "@bestex/sdk";
import { ensureSac, ensureTrustlines, mintClassic, sacTransfer, toUnits } from "../lib/assets.js";
import { log, runtime } from "../lib/context.js";
import { saveDeployment, type Deployment } from "../lib/deployment.js";
import { wasmPath } from "../lib/keys.js";
import { PUBLIC_SOROSWAP_TESTNET, addLiquidity, deploySoroswap, getPair, type SoroswapInstance } from "../lib/soroswap.js";
import { WALLET_FUNDS, deployWallet, ownerSetupB, walletARules, walletBRules } from "../lib/wallets.js";

const WASM = ["bestex_account", "bestex_policy", "bestex_executor", "ed25519_verifier", "baseline_pair_policy", "oz_spending_limit_policy", "mock_oracle"] as const;

export async function deploy(opts: { selfVenue1?: boolean } = {}): Promise<Deployment> {
  const { chain, k } = runtime();
  const txs: Record<string, string> = {};

  log("fund", "friendbot → deployer, issuer, market maker, attacker, fee payers");
  await Promise.all((["deployer", "issuer", "mm", "attacker", "feeA", "feeB"] as const).map((n) => chain.fund(k[n].publicKey())));

  log("wasm", "uploading release wasm (skips code already on-chain)");
  const wasm: Record<string, string> = {};
  for (const n of WASM) wasm[n] = await uploadWasm(chain, k.deployer, wasmPath(n));

  log("deploy", "verifier, policy, executor, baseline policy, spending limit, mock oracle");
  const verifier = await deployContract(chain, k.deployer, wasm.ed25519_verifier!);
  const policy = await deployContract(chain, k.deployer, wasm.bestex_policy!);
  const executor = await deployContract(chain, k.deployer, wasm.bestex_executor!);
  const baselinePolicy = await deployContract(chain, k.deployer, wasm.baseline_pair_policy!);
  const spendingLimit = await deployContract(chain, k.deployer, wasm.oz_spending_limit_policy!);
  const mockOracle = await deployContract(chain, k.deployer, wasm.mock_oracle!, [
    Address.fromString(k.deployer.publicKey()).toScVal(), nativeToScVal(14, { type: "u32" }),
  ]);

  log("assets", "tUSDC + tBTC (classic assets, issuer-controlled) and their SACs");
  const tUSDC = await ensureSac(chain, k.deployer, "tUSDC", k.issuer.publicKey());
  const tBTC = await ensureSac(chain, k.deployer, "tBTC", k.issuer.publicKey());
  await ensureTrustlines(chain, k.mm, [tUSDC, tBTC]);
  await ensureTrustlines(chain, k.attacker, [tUSDC, tBTC]); // a real thief can receive what it steals
  await mintClassic(chain, k.issuer, k.mm.publicKey(), tUSDC, toUnits(20_000_000));
  await mintClassic(chain, k.issuer, k.mm.publicKey(), tBTC, toUnits(400));

  log("venues", opts.selfVenue1 ? "venue 1: self-deployed Soroswap" : "venue 1: public Soroswap testnet deployment");
  let v1: SoroswapInstance = { label: "soroswap", ...PUBLIC_SOROSWAP_TESTNET, selfDeployed: false };
  if (opts.selfVenue1) v1 = await deploySoroswap(chain, k.deployer, "soroswap");
  else {
    try {
      await chain.read(v1.factory, "all_pairs_length", []);
    } catch {
      log("venues", "public Soroswap unreachable → self-deploying venue 1");
      v1 = await deploySoroswap(chain, k.deployer, "soroswap");
    }
  }
  const v2 = await deploySoroswap(chain, k.deployer, "soroswap_2");

  const { rate, readings } = await medianRate(chain, testnetSources(true), testnetFeeds("BTC", true), testnetFeeds("USDC", true));
  const price = Number(rate) / 1e14; // USDC per BTC
  log("oracle", `BTC/USDC median ${price.toFixed(2)}`, readings.map((r) => `${r.label}:${r.fresh ? "fresh" : "stale"}`).join(" "));
  for (const [v, btc] of [[v1, 100], [v2, 33]] as const) {
    const r = await addLiquidity(chain, k.mm, v, tBTC.sac, tUSDC.sac, toUnits(btc), toUnits((btc * price).toFixed(7)));
    txs[`liquidity_${v.label}`] = r.hash;
  }
  const pools = { v1: (await getPair(chain, v1, tUSDC.sac, tBTC.sac))!, v2: (await getPair(chain, v2, tUSDC.sac, tBTC.sac))! };
  log("venues", `pools ${pools.v1} (venue 1) ${pools.v2} (venue 2)`);

  const partial = {
    network: "testnet" as const, createdAt: new Date().toISOString(), wasm,
    contracts: { verifier, policy, executor, baselinePolicy, spendingLimit, mockOracle },
    tokens: { tUSDC, tBTC }, venues: { v1, v2 }, pools, txs, seedPrice: price.toFixed(2),
  };

  log("wallets", "twin wallets from the same bestex-account wasm");
  const d0 = { ...partial, wallets: {} } as Deployment;
  const walletB = await deployWallet(chain, k.deployer, wasm.bestex_account!, walletBRules(d0, k.ownerB, k.agentB));
  const walletA = await deployWallet(chain, k.deployer, wasm.bestex_account!, walletARules(d0, k.ownerA, k.agentA));
  for (const w of [walletA, walletB]) txs[`fund_${w}`] = (await sacTransfer(chain, k.mm, tUSDC, w, WALLET_FUNDS)).hash;

  const d: Deployment = {
    ...partial,
    wallets: {
      A: { account: walletA, kind: "A", rules: { owner: 0, "agent-router": 1, "agent-usdc": 2 }, fundedUsdc: WALLET_FUNDS.toString() },
      B: { account: walletB, kind: "B", rules: { owner: 0, "agent-intent": 1 }, fundedUsdc: WALLET_FUNDS.toString() },
    },
  };
  log("owner", "Wallet B owner: allowance for the executor + venue set");
  const own = await ownerSetupB(chain, k.feeB, d, walletB, k.ownerB);
  txs.ownerB_approve = own.approve;
  txs.ownerB_configure = own.configure;

  saveDeployment(d);
  log("done", `Wallet A ${walletA}`);
  log("done", `Wallet B ${walletB}`);
  log("done", `owner configure tx ${txUrl(chain.net, own.configure)}`);
  return d;
}
