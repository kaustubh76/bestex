/** Classic test assets (issuer-controlled) + their Stellar Asset Contracts. */
import { Address, Asset, Keypair, Operation, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Chain } from "@bestex/sdk";

export interface TestAsset {
  code: string;
  issuer: string;
  /** SAC contract id (C...). */
  sac: string;
}

export const toUnits = (amount: number | string, decimals = 7): bigint => {
  const [i, f = ""] = String(amount).split(".");
  return BigInt(i!) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};
export const fromUnits = (v: bigint, decimals = 7) => Number(v) / 10 ** decimals;

/** Ensures the SAC for `code:issuer` exists; returns the asset handle. */
export async function ensureSac(chain: Chain, payer: Keypair, code: string, issuer: string): Promise<TestAsset> {
  const asset = new Asset(code, issuer);
  const sac = asset.contractId(chain.net.passphrase);
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(sac).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const found = await chain.server.getLedgerEntries(key);
  if (found.entries.length === 0) {
    await chain.sendOp(payer, Operation.createStellarAssetContract({ asset }));
  }
  return { code, issuer, sac };
}

/** Classic trustlines for a G-account holder (contracts need none). */
export async function ensureTrustlines(chain: Chain, holder: Keypair, assets: TestAsset[]) {
  const acct = await fetch(`${chain.net.horizonUrl}/accounts/${holder.publicKey()}`).then((r) => r.json() as any);
  const have = new Set<string>((acct.balances ?? []).map((b: any) => `${b.asset_code}:${b.asset_issuer}`));
  const ops = assets
    .filter((a) => !have.has(`${a.code}:${a.issuer}`))
    .map((a) => Operation.changeTrust({ asset: new Asset(a.code, a.issuer) }));
  if (ops.length) await chain.sendClassic(holder, ops);
}

/** Issuer → G-account classic payment (mint). */
export async function mintClassic(chain: Chain, issuer: Keypair, to: string, a: TestAsset, amount: bigint) {
  await chain.sendClassic(issuer, [
    Operation.payment({ destination: to, asset: new Asset(a.code, a.issuer), amount: fromUnits(amount).toFixed(7) }),
  ]);
}

/** SAC transfer (works for contract recipients such as smart accounts). */
export async function sacTransfer(chain: Chain, from: Keypair, a: TestAsset, to: string, amount: bigint) {
  return chain.invoke({
    source: from,
    contract: a.sac,
    fn: "transfer",
    args: [Address.fromString(from.publicKey()).toScVal(), Address.fromString(to).toScVal(), nativeToScVal(amount, { type: "i128" })],
  });
}

export async function balance(chain: Chain, a: TestAsset | string, who: string): Promise<bigint> {
  const sac = typeof a === "string" ? a : a.sac;
  return BigInt((await chain.read(sac, "balance", [Address.fromString(who).toScVal()])) as bigint);
}
