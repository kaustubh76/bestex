import { describe, expect, it } from "vitest";
import { classifyFailure, raisedErrors } from "../src/errors.js";

const POLICY = "CPOLICY";
const POOL = "CPOOL";
const ACCOUNT = "CACCOUNT";
const ev = (c: string, code: number) => JSON.stringify({ c, t: ["error", { type: "contract", code }], d: [] });

describe("contract-aware error classification", () => {
  it("returns the root cause (first raised) attributed to its contract", () => {
    const diag = [ev(POLICY, 109), ev(ACCOUNT, 109), JSON.stringify({ c: "X", t: ["error", { type: "system" }] })];
    const info = classifyFailure("HostError: Error(Auth, InvalidAction)", diag, { [POLICY]: "policy", [ACCOUNT]: "account" });
    expect(info?.name).toBe("E_BELOW_FLOOR");
    expect(info?.source).toBe("policy");
  });

  it("does not confuse Soroswap's 101–118 with the policy's 101–112", () => {
    const info = classifyFailure("", [ev(POOL, 114)], { [POOL]: "amm", [POLICY]: "policy" });
    expect(info?.name).toBe("SwapKConstantNotMet");
    expect(info?.source).toBe("amm");
  });

  it("ignores ambiguous codes from unknown contracts but keeps unambiguous ranges", () => {
    expect(classifyFailure("", [ev("CUNKNOWN", 109)])).toBeNull();
    expect(classifyFailure("", [ev("CUNKNOWN", 3002)])?.name).toBe("UnvalidatedContext");
    expect(classifyFailure("", [ev("CUNKNOWN", 204)])?.name).toBe("E_SLIPPAGE");
  });

  it("parses raised errors in order", () => {
    expect(raisedErrors([ev("A", 1), "not json", ev("B", 2)])).toEqual([
      { contract: "A", code: 1 },
      { contract: "B", code: 2 },
    ]);
  });
});
