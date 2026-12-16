/**
 * D0-a: an OZ v0.8 smart account with an External Ed25519 agent signer
 * authorizes a call through our own pipeline:
 *   record sim → sign (preimage-v1 digest over ADDRESS_V2 payload) → enforcing sim → submit.
 * Also: digest == account.auth_digest(preimage) view, and two negative cases.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import {
  Chain,
  TESTNET,
  SimulationFailed,
  authDigestPreimageScVal,
  deployContract,
  rulesArg,
  txUrl,
  uploadWasm,
} from "@bestex/sdk";
import { keyring, saveJson, wasmPath } from "../lib/keys.js";

const chain = new Chain(TESTNET);
const k = keyring("spike-keys.json", ["deployer", "owner", "agent", "stranger"]);
const log = (...a: unknown[]) => console.log("[d0a]", ...a);

await chain.fund(k.deployer!.publicKey());
log("deployer", k.deployer!.publicKey());

const verifierHash = await uploadWasm(chain, k.deployer!, wasmPath("ed25519_verifier"));
const accountHash = await uploadWasm(chain, k.deployer!, wasmPath("bestex_account"));
const targetHash = await uploadWasm(chain, k.deployer!, wasmPath("spike_target"));
log("wasm", { verifierHash, accountHash, targetHash });

const verifier = await deployContract(chain, k.deployer!, verifierHash);
const target = await deployContract(chain, k.deployer!, targetHash);
log("verifier", verifier, "target", target);

const account = await deployContract(chain, k.deployer!, accountHash, [
  rulesArg([
    { type: { kind: "Default" }, name: "owner", signers: [{ verifier, publicKey: k.owner!.rawPublicKey() }] },
    {
      type: { kind: "CallContract", contract: target },
      name: "agent-target",
      signers: [{ verifier, publicKey: k.agent!.rawPublicKey() }],
    },
  ]),
]);
log("account", account);

const agentCfg = (rule: number) => ({
  account,
  signers: [{ verifier, keypair: k.agent! }],
  ruleFor: () => rule,
});
const pingArgs = (n: number) => [Address.fromString(account).toScVal(), xdr.ScVal.scvU32(n)];

// 1. Happy path: agent key, rule 1.
const ok = await chain.invoke({ source: k.deployer!, contract: target, fn: "ping", args: pingArgs(41), smartAccounts: [agentCfg(1)] });
log("ping →", ok.returnValue, txUrl(TESTNET, ok.hash), "fee", ok.feeCharged.toString());
if (ok.returnValue !== 42) throw new Error("unexpected return");

// 2. Digest cross-check against the on-chain view.
const s = ok.signed[0]!;
log("signed", s);

// Recompute the view with a known payload to prove our encoder == contract encoder.
const payload = Buffer.alloc(32, 7);
const view = (await chain.read(account, "auth_digest", [authDigestPreimageScVal(account, payload, [1, 0])])) as Buffer;
const { authDigest } = await import("@bestex/sdk");
const local = authDigest(account, payload, [1, 0]);
log("auth_digest view == local:", Buffer.from(view).equals(local), Buffer.from(view).toString("hex"));
if (!Buffer.from(view).equals(local)) throw new Error("digest mismatch");

// 3. Negative: agent tries the owner's Default rule (needs owner signature) → must fail.
try {
  await chain.invoke({ source: k.deployer!, contract: target, fn: "ping", args: pingArgs(1), smartAccounts: [agentCfg(0)], dryRun: true });
  throw new Error("NEGATIVE CASE PASSED UNEXPECTEDLY (agent on rule 0)");
} catch (e) {
  if (!(e instanceof SimulationFailed)) throw e;
  log("agent on owner rule rejected ✓", e.raw.split("\n")[0]);
}

// 4. Negative: a stranger key on rule 1 → must fail.
try {
  await chain.invoke({
    source: k.deployer!, contract: target, fn: "ping", args: pingArgs(1), dryRun: true,
    smartAccounts: [{ account, signers: [{ verifier, keypair: k.stranger! }], ruleFor: () => 1 }],
  });
  throw new Error("NEGATIVE CASE PASSED UNEXPECTEDLY (stranger)");
} catch (e) {
  if (!(e instanceof SimulationFailed)) throw e;
  log("stranger rejected ✓", e.raw.split("\n")[0]);
}

// 5. Owner on Default rule works too.
const own = await chain.invoke({
  source: k.deployer!, contract: target, fn: "ping", args: pingArgs(99),
  smartAccounts: [{ account, signers: [{ verifier, keypair: k.owner! }], ruleFor: () => 0 }],
});
log("owner ping →", own.returnValue, txUrl(TESTNET, own.hash));

saveJson("spike-d0a.json", { verifier, target, account, verifierHash, accountHash, ok: ok.hash, owner: own.hash });
log("D0-a PASS");
