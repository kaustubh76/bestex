/**
 * Client-side signing for OpenZeppelin `stellar-accounts` v0.8 smart accounts.
 *
 * What the account verifies (OZ v0.8.0 `smart_account/storage.rs`):
 *   signature_payload = sha256(HashIdPreimage)            // host-computed; ADDRESS_V2 binds the address (CAP-71-02)
 *   digest            = sha256(XDR(ScMap{ account, context_rule_ids, signature_payload }))   // `AuthDigestPreimage`
 *   External signer   : verifier.verify(digest, pubkey, ed25519_sig)
 *   credentials.signature = AuthPayload{ context_rule_ids: Vec<u32>, signers: Map<Signer, Bytes> }
 *
 * `context_rule_ids[i]` selects the rule for the i-th auth context, in the
 * pre-order of the entry's invocation tree.
 */
import { Address, Keypair, authorizeEntry, hash, xdr } from "@stellar/stellar-sdk";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const mapEntry = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(k), val: v });
const u32Vec = (ids: number[]) => xdr.ScVal.scvVec(ids.map((i) => xdr.ScVal.scvU32(i)));

/** An Ed25519 key registered on a rule as `Signer::External(verifier, pubkey)`. */
export interface ExternalEd25519 {
  verifier: string;
  keypair: Keypair;
}

/** `Signer::External(verifier, Bytes(pubkey))` as an ScVal. */
export function externalSignerScVal(verifier: string, publicKey: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvVec([
    sym("External"),
    Address.fromString(verifier).toScVal(),
    xdr.ScVal.scvBytes(Buffer.from(publicKey)),
  ]);
}

export const signerOf = (s: ExternalEd25519) =>
  externalSignerScVal(s.verifier, s.keypair.rawPublicKey());

/** sha256(XDR(AuthDigestPreimage)) — must equal the account's `auth_digest(preimage)` view. */
export function authDigest(account: string, signaturePayload: Uint8Array, contextRuleIds: number[]): Buffer {
  const preimage = xdr.ScVal.scvMap([
    mapEntry("account", Address.fromString(account).toScVal()),
    mapEntry("context_rule_ids", u32Vec(contextRuleIds)),
    mapEntry("signature_payload", xdr.ScVal.scvBytes(Buffer.from(signaturePayload))),
  ]);
  return Buffer.from(hash(preimage.toXDR()));
}

/** The `AuthDigestPreimage` struct as an ScVal (argument of the `auth_digest` view). */
export function authDigestPreimageScVal(account: string, signaturePayload: Uint8Array, contextRuleIds: number[]) {
  return xdr.ScVal.scvMap([
    mapEntry("account", Address.fromString(account).toScVal()),
    mapEntry("context_rule_ids", u32Vec(contextRuleIds)),
    mapEntry("signature_payload", xdr.ScVal.scvBytes(Buffer.from(signaturePayload))),
  ]);
}

/** Byte-wise ordering of External signers: verifier contract id, then key bytes. */
function compareSigners(a: ExternalEd25519, b: ExternalEd25519): number {
  const ka = Buffer.concat([Address.fromString(a.verifier).toBuffer(), a.keypair.rawPublicKey()]);
  const kb = Buffer.concat([Address.fromString(b.verifier).toBuffer(), b.keypair.rawPublicKey()]);
  return Buffer.compare(ka, kb);
}

export function authPayloadScVal(
  contextRuleIds: number[],
  sigs: { signer: ExternalEd25519; signature: Uint8Array }[],
): xdr.ScVal {
  const sorted = [...sigs].sort((x, y) => compareSigners(x.signer, y.signer));
  return xdr.ScVal.scvMap([
    mapEntry("context_rule_ids", u32Vec(contextRuleIds)),
    mapEntry(
      "signers",
      xdr.ScVal.scvMap(
        sorted.map(
          (s) => new xdr.ScMapEntry({ key: signerOf(s.signer), val: xdr.ScVal.scvBytes(Buffer.from(s.signature)) }),
        ),
      ),
    ),
  ]);
}

/** One auth context as seen by `__check_auth`. */
export interface AuthContext {
  kind: "contract" | "create";
  contract?: string;
  fn?: string;
}

/** Pre-order flattening of an invocation tree (the order `__check_auth` receives contexts). */
export function flattenInvocation(inv: xdr.SorobanAuthorizedInvocation): AuthContext[] {
  const out: AuthContext[] = [];
  const walk = (node: xdr.SorobanAuthorizedInvocation) => {
    const f = node.function;
    if (f.type === "sorobanAuthorizedFunctionTypeContractFn") {
      const c = f.contractFn;
      out.push({
        kind: "contract",
        contract: Address.fromScAddress(c.contractAddress).toString(),
        fn: Buffer.from(c.functionName.bytes).toString("utf8"),
      });
    } else {
      out.push({ kind: "create" });
    }
    for (const sub of node.subInvocations) walk(sub);
  };
  walk(inv);
  return out;
}

export function entryAddress(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsAddress":
      return Address.fromScAddress(c.address.address).toString();
    case "sorobanCredentialsAddressV2":
      return Address.fromScAddress(c.addressV2.address).toString();
    default:
      return null;
  }
}

export interface SmartAccountAuthConfig {
  /** The smart account (C...) this config signs for. */
  account: string;
  signers: ExternalEd25519[];
  /** Chooses the context rule id for each auth context. */
  ruleFor: (ctx: AuthContext, index: number) => number;
}

/** Signs one auth entry whose credentials belong to `cfg.account`. */
export async function signSmartAccountEntry(
  entry: xdr.SorobanAuthorizationEntry,
  cfg: SmartAccountAuthConfig,
  validUntilLedger: number,
  passphrase: string,
): Promise<{
  entry: xdr.SorobanAuthorizationEntry;
  contextRuleIds: number[];
  signaturePayload: Buffer;
  digest: Buffer;
  credentialType: string;
}> {
  const contexts = flattenInvocation(entry.rootInvocation);
  const contextRuleIds = contexts.map((c, i) => cfg.ruleFor(c, i));
  let signaturePayload: Buffer = Buffer.alloc(0);
  let digest: Buffer = Buffer.alloc(0);
  const signed = await authorizeEntry(
    entry,
    async (_preimage, payload) => {
      signaturePayload = Buffer.from(payload);
      digest = authDigest(cfg.account, payload, contextRuleIds);
      const sigs = cfg.signers.map((s) => ({ signer: s, signature: s.keypair.sign(digest) }));
      return { signatureScVal: authPayloadScVal(contextRuleIds, sigs), address: cfg.account };
    },
    validUntilLedger,
    passphrase,
    cfg.account,
  );
  return { entry: signed, contextRuleIds, signaturePayload, digest, credentialType: entry.credentials.type };
}
