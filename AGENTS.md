# AGENTS.md — working on Bestex

Guidance for coding agents (and humans) changing this repository.

## What must stay true

These are the product. Do not weaken them without a test that shows the new behaviour and an entry in `docs/decisions.md`.

1. **G1:** the agent key's only rule is `CallContract(executor)`, and `bestex-policy` row 0 (`E_SCOPE`) restricts it to `convert`. Every other executor function (`configure`) must stay owner-only.
2. **G2:** `bestex-policy::enforce` writes nothing, reads every oracle through `try_` clients (a broken source is "not fresh", never a revert), and rounds in the account's favour (floor up, spread up). It must check that a rule signer authenticated (`E_SIGNER`), because OZ skips the all-signers check once a rule has a policy.
3. **G3:** the executor's quote must equal what the pool pays (Soroswap v1.0 `fee = ceil(3·in/1000)`). A proposal is used only if every pool is in the owner's venue set **and** it strictly beats the best direct venue.
4. **G4:** every fill emits `Converted { account, receipt }`; the SDK statement and the Arena read it.
5. Wallet A and Wallet B in the benchmark are the **same** `bestex-account` wasm; only the rules differ.

## Layout

- `contracts/`: Soroban contracts (soroban-sdk 28.0.0, OZ `stellar-accounts` =0.8.0, target `wasm32v1-none`, Rust pinned in `rust-toolchain.toml`).
- `packages/sdk`: the signer (OZ v0.8 `AuthDigestPreimage` digest over ADDRESS_V2 payloads), the invoke pipeline, `BestexClient`, error attribution, receipts and statement.
- `packages/lab`: deploy, attacker kit, keeper, benchmark and CLI (`pnpm bestex …`).
- `packages/mcp`: MCP server. `packages/arena`: UI + Hono server. `packages/tape`: mainnet read-only tape.
- `wasm/`: committed release wasm + `SHA256SUMS`. Rebuild with `make wasm`; check with `make verify-wasm`.
- `.bestex/`: local keys and deployment (gitignored, never commit). `runs/`: the canonical benchmark run and tape (committed).

## Commands

```bash
cargo test --workspace                 # 45 tests (decision table, executor vs real Soroswap, twin wallets with real Ed25519 auth)
cargo clippy --workspace --all-targets # must stay clean
cargo fmt --all --check
pnpm -r typecheck && pnpm --filter @bestex/sdk test
make wasm                              # after any contract change; commit wasm/ and SHA256SUMS
pnpm bestex deploy && pnpm bestex bench   # testnet end to end (creates .bestex/ on first run)
pnpm bestex docs                       # regenerate DEPLOYMENTS.md + README table from the last run
pnpm --filter @bestex/mcp e2e          # MCP over stdio against testnet
```

## Gotchas learned the hard way

- `@stellar/stellar-sdk` 17 uses immutable XDR: plain properties (`entry.credentials.type`, `inv.function.contractFn`), enum values are not functions (`xdr.ContractDataDurability.persistent`), and contract ids arrive as `ContractId { value }`.
- Recording simulation skips `__check_auth`. A refusal is only visible in the enforcing simulation, and its root cause is the **first** contract error in the diagnostics. Attribute codes by the contract that raised them: Soroswap's pair errors (101–118) overlap the policy's (101–112).
- Calling into a G-account address traps the host even through `try_`; check `Address::executable()` first.
- soroban-sdk 28 test utilities cannot convert an `Option<struct>` field inside a `contracttype` (hence `FairSource`).
- Public RPC `getEvents` scans a bounded window per call; walk the retention window explicitly.
- Testnet pools drift from the oracle as prices move; run `pnpm bestex keeper` (or `realign`) before demos.
