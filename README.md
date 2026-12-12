# klok

klok is a batch auction for large swaps on Cardano. An order is a UTxO whose limit price falls linearly from a start price to a floor. Any solver may settle a batch of orders from both sides of one pair in a single transaction, at one clearing price that every order in the batch must accept. Solvers race: whoever accepts the smallest margin fills first, so the owner is paid above the floor without having to guess the market.

Built for the Cardano DevX Hackathon 2026 on the [cardano-init](https://github.com/input-output-hk/cardano-init) scaffold and IOG's [contracts-library](https://github.com/input-output-hk/contracts-library).

- Specification: [`spec/klok.md`](spec/klok.md) (rules, threat model, trust assumptions, batch benchmark)
- Pitch: [`pitch/klok-pitch.pdf`](pitch/klok-pitch.pdf)
- Tooling notes: [`docs/devx-notes.md`](docs/devx-notes.md)

## Team

- Aleksei Gubin ([@avelex](https://github.com/avelex)), solo

## Why

A $100 000 swap from ADA into a stablecoin loses 15% to 25% on the best aggregator route (Minswap Aggregator quotes of 2026-12-11), while ADA trades about $250 M a day on exchanges. The AlphaGrowth audit of Cardano DeFi lists a batch auction with a uniform clearing price and a shared executor standard as missing. klok brings exchange liquidity to the order: a solver needs stock in a wallet and a hedge on an exchange, not capital parked in a pool. The figures and their sources are in the pitch.

## How it works

1. **Create.** The owner pays into the klok script address with an inline datum: the pair, start price, floor, decay window, expiry, the largest fee the owner tolerates, a minimum fill and a lovelace deposit. A series splits one amount into staggered orders in one transaction.
2. **Decay.** The limit falls linearly from the start price to the floor across the window, rounded in the owner's favour (`contracts_library/vesting/linear.vested_quantity`).
3. **Settle.** A solver spends any number of orders of one pair and runs the klok script as a zero withdrawal with one clearing price. For every order the validator checks the limit at the transaction's validity start, the payout (tagged with the order's out ref), any remainder of a partial fill (same address, same terms, pointing back at the input) and the protocol fee to the treasury.
4. **Cancel.** The owner can always take the order back, whether settlement is paused or not.

![klok batch settlement transaction](docs/settlement-tx.svg)

## Guarantees and non-guarantees

The validator guarantees, for every order in a settlement:

- one clearing price for the whole batch, taken directly or inverted by side;
- a payout per unit sold of at least the order's current limit, after every fee, rounded up;
- the deposit and anything unsold returned (whole fill) or kept in a faithful remainder (partial fill);
- no output counted as the payout or remainder of two orders;
- no settlement after expiry, without a finite validity range, while paused, or with a fee rate above 1%;
- cancel by the owner at any time, reading nothing but the datum and the owner's authorization.

It does not guarantee best execution or that every order is filled: price improvement comes from competition between solvers, and the floor is each owner's protection. The trust table in [`spec/klok.md`](spec/klok.md) lists what the operator, solvers and block producers can and cannot do.

## contracts-library usage

| Library module | Where | What it does in klok |
|---|---|---|
| `settings/utils.get_settings_datum` | `on-chain/lib/protocol_settings.ak` | Reads pause flag, fee rate and treasury from the Settings reference input |
| typed Settings validator (`@contracts-library/meshjs`) | `off-chain/src/settings.ts` | Launches the instance and changes it by propose and apply (`just deploy`, `pause`, `unpause`, `set-fee`) |
| `authorization.is_authorized` | `on-chain/lib/klok/settle.ak` | Lets a key or a script (withdraw-zero) owner cancel |
| `withdraw_zero.accept_registration` | `on-chain/validators/klok.ak` | The publish handler: registration only, never deregistration |
| `vesting/linear.vested_quantity` | `on-chain/lib/klok/curve.ak` | The decaying limit curve |

Following the library's composability rules, settlement asserts only about klok inputs and the outputs it identifies, requires inline datums, and refuses reference scripts on remainders.

## Preprod deployment

The deployment record is [`deployments/preprod.json`](deployments/preprod.json).

| Item | Value |
|---|---|
| klok script hash | [`fa06249a8d77b7c6fa4226f657536383e6e1e55deebe6a925a5112c2`](https://preprod.cardanoscan.io/script/fa06249a8d77b7c6fa4226f657536383e6e1e55deebe6a925a5112c2) |
| Order address | [`addr_test1wraqvfy634mm03h6ggn0v46nvwp7dc09thhtu65jtfg39ss8t3zvg`](https://preprod.cardanoscan.io/address/addr_test1wraqvfy634mm03h6ggn0v46nvwp7dc09thhtu65jtfg39ss8t3zvg) |
| Settlement credential | [`stake_test17raqvfy634mm03h6ggn0v46nvwp7dc09thhtu65jtfg39ss8r06mz`](https://preprod.cardanoscan.io/stakekey/stake_test17raqvfy634mm03h6ggn0v46nvwp7dc09thhtu65jtfg39ss8r06mz) |
| Reference script UTxO | `bcefa7840e49bc6c7c8892889d57208319539c7337d2ea71f1a3f4036424780f#0` |
| Settings address | [`addr_test1wp9v8k5ketlaustf6usrxjmnmct4d935ru2nnhdnehaykust7w9yr`](https://preprod.cardanoscan.io/address/addr_test1wp9v8k5ketlaustf6usrxjmnmct4d935ru2nnhdnehaykust7w9yr) |
| Settings NFT policy ID | [`4ac3da96caffde4169d720334b73de175696341f1539ddb3cdfa4b72`](https://preprod.cardanoscan.io/tokenPolicy/4ac3da96caffde4169d720334b73de175696341f1539ddb3cdfa4b72) (token `settings`) |
| Test stablecoin policy ID | [`def68337867cb4f1f95b6b811fedbfcdd7780d10a95cc072077088ea`](https://preprod.cardanoscan.io/tokenPolicy/def68337867cb4f1f95b6b811fedbfcdd7780d10a95cc072077088ea) (token `tUSD`) |
| Protocol fee | 5 bps to the operator address |

The test stablecoin policy is an always-true script, so its hash is the same as other projects' always-true Aiken policies and the policy holds their tokens too; klok identifies the stablecoin by policy and name (`tUSD`).

Lifecycle run on preprod with the command line (prices in tUSD per ADA, near the ADA price on the day):

| Step | Transaction |
|---|---|
| Launch Settings (unpaused, 5 bps) | [`db4cc5aba6…`](https://preprod.cardanoscan.io/transaction/db4cc5aba617617986cb4647988d91493cfba34d6130920503cd5dcd8b080228) |
| Register the settlement credential | [`81f4edc3d8…`](https://preprod.cardanoscan.io/transaction/81f4edc3d846a1638921445b6b6715b54f6f80076bc74fa53c464bb17f845349) |
| Publish the reference script | [`bcefa7840e…`](https://preprod.cardanoscan.io/transaction/bcefa7840e49bc6c7c8892889d57208319539c7337d2ea71f1a3f4036424780f) |
| Mint test stablecoin | [`ba3bdcbc47…`](https://preprod.cardanoscan.io/transaction/ba3bdcbc478059343b494ec9d34e6e5d4f2868c73b31a59112522b6ea57c82a3) |
| Order: sell 50 ADA, 0.130 to 0.122 | [`c8961b8b7b…`](https://preprod.cardanoscan.io/transaction/c8961b8b7b53065611874ae100d7f67e0797e3b706f9e0bdc0a88b9714da9075) |
| Order: buy ADA with 6 tUSD, 0.121 to 0.129 | [`e2ddc5a1ef…`](https://preprod.cardanoscan.io/transaction/e2ddc5a1ef040f7f39a39a48ca6d070c28153b4ec000e3c9eb3d849c11275c5a) |
| Settle both at one price, 0.1257 | [`f39674ac64…`](https://preprod.cardanoscan.io/transaction/f39674ac64c138d80dbe999469d766fe130dea7ac342304cb293f396e8b5a551) |
| Order: sell 100 ADA | [`b42d9fee57…`](https://preprod.cardanoscan.io/transaction/b42d9fee57c854e654e52661295a7d6fc5554dbf1366d71d57a35211333e1f16) |
| Partial fill: 40 of 100 ADA at 0.1257 | [`b5d07646c2…`](https://preprod.cardanoscan.io/transaction/b5d07646c2293b8af7c9cc81f087bf42712af6107694c69cfcb0d6c2abaef22a) |
| Pause (propose, apply) | [`c5af2ba0a7…`](https://preprod.cardanoscan.io/transaction/c5af2ba0a7488c22c497f2f766e6b90452c151b3ea27a8ccf74ea0ceceb962ac), [`c0a7d538da…`](https://preprod.cardanoscan.io/transaction/c0a7d538dada4ed1ddffc3b35ff7817602766b6c212c078776a260b20cc097ee) |
| Settlement while paused | refused when building: the withdraw handler fails |
| Cancel the remainder while paused | [`ddce1f3c7a…`](https://preprod.cardanoscan.io/transaction/ddce1f3c7ad39c3048517d63aa969a64e4411a8162dd004fb6b4b55a504a580a) |
| Unpause (propose, apply) | [`cf197433d4…`](https://preprod.cardanoscan.io/transaction/cf197433d44e34f9f17c8c3484d48f2d6f8d9ca405038caf89719f318386ad32), [`6e3d875546…`](https://preprod.cardanoscan.io/transaction/6e3d875546f6183fd2798031a9afabd6d281ef7b16998dcfbb67dd71a543fba6) |
| Order placed from the frontend | [`2fc192f749…`](https://preprod.cardanoscan.io/transaction/2fc192f7490ffacfacecbd019e78ce500297dca59bf47ffa6c58179b7e70117b) |
| Settled by the running solver (ticker price, 0.5% margin) at 0.1249 | [`1ae4a29181…`](https://preprod.cardanoscan.io/transaction/1ae4a291818f1e4d448eab6a21ab7eee832902cf6380f7854fe6c99418461cf1) |
| Batch: two sell orders and one buy order from two owners, at one price, 0.1251 | [`d2958cb589…`](https://preprod.cardanoscan.io/transaction/d2958cb589845da3af4f796164510c091f7be25170bf46d4370069fa5c66f2d6) |

## Run it

Prerequisites: [Aiken](https://aiken-lang.org) v1.1.24, Node.js 22 or later, [`just`](https://just.systems), and for the devnet test [Yaci DevKit](https://devkit.yaci.xyz) (`npm install -g @bloxbean/yaci-devkit`).

```bash
just build      # on-chain blueprint, off-chain library, frontend
just test       # Aiken tests, off-chain unit tests, then the full lifecycle on a throwaway devnet
just clean
```

### Frontend

```bash
cp frontend/.env.example frontend/.env     # set VITE_DEMETER_API_KEY (Demeter, Cardano preprod)
just frontend                              # http://localhost:5173
```

See [`frontend/README.md`](frontend/README.md).

### Solver

```bash
cp off-chain/.env.example off-chain/.env.local   # set DEMETER_API_KEY, MNEMONIC (a funded preprod wallet), SOLVER_PRICE or SOLVER_TICKER_URL
just solver
```

A second solver with a different margin:

```bash
MNEMONIC="<another wallet>" SOLVER_MARGIN_BPS=100 SOLVER_NAME=solver-b just solver
```

### Command line

Every action has a recipe; `just -f off-chain/Justfile --list` shows them all.

```bash
just -f off-chain/Justfile deploy                                 # Settings, settlement credential, reference script, deployment record
just -f off-chain/Justfile mint 1000                              # test stablecoin
just -f off-chain/Justfile order sell-ada 100 1.05 0.90 10 60     # 100 ADA, 1.05 to 0.90 tUSD/ADA over 10 min, expires in 60
just -f off-chain/Justfile order sell-usd 100 0.90 1.05 10 60 30 5 2   # a series of 5 parts, 2 min apart
just -f off-chain/Justfile orders
just -f off-chain/Justfile settle 0.98 <txhash#index[:amount]>...
just -f off-chain/Justfile cancel <txhash#index>...
just -f off-chain/Justfile pause | unpause | set-fee <bps>
just -f off-chain/Justfile benchmark 2 5 10 20                    # on a local devnet
```

### Network

The network is one line in [`.env`](.env): `CARDANO_NETWORK=preprod`. With `INDEXER_URL` set there (written by `just -f devnet/Justfile dev`, cleared by `just -f devnet/Justfile clean`), every command and the frontend target the local devnet instead, and no Demeter key is needed.

## Tests

- `on-chain`: 84 Aiken tests, 4 of them property tests (the limit never rises, stays within its bounds, the payout is never below the exact amount owed, a partial fill conserves value). Every threat in the specification names the test that exercises it.
- `off-chain`: unit tests that reproduce the Aiken vectors number for number, datum round trips, builder term checks, settlement outputs and the solver's decisions; and `klok.integration.test.ts`, which runs on a devnet: launch Settings, register settlement, orders on both sides, a batch at one price, a partial fill, pause (settlement refused, cancel accepted), unpause, cancel, and a stranger's cancel refused.
- Batch size: up to 21 orders per settlement before the memory limit; the reference solver caps at 10 (`spec/klok.md` §10).

## Repository layout

```
on-chain/      Aiken: validators/klok.ak, validators/test_stable.ak, lib/klok/
off-chain/     TypeScript: klok.ts (math, codecs), protocol.ts (builders), solver.ts, cli.ts
frontend/      Vite + React app
devnet/        Yaci DevKit lifecycle for `just test`
deployments/   Deployment records
spec/          Protocol specification
pitch/         Pitch PDF and its HTML source
docs/          Tooling notes and settlement diagram
```

## Provenance

- The first commit is the unmodified `cardano-init --contracts-library` scaffold. From it klok keeps the component layout, the Justfiles' structure, the devnet lifecycle script (`devnet/scripts/`), the provider and wallet wiring in `off-chain/src/node.ts`, and `off-chain/scripts/bundle-blueprint.mjs`. The gift-card example was removed.
- Third-party code used as dependencies: `aiken-lang/stdlib`, `aiken-lang/fuzz`, `input-output-hk/contracts-library-aiken` v0.1.0 (modules listed above), `@contracts-library/meshjs` 0.2.0, MeshJS 2.0.1, React and Vite.
- Everything else was written during the hackathon: the specification, the klok validator and its tests, the off-chain library, CLI, solver and devnet test, the frontend and the pitch.

## Known limits

- One pair and one price per settlement; up to 21 orders per transaction.
- Orders sit at the bare script address, so ADA in an order is not delegated.
- An order with a malformed datum can be neither settled nor cancelled: creation is not validated on chain, and the builders refuse malformed terms.
- A payout address that is a script expecting a particular datum cannot receive payouts, because the payout carries the order's out ref as its datum.
- The test stablecoin is open to anyone to mint; it has no value.
- The reference solver evaluates limits at the provider's latest block time, which on Demeter lags real time by up to a minute, so it fills somewhat later than its margin allows. Owners gain from the delay; a faster solver can use a fresher clock.
- contracts-library is pre-release and not audited; nor is klok.

## License

[Apache-2.0](LICENSE).
