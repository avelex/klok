# klok protocol specification

klok is a batch auction for large swaps on Cardano. An order is a UTxO whose limit price falls linearly from a start price to a minimum price. Any solver may settle a batch of orders from both sides of one pair in a single transaction, at one clearing price that every order in the batch must accept.

This document is the statement of intent the validators are reviewed against. Rules are numbered (`R1`, `R2`, …) so that tests and reviews can cite them.

## 1. Actors

| Actor | Role |
|---|---|
| Owner | Creates an order by paying into the klok script, may cancel it at any time, receives the payout. |
| Solver | Anyone. Builds and submits settlement transactions, supplying the other side of the trade from its own funds or from opposite orders. |
| Operator | Holds the key of the contracts-library Settings instance. May pause settlement, set the protocol fee rate (up to a cap) and the treasury address. |
| Treasury | The address that receives the protocol fee. |

## 2. Assets

- **Order UTxO**: the value for sale, a lovelace deposit, and an inline `OrderDatum`. It sits at the klok script address with no stake part.
- **Settings NFT**: the contracts-library Settings token (`settings_policy`, `settings_token_name`). The UTxO holding it carries the protocol parameters.
- **Test stablecoin** (`tUSD`): minted by the open `test_stable` policy on devnet and preprod. It has no value and anyone may mint it.

Quantities are integers in the smallest unit of each asset (lovelace for ADA, 10⁻⁶ tUSD for the stablecoin).

## 3. Scripts

### 3.1 `klok`

One Aiken validator with three handlers sharing one script hash. The hash is the payment credential of every order and the stake credential that runs settlement under the withdraw-zero convention.

Parameters:

| Parameter | Type | Meaning |
|---|---|---|
| `settings_policy` | `PolicyId` | Policy of the Settings NFT |
| `settings_token_name` | `AssetName` | Name of the Settings NFT |

Handlers:

| Handler | Redeemer | Rule summary |
|---|---|---|
| `spend` | `Cancel` | The owner authorizes (R1). |
| `spend` | `Settle` | The transaction withdraws from the klok stake credential (R2). |
| `withdraw` | `Clearing` | The batch rules R10–R28 hold for every klok input. |
| `publish` | any | Only registration of the klok stake credential is accepted (R3). |

### 3.2 `test_stable`

An open minting policy: any mint or burn is accepted. It exists only so that devnet and preprod have a second asset to trade.

## 4. Data

### 4.1 Asset

```
Asset { policy: PolicyId, name: AssetName }    -- ADA is Asset { policy: "", name: "" }
```

### 4.2 Order datum

```
OrderDatum {
  owner: Credential,            -- may cancel
  payout: Address,              -- receives payments and, at a whole fill, the leftovers
  sell: Asset,
  buy: Asset,
  price_start: Int,             -- limit at or before decay_start
  price_min: Int,               -- limit at or after decay_end
  price_denom: Int,             -- prices are buy units per price_denom sell units
  decay_start: Int,             -- POSIX ms
  decay_end: Int,               -- POSIX ms
  expiry: Int,                  -- POSIX ms; no settlement after it
  max_fee_bps: Int,             -- total fee the owner tolerates, in basis points
  min_fill: Int,                -- smallest fill and smallest remainder, in sell units
  deposit: Int,                 -- lovelace that is never for sale
  prev_input: Option<OutputReference>,   -- None at creation; the order input a remainder continues
}
```

The amount for sale is not stored. It is the quantity of `sell` held by the UTxO, less `deposit` when `sell` is ADA:

```
available(order) = quantity(order.value, sell) - (deposit if sell is ADA else 0)
```

### 4.3 Redeemers

```
OrderAction = Cancel | Settle                             -- spend
Clearing { base: Asset, quote: Asset,                     -- withdraw
           price_num: Int, price_den: Int }               -- price_num / price_den quote units per base unit
```

### 4.4 Protocol parameters

The Settings datum's `current` field holds:

```
ProtocolSettings { params: KlokParams }
KlokParams { paused: Bool, fee_bps: Int, treasury: Address }
```

The single-field wrapper is the shape the library's typed Settings validator accepts.

## 5. Price and rounding

### 5.1 Limit curve

```
limit(t) = price_start - vested_quantity(price_start - price_min, decay_start, decay_end, t)
```

`vested_quantity` is `contracts_library/vesting/linear.vested_quantity`: 0 at or before `decay_start`, the whole drop at or after `decay_end`, `drop * (t - decay_start) / (decay_end - decay_start)` floored in between. The drop is floored, so the limit is rounded up, in the owner's favour. The function never divides by zero: when `decay_start >= decay_end` every `t` falls in one of the two outer branches.

Example: `price_start = 1050`, `price_min = 900`, `price_denom = 1000`, a ten-minute window. Five minutes in, the drop is `150 * 5 / 10 = 75`, so the limit is `975 / 1000 = 0.975`.

### 5.2 Rate of an order at the clearing price

For an order selling `base` the rate is `price_num / price_den` buy units per sell unit. For an order selling `quote` it is `price_den / price_num`. Write the order's rate as `r_n / r_d` and `k = 10_000 - max_fee_bps`.

### 5.3 Bounds

| Quantity | Formula | Rounding |
|---|---|---|
| Limit check | `r_n * k * price_denom >= limit(t) * r_d * 10_000` | exact integer comparison |
| Owed payout for a fill of `f` sell units | `owed(f) = ceil(f * r_n * k / (r_d * 10_000))` | up, for the owner |
| Protocol fee for a fill of `f` | `fee(f) = ceil(f * r_n * fee_bps / (r_d * 10_000))` | up, for the treasury |

The limit check and the payout bound together give: the payout per unit sold is at least the order's limit at `t`. All arithmetic is integer cross-multiplication.

The solver fee is whatever is left inside `max_fee_bps` after the protocol fee. It is proportional only: a flat fee would reward splitting an order.

## 6. Rules

### Order lifecycle

- **R1 Cancel.** A `spend` with `Cancel` succeeds if and only if the datum decodes as `OrderDatum` and `owner` is authorized: a key owner signs the transaction, a script owner runs as a withdrawal in it (`contracts_library/authorization.is_authorized`). Cancel reads nothing else; in particular it never reads Settings, so neither a pause nor a missing Settings UTxO can lock funds.
- **R2 Settle-spend.** A `spend` with `Settle` succeeds if and only if the transaction withdraws from the klok script's own stake credential. All settlement rules live in the `withdraw` handler.
- **R3 Publish.** The `publish` handler accepts registering the klok stake credential and refuses every other certificate (`contracts_library/withdraw_zero.accept_registration`). The credential can therefore never be deregistered.
- **R4 Order creation.** Creating an order is a plain payment to the klok script address with an inline `OrderDatum` whose `prev_input` is `None`. It is not validated on chain; the off-chain builder refuses the malformed terms listed in R5 and settlement re-checks them.
- **R5 Well-formed terms** (checked by the builder, and by settlement for every order): `price_denom > 0`, `price_min > 0`, `price_start >= price_min`, `0 <= max_fee_bps < 10_000`, `min_fill > 0`, `deposit >= 0`, `sell != buy`. The builder also requires `decay_end > decay_start`, `expiry > decay_start` and `available >= min_fill`.
- **R6 Series.** The builder can split an amount into N orders with staggered decay windows in one transaction. Each part is an ordinary order.

### Settlement

- **R10 Permissionless.** No list of solvers exists; any transaction satisfying R11–R27 is valid.
- **R11 Settings.** Settlement reads `KlokParams` from the reference input that holds the Settings NFT named by the validator parameters (`contracts_library/settings/utils.get_settings_datum`). No such input, or a datum of the wrong shape, fails the transaction. Settings-shaped data at a UTxO without the NFT is never read.
- **R12 Pause.** If `paused` is true, settlement fails.
- **R13 Fee cap.** If `fee_bps < 0` or `fee_bps > 100` (1%), settlement fails.
- **R14 Clearing redeemer.** `base != quote`, `price_num > 0`, `price_den > 0`.
- **R15 Time.** The validity range has a finite lower bound `t` and a finite upper bound `u`. `t` is the time at which every limit is evaluated.
- **R16 Every klok input is checked.** Every transaction input whose payment credential is the klok script is an order of this batch, whatever its spend redeemer. Its datum must be an inline `OrderDatum`; anything else fails the transaction.
- **R17 Pair.** Each order trades the declared pair: `(sell, buy)` is `(base, quote)` or `(quote, base)`.
- **R18 Terms.** Each order's terms are well formed (R5).
- **R19 Expiry.** `u <= expiry` for each order.
- **R20 Limit.** Each order passes the limit check of §5.3 at `t`.
- **R21 Payout identification.** The payout of an order is the first output at the order's `payout` address whose datum is the inline order input's `OutputReference`. Because that reference is unique, one output can never be the payout of two orders.
- **R22 Remainder identification.** The remainder of an order is the first output at the order input's full address (payment and stake part) whose datum is the inline input datum with `prev_input = Some(own_ref)`. All other terms are unchanged. One output can never be the remainder of two orders.
- **R23 Fill amount.** With a remainder, `f = quantity(input, sell) - quantity(remainder, sell)`. Without one, the order is filled whole and `f = available(input)`.
- **R24 Minimum fill.** `f >= min_fill` (so `f > 0`). With a remainder, `available(remainder) >= min_fill`.
- **R25 Remainder value and hygiene.** The remainder holds at least the input value minus `f` of the sell asset, only ADA and the sell asset, an inline datum and no reference script. An order holding any other token can therefore only be filled whole.
- **R26 Payout value and hygiene.** The payout holds at least `owed(f)` of the buy asset. At a whole fill it also holds the input value minus `f` of the sell asset: the deposit and everything else the order held that was not sold. It holds only ADA and those assets, and no reference script: a token pushed onto a payout would have its ledger minimum paid from the owner's own ADA, for good if the owner cannot burn it.
- **R27 Protocol fee.** For each asset `a`, the outputs at `treasury` that carry no datum, no reference script and only ADA and assets a fee is due in hold, in total, at least the sum of `fee(f)` over the orders buying `a`. With `fee_bps = 0` every sum is zero and no treasury output is needed. A transaction can withdraw from the klok credential only once, so treasury outputs are never counted twice.
- **R28 Top-ups.** Every quantity check is "at least": a solver may add ADA to a payout, a remainder or a treasury output to meet the ledger minimum. It may add no other asset (R25–R27).

## 7. Transactions

### 7.1 Register settlement credential (once per deployment)

| | |
|---|---|
| Certificate | Register the klok stake credential (publish handler runs, R3) |
| Inputs | Operator UTxOs for the deposit and fee |

### 7.2 Publish reference script (once per deployment)

| | |
|---|---|
| Outputs | One output at the klok script address, with no datum, holding the `klok` script as a reference script |

No handler accepts spending an output without an order datum (cancel needs one, and settlement rejects any klok input without one, R16), so the reference script stays on chain for good. Solvers skip it when listing orders.

### 7.3 Create order / series

| | |
|---|---|
| Inputs | Owner UTxOs |
| Outputs | One order per part at the klok script address, inline `OrderDatum` with `prev_input = None`, value = amount for sale + deposit (+ ADA for min-UTxO when selling a token: that ADA is the deposit) |

### 7.4 Cancel

| | |
|---|---|
| Inputs | The order (`spend`, `Cancel`) |
| Signatures / withdrawals | The owner's key, or the owner script as a withdrawal |
| Outputs | Free (normally the whole value back to the owner) |

### 7.5 Settle

| | |
|---|---|
| Inputs | N orders (`spend`, `Settle`); solver UTxOs |
| Reference inputs | Settings UTxO; klok reference script |
| Withdrawals | 0 lovelace from the klok stake credential (`withdraw`, `Clearing`) |
| Validity | finite `[t, u]`, `u <= ` every order's `expiry` |
| Outputs | One payout per order (tagged with the order's out ref); one remainder per partial fill; treasury outputs when `fee_bps > 0`; solver change |

### 7.6 Settings (contracts-library)

Launch, propose and apply are the library's own transactions (`@contracts-library/meshjs`). klok only fixes the shape of the value (§4.4).

## 8. Invariants

- **I1** An order's owner receives, per unit sold, at least the order's limit at the settlement's validity start, after every fee.
- **I2** Every order in one settlement is priced from the same clearing price.
- **I3** The owner can always cancel, paused or not, with or without a Settings UTxO.
- **I4** At a partial fill, `f + available(remainder) = available(input)` and the deposit is unchanged (or topped up).
- **I5** No output serves as the payout or the remainder of two orders.
- **I6** The limit never rises over time and stays within `[price_min, price_start]`.

| Invariant | Tests |
|---|---|
| I1 | `settle_at_limit_exactly`, `settle_just_below_limit_fails`, `prop_owed_never_below_exact` |
| I2 | `two_sided_batch_one_price`, `two_sided_underpaid_fails` |
| I3 | `cancel_while_paused`, `cancel_without_settings` |
| I4 | `prop_partial_fill_conserves` |
| I5 | `settle_one_payout_two_orders_fails`, `partial_one_remainder_two_orders_fails` |
| I6 | `prop_limit_never_rises`, `prop_limit_within_bounds` |

The off-chain math in `off-chain/src/klok.ts` mirrors §5 and is checked against the same vectors (`off-chain/src/klok.test.ts`). The devnet test `off-chain/src/klok.integration.test.ts` runs every transaction of §7 on a real ledger.

## 9. Threat model

| # | Threat | On-chain defence | Test |
|---|---|---|---|
| T1 | Stranger cancels and takes an order | R1 owner authorization | `cancel_by_stranger_fails` |
| T2 | Spend an order with `Settle` without running settlement | R2 | `settle_spend_without_withdrawal_fails` |
| T3 | Deregister the settlement credential to block settlement | R3 | `publish_refuses_deregistration` |
| T4 | Settle while paused | R12 | `settle_while_paused_fails` |
| T5 | Settle with no Settings, or with forged settings data | R11 | `settle_without_settings_fails`, `settle_forged_settings_fails` |
| T6 | Fee rate set above the cap | R13 | `fee_rate_above_cap_fails` |
| T7 | Order of a foreign pair priced from a different rate | R17 | `settle_foreign_pair_fails` |
| T8 | Different prices for different orders in one batch | R17, §5.2 (one redeemer price) | `two_sided_underpaid_fails` |
| T9 | Clearing price worse than an order's limit | R20 | `settle_price_below_limit_fails` |
| T10 | No validity start, so the limit time is unbounded | R15 | `settle_open_validity_start_fails` |
| T11 | Settle after expiry | R19 | `settle_after_expiry_fails` |
| T12 | Payout one unit short, or rounded down | R26, §5.3 | `settle_payout_one_below_fails` |
| T13 | Payout sent to another address | R21 | `settle_payout_wrong_address_fails` |
| T14 | One payout claimed by two identical orders (double satisfaction) | R21 | `settle_one_payout_two_orders_fails` |
| T15 | Solver keeps the deposit at a whole fill | R26 | `settle_whole_fill_keeps_deposit_fails` |
| T16 | Extra order spent without a payout | R16 | `settle_extra_order_without_payout_fails` |
| T17 | Script input with a foreign datum slips through | R16 | `settle_foreign_datum_fails` |
| T18 | Rising limit lets an early validity start pay less | R18 | `settle_rising_limit_fails` |
| T19 | Remainder with changed terms | R22 | `partial_changed_terms_fails` |
| T20 | Remainder moved to another stake credential | R22 | `partial_changed_stake_fails` |
| T21 | Remainder skimmed of sell asset or deposit | R25 | `partial_skimmed_remainder_fails`, `partial_skimmed_deposit_fails` |
| T22 | Zero fill or dust remainder | R24 | `partial_zero_fill_fails`, `partial_dust_remainder_fails` |
| T23 | One remainder claimed by two identical orders | R22 | `partial_one_remainder_two_orders_fails` |
| T24 | Missing treasury output | R27 | `fee_missing_treasury_fails` |
| T25 | Reference script or foreign token pushed onto a remainder, a payout or a treasury output; on a payout the owner's own ADA would carry its ledger minimum | R25, R26, R27 | `remainder_reference_script_fails`, `remainder_foreign_token_fails`, `payout_foreign_token_fails`, `whole_payout_foreign_token_fails`, `whole_payout_reference_script_fails`, `fee_with_foreign_token_does_not_count` |
| T26 | Batch too large to fit, so orders are stuck | Solver cap below the measured maximum (§10) | `never exceeds the batch cap` in `off-chain/src/solver.test.ts`; benchmark in §10 |
| T27 | Order built to drain a solver: its payout holds less ADA than the ledger minimum (`deposit = 0`, or a token the order does not sell), so the solver's wallet makes up the difference at an address the order's creator chose | None on chain: R5 allows `deposit = 0` and R28 allows the top-up. The reference solver skips orders that are not well formed, hold a token they do not sell, or leave under 2 ADA of their own for the payout | `orders that do not fund their own payout`, `skips malformed orders instead of failing the cycle` in `off-chain/src/solver.test.ts` |

## 10. Batch size

Measured on a Yaci DevKit devnet with `just -f off-chain/Justfile benchmark <sizes>` (`off-chain/src/benchmark.ts`): one-sided whole fills of orders selling 10 ADA, protocol fee 5 bps, klok script from a reference input. Size is the unsigned transaction; a key witness adds about 100 bytes. Limits: 16 384 bytes, 16.5M memory, 10B CPU steps per transaction.

| Orders | Size (bytes) | Memory | CPU steps |
|---:|---:|---:|---:|
| 2 | 1 121 | 1 371 024 | 496 523 698 |
| 5 | 1 741 | 3 051 894 | 1 163 748 727 |
| 10 | 2 789 | 6 379 764 | 2 608 554 392 |
| 15 | 3 837 | 10 229 354 | 4 383 986 992 |
| 20 | 4 893 | 14 810 364 | 6 621 320 377 |
| 21 (largest passing) | 5 103 | 15 786 656 | 7 106 887 000 |
| 22 | — | 16 787 172 | 7 607 779 082 (over the memory limit) |

Memory is the binding limit. It grows faster than linearly because the withdraw handler scans the outputs for every order and every settle-spend looks up its own input. The reference solver's default cap is 10 orders, which leaves room for partial fills (one more output per order) and two-sided batches. Switching output lookup to redeemer-supplied indices would raise the maximum; it is not needed at this cap.

## 11. Trust assumptions

| Party | Trusted for | Cannot do |
|---|---|---|
| Operator (Settings key) | Pausing settlement; setting `fee_bps` up to 1%; choosing the treasury address | Take order funds; stop or delay a cancel; raise the fee above the cap; change any order's limit or payout bound |
| Solver | Nothing. Chooses the clearing price within every limit, the batch content and the fill sizes | Pay below a limit; keep a deposit or unsold value; push a foreign token onto a payout; skip the protocol fee; settle an expired order |
| Owner | Writing a well-formed datum (the builder checks it) | Affect other owners' orders |
| Block producer | Ordering and including transactions | Make a settlement pay below a limit; a producer that is also a solver may order its own settlement first |
| Chain indexer / provider | Liveness of order discovery | Change what the validator accepts |
| contracts-library v0.1.0 | Correctness of `vested_quantity`, `is_authorized`, `accept_registration` and the Settings validator (pre-release, not audited) | — |

## 12. Known limits

- An order whose datum does not decode as `OrderDatum` can be neither settled nor cancelled. Creation is not validated on chain (R4); the builder refuses malformed terms.
- Orders sit at the bare script address, so ADA in an order is not delegated. Order discovery by script payment credential is not supported by every indexer (see `docs/devx-notes.md`).
- A payout address that is a script expecting a specific datum cannot receive payouts, because the payout carries the order's out ref as its datum.
- Best execution is not proven on chain. Price improvement comes from competition between solvers; the minimum price is each owner's floor.
- One pair and one price per settlement transaction.
- Order data is written by strangers, and a solver pays for whatever its transaction adds: the ledger minimum of a payout that does not carry its own ADA, the transaction fee, and the minimum ADA of a treasury output. The reference solver refuses orders whose payout it would have to fund (T27); it does not yet count the transaction fee or the treasury minimum in its profit check, so it can settle a very small batch at a loss.
