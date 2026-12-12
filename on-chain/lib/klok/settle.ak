//// The rules of klok (spec §6). The validator in `validators/klok.ak` is a thin
//// wrapper over these functions.

use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite}
use cardano/address.{Credential}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use contracts_library/authorization
use klok/curve
use klok/types.{
  Asset, Clearing, KlokParams, OrderDatum, bps, max_protocol_fee_bps,
}
use protocol_settings

/// R1: the owner takes the order back. Reads nothing but the datum, the
/// signatories and the withdrawals, so it works paused or not, with or without
/// Settings.
pub fn validate_cancel(datum: Data, tx: Transaction) -> Bool {
  expect order: OrderDatum = datum
  authorization.is_authorized(order.owner, tx.extra_signatories, tx.withdrawals)
}

/// R2: an order spent with `Settle` needs the klok withdraw handler to run in
/// the same transaction; that handler checks every order.
pub fn validate_settle_spend(own_ref: OutputReference, tx: Transaction) -> Bool {
  expect Some(own) = transaction.find_input(tx.inputs, own_ref)
  pairs.has_key(tx.withdrawals, own.output.address.payment_credential)
}

/// R10–R28: the settlement of a batch. `own` is the klok script credential the
/// withdrawal runs for.
pub fn validate_batch(
  own: Credential,
  clearing: Clearing,
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  // R11, R12, R13
  let KlokParams { paused, fee_bps, treasury } = protocol_settings.read(
    tx,
    settings_policy,
    settings_token_name,
  )
  expect !paused
  expect fee_bps >= 0 && fee_bps <= max_protocol_fee_bps
  // R14
  expect clearing.base != clearing.quote
  expect clearing.price_num > 0 && clearing.price_den > 0
  // R15
  expect Finite(t) = tx.validity_range.lower_bound.bound_type
  expect Finite(u) = tx.validity_range.upper_bound.bound_type
  // R16: every klok input is an order of this batch.
  let fees = list.foldl(
    tx.inputs,
    assets.zero,
    fn(input, acc) {
      if input.output.address.payment_credential == own {
        assets.merge(
          acc,
          settle_order(input, clearing, fee_bps, t, u, tx.outputs),
        )
      } else {
        acc
      }
    },
  )
  // R27: the protocol fee, summed per buy asset, reaches the treasury.
  let paid = list.foldl(
    tx.outputs,
    assets.zero,
    fn(output, acc) {
      if output.address == treasury && output.datum == NoDatum && holds_only(
        output,
        fees,
      ) {
        assets.merge(acc, output.value)
      } else {
        acc
      }
    },
  )
  covers(paid, fees)
}

/// Check one order of the batch and return the protocol fee it owes.
fn settle_order(
  input: Input,
  clearing: Clearing,
  fee_bps: Int,
  t: Int,
  u: Int,
  outputs: List<Output>,
) -> Assets {
  let Input { output_reference: own_ref, output: own } = input
  // R16: an inline order datum.
  expect InlineDatum(raw) = own.datum
  expect order: OrderDatum = raw
  // R18, R17, R19, R20
  expect well_formed(order)
  expect Some((r_n, r_d)) = curve.rate(order.sell, order.buy, clearing)
  expect u <= order.expiry
  expect curve.meets_limit(order, r_n, r_d, t)
  // R21: the payout carries the order's out ref.
  let tag: Data = own_ref
  expect Some(payout) = list.find(
    outputs,
    fn(o) { o.address == order.payout && o.datum == InlineDatum(tag) },
  )
  // R22: the remainder carries the same terms and points back at this input.
  let next: Data = OrderDatum { ..order, prev_input: Some(own_ref) }
  let remainder = list.find(
    outputs,
    fn(o) { o.address == own.address && o.datum == InlineDatum(next) },
  )
  let Asset { policy: sell_policy, name: sell_name } = order.sell
  let Asset { policy: buy_policy, name: buy_name } = order.buy
  let f = when remainder is {
    Some(rem) -> {
      // R23
      let f = assets.quantity_of(own.value, sell_policy, sell_name) - assets.quantity_of(
        rem.value,
        sell_policy,
        sell_name,
      )
      // R24
      expect f >= order.min_fill
      expect available(rem.value, order) >= order.min_fill
      // R25
      expect is_clean(rem, order.sell)
      expect
        covers(rem.value, assets.add(own.value, sell_policy, sell_name, -f))
      // R26
      expect
        assets.quantity_of(payout.value, buy_policy, buy_name) >= curve.owed(
          f,
          r_n,
          r_d,
          order.max_fee_bps,
        )
      expect is_clean(payout, order.buy)
      f
    }
    None -> {
      // R23, R24
      let f = available(own.value, order)
      expect f >= order.min_fill
      // R26: the payout also returns the deposit and everything unsold.
      let required = own.value
        |> assets.add(sell_policy, sell_name, -f)
        |> assets.add(
            buy_policy,
            buy_name,
            curve.owed(f, r_n, r_d, order.max_fee_bps),
          )
      expect covers(payout.value, required)
      expect holds_only(payout, required)
      f
    }
  }
  assets.from_asset(
    buy_policy,
    buy_name,
    curve.protocol_fee(f, r_n, r_d, fee_bps),
  )
}

/// R5: terms settlement accepts.
pub fn well_formed(order: OrderDatum) -> Bool {
  and {
    order.price_denom > 0,
    order.price_min > 0,
    order.price_start >= order.price_min,
    order.max_fee_bps >= 0,
    order.max_fee_bps < bps,
    order.min_fill > 0,
    order.deposit >= 0,
    order.sell != order.buy,
  }
}

/// The amount for sale held by `value` under the order's terms.
pub fn available(value: Assets, order: OrderDatum) -> Int {
  let Asset { policy, name } = order.sell
  let held = assets.quantity_of(value, policy, name)
  if policy == assets.ada_policy_id {
    held - order.deposit
  } else {
    held
  }
}

/// `have` holds at least every quantity in `need` (R28: more is fine).
pub fn covers(have: Assets, need: Assets) -> Bool {
  assets.reduce(
    need,
    True,
    fn(policy, name, quantity, ok) {
      ok && assets.quantity_of(have, policy, name) >= quantity
    },
  )
}

/// R25, R26: `output` holds only ADA and `asset`, and no reference script.
fn is_clean(output: Output, asset: Asset) -> Bool {
  output.reference_script == None && assets.reduce(
    output.value,
    True,
    fn(policy, name, _, ok) {
      ok && (
        policy == assets.ada_policy_id || policy == asset.policy && name == asset.name
      )
    },
  )
}

/// R26, R27: `output` holds only ADA and assets that `allowed` holds, and no
/// reference script.
fn holds_only(output: Output, allowed: Assets) -> Bool {
  output.reference_script == None && assets.reduce(
    output.value,
    True,
    fn(policy, name, _, ok) {
      ok && (
        policy == assets.ada_policy_id || assets.quantity_of(
          allowed,
          policy,
          name,
        ) > 0
      )
    },
  )
}
