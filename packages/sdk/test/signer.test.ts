import { describe, expect, it } from "vitest";
import { Address, Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import { computeEntryAuthDigest } from "smart-account-kit";
import { authDigest, flattenInvocation, signSmartAccountEntry } from "../src/smart-account.js";

const ACCOUNT = "CCGCL6NUSBGKHGZBTGZRLPO23WPGJVTY3MWHK5RS7DDND523PQFB3ODV";
const EXECUTOR = "CDVKAUPGXN7MWQDLXNEZKDWSH5TYMPJCDOAQZEFP3THJ3XYOHU6NFM6T";
const TOKEN = "CDORSMMM7JWA7F2CZ3D3OAVZQ5JLAP3OZD5HMNRGABXR6VJCALVHYGW5";
const VERIFIER = "CBZRB2LBS347RWHGKOC4R47DKGYZAS3H3VRLFYM7A3BWSRZFZQ7JEQCJ";

const call = (contract: string, fn: string, subs: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(),
        functionName: fn,
        args: [Address.fromString(ACCOUNT).toScVal()],
      }),
    ),
    subInvocations: subs,
  });

function entry(v2: boolean, root: xdr.SorobanAuthorizedInvocation) {
  const creds = new xdr.SorobanAddressCredentials({
    address: Address.fromString(ACCOUNT).toScAddress(),
    nonce: xdr.Int64.fromString("123456789"),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: root,
  });
}

describe("OZ v0.8 smart-account signer", () => {
  const agent = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
  const cases = [
    { name: "ADDRESS_V2, one context (Wallet B convert)", v2: true, root: call(EXECUTOR, "convert"), ids: [1] },
    { name: "legacy ADDRESS, one context", v2: false, root: call(EXECUTOR, "convert"), ids: [1] },
    { name: "ADDRESS_V2, router + nested transfer (Wallet A)", v2: true, root: call(EXECUTOR, "swap", [call(TOKEN, "transfer")]), ids: [1, 2] },
  ];
  for (const c of cases) {
    it(`digest matches smart-account-kit — ${c.name}`, async () => {
      const e = entry(c.v2, c.root);
      const validUntil = 777_000;
      const ours = await signSmartAccountEntry(
        e,
        { account: ACCOUNT, signers: [{ verifier: VERIFIER, keypair: agent }], ruleFor: (_c, i) => c.ids[i]! },
        validUntil,
        Networks.TESTNET,
      );
      const kit = computeEntryAuthDigest(Networks.TESTNET, e.toXDR("base64"), validUntil, c.ids, "preimage-v1");
      expect(ours.contextRuleIds).toEqual(c.ids);
      expect(ours.signaturePayload.toString("hex")).toBe(kit.signaturePayload.toString("hex"));
      expect(ours.digest.toString("hex")).toBe(kit.authDigest.toString("hex"));
      expect(agent.verify(ours.digest, Buffer.from(agent.sign(ours.digest)))).toBe(true);
    });
  }

  it("pre-order context flattening (the order __check_auth receives)", () => {
    const ctx = flattenInvocation(call(EXECUTOR, "swap", [call(TOKEN, "transfer"), call(TOKEN, "approve")]));
    expect(ctx.map((x) => x.fn)).toEqual(["swap", "transfer", "approve"]);
  });

  it("matches the on-chain auth_digest view recorded in D0-a", () => {
    // `auth_digest` view of account CB2EAOLD… on testnet for payload 0x07×32, rule ids [1, 0].
    const d = authDigest("CB2EAOLDQBLWPGCSZHCOX7CVNIX7L5WNVCDO5HIQV5OBEG5RMLHDGVMB", Buffer.alloc(32, 7), [1, 0]);
    expect(d.toString("hex")).toBe("c19336f84ed850c430c645c6ac49d00a3d44967279f35f6db8d41e5a04a5d9f9");
  });
});
