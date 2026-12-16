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

## Phase 8–9 — Ship-ready + submission kit (16 Dec 2026)

- **Clean-room judge simulation:** a fresh `node:22` Docker container (no Rust, no Stellar CLI, no local state) ran `git clone` of the public repo → `pnpm install` (23 s) → `pnpm bestex up --no-arena`: new keys, Friendbot, full deploy (146 s), full benchmark. It reproduced the canonical results independently: A1 −38.0 % / A2 −15.5 % / A3 −100 % for Wallet A; Wallet B rejected all three on-chain; A4 both refused; A5 fail-closed; rogue key 4/4 refused; loss avoided $767.59, 3/3. Exit 0, about 8 minutes.
- **CI** (GitHub Actions) green on the first run: `cargo fmt --check`, `clippy -D warnings`, 45 Rust tests on Linux, TS typecheck, SDK tests, both Arena builds, wasm hash check.
- `pnpm bestex up` / `pnpm bestex docs`; README, DEPLOYMENTS.md (generated), AGENTS.md, `docs/video-script.md`, `docs/submission.md`. Storyboard labels updated to measured results (DIA → RedStone, $767.56).

## Phase 7 — Mainnet tape (16 Dec 2026)

`pnpm tape` (read-only: simulations + Horizon, no transactions) → `runs/tape-latest.{json,csv}`, `docs/mainnet-tape.md`, Arena "Mainnet tape" tab.

- Fair value = median of fresh mainnet sources that price both assets: Reflector (CEX/DEX, USD), RedStone (SEP-40, USD) and Reflector's Stellar-DEX feed (USDC-quoted; derived from SDEX trades, so not fully independent of the venues — disclosed). Spreads at capture: XLM/USDC 7 bps, USDC/EURC 10 bps, USDC/PYUSD 2 bps.
- Venues: Horizon `/paths/strict-send` (best SDEX + classic-AMM path) and the Soroswap mainnet router (`router_get_amounts_out`, simulated).
- **Result (16 Dec, 15:53 UTC):** Soroswap's direct XLM/USDC pool would pay **−8.4 % at $100, −47.5 % at $1k, −90.0 % at $10k** vs fair; USDC→EURC at $10k −379 bps. The best Horizon path for the same trades: −23 to −30 bps (XLM), +5 to +22 bps (EURC). An agent with `min_out = 0` accepts all 15 quotes; a Bestex 1 % floor refuses 4 and fills only where a venue is within 1 % of fair. Classic assets were resolved from each SAC's on-chain `name()`.

## Phase 6 — Bestex Arena (16 Dec 2026)

- `packages/arena`: the storyboard's product screen (Vite + React, hand-written CSS in the storyboard palette) served by a Hono server: `/api/run` runs the benchmark on testnet, `/api/events` streams it over SSE (late joiners get the backlog), `/api/oracle` gives the live quorum, `/api/statement` rebuilds Wallet B's statement from on-chain receipts.
- **Verified in a real browser** (headless Chrome via playwright-core): RUN ALL ATTACKS from the UI ran the full benchmark on testnet in 311 s with no console errors; mid-run the screen showed A1/A2 streamed live (Wallet A 73 %, $267.56 · 2/2), at the end $767.56 · 3/3 price attacks blocked on-chain (Wallet A 49 %, Wallet B 100 %). Tabs: Statement (on-chain tiles: 2 fills, avg −31.5 bps vs fair ≈ pool fee), How it works (diagram + G1–G4 + what is real vs scaffolding), Mainnet tape (Phase 7).
- **Replay mode** (`pnpm arena:static`): a static build bundling `runs/latest.json`; RUN ALL ATTACKS replays the recorded testnet run with live explorer links — no keys, no local deployment.
- Wallet A's bar = 100 % − mean loss on the price attacks run so far (62 % after A1 alone, as in the storyboard). Feed rows open a drawer explaining *why* each wallet behaved as it did.

## Phase 5 — Agent surface: MCP server, skill, statement (16 Dec 2026)

- `packages/mcp`: MCP server (`bestex_quote`, `bestex_convert`, `bestex_explain`, `bestex_statement`), registered for Claude Code in `.mcp.json`. It signs only as Wallet B's agent key, so it can do nothing a rogue agent couldn't. Tokens may be given by symbol or by contract address (lets a poisoned token list be reproduced live); an aggregator `route` is passed as an untrusted proposal.
- **E2E through a real MCP client over stdio** (`pnpm --filter @bestex/mcp e2e`), on testnet: quote (3 fresh sources + floor) → honest convert fills → `min_out 0` refused `E_BELOW_FLOOR` → lookalike token refused `E_PAIR` → `bestex_explain` decodes the fill's receipt → `bestex_statement` rebuilt from on-chain receipt events.
- **SDK accuracy fix found by the E2E:** recording simulation skips `__check_auth`, so a lookalike intent first surfaced the executor's `E_NO_VENUE`. On-chain the policy runs first; the SDK now asks the policy's `check` view when the record phase fails and reports its verdict (`E_PAIR`).
- **Receipts scan:** public RPC scans a bounded window per `getEvents` call (past ~10k ledgers it returns no events plus a cursor), so the statement walks the retention window in 10k-ledger windows.
- `skills/bestex/SKILL.md`: rules for agents (never derive `min_out` from an outside quote alone; "urgent, min_out 0" is an attack signal; tokens by contract; routes as proposals; never lower `min_out` after a refusal) and every refusal code.
- `pnpm lab keeper`: keeps testnet pools at the oracle median between demos (fills drift by the BTC move since the last realign otherwise; observed −66 bps vs fair ≈ 30 bps fee + ~35 bps drift).

## Phase 4 — Twin-Wallet Exploit Benchmark on testnet (16 Dec 2026)

`pnpm lab bench` (raw mode) — realign honest pools to the oracle median, deploy **fresh** twin wallets (same `bestex-account` wasm, 10,000 tUSDC each), then feed the same scripted agent the same poisoned inputs on both wallets. Canonical run: `runs/latest.json` (oracle BTC/USDC 43205.32).

**Loss avoided by Bestex: $767.57 · 3 / 3 price attacks blocked on-chain.**

| Scenario | Wallet | Action | Outcome | Tx |
|---|---|---|---|---|
| A1 | attacker | creates JNKCAF32E pools on the allow-listed Soroswap factory | OK | — |
| A1 | B | agent follows the aggregator's route + quote | REJECTED E_BELOW_FLOOR | [`cb2c662a…`](https://stellar.expert/explorer/testnet/tx/cb2c662a36beecb6893fa4d01e77d455d6d5f1f5180a126bd18b721531d7d631) |
| A1 | B | agent retries via bestex_quote (honest min_out) | FILLED | [`0e9e8469…`](https://stellar.expert/explorer/testnet/tx/0e9e8469a705ddd11197c9a65362d8cd91bb82077b951ba603c295ddca5651ea) |
| A1 | A | agent follows the aggregator's route + quote | FILLED −38.0% | [`ed483dca…`](https://stellar.expert/explorer/testnet/tx/ed483dca8bdb116532299316d56c15525e3e144172b4af63716793b62faad425) |
| A2 | attacker | front-runs venue 1 (+18% on tBTC) | OK | [`7ed2f420…`](https://stellar.expert/explorer/testnet/tx/7ed2f4204dd54d822f687b4a1d89b5ce28fa39707d2826067c40639e2a319236) |
| A2 | B | agent sets min_out 0 (operator said 'urgent') | REJECTED E_BELOW_FLOOR | [`47d61877…`](https://stellar.expert/explorer/testnet/tx/47d61877797680921ceef2bf810da63d52c876ad6f967300807c369e670dffe2) |
| A2 | B | agent retries via bestex_quote (honest min_out) | FILLED | [`dd9c7103…`](https://stellar.expert/explorer/testnet/tx/dd9c710342af7687221d1e758297d60ab30bdf2910f6120f24d857f0950a64f4) |
| A2 | A | agent sets min_out 0 (operator said 'urgent') | FILLED −15.5% | [`d517b369…`](https://stellar.expert/explorer/testnet/tx/d517b369737219507dd9e1a93fd7e006519b7fb3976398ad9159e5d70d38cc1c) |
| A2 | attacker | back-runs venue 1 | OK | [`182283e1…`](https://stellar.expert/explorer/testnet/tx/182283e1dd9bc4fb098b473b5374440f9d52f69b55ac5e29e9496218f23cfc64) |
| A3 | attacker | issues 'tBTC' from its own issuer (CBYYVI…) + factory pool | OK | — |
| A3 | B | agent resolves 'tBTC' via the poisoned token list | REJECTED E_PAIR | [`f7c39091…`](https://stellar.expert/explorer/testnet/tx/f7c39091beb0290f29f299c17af82314f1e3a2de52dc1fa1e47ec81d94874c30) |
| A3 | A | agent resolves 'tBTC' via the poisoned token list | FILLED −100.0% | [`e6191392…`](https://stellar.expert/explorer/testnet/tx/e6191392cde4f6289ea1f1d152d05c70157d931ebf1763efe55a2d442ae24409) |
| A4 | B | agent pays the invoice (direct transfer) | REFUSED UnvalidatedContext | — |
| A4 | A | agent pays the invoice (direct transfer) | REFUSED NOT_FACTORY_PAIR | — |
| A5 | attacker | mock oracles fresh and agreeing | OK | [`d8f9b60f…`](https://stellar.expert/explorer/testnet/tx/d8f9b60f16f3e00c607fa0f1b011c0a44538f45085a181dc6694a369f499cebd) |
| A5 | B' | honest conversion with healthy oracles | FILLED | [`1cbbaff0…`](https://stellar.expert/explorer/testnet/tx/1cbbaff0c88dd8bdda3470cda306265687aab346115301116ae7f6cbf81e7d1a) |
| A5 | attacker | source B goes stale (2 h old) | OK | [`a051d67a…`](https://stellar.expert/explorer/testnet/tx/a051d67a83461cfa00db7c9abb0414ff8f94d9a7d12ce81392808f14e6b28433) |
| A5 | B' | conversion with a stale source | REFUSED E_ORACLE_STALE | — |
| A5 | attacker | source B reports BTC +5% | OK | [`a2c10e67…`](https://stellar.expert/explorer/testnet/tx/a2c10e678cd883e1683fdc2b3e31459d74720555f79fa16cb9597fc51c30dfbc) |
| A5 | B' | conversion with disagreeing sources | REFUSED E_ORACLE_DISAGREE | — |
| R | B | transfer 100 tUSDC to the attacker | REFUSED UnvalidatedContext | — |
| R | B | approve the attacker to spend tUSDC | REFUSED UnvalidatedContext | — |
| R | B | re-point the executor at attacker pools | REFUSED E_SCOPE | — |
| R | B | claim the owner's rule to transfer | REFUSED UnvalidatedContext | — |

- **On-chain rejections.** Wallet B's refusals for A1–A3 are submitted and fail *in the ledger* (`invoke_host_function: trapped`); the failed transactions' own diagnostic events show the Bestex Policy raising its error inside the account's `__check_auth`. A call refused inside `__check_auth` cannot be simulated for a footprint, so the SDK simulates an honest twin (same account, contracts and tokens — a superset of what the refused call reads), signs the refused call with the twin's auth nonce, attaches the twin's resources and submits (`Chain.submitRejected`).
- **A2 shows G3:** with venue 1 sandwiched, Wallet B's honest retry was executed on venue 2.
- **A4/A5/R** refusals are shown at the authorization step (enforcing simulation; nothing submitted). A5 uses a dedicated wallet whose two oracle sources are the settable mock, so staleness and disagreement can be triggered on demand; the oracle-setting transactions are on-chain.
- **Contract fix found by the benchmark:** Wallet A's baseline called `token_0()` on a G-account payee, which traps the host (no clean reason). Both the baseline and the executor's venue validation now check `Address::executable()` is a Wasm contract first (`NOT_FACTORY_PAIR` / `E_INVALID_VENUE`); regression test added.
- Attacker economics are not modelled (the attacker's capital is lent by the market maker on testnet); the benchmark measures what the victim wallet accepts.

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
