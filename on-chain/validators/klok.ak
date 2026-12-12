use aiken/collection/list
use aiken/fuzz
use aiken/interval.{IntervalBound, NegativeInfinity, PositiveInfinity}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, from_lovelace}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/withdraw_zero
use klok/curve
use klok/fixtures.{
  ada_order_input, ada_usd, deposit, forged_settings_input, klok_address,
  klok_hash, order_input, order_value, out_ref, owner_address, owner_key,
  owner_script, params, payout, remainder, sell_ada, sell_amount, sell_usd,
  settings_input, settings_name, settings_policy, settle_tx, solver_address,
  stranger_key, treasury_output, usd_policy, usd_value,
}
use klok/settle
use klok/types.{Asset, Cancel, Clearing, OrderAction, OrderDatum, Settle}

/// klok: one script, three handlers (spec §3.1). Its hash is the payment
/// credential of every order and the stake credential that runs settlement
/// as a zero withdrawal.
validator klok(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<Data>,
    action: OrderAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    when action is {
      Cancel -> {
        expect Some(datum) = datum
        settle.validate_cancel(datum, tx)
      }
      Settle -> settle.validate_settle_spend(own_ref, tx)
    }
  }

  withdraw(clearing: Clearing, own: Credential, tx: Transaction) {
    settle.validate_batch(
      own,
      clearing,
      tx,
      settings_policy,
      settings_token_name,
    )
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  else(_) {
    fail
  }
}

// --------------------------------- HELPERS ------------------------------------

fn run_spend(order: OrderDatum, action: OrderAction, tx: Transaction) -> Bool {
  let datum: Data = order
  klok.spend(
    settings_policy,
    settings_name,
    Some(datum),
    action,
    out_ref(0),
    tx,
  )
}

fn run_batch(clearing: Clearing, tx: Transaction) -> Bool {
  klok.withdraw(settings_policy, settings_name, clearing, Script(klok_hash), tx)
}

/// t = 300 000: the default order's limit is 0.975 tUSD/ADA.
const t_mid = 300_000

/// Owed to the default order for 1 000 ADA at 1.00 with 0.30% max fee.
const owed_whole = 997_000_000

fn plain(to: Address, value: assets.Assets) -> Output {
  Output { address: to, value, datum: NoDatum, reference_script: None }
}

/// `output` holding one more token, of a kind no order here trades.
fn with_junk(output: Output) -> Output {
  Output { ..output, value: output.value |> assets.add(usd_policy, "junk", 1) }
}

fn whole_payout(usd: Int) -> Output {
  payout(
    out_ref(0),
    owner_address(),
    from_lovelace(deposit) |> assets.merge(usd_value(usd)),
  )
}

/// A whole fill of the default order at 1.00 tUSD/ADA.
fn whole_fill_tx() -> Transaction {
  settle_tx(
    [ada_order_input(0)],
    [whole_payout(owed_whole)],
    t_mid,
    params(False, 0),
  )
}

/// A fill of 400 of the default order's 1 000 ADA at 1.00 tUSD/ADA:
/// 398.8 tUSD after the 0.30% tolerance.
fn partial_fill_tx(rem: Output) -> Transaction {
  settle_tx(
    [ada_order_input(0)],
    [payout(out_ref(0), owner_address(), usd_value(398_800_000)), rem],
    t_mid,
    params(False, 0),
  )
}

fn faithful_remainder() -> Output {
  remainder(sell_ada(), out_ref(0), order_value(sell_ada(), 600_000_000))
}

fn cancel_tx(signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [ada_order_input(0)],
    extra_signatories: [signer],
  }
}

fn with_order(order: OrderDatum) -> Transaction {
  Transaction {
    ..whole_fill_tx(),
    inputs: [order_input(0, order, order_value(order, sell_amount))],
  }
}

fn with_fee(tx: Transaction, fee_bps: Int, treasury_value: assets.Assets) {
  Transaction {
    ..tx,
    reference_inputs: [settings_input(params(False, fee_bps))],
    outputs: tx.outputs |> list.push(treasury_output(treasury_value)),
  }
}

// ------------------------------ R1, R2, R3 ------------------------------------

test cancel_by_key_owner() {
  run_spend(sell_ada(), Cancel, cancel_tx(owner_key))
}

test cancel_by_script_owner() {
  let order = OrderDatum { ..sell_ada(), owner: Script(owner_script) }
  let tx = Transaction {
    ..placeholder,
    inputs: [order_input(0, order, order_value(order, sell_amount))],
    withdrawals: [Pair(Script(owner_script), 0)],
  }
  run_spend(order, Cancel, tx)
}

test cancel_by_stranger_fails() fail {
  run_spend(sell_ada(), Cancel, cancel_tx(stranger_key))
}

test cancel_by_script_owner_not_running_fails() fail {
  let order = OrderDatum { ..sell_ada(), owner: Script(owner_script) }
  run_spend(order, Cancel, cancel_tx(owner_key))
}

test cancel_while_paused() {
  let tx = Transaction {
    ..cancel_tx(owner_key),
    reference_inputs: [settings_input(params(True, 0))],
  }
  run_spend(sell_ada(), Cancel, tx)
}

test cancel_without_settings() {
  // `cancel_tx` carries no reference input at all.
  run_spend(sell_ada(), Cancel, cancel_tx(owner_key))
}

test settle_spend_with_withdrawal() {
  run_spend(sell_ada(), Settle, whole_fill_tx())
}

test settle_spend_without_withdrawal_fails() fail {
  run_spend(
    sell_ada(),
    Settle,
    Transaction { ..whole_fill_tx(), withdrawals: [] },
  )
}

test publish_accepts_registration() {
  klok.publish(
    settings_policy,
    settings_name,
    Void,
    RegisterCredential { credential: Script(klok_hash), deposit: Never },
    placeholder,
  )
}

test publish_refuses_deregistration() fail {
  klok.publish(
    settings_policy,
    settings_name,
    Void,
    UnregisterCredential { credential: Script(klok_hash), refund: Never },
    placeholder,
  )
}

// ------------------------------- Whole fills ----------------------------------

test settle_whole_fill() {
  run_batch(ada_usd(1, 1), whole_fill_tx())
}

test settle_by_unknown_solver() {
  // R10: nothing names the solver; its change goes anywhere.
  let tx = whole_fill_tx()
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..tx,
      outputs: tx.outputs
        |> list.push(plain(solver_address(), from_lovelace(5_000_000))),
    },
  )
}

test settle_while_paused_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      reference_inputs: [settings_input(params(True, 0))],
    },
  )
}

test settle_without_settings_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction { ..whole_fill_tx(), reference_inputs: [] },
  )
}

test settle_forged_settings_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      reference_inputs: [forged_settings_input(params(False, 0))],
    },
  )
}

test settle_foreign_pair_fails() fail {
  let eur = Asset { policy: usd_policy, name: "tEUR" }
  run_batch(Clearing { ..ada_usd(1, 1), quote: eur }, whole_fill_tx())
}

test settle_same_base_and_quote_fails() fail {
  run_batch(
    Clearing { ..ada_usd(1, 1), quote: fixtures.ada() },
    whole_fill_tx(),
  )
}

test settle_zero_price_fails() fail {
  run_batch(ada_usd(0, 1), whole_fill_tx())
}

test settle_rising_limit_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_order(OrderDatum { ..sell_ada(), price_start: 899 }),
  )
}

test settle_zero_denominator_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_order(OrderDatum { ..sell_ada(), price_denom: 0 }),
  )
}

test settle_zero_min_price_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_order(OrderDatum { ..sell_ada(), price_start: 0, price_min: 0 }),
  )
}

test settle_full_fee_tolerance_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_order(OrderDatum { ..sell_ada(), max_fee_bps: 10_000 }),
  )
}

test settle_zero_min_fill_fails() fail {
  run_batch(ada_usd(1, 1), with_order(OrderDatum { ..sell_ada(), min_fill: 0 }))
}

test settle_same_sell_and_buy_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_order(OrderDatum { ..sell_ada(), buy: fixtures.ada() }),
  )
}

test settle_open_validity_start_fails() fail {
  let tx = whole_fill_tx()
  let range = tx.validity_range
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..tx,
      validity_range: interval.Interval {
        ..range,
        lower_bound: IntervalBound {
          bound_type: NegativeInfinity,
          is_inclusive: True,
        },
      },
    },
  )
}

test settle_open_validity_end_fails() fail {
  let tx = whole_fill_tx()
  let range = tx.validity_range
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..tx,
      validity_range: interval.Interval {
        ..range,
        upper_bound: IntervalBound {
          bound_type: PositiveInfinity,
          is_inclusive: True,
        },
      },
    },
  )
}

test settle_price_below_limit_fails() fail {
  // At t = 0 the limit is 1.05; 1.00 net of 0.30% is below it.
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      validity_range: fixtures.validity(0, 60_000),
    },
  )
}

fn at_decay_end(num: Int, den: Int) -> Transaction {
  settle_tx(
    [ada_order_input(0)],
    [whole_payout(curve.owed(sell_amount, num, den, 30))],
    600_000,
    params(False, 0),
  )
}

test settle_at_limit_exactly() {
  // At t = 600 000 the limit is 0.90, and 0.90 / 0.997 = 0.9027081…:
  // 902 709 / 1 000 000 clears it.
  run_batch(ada_usd(902_709, 1_000_000), at_decay_end(902_709, 1_000_000))
}

test settle_just_below_limit_fails() fail {
  run_batch(ada_usd(902_708, 1_000_000), at_decay_end(902_708, 1_000_000))
}

test settle_after_expiry_fails() fail {
  // Valid until 1 000 001, after the expiry at 1 000 000.
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      validity_range: fixtures.validity(t_mid, 1_000_001),
    },
  )
}

test settle_up_to_expiry() {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      validity_range: fixtures.validity(t_mid, 1_000_000),
    },
  )
}

test settle_payout_one_below_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction { ..whole_fill_tx(), outputs: [whole_payout(owed_whole - 1)] },
  )
}

test settle_payout_wrong_address_fails() fail {
  let p = whole_payout(owed_whole)
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      outputs: [Output { ..p, address: solver_address() }],
    },
  )
}

test settle_payout_untagged_fails() fail {
  let p = whole_payout(owed_whole)
  run_batch(
    ada_usd(1, 1),
    Transaction { ..whole_fill_tx(), outputs: [Output { ..p, datum: NoDatum }] },
  )
}

test settle_whole_fill_keeps_deposit_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      outputs: [payout(out_ref(0), owner_address(), usd_value(owed_whole))],
    },
  )
}

test settle_whole_fill_keeps_leftover_token_fails() fail {
  // The order also held a stray token; the payout must return it.
  let value = order_value(sell_ada(), sell_amount)
    |> assets.add(usd_policy, "junk", 1)
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      inputs: [order_input(0, sell_ada(), value)],
    },
  )
}

test settle_extra_order_without_payout_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      inputs: [
        ada_order_input(0),
        order_input(1, sell_usd(), order_value(sell_usd(), sell_amount)),
      ],
    },
  )
}

test settle_foreign_datum_fails() fail {
  let junk: Data = 42
  let foreign = Input {
    output_reference: out_ref(1),
    output: Output {
      address: klok_address(),
      value: from_lovelace(5_000_000),
      datum: InlineDatum(junk),
      reference_script: None,
    },
  }
  run_batch(
    ada_usd(1, 1),
    Transaction { ..whole_fill_tx(), inputs: [ada_order_input(0), foreign] },
  )
}

test settle_one_payout_two_orders_fails() fail {
  // Two identical orders; one payout, tagged for the first.
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      inputs: [ada_order_input(0), ada_order_input(1)],
    },
  )
}

test settle_two_identical_orders() {
  let pay = from_lovelace(deposit) |> assets.merge(usd_value(owed_whole))
  let tx = settle_tx(
    [ada_order_input(0), ada_order_input(1)],
    [
      payout(out_ref(0), owner_address(), pay),
      payout(out_ref(1), owner_address(), pay),
    ],
    t_mid,
    params(False, 0),
  )
  run_batch(ada_usd(1, 1), tx)
}

test settle_ignores_non_klok_inputs() {
  let tx = whole_fill_tx()
  let wallet = Input {
    output_reference: out_ref(7),
    output: plain(solver_address(), usd_value(owed_whole)),
  }
  run_batch(ada_usd(1, 1), Transaction { ..tx, inputs: [wallet, ..tx.inputs] })
}

// ------------------------------ Partial fills ---------------------------------

test partial_fill_valid() {
  run_batch(ada_usd(1, 1), partial_fill_tx(faithful_remainder()))
}

test partial_changed_terms_fails() fail {
  let order = OrderDatum { ..sell_ada(), price_min: 1 }
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(
      remainder(order, out_ref(0), order_value(order, 600_000_000)),
    ),
  )
}

test partial_without_back_reference_fails() fail {
  // A copy of the input datum (prev_input = None) is not a remainder, so the
  // fill counts as whole and the payout is short.
  let datum: Data = sell_ada()
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(
      Output { ..faithful_remainder(), datum: InlineDatum(datum) },
    ),
  )
}

test partial_changed_stake_fails() fail {
  let staked = Address {
    ..klok_address(),
    stake_credential: Some(address.Inline(VerificationKey(owner_key))),
  }
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(Output { ..faithful_remainder(), address: staked }),
  )
}

test partial_skimmed_remainder_fails() fail {
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(
      remainder(
        sell_ada(),
        out_ref(0),
        from_lovelace(600_000_000 + deposit - 1),
      ),
    ),
  )
}

fn usd_partial_tx(rem_ada: Int) -> Transaction {
  // 400 of 1 000 tUSD at 1.00 tUSD/ADA, less 0.30%: 398.8 ADA.
  let order = sell_usd()
  settle_tx(
    [order_input(0, order, order_value(order, 1_000_000_000))],
    [
      payout(out_ref(0), owner_address(), from_lovelace(398_800_000)),
      remainder(
        order,
        out_ref(0),
        from_lovelace(rem_ada) |> assets.merge(usd_value(600_000_000)),
      ),
    ],
    t_mid,
    params(False, 0),
  )
}

test partial_usd_order_valid() {
  run_batch(ada_usd(1, 1), usd_partial_tx(deposit))
}

test partial_skimmed_deposit_fails() fail {
  // Selling tUSD: the deposit is the only ADA and must stay.
  run_batch(ada_usd(1, 1), usd_partial_tx(deposit - 1))
}

test partial_zero_fill_fails() fail {
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(
      remainder(sell_ada(), out_ref(0), order_value(sell_ada(), sell_amount)),
    ),
  )
}

test partial_dust_remainder_fails() fail {
  // 9 ADA left, below the 10 ADA minimum fill.
  let tx = settle_tx(
    [ada_order_input(0)],
    [
      payout(out_ref(0), owner_address(), usd_value(988_027_000)),
      remainder(sell_ada(), out_ref(0), order_value(sell_ada(), 9_000_000)),
    ],
    t_mid,
    params(False, 0),
  )
  run_batch(ada_usd(1, 1), tx)
}

test partial_one_remainder_two_orders_fails() fail {
  // Two identical orders, each with a payout, but only the first has a
  // remainder: the second counts as a whole fill and its payout is short.
  let tx = settle_tx(
    [ada_order_input(0), ada_order_input(1)],
    [
      payout(out_ref(0), owner_address(), usd_value(398_800_000)),
      payout(out_ref(1), owner_address(), usd_value(398_800_000)),
      faithful_remainder(),
    ],
    t_mid,
    params(False, 0),
  )
  run_batch(ada_usd(1, 1), tx)
}

// -------------------------------- Protocol fee --------------------------------

test fee_paid() {
  // 5 bps of 1 000 tUSD is 0.5 tUSD.
  run_batch(
    ada_usd(1, 1),
    with_fee(
      whole_fill_tx(),
      5,
      from_lovelace(1_000_000) |> assets.merge(usd_value(500_000)),
    ),
  )
}

test fee_short_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_fee(
      whole_fill_tx(),
      5,
      from_lovelace(1_000_000) |> assets.merge(usd_value(499_999)),
    ),
  )
}

test fee_with_datum_does_not_count() fail {
  let tx = with_fee(whole_fill_tx(), 5, usd_value(500_000))
  expect [fee_out, ..rest] = tx.outputs
  let tag: Data = out_ref(0)
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..tx,
      outputs: [Output { ..fee_out, datum: InlineDatum(tag) }, ..rest],
    },
  )
}

test fee_with_foreign_token_does_not_count() fail {
  let tx = with_fee(
    whole_fill_tx(),
    5,
    from_lovelace(1_000_000) |> assets.merge(usd_value(500_000)),
  )
  expect [fee_out, ..rest] = tx.outputs
  run_batch(
    ada_usd(1, 1),
    Transaction { ..tx, outputs: [with_junk(fee_out), ..rest] },
  )
}

test fee_missing_treasury_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      reference_inputs: [settings_input(params(False, 5))],
    },
  )
}

test fee_rate_above_cap_fails() fail {
  run_batch(
    ada_usd(1, 1),
    with_fee(whole_fill_tx(), 101, usd_value(10_100_000)),
  )
}

test fee_at_cap() {
  run_batch(
    ada_usd(1, 1),
    with_fee(whole_fill_tx(), 100, usd_value(10_000_000)),
  )
}

test fee_zero_rate_needs_no_output() {
  run_batch(ada_usd(1, 1), whole_fill_tx())
}

// ------------------------------ Output hygiene --------------------------------

test remainder_reference_script_fails() fail {
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(
      Output { ..faithful_remainder(), reference_script: Some(klok_hash) },
    ),
  )
}

test remainder_foreign_token_fails() fail {
  let rem = faithful_remainder()
  run_batch(
    ada_usd(1, 1),
    partial_fill_tx(
      Output { ..rem, value: rem.value |> assets.add(usd_policy, "junk", 1) },
    ),
  )
}

test payout_foreign_token_fails() fail {
  // Partial fill: the owner's own ADA would carry the junk's ledger minimum.
  let tx = partial_fill_tx(faithful_remainder())
  expect [pay, ..rest] = tx.outputs
  run_batch(
    ada_usd(1, 1),
    Transaction { ..tx, outputs: [with_junk(pay), ..rest] },
  )
}

test whole_payout_foreign_token_fails() fail {
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      outputs: [with_junk(whole_payout(owed_whole))],
    },
  )
}

test whole_payout_reference_script_fails() fail {
  let p = whole_payout(owed_whole)
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      outputs: [Output { ..p, reference_script: Some(klok_hash) }],
    },
  )
}

test whole_payout_returns_leftover_token() {
  // The order itself held the stray token, so the payout must return it.
  let value = order_value(sell_ada(), sell_amount)
    |> assets.add(usd_policy, "junk", 1)
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..whole_fill_tx(),
      inputs: [order_input(0, sell_ada(), value)],
      outputs: [with_junk(whole_payout(owed_whole))],
    },
  )
}

test ada_top_up_passes() {
  let rem = faithful_remainder()
  let tx = settle_tx(
    [ada_order_input(0)],
    [
      payout(
        out_ref(0),
        owner_address(),
        from_lovelace(1_500_000) |> assets.merge(usd_value(398_800_000)),
      ),
      Output { ..rem, value: rem.value |> assets.add("", "", 1_000_000) },
    ],
    t_mid,
    params(False, 0),
  )
  run_batch(ada_usd(1, 1), tx)
}

// ----------------------------- Two-sided batches ------------------------------

/// An ADA seller and a tUSD seller crossing at 1.00, each filled whole.
fn two_sided_tx(usd_owed: Int, ada_owed: Int) -> Transaction {
  let usd_order = sell_usd()
  settle_tx(
    [
      ada_order_input(0),
      order_input(1, usd_order, order_value(usd_order, 1_000_000_000)),
    ],
    [
      whole_payout(usd_owed),
      payout(out_ref(1), owner_address(), from_lovelace(deposit + ada_owed)),
    ],
    t_mid,
    params(False, 0),
  )
}

test two_sided_batch_one_price() {
  run_batch(ada_usd(1, 1), two_sided_tx(owed_whole, 997_000_000))
}

test two_sided_underpaid_fails() fail {
  // The tUSD seller is paid as if at 1.01 tUSD/ADA, the ADA seller at 1.00.
  run_batch(ada_usd(1, 1), two_sided_tx(owed_whole, 987_129_000))
}

test two_sided_foreign_pair_fails() fail {
  let eur = OrderDatum {
    ..sell_usd(),
    sell: Asset { policy: usd_policy, name: "tEUR" },
  }
  let tx = two_sided_tx(owed_whole, 997_000_000)
  run_batch(
    ada_usd(1, 1),
    Transaction {
      ..tx,
      inputs: [
        ada_order_input(0),
        order_input(1, eur, order_value(eur, 1_000_000_000)),
      ],
    },
  )
}

test two_sided_fee_per_buy_asset() {
  // 5 bps: 0.5 tUSD from the ADA seller's fill, 0.5 ADA from the tUSD seller's.
  run_batch(
    ada_usd(1, 1),
    with_fee(
      two_sided_tx(owed_whole, 997_000_000),
      5,
      from_lovelace(500_000) |> assets.merge(usd_value(500_000)),
    ),
  )
}

/// A partial fill of the default order, in lovelace.
fn fill_fuzzer() -> Fuzzer<Int> {
  fuzz.int_between(10_000_000, sell_amount - 10_000_000)
}

test prop_partial_fill_conserves(f via fill_fuzzer()) {
  // Sold plus remaining equals the original amount; the deposit is unchanged.
  let rem = remainder(
    sell_ada(),
    out_ref(0),
    order_value(sell_ada(), sell_amount - f),
  )
  let tx = settle_tx(
    [ada_order_input(0)],
    [
      payout(out_ref(0), owner_address(), usd_value(curve.owed(f, 1, 1, 30))),
      rem,
    ],
    t_mid,
    params(False, 0),
  )
  let remaining = settle.available(rem.value, sell_ada())
  and {
    run_batch(ada_usd(1, 1), tx),
    f + remaining == sell_amount,
    assets.lovelace_of(rem.value) - remaining == deposit,
  }
}
