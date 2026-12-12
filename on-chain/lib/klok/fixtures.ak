//// Test fixtures: a mock deployment, orders and transactions. Used by the
//// tests in `validators/`; nothing here is compiled into a validator.

use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Script, from_script, from_verification_key}
use cardano/assets.{Assets, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use klok/types.{Asset, Clearing, KlokParams, OrderDatum, ProtocolSettings}

pub const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_name = "settings"

pub const klok_hash =
  #"22222222222222222222222222222222222222222222222222222222"

pub const usd_policy =
  #"33333333333333333333333333333333333333333333333333333333"

pub const owner_key =
  #"44444444444444444444444444444444444444444444444444444444"

pub const stranger_key =
  #"55555555555555555555555555555555555555555555555555555555"

pub const treasury_key =
  #"66666666666666666666666666666666666666666666666666666666"

pub const owner_script =
  #"77777777777777777777777777777777777777777777777777777777"

pub const solver_key =
  #"88888888888888888888888888888888888888888888888888888888"

pub fn ada() -> Asset {
  Asset { policy: "", name: "" }
}

pub fn usd() -> Asset {
  Asset { policy: usd_policy, name: "tUSD" }
}

pub fn klok_address() -> Address {
  from_script(klok_hash)
}

pub fn owner_address() -> Address {
  from_verification_key(owner_key)
}

pub fn treasury() -> Address {
  from_verification_key(treasury_key)
}

pub fn solver_address() -> Address {
  from_verification_key(solver_key)
}

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// 1 000 ADA for sale.
pub const sell_amount = 1_000_000_000

/// 2 ADA never for sale.
pub const deposit = 2_000_000

/// An order selling 1 000 ADA for tUSD: limit 1.05 tUSD/ADA falling to 0.90
/// over ten minutes from t = 0, expiry at t = 1 000 000, up to 0.30% fees,
/// minimum fill 10 ADA.
pub fn sell_ada() -> OrderDatum {
  OrderDatum {
    owner: address.VerificationKey(owner_key),
    payout: owner_address(),
    sell: ada(),
    buy: usd(),
    price_start: 1050,
    price_min: 900,
    price_denom: 1000,
    decay_start: 0,
    decay_end: 600_000,
    expiry: 1_000_000,
    max_fee_bps: 30,
    min_fill: 10_000_000,
    deposit,
    prev_input: None,
  }
}

/// An order selling tUSD for ADA: limit 1.00 ADA per tUSD falling to 0.90
/// over the same window, deposit 2 ADA.
pub fn sell_usd() -> OrderDatum {
  OrderDatum {
    ..sell_ada(),
    sell: usd(),
    buy: ada(),
    price_start: 1_000_000,
    price_min: 900_000,
    price_denom: 1_000_000,
  }
}

/// The value an order holds: the amount for sale plus the deposit.
pub fn order_value(order: OrderDatum, amount: Int) -> Assets {
  if order.sell == ada() {
    from_lovelace(amount + order.deposit)
  } else {
    from_lovelace(order.deposit)
      |> assets.add(order.sell.policy, order.sell.name, amount)
  }
}

pub fn order_input(index: Int, order: OrderDatum, value: Assets) -> Input {
  let datum: Data = order
  Input {
    output_reference: out_ref(index),
    output: Output {
      address: klok_address(),
      value,
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

/// The default order input: `sell_ada()` holding 1 000 ADA plus its deposit.
pub fn ada_order_input(index: Int) -> Input {
  order_input(index, sell_ada(), order_value(sell_ada(), sell_amount))
}

/// The payout of the order input `ref`.
pub fn payout(ref: OutputReference, to: Address, value: Assets) -> Output {
  let tag: Data = ref
  Output { address: to, value, datum: InlineDatum(tag), reference_script: None }
}

/// The remainder of `order` spent at `ref`.
pub fn remainder(
  order: OrderDatum,
  ref: OutputReference,
  value: Assets,
) -> Output {
  let next: Data = OrderDatum { ..order, prev_input: Some(ref) }
  Output {
    address: klok_address(),
    value,
    datum: InlineDatum(next),
    reference_script: None,
  }
}

pub fn treasury_output(value: Assets) -> Output {
  Output { address: treasury(), value, datum: NoDatum, reference_script: None }
}

pub fn params(paused: Bool, fee_bps: Int) -> KlokParams {
  KlokParams { paused, fee_bps, treasury: treasury() }
}

/// The Settings UTxO as a reference input, holding `value`.
pub fn settings_input(params: KlokParams) -> Input {
  let current: Data = ProtocolSettings { params }
  Input {
    output_reference: out_ref(99),
    output: Output {
      address: from_script(settings_policy),
      value: from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// Settings-shaped data at a UTxO without the Settings NFT.
pub fn forged_settings_input(params: KlokParams) -> Input {
  let input = settings_input(params)
  Input {
    ..input,
    output: Output { ..input.output, value: from_lovelace(2_000_000) },
  }
}

/// A clearing price in tUSD per ADA, `num / den`.
pub fn ada_usd(num: Int, den: Int) -> Clearing {
  Clearing { base: ada(), quote: usd(), price_num: num, price_den: den }
}

pub fn validity(from: Int, until: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(from), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(until),
      is_inclusive: False,
    },
  }
}

/// A settlement: `inputs` and `outputs`, valid in `[t, t + 60 000)`, with the
/// klok withdrawal and the Settings reference input.
pub fn settle_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  t: Int,
  params: KlokParams,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    reference_inputs: [settings_input(params)],
    withdrawals: [Pair(Script(klok_hash), 0)],
    validity_range: validity(t, t + 60_000),
  }
}

/// tUSD as assets.
pub fn usd_value(quantity: Int) -> Assets {
  from_asset(usd_policy, "tUSD", quantity)
}
