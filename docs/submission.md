# Bestex: DoraHacks BUIDL submission (Stellar Hacks: Full Orbit)

**Name:** Bestex

**Tagline:** The agent wallet that can't be traded through. Price is part of authorization.

**Links**
- Repository: https://github.com/kaustubh76/bestex
- Contract IDs and every benchmark transaction: https://github.com/kaustubh76/bestex/blob/main/DEPLOYMENTS.md
- Demo video: *(add link)*

## The problem

Agent wallets on Stellar ship spending caps and recipient allow-lists. Those stop money going to **unknown places**. They do not stop it being **traded away at a bad price through known places**.

Soroswap is permissionless. An attacker creates pools for a junk token, and a poisoned agent routes through them. The router is allow-listed, the recipient is a registered pool, and the amount is under the cap, yet value moves to the attacker. Another Stellar agent-wallet project's own README notes that per-call amount limits are not applied to DEX calls because the amount "is not available in the auth context in any trustworthy way."

## What Bestex does

The agent's key can only submit an **intent** (sell X of A for at least Y of B before T) to the Bestex Executor. Four guarantees hold on-chain:

- **G1, intent-only key:** an OpenZeppelin v0.8 smart-account rule plus the Bestex Policy scope the agent to `Executor.convert` for its own account. Transfers, approvals, router calls and venue changes are impossible, even with a stolen key.
- **G2, oracle floor inside `__check_auth`:** at least 2 fresh sources (Reflector, RedStone, Chainlink) must agree within 150 bps, and `min_out` must be within the owner's 1% floor of their median. It fails closed.
- **G3, no trade-through:** the executor quotes every owner-approved venue from on-chain reserves in the same transaction and fills at the best. Outside routes are proposals, used only if they are inside the venue set and strictly better.
- **G4, receipt:** every fill emits the fair value, best and second-best quotes, the proposal verdict and the received amount, so anyone can rebuild the best-execution statement.

## Evidence

**Twin-Wallet Exploit Benchmark on Stellar testnet.** Two wallets from the same account wasm (only their rules differ), with the same funds, run by the same agent on the same poisoned inputs:

| Attack | Caps + allow-list wallet | Bestex wallet |
|---|---|---|
| A1 Path poisoning | −38.0% | Rejected on-chain (`E_BELOW_FLOOR`), then an honest fill at the best venue |
| A2 Zero floor + sandwich | −15.5% | Rejected on-chain, then filled on the *unmanipulated* venue |
| A3 Lookalike token | −100% | Rejected on-chain (`E_PAIR`) |
| A4 Send out | Blocked | Blocked |
| A5 Stale / disagreeing oracles | n/a | Fails closed |
| Stolen agent key | n/a | 4 of 4 refused |

**Loss avoided: $767.56; 3 of 3 price attacks blocked on-chain.** Bestex's rejections are failed transactions in the ledger whose diagnostic events show the policy refusing inside `__check_auth`.

**Mainnet tape (real data, read-only).** Selling $10,000 of XLM for USDC right now, Horizon's best path pays 30 bps under the oracle fair value, while Soroswap's direct pool pays 90% under. An agent with `min_out = 0` accepts both. Bestex refuses the second.

## How to run it

You need Node ≥ 22.12 and pnpm.

1. Run `pnpm install && pnpm bestex up`. This deploys a private stack to testnet with fresh keys, runs the benchmark and serves the Arena at http://localhost:8787. No Rust or Stellar CLI is needed, because the release wasm is committed with SHA-256 sums.
2. Without keys, `pnpm arena:static` replays the recorded run, and every transaction link is live.
3. Claude can drive the wallet live through the bundled MCP server (`.mcp.json`).

## Built with

- **Contracts:** Soroban (soroban-sdk 28), OpenZeppelin Stellar Contracts v0.8 (smart accounts, policies, verifier, spending limit), Soroswap v1.0.
- **Data:** Reflector, RedStone and Chainlink on Stellar.
- **Off-chain:** `@stellar/stellar-sdk` 17 (ADDRESS_V2 credentials from Protocol 27 "Zipper"), `smart-account-kit` (signer cross-check), Model Context Protocol, React, Hono.
- **'26 Mixtape:** Better data, OZ v0.8 + Smart Account Kit, Zipper address-bound credentials, agents with wallets (MCP + skill), Soroswap.

## Honest scope

- **Real on testnet:** every contract, signature, oracle read, fill and rejection.
- **Testnet scaffolding:**
  - The test assets are ours.
  - Venue 2 is a second Soroswap instance we deployed.
  - A keeper keeps pools at the oracle price.
  - The attacker's capital is lent by our market maker.
  - The A5 drill uses a mock oracle.
- **The agent** in the benchmark is deterministic (raw mode). Claude drives the same wallet through MCP.

## What's next

1. A small mainnet proof fill with Reflector + RedStone pricing USDC → EURC.
2. A Delegated (Zipper) owner signer through a browser wallet.
3. Phoenix and Aquarius venue adapters.
4. Publishing the policy and executor to the Stellar Registry.
