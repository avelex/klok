# klok

Klok is an on-chain auction for large swaps on Cardano. An order's limit price decays over time, solvers compete to fill it first, and the validator enforces the limit and a single clearing price for every order in a batch.

Built for the Cardano DevX Hackathon 2026 and still in progress: the code in this repository is currently the [cardano-init](https://github.com/input-output-hk/cardano-init) scaffold with its gift-card example.

## Architecture

```
klok/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken
├── off-chain/                  # MeshJS (TypeScript)
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (drop or build plutus.json here)
├── spec/                       # Protocol specification (plain Markdown)
└── README.md
```

## Quick Start

```bash
just build    # Build all components (on-chain first, so the blueprint exists)
just test     # Build the blueprint, then run every component's tests in order
just clean    # Remove build artifacts
```

## Development

`build`, `test`, and `clean` run from the top level. Some components also expose a long-running `dev` — a watch mode, a local devnet, or a REPL. Not every component has one (it's optional), so check with `just -f <dir>/Justfile --list` and run it directly, e.g. `just -f <dir>/Justfile dev`.

When a component provisions a local devnet, its `dev` writes the connection details into `.env` and the off-chain component connects to it automatically; with no local devnet it falls back to Demeter's Blockfrost-compatible API (needs `DEMETER_API_KEY`). You never wire this by hand — it follows the presence of `INDEXER_URL` in `.env`.

## On-chain: Aiken

The `on-chain/` directory contains the klok validator and the test stablecoin policy, written in Aiken.

```bash
just build-on-chain
just test-on-chain
```

## Off-chain: MeshJS

The `off-chain/` directory contains the klok math, the transaction builders, the command line and the reference solver, written in TypeScript. `just -f off-chain/Justfile --list` shows every command.

```bash
just build-off-chain
just test-off-chain
```

## contracts-library (beta)

klok reads its protocol parameters (pause flag, fee rate, treasury) from a typed **Settings** instance of IOG's [contracts-library](https://github.com/input-output-hk/contracts-library). The Settings validator ships precompiled in `@contracts-library/meshjs`, so it isn't in `blueprint/plutus.json`. Drive it from the off-chain component:

```bash
just -f off-chain/Justfile deploy           # launch Settings, register settlement, publish the reference script
just -f off-chain/Justfile pause            # settlement now fails; cancel still works
just -f off-chain/Justfile unpause
just -f off-chain/Justfile set-fee 5        # protocol fee in basis points (cap 100)
```

The library is pre-release and not audited: its behavior and script hashes may change between v0.x versions.

## Devnet: Yaci DevKit

The `devnet/` directory runs a local throwaway chain via Yaci DevKit. `just test-integration` spins it up, runs an integration smoke test, and tears it down; `just -f devnet/Justfile dev` starts a persistent devnet that off-chain components connect to automatically (via `.env`).

```bash
just test-integration
```

## Network

The active network is controlled by a single variable — `CARDANO_NETWORK` in [`.env`](.env) — which every component reads at runtime. klok targets **preprod**:

```bash
CARDANO_NETWORK=preprod
```
To target a different network, edit that one line to `preview`, `preprod`, or `mainnet` and re-run your component's `just` task. Public networks also require a [Demeter](https://demeter.run) API key for that network (`DEMETER_API_KEY`) — set it alongside `CARDANO_NETWORK` in `.env`.
