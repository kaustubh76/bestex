/** Encoders for `bestex-account` constructor arguments (OZ v0.8 types). */
import { Address, xdr } from "@stellar/stellar-sdk";
import { externalSignerScVal } from "./smart-account.js";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);

export type ContextRuleType = { kind: "Default" } | { kind: "CallContract"; contract: string };

export function contextRuleTypeScVal(t: ContextRuleType): xdr.ScVal {
  return t.kind === "Default"
    ? xdr.ScVal.scvVec([sym("Default")])
    : xdr.ScVal.scvVec([sym("CallContract"), Address.fromString(t.contract).toScVal()]);
}

export interface RuleSpecInput {
  type: ContextRuleType;
  name: string;
  /** External Ed25519 signers: verifier contract + raw 32-byte public key. */
  signers: { verifier: string; publicKey: Uint8Array }[];
  /** policy contract → install params (already encoded). */
  policies?: { policy: string; params: xdr.ScVal }[];
}

/** Sorts ScMap entries by key the way the host requires (keys are contract addresses here). */
function sortByAddressKey(entries: { policy: string; params: xdr.ScVal }[]) {
  return [...entries].sort((a, b) =>
    Buffer.compare(Address.fromString(a.policy).toBuffer(), Address.fromString(b.policy).toBuffer()),
  );
}

export function ruleSpecScVal(r: RuleSpecInput): xdr.ScVal {
  const entry = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(k), val: v });
  return xdr.ScVal.scvMap([
    entry("context_type", contextRuleTypeScVal(r.type)),
    entry("name", xdr.ScVal.scvString(r.name)),
    entry(
      "policies",
      xdr.ScVal.scvMap(
        sortByAddressKey(r.policies ?? []).map(
          (p) => new xdr.ScMapEntry({ key: Address.fromString(p.policy).toScVal(), val: p.params }),
        ),
      ),
    ),
    entry("signers", xdr.ScVal.scvVec(r.signers.map((s) => externalSignerScVal(s.verifier, s.publicKey)))),
  ]);
}

export const rulesArg = (rules: RuleSpecInput[]) => xdr.ScVal.scvVec(rules.map(ruleSpecScVal));
