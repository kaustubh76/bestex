# Mainnet tape (2026-12-16T15:53:23.428Z)

On Stellar mainnet right now, the worst quote in this tape is Soroswap router (direct pool) for XLM → USDC at $10,000: -90.02% vs the oracle fair value. An agent with min_out = 0 accepts all 15 quotes; a Bestex account with a 1% floor refuses 4 of them and fills only where a venue is within 1% of fair.

| Pair | Size | Oracle fair out | Venue | Quoted out | vs fair | min_out = 0 agent | Bestex (1% floor) |
|---|---|---|---|---|---|---|---|
| XLM → USDC | $100 | 99.931195 | Horizon best path (SDEX + AMMs) | 99.701374 | -23 bps | accepts | accepts |
| XLM → USDC | $100 | 99.931195 | Soroswap router (direct pool) | 91.509602 | -843 bps | accepts | **refuses** |
| XLM → USDC | $1,000 | 999.311951 | Horizon best path (SDEX + AMMs) | 996.925575 | -24 bps | accepts | accepts |
| XLM → USDC | $1,000 | 999.311951 | Soroswap router (direct pool) | 524.888859 | -4747 bps | accepts | **refuses** |
| XLM → USDC | $10,000 | 9993.119513 | Horizon best path (SDEX + AMMs) | 9962.672687 | -30 bps | accepts | accepts |
| XLM → USDC | $10,000 | 9993.119513 | Soroswap router (direct pool) | 997.108137 | -9002 bps | accepts | **refuses** |
| USDC → EURC | $100 | 93.471445 | Horizon best path (SDEX + AMMs) | 93.67789 | 22 bps | accepts | accepts |
| USDC → EURC | $100 | 93.471445 | Soroswap router (direct pool) | 93.202417 | -29 bps | accepts | accepts |
| USDC → EURC | $1,000 | 934.714449 | Horizon best path (SDEX + AMMs) | 936.693825 | 21 bps | accepts | accepts |
| USDC → EURC | $1,000 | 934.714449 | Soroswap router (direct pool) | 928.945969 | -62 bps | accepts | accepts |
| USDC → EURC | $10,000 | 9347.144494 | Horizon best path (SDEX + AMMs) | 9351.491252 | 5 bps | accepts | accepts |
| USDC → EURC | $10,000 | 9347.144494 | Soroswap router (direct pool) | 8992.4645 | -379 bps | accepts | **refuses** |
| USDC → PYUSD | $100 | 99.965775 | Horizon best path (SDEX + AMMs) | 100.000917 | 4 bps | accepts | accepts |
| USDC → PYUSD | $100 | 99.965775 | Soroswap router (direct pool) | no route | — | — | — |
| USDC → PYUSD | $1,000 | 999.65775 | Horizon best path (SDEX + AMMs) | 1000.00916 | 4 bps | accepts | accepts |
| USDC → PYUSD | $1,000 | 999.65775 | Soroswap router (direct pool) | no route | — | — | — |
| USDC → PYUSD | $10,000 | 9996.577498 | Horizon best path (SDEX + AMMs) | 9997.53242 | 1 bps | accepts | accepts |
| USDC → PYUSD | $10,000 | 9996.577498 | Soroswap router (direct pool) | no route | — | — | — |

Fair value sources: Reflector (CEX/DEX, USD), RedStone (SEP-40, USD), Reflector Stellar-DEX (USDC-quoted) — median of fresh sources pricing both assets; Horizon /paths/strict-send; Soroswap router router_get_amounts_out (simulated).

Oracle medians: XLM/USDC 0.112996 (spread 7 bps, 3 sources) · USDC/EURC 0.935100 (spread 10 bps, 3 sources) · USDC/PYUSD 1.000071 (spread 2 bps, 2 sources)

Regenerate with `pnpm tape` (read-only: simulations and Horizon queries, no transactions).
