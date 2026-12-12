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

```
order UTxO ──spend(Settle)──┐
order UTxO ──spend(Settle)──┤   withdraw 0 (Clearing: pair, one price)   ┌─> payout per order (tagged)
order UTxO ──spend(Settle)──┼──────────── klok withdraw handler ─────────┼─> remainder per partial fill
solver UTxOs ───────────────┘   reference inputs: Settings, klok script   └─> treasury fee, solver change
```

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
| klok script hash | [`d4f76bcf92c870fa90f3f5f1276afaf587fcd74d350422231155b4a3`](https://preprod.cardanoscan.io/script/d4f76bcf92c870fa90f3f5f1276afaf587fcd74d350422231155b4a3) |
| Order address | [`addr_test1wr20w670jty8p75s706lzfm2lt6c0lxhf56sgg3rz92mfgcrn7ekh`](https://preprod.cardanoscan.io/address/addr_test1wr20w670jty8p75s706lzfm2lt6c0lxhf56sgg3rz92mfgcrn7ekh) |
| Settlement credential | [`stake_test17r20w670jty8p75s706lzfm2lt6c0lxhf56sgg3rz92mfgcrmqppa`](https://preprod.cardanoscan.io/stakekey/stake_test17r20w670jty8p75s706lzfm2lt6c0lxhf56sgg3rz92mfgcrmqppa) |
| Reference script UTxO | `f408b70447eca24dbaab841da709834b5d188fea5954b59249547848465d4f39#0` |
| Settings address | [`addr_test1wqtufa6qlccmcst887x9lagfuv3jdgpet4xkyf6a4rztkggu0ven9`](https://preprod.cardanoscan.io/address/addr_test1wqtufa6qlccmcst887x9lagfuv3jdgpet4xkyf6a4rztkggu0ven9) |
| Settings NFT policy ID | [`17c4f740fe31bc41673f8c5ff509e32326a0395d4d62275da8c4bb21`](https://preprod.cardanoscan.io/tokenPolicy/17c4f740fe31bc41673f8c5ff509e32326a0395d4d62275da8c4bb21) (token `settings`) |
| Test stablecoin policy ID | [`def68337867cb4f1f95b6b811fedbfcdd7780d10a95cc072077088ea`](https://preprod.cardanoscan.io/tokenPolicy/def68337867cb4f1f95b6b811fedbfcdd7780d10a95cc072077088ea) (token `tUSD`) |
| Protocol fee | 5 bps to the operator address |

The test stablecoin policy is an always-true script, so its hash is the same as other projects' always-true Aiken policies and the policy holds their tokens too; klok identifies the stablecoin by policy and name (`tUSD`).

Lifecycle run on preprod with the command line (prices in tUSD per ADA, near the ADA price on the day):

| Step | Transaction |
|---|---|
| Launch Settings (unpaused, 5 bps) | [`e2e17d7878…`](https://preprod.cardanoscan.io/transaction/e2e17d787803e68141bfb467e93def6163c5c2a629e55b762a494b45095a6500) |
| Register the settlement credential | [`b4ae2628a4…`](https://preprod.cardanoscan.io/transaction/b4ae2628a456ccdbfc9b0a6768baf9d5e871562557a353023972bf4a9d156ce3) |
| Publish the reference script | [`f408b70447…`](https://preprod.cardanoscan.io/transaction/f408b70447eca24dbaab841da709834b5d188fea5954b59249547848465d4f39) |
| Mint test stablecoin | [`e4b911fd20…`](https://preprod.cardanoscan.io/transaction/e4b911fd20e25be9d38adeaf3e4d19e56317ed68e82bba9842b96c2fc59bd05a) |
| Order: sell 50 ADA, 0.130 to 0.122 | [`81aec3a975…`](https://preprod.cardanoscan.io/transaction/81aec3a9754371b83eab70d13183d1a73aecbd098f68d4b1174f270e7aa437d6) |
| Order: buy ADA with 6 tUSD, 0.121 to 0.129 | [`04e7f0221d…`](https://preprod.cardanoscan.io/transaction/04e7f0221d4617c95d05519fda9a7ebcafe6315603bfd6a8a1a25089e95e5ebf) |
| Settle both at one price, 0.1258 | [`72cb3f989b…`](https://preprod.cardanoscan.io/transaction/72cb3f989b0f603d038392b63d7fb26bcf20e705dc2d0da6a3825ab325a6e517) |
| Order: sell 100 ADA | [`9151c82671…`](https://preprod.cardanoscan.io/transaction/9151c826712c024069d5c9ffc980053535c3a863394e4a9fd89d93d8a1891d0b) |
| Partial fill: 40 of 100 ADA at 0.1258 | [`11c8792721…`](https://preprod.cardanoscan.io/transaction/11c87927217724a8be0ff99c65476cb8bc3321ef1743c28c134ba9ac283521db) |
| Pause (propose, apply) | [`d430ad95bd…`](https://preprod.cardanoscan.io/transaction/d430ad95bd99fc860a59da0af7431bd20f84c6c5f6022b428ccd02be2a14d58b), [`79603555ed…`](https://preprod.cardanoscan.io/transaction/79603555edb07c7ba5eeabd832dbbe9a3f6cf10d3ebd15ebee63b8a2171380d2) |
| Settlement while paused | refused when building: the withdraw handler fails |
| Cancel the remainder while paused | [`f455e48fce…`](https://preprod.cardanoscan.io/transaction/f455e48fce38f927f8251d675ce6f473cf5fd05684b2039630be83956acd0404) |
| Unpause (propose, apply) | [`5d9d1ab78b…`](https://preprod.cardanoscan.io/transaction/5d9d1ab78bd0360febf88b319a3cf439e042cbbc5fae2e58f0f5e76e9442aa7c), [`819e6c48ff…`](https://preprod.cardanoscan.io/transaction/819e6c48ffa3daef5fc3f5dc3a2e799b53a42e95c341a9b16891a4b540a6be62) |
| Order placed from the frontend | [`d3efb892e8…`](https://preprod.cardanoscan.io/transaction/d3efb892e8aa7f21c31742205ac65727137ad7adb6f2359ed70360111431d66c) |
| Settled by the running solver (ticker price, 0.5% margin) at 0.1230 | [`915316f342…`](https://preprod.cardanoscan.io/transaction/915316f3428c406b2604d935b90d692cca225bef9f0d88e0c5da253f6ad43e66) |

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
docs/          Tooling notes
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
