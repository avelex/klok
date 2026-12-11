# klok frontend

A web app for klok on Cardano preprod: place an order (or a series of orders) and see what it pays out, watch its limit move on the live order card, see every open order with its live limit, cancel your own orders, follow the settlements solvers make, and mint test stablecoin.

Next to a live limit and to every settled order the app shows the Binance ADA/USDT price, the reference the solver trades against, so you can see what an order gave up against the market. Where Binance cannot be reached the app leaves that out.

There is no button to fill someone else's order. Orders are filled by solvers (`just solver`), at one clearing price per settlement.

## Prerequisites

- Node.js 22 or later and [`just`](https://just.systems)
- A [Demeter](https://demeter.run) API key for Cardano **preprod** (Demeter's Blockfrost-compatible API)
- A CIP-30 browser wallet set to preprod with some test ADA from the [testnet faucet](https://docs.cardano.org/cardano-testnets/tools/faucet), or a throwaway mnemonic for the demo wallet

The app reads the deployed protocol from `../deployments/preprod.json`, which is committed.

## Set up and run

From the project root:

```bash
cp frontend/.env.example frontend/.env
# edit frontend/.env: set VITE_DEMETER_API_KEY (and optionally VITE_DEMO_MNEMONIC)
just frontend
```

`just frontend` installs dependencies, builds the off-chain package the app imports if needed, and serves the app at http://localhost:5173.

Variables in `frontend/.env`:

| Variable | Required | Meaning |
|---|---|---|
| `VITE_DEMETER_API_KEY` | yes, for preprod | Your Demeter key for Cardano preprod |
| `VITE_DEMO_MNEMONIC` | no | A throwaway wallet that signs every action when no browser wallet is connected. It ends up in the browser bundle: never use a real seed. |

Without a key the app shows which variable is missing instead of a blank page.

## Against a local devnet

When `../.env` holds `INDEXER_URL` (written by `just -f devnet/Justfile dev`), the app talks to that devnet and reads `../deployments/devnet.json` (create it with `just -f off-chain/Justfile deploy`). No Demeter key is needed then.

## Commands

```bash
just -f frontend/Justfile dev     # same as `just frontend`
just -f frontend/Justfile build   # type-check and build into frontend/dist
just -f frontend/Justfile clean
```
