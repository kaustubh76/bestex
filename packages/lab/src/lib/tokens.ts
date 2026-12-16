import type { TokenBook } from "@bestex/sdk";
import type { Deployment } from "./deployment.js";

export const tokenBook = (d: Deployment): TokenBook => ({
  [d.tokens.tUSDC.sac]: { symbol: "tUSDC", decimals: 7 },
  [d.tokens.tBTC.sac]: { symbol: "tBTC", decimals: 7 },
});
