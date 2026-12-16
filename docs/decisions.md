# Decisions log

Every place where the build departs from `Bestex-Build-Spec.md` (v3), with the reason. Newest first within each section.

## Day-0 spikes (16 Dec 2026) — **GO**

All run on Stellar testnet (protocol 30) with stellar-cli 30.0.1, soroban-sdk 28.0.0, OpenZeppelin `stellar-accounts` 0.8.0, `@stellar/stellar-sdk` 17.5.0. Scripts: `packages/lab/src/spikes/`.

| Spike | Result | Evidence |
|---|---|---|
| **D0-a** sign as an OZ smart account (External Ed25519 agent) through our own pipeline | **PASS**. Agent key on a `CallContract(target)` rule authorized `ping` via record-sim → sign → enforcing-sim → submit. Our digest encoder equals the account's on-chain `auth_digest` view. Agent-on-owner-rule and a stranger key are rejected (`Error(Auth, InvalidAction)`). Owner on the `Default` rule works. | tx [`846230b9…`](https://stellar.expert/explorer/testnet/tx/846230b9038dd648931e54712f94fdeb29bd3b2a1b82f0fead8f5a59d093300e), owner tx [`cec7ef3c…`](https://stellar.expert/explorer/testnet/tx/cec7ef3c00e6d7753ae9d80e2e511c2f6865816d0cc8a148393bc06d96c7781b) |
| **D0-b** a policy reads two oracles inside `__check_auth` | **PASS**. Policy `enforce` read Reflector `lastprice(Other("BTC"))` and RedStone `read_price_data_for_feed("BTC")` on a real transaction. Credentials were `ADDRESS_V2` (CAP-71-02). Fee 1,127,961 stroops (0.113 XLM). | tx [`6f25f956…`](https://stellar.expert/explorer/testnet/tx/6f25f956934408140f37d5b0baf09c5f90eee426a4cf0da23bed74c0968b2992) |
| **D0-c** pull via SEP-41 allowance + swap on a Soroswap pair | **PASS**. tBTC/tUSDC pool created on the **public** Soroswap testnet factory. Owner approved the spender from the smart account (Default rule, SAC context). Agent-authorized contract pulled 500 tUSDC via `transfer_from` and swapped; received amount **equals** our ceil-fee quote exactly (113,929 units). Soroswap v1.0 wasm (soroban-sdk 20) also runs inside the soroban-sdk 28 *test host* (`spikes/spike-swapper/tests`), so integration tests use real Soroswap code. | tx [`df741e03…`](https://stellar.expert/explorer/testnet/tx/df741e03967c55a47e7673b12710ba3bf362349fdf9e644ae8b5c70ecb45a38e) |
| **D0-d** venue 2 | **PASS**. Our own Soroswap instance (factory `CBRAZWUD…`, router `CATCTVWF…`) from the identical v1.0 wasm; same swap received exactly its quote (113,903). Venue 1 beats venue 2 by ~2.3 bps on 500 tUSDC purely from depth (100 vs 33 tBTC). | tx [`26efcac3…`](https://stellar.expert/explorer/testnet/tx/26efcac388e79132dbcd57152434af4dcd5a5369c74054808908c4d0a428fb0b) |
| **D0-e** oracle pair | **tBTC ↔ tUSDC** with Reflector + RedStone. Live: BTC 43,767.31 vs 43,733.34 (7.8 bps apart), USDC 0.99997 vs 0.99984 (1.3 bps), both ~200 s old. | `.bestex/spike-d0b.json` |

## Phase 3 — SDK, deploy, first fills on testnet (16 Dec 2026)

- `pnpm lab deploy` brings up a complete private stack in ~150 s: 6 contracts, tUSDC/tBTC (classic assets + SACs), venue 1 on the **public Soroswap testnet** and venue 2 as our own Soroswap v1.0 instance, both seeded at the live 3-oracle median (43,501.55), and the twin wallets from one account wasm.
- **First Bestex fill:** 500 tUSDC → 0.011458 tBTC on `soroswap`, −31 bps vs the oracle fair value (= the 30 bps pool fee + impact), +2 bps vs venue 2 — tx [`22721dc5…`](https://stellar.expert/explorer/testnet/tx/22721dc51c2d2af5c53914cf496a09f5ea08252fc46cfdb01fd3516d8961ef90). Reverse: 0.005 tBTC → 216.894 tUSDC, **+4 bps vs fair**, +3 bps vs venue 2 — tx [`cc778f62…`](https://stellar.expert/explorer/testnet/tx/cc778f625354734968bba4b3015864dffc83ce754d520b708501c868b84fe737).
- **Zero floor (A2) through the SDK:** refused with `E_BELOW_FLOOR` and a plain-English explanation; no funds moved.
- **Rogue agent key (G1) on testnet:** `transfer`, `approve` and borrowing the owner rule → `UnvalidatedContext`; re-pointing the executor's venues → `E_SCOPE`.
- **Error attribution is per contract.** Soroswap's pair errors (101–118) overlap the policy's (101–112), so the SDK takes the first contract error in the chronological diagnostics and maps it by the contract that raised it.
- The SDK signer's digest equals **smart-account-kit**'s `computeEntryAuthDigest(…, "preimage-v1")` for ADDRESS_V2, legacy ADDRESS and a two-context (router + transfer) entry, and equals the on-chain `auth_digest` view from D0-a (vitest).
- Release wasm is committed under `wasm/` with `SHA256SUMS`; `make verify-wasm` rebuilds and checks every hash (ours and the vendored Soroswap wasm).

## Phase 2 — Executor, baseline wallet, integration (16 Dec 2026)

- `bestex-executor` (13 tests, against real Soroswap v1.0 pools via the vendored wasm): best venue chosen in both directions; our on-chain quote equals Soroswap's own `router_get_amounts_out` at four sizes and reproduces the 113,929 units measured on testnet in D0-c; proposals outside the owner's venue set, not strictly better, or malformed are ignored; a better multi-hop route *inside* the set is used (+~2 %); slippage, replay, expiry, no-venue, not-configured, venue validation and allowance bounds.
- `baseline-pair-policy` (Wallet A): a transfer may only go to a pool registered in the Soroswap factory. `oz-spending-limit-policy`: OZ's example, unchanged.
- `integration-tests` (10 tests): both twin wallets are the same `bestex-account` wasm; **every authorization is a real Ed25519 signature verified by OZ's `__check_auth`** (`Env::set_auths`, no mocked auth), against real Soroswap pools and two mock oracles. Same poisoned instruction (A1): **Wallet A −38.0 % vs oracle fair; Wallet B rejected on-chain (`E_BELOW_FLOOR`)**. Also: A2 zero floor, A3 lookalike (A buys the fake, B `E_PAIR`), A4 direct transfer (A's baseline blocks, B has no matching rule), rogue agent key cannot `transfer`/`approve`/`configure` (`UnvalidatedContext` / `E_SCOPE`), owner can reconfigure, signed entries cannot be replayed.
- **Receipt fair value:** after `require_auth` returns, the executor reads the account's own policy `quote` view (same ledger, same oracle data; the policy is no longer on the call stack, so this is not re-entry).
- `FairSource` enum instead of `Option<FairRef>`: soroban-sdk 28's test utilities cannot convert an `Option<struct>` field inside a `contracttype`.
- Workspace: 45 tests green, clippy clean.

## Phase 1 — Bestex Policy (16 Dec 2026)

- `cargo test -p bestex-policy`: 18 tests, one per decision-table row with ±1-unit boundaries (floor, deadline window, per-source staleness, 100 bps spread), plus 2-of-3 quorum, an oracle that *errors* (counts as not fresh, never reverts the authorization), non-positive prices, both trade directions, 7/8/14/18-decimal mixes, install validation, uninstall → fail closed, and `check` view == `enforce`.
- **Live adapters** (`packages/lab/src/spikes/p1-live-policy.ts`): the policy, installed on testnet against the real Reflector, RedStone and Chainlink contracts, read BTC 43,554.97 / 43,281.40 / 43,294.67 and USDC 0.99984 / 0.99984 / 0.99983; all three fresh; median fair value for 500 tUSDC = 115,468 tBTC units, floor 114,314.
- **Testnet default `max_dev_bps` = 150 (spec: 100).** RedStone and Chainlink push on ~0.5 % deviation, so they can legitimately trail Reflector's 5-minute feed by that much; we observed a 64 bps live spread on 16 Dec. 100 bps would occasionally fail-close honest trades. Attacks sit at 38–100 %, so 150 bps does not weaken any benchmark row, and with three sources the median absorbs a single lagging feed.
- Agreement is measured on each source's **cross rate** (`p_in / p_out`), which is the quantity that prices the trade; an identical USD skew on both legs is harmless.

## Deviations from spec v3

1. **Oracle pair: tBTC↔tUSDC priced by Reflector (SEP-40) + RedStone (adapter), not Reflector + DIA.** DIA's documented testnet contract no longer exists on the ledger. RedStone has a live testnet adapter (BTC, USDC fresh). Chainlink's testnet proxy is an optional third source.
2. **`floor_bps` default 100, not 50.** Soroswap's 30 bps fee plus price impact plus the SDK's 25 bps slippage tolerance would push honest fills past a 50 bps floor. Attacks are 38–100 %, so 100 bps changes nothing for them.
3. **Owner is an External Ed25519 signer, not a Delegated (Zipper) G-address.** A Delegated signer needs a hand-built second root auth entry that simulation never returns; OZ's own agent-wallet guide uses an Ed25519 owner. Our credentials are still Zipper's address-bound `ADDRESS_V2`.
4. **Signed digest = `sha256(XDR(ScMap{account, context_rule_ids, signature_payload}))`** (OZ v0.8.0 `AuthDigestPreimage`). The spec's `sha256(payload ‖ XDR(ids))` is the v0.7 formula, which v0.8 accounts reject.
5. **The policy itself checks that the agent signer authenticated (`E_SIGNER`).** OZ skips the all-signers check once a rule has a policy.
6. **One account wasm for both twin wallets** (`bestex-account`: OZ account + a constructor that installs all rules). Wallet A and B differ only in their rules.
7. **Venue 1 = the public Soroswap testnet deployment; venue 2 = our own Soroswap v1.0 instance.** Phoenix has no testnet deployment and whitelists pool creation; Aqua needs an AQUA fee. Soroswap is never built from source (SDK 20 + Rust ≥ 1.82 breaks); the v1.0 release wasm is vendored with its SHA-256.
8. **Poison enters as data.** The scripted agent acts correctly on poisoned inputs (aggregator route/quote, urgency + sandwich, token list, invoice) rather than "obeying" an injected order.
9. **Receipt `improvement_bps` is measured against the second-best owner-set venue** (or against the best venue when an untrusted proposal wins). Executing at the best venue is 0 bps against itself.
10. **Raw (deterministic) attack mode only; no live LLM harness** (user decision). The MCP server ships for Claude Code / Desktop.
