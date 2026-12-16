/**
 * D0-e: read Reflector (SEP-40) + RedStone (adapter) live for BTC and USDC.
 * D0-b: an OZ policy reads both oracles *inside* __check_auth on a real tx.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import { Chain, TESTNET, deployContract, rulesArg, txUrl, uploadWasm } from "@bestex/sdk";
import { keyring, loadJson, saveJson, wasmPath } from "../lib/keys.js";

const REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const REDSTONE = "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3";
const chain = new Chain(TESTNET);
const k = keyring("spike-keys.json", ["deployer", "owner", "agent", "stranger"]);
const d0a = loadJson<{ verifier: string; target: string }>("spike-d0a.json")!;
const log = (...a: unknown[]) => console.log("[d0b]", ...a);

const other = (s: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(s)]);

// ---- D0-e: live oracle snapshot
const now = Math.floor(Date.now() / 1000);
const snap: Record<string, unknown> = {};
for (const a of ["BTC", "USDC"]) {
  const r = (await chain.read(REFLECTOR, "lastprice", [other(a)])) as { price: bigint; timestamp: bigint } | undefined;
  const s = (await chain.read(REDSTONE, "read_price_data_for_feed", [xdr.ScVal.scvString(a)])) as {
    price: bigint; package_timestamp: bigint; write_timestamp: bigint;
  };
  const rp = Number(r!.price) / 1e14;
  const sp = Number(s.price) / 1e8;
  const devBps = (Math.abs(rp - sp) / ((rp + sp) / 2)) * 1e4;
  snap[a] = {
    reflector: { price: rp, ageS: now - Number(r!.timestamp) },
    redstone: { price: sp, ageS: now - Math.floor(Number(s.package_timestamp) / 1000), writeAgeS: now - Math.floor(Number(s.write_timestamp) / 1000) },
    devBps: Number(devBps.toFixed(2)),
  };
}
log("D0-e live oracles", JSON.stringify(snap, null, 2));
const decimals = await chain.read(REFLECTOR, "decimals", []);
log("reflector decimals", decimals);

// ---- D0-b: policy reading both oracles inside __check_auth
const policyHash = await uploadWasm(chain, k.deployer!, wasmPath("spike_oracle_policy"));
const accountHash = await uploadWasm(chain, k.deployer!, wasmPath("bestex_account"));
const policy = await deployContract(chain, k.deployer!, policyHash);
const params = xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("redstone"), val: Address.fromString(REDSTONE).toScVal() }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("reflector"), val: Address.fromString(REFLECTOR).toScVal() }),
]);
const { verifier, target } = d0a;
const account = await deployContract(chain, k.deployer!, accountHash, [
  rulesArg([
    { type: { kind: "Default" }, name: "owner", signers: [{ verifier, publicKey: k.owner!.rawPublicKey() }] },
    {
      type: { kind: "CallContract", contract: target },
      name: "agent-oracle",
      signers: [{ verifier, publicKey: k.agent!.rawPublicKey() }],
      policies: [{ policy, params }],
    },
  ]),
]);
log("policy", policy, "account", account);

const res = await chain.invoke({
  source: k.deployer!,
  contract: target,
  fn: "ping",
  args: [Address.fromString(account).toScVal(), xdr.ScVal.scvU32(7)],
  smartAccounts: [{ account, signers: [{ verifier, keypair: k.agent! }], ruleFor: () => 1 }],
});
const reading = res.events.find((e) => e.contract === policy);
log("tx", txUrl(TESTNET, res.hash), "fee (stroops)", res.feeCharged.toString(), "credential", res.signed[0]?.credentialType);
log("policy saw", JSON.stringify(reading, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
if (!reading) throw new Error("no OracleReading event from the policy");
saveJson("spike-d0b.json", { policy, account, tx: res.hash, fee: res.feeCharged, snapshot: snap });
log("D0-b PASS");
