/**
 * Error decoding for Bestex flows.
 *
 * A refusal inside `__check_auth` surfaces as `Error(Auth, InvalidAction)`;
 * the real reason is the first contract error in the (chronological)
 * diagnostic events. Codes are only meaningful per contract — Soroswap's pair
 * uses 101–118, which overlap the Bestex policy's 101–112 — so we attribute
 * each error to the contract that raised it.
 */
export type Role = "policy" | "executor" | "baseline" | "account" | "spending-limit" | "token" | "amm";

export interface ErrorInfo {
  code: number;
  name: string;
  source: Role;
  meaning: string;
  contract?: string | null;
}

type Catalog = Record<number, [name: string, meaning: string]>;

const CATALOGS: Record<Role, Catalog> = {
  policy: {
    101: ["E_SCOPE", "the agent key may only call Executor.convert for this account"],
    102: ["E_SIGNER", "no authorised agent signature was presented"],
    103: ["E_ACCOUNT", "the intent names a different account"],
    104: ["E_PAIR", "the owner has not allowed this token pair (tokens are matched by contract address, not by symbol)"],
    105: ["E_SIZE", "the amount is zero or above the owner's per-trade cap"],
    106: ["E_DEADLINE", "the deadline is in the past or further ahead than the owner allows"],
    107: ["E_ORACLE_STALE", "too few oracle sources are fresh, so the account fails closed"],
    108: ["E_ORACLE_DISAGREE", "the oracle sources disagree by more than the owner allows, so the account fails closed"],
    109: ["E_BELOW_FLOOR", "min_out is below the oracle fair value minus the owner's floor"],
    110: ["E_NOT_INSTALLED", "the policy is not installed for this account and rule"],
    111: ["E_INVALID_PARAMS", "invalid policy parameters"],
    112: ["E_MATH", "arithmetic overflow while pricing the intent"],
  },
  executor: {
    201: ["E_EXPIRED", "the intent's deadline passed"],
    202: ["E_REPLAY", "this intent nonce was already used"],
    203: ["E_NO_VENUE", "no owner-approved venue trades this pair"],
    204: ["E_SLIPPAGE", "the venue paid less than min_out"],
    205: ["E_INVALID_VENUE", "a configured pool is not a valid V2 pair or is duplicated"],
    206: ["E_INVALID_INTENT", "malformed intent (zero amount or same token in and out)"],
    207: ["E_TOO_MANY_VENUES", "too many venues configured"],
    208: ["E_NOT_CONFIGURED", "the owner has not configured venues for this account"],
    209: ["E_MATH", "arithmetic error while executing"],
  },
  baseline: {
    301: ["NOT_TRANSFER", "the token rule only allows transfer()"],
    302: ["NOT_FACTORY_PAIR", "the recipient is not a pool registered in the Soroswap factory"],
    303: ["NO_SIGNER", "no authorised signer"],
    304: ["NOT_INSTALLED", "baseline policy not installed"],
    305: ["WRONG_FROM", "transfer is not from this account"],
  },
  account: {
    3000: ["ContextRuleNotFound", "the selected context rule does not exist"],
    3002: ["UnvalidatedContext", "no rule the signer holds matches this call (e.g. the agent key tried to touch a token directly)"],
    3003: ["ExternalVerificationFailed", "signature verification failed"],
    3014: ["ContextRuleIdsLengthMismatch", "one rule id is needed per authorised call"],
    3016: ["UnauthorizedSigner", "the signer is not part of the selected rule"],
  },
  "spending-limit": {
    3220: ["SmartAccountNotInstalled", "spending limit not installed"],
    3221: ["SpendingLimitExceeded", "the rolling spending limit would be exceeded"],
    3223: ["NotAllowed", "the spending-limit rule only allows transfer()"],
    3224: ["HistoryCapacityExceeded", "the spending-limit history is full"],
  },
  token: {
    9: ["AllowanceError", "the owner's allowance for the executor is missing or too small"],
    10: ["BalanceError", "insufficient balance"],
    13: ["TrustlineMissingError", "the recipient has no trustline for this asset"],
  },
  amm: {
    108: ["SwapInsufficientOutputAmount", "the swap would return nothing"],
    110: ["SwapInsufficientLiquidity", "the pool does not have enough liquidity"],
    114: ["SwapKConstantNotMet", "the pool rejected the swap (constant-product check)"],
  },
};

export const ERROR_CATALOGS = CATALOGS;

/** Back-compat flat view (non-overlapping Bestex + OZ codes). */
export const ERRORS: ReadonlyMap<number, ErrorInfo> = new Map(
  (["policy", "executor", "baseline", "account", "spending-limit"] as Role[]).flatMap((role) =>
    Object.entries(CATALOGS[role]).map(([c, [name, meaning]]) => [Number(c), { code: Number(c), name, meaning, source: role }] as const),
  ),
);

export interface RaisedError {
  contract: string | null;
  code: number;
}

/** Contract errors in the order they were raised (first = root cause). */
export function raisedErrors(diagnostics: string[]): RaisedError[] {
  const out: RaisedError[] = [];
  for (const line of diagnostics) {
    try {
      const ev = JSON.parse(line) as { c: string | null; t: unknown[] };
      const t1 = ev.t?.[1] as { type?: string; code?: number } | undefined;
      if (ev.t?.[0] === "error" && t1?.type === "contract" && typeof t1.code === "number") {
        out.push({ contract: ev.c, code: t1.code });
      }
    } catch {
      /* not JSON */
    }
  }
  return out;
}

export function contractErrorCodes(text: string): number[] {
  const a = [...text.matchAll(/Error\(Contract, #(\d+)\)/g)].map((m) => Number(m[1]));
  const b = [...text.matchAll(/"type":"contract","code":(\d+)/g)].map((m) => Number(m[1]));
  return [...a, ...b];
}

function lookup(role: Role, code: number, contract: string | null): ErrorInfo | null {
  const hit = CATALOGS[role][code];
  return hit ? { code, name: hit[0], meaning: hit[1], source: role, contract } : null;
}

/**
 * Root-cause error of a failed simulation. `roles` maps known contract ids to
 * their role (policy, executor, wallets → account, SACs → token, pools → amm).
 */
export function classifyFailure(raw: string, diagnostics: string[], roles: Record<string, Role> = {}): ErrorInfo | null {
  for (const { contract, code } of raisedErrors(diagnostics)) {
    const role = contract ? roles[contract] : undefined;
    if (role) {
      const hit = lookup(role, code, contract);
      if (hit) return hit;
      continue;
    }
    // Unknown emitter: only trust unambiguous ranges (Bestex 2xx/3xx, OZ 30xx/32xx).
    if (code >= 200 && code < 400) return lookup(code < 300 ? "executor" : "baseline", code, contract);
    if (code >= 3000 && code < 3100) return lookup("account", code, contract);
    if (code >= 3200 && code < 3300) return lookup("spending-limit", code, contract);
  }
  // No diagnostics: fall back to the host's text (unambiguous ranges only).
  for (const code of contractErrorCodes(raw)) {
    const fallback = code >= 3000 ? lookup(code >= 3200 ? "spending-limit" : "account", code, null) : code >= 200 && code < 300 ? lookup("executor", code, null) : null;
    if (fallback) return fallback;
  }
  return null;
}

/** Code-only classification (kept for logs where diagnostics aren't available). */
export function classify(text: string): ErrorInfo | null {
  return classifyFailure(text, text.split("\n"));
}

export class BestexRefusal extends Error {
  constructor(
    readonly info: ErrorInfo | null,
    readonly raw: string,
    readonly phase: string,
  ) {
    super(info ? `${info.name}: ${info.meaning}` : `refused (${raw.split("\n")[0]})`);
  }
}
