# Bestex — the agent wallet that can't be traded through

An AI agent states an intent ("sell 500 tUSDC for tBTC"). The agent's own smart account refuses any execution worse than what two independent oracles say the market is, and the executor trades only at the best venue the owner allows — all checked on-chain, inside the account's authorization.

**Status:** under active development for Stellar Hacks: Full Orbit. Day-0 feasibility spikes passed on testnet — see [`docs/decisions.md`](docs/decisions.md). Full run instructions, contract IDs and the twin-wallet benchmark land here as each phase ships.

- Product spec: [`docs/Bestex-Build-Spec.md`](docs/Bestex-Build-Spec.md)
- Storyboard: [`docs/Bestex-Wow-Storyboard.excalidraw`](docs/Bestex-Wow-Storyboard.excalidraw) (open at excalidraw.com)

Built on OpenZeppelin Stellar Contracts v0.8 (smart accounts), Soroswap, Reflector and RedStone. MIT licensed.
