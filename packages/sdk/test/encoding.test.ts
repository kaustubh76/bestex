import { describe, expect, it } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { fairSourceScVal, intentScVal, proposalScVal } from "../src/types.js";
import { explainRefusal, fmt } from "../src/explain.js";
import { BestexRefusal } from "../src/errors.js";

const T1 = "CDORSMMM7JWA7F2CZ3D3OAVZQ5JLAP3OZD5HMNRGABXR6VJCALVHYGW5";
const T2 = "CB6NYVCHHXKCUUU537OM4N3IVY2DRVKOST2UOONDR6QUT52SEAFQ3SHP";

describe("encoders", () => {
  it("Intent is a map with keys in host (sorted) order", () => {
    const v = intentScVal({ tokenIn: T1, tokenOut: T2, amountIn: 5n, minOut: 4n, deadline: 9n, nonce: 1n });
    const keys = (v as any).map.map((e: any) => String(e.key.sym));
    expect(keys).toEqual(["amount_in", "deadline", "min_out", "nonce", "token_in", "token_out"]);
    expect(scValToNative(v)).toMatchObject({ amount_in: 5n, token_out: T2 });
  });
  it("absent proposal encodes as Void (Option::None)", () => {
    expect((proposalScVal(null) as any).type).toBe("scvVoid");
  });
  it("FairSource enum variants", () => {
    expect(scValToNative(fairSourceScVal(null))).toEqual(["None"]);
    expect(scValToNative(fairSourceScVal({ policy: T1, ruleId: 1 }))[0]).toBe("Policy");
  });
});

describe("explain", () => {
  it("formats token amounts", () => {
    expect(fmt(114_285n, { symbol: "tBTC", decimals: 7 })).toBe("0.0114285 tBTC");
    expect(fmt(5_000_000_000n, { symbol: "tUSDC", decimals: 7 })).toBe("500 tUSDC");
  });
  it("explains a below-floor refusal with the oracle numbers", () => {
    const err = new BestexRefusal({ code: 109, name: "E_BELOW_FLOOR", source: "policy", meaning: "min_out is below the oracle fair value minus the owner's floor" }, "", "enforce");
    const s = explainRefusal(err, {
      intent: { tokenIn: T1, tokenOut: T2, amountIn: 5_000_000_000n, minOut: 70_857n, deadline: 0n, nonce: 1n },
      fair: { fairOut: 114_285n, floorOut: 113_143n, rate: 0n, freshSources: 2, devBps: 3, readings: [] },
      tokens: { [T2]: { symbol: "tBTC", decimals: 7 } },
    });
    expect(s).toContain("E_BELOW_FLOOR");
    expect(s).toContain("38.00% below the 2-oracle fair value of 0.0114285 tBTC");
    expect(s).toContain("No funds moved");
  });
});
