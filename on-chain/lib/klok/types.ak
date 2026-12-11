//// Data shared by the klok validator, its tests and the off-chain code (through
//// the blueprint). See `spec/klok.md` §4.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// One asset class. ADA is `Asset { policy: "", name: "" }`.
pub type Asset {
  policy: PolicyId,
  name: AssetName,
}

/// The inline datum of an order. The amount for sale is not stored: it is the
/// quantity of `sell` held by the UTxO, less `deposit` when `sell` is ADA.
pub type OrderDatum {
  owner: Credential,
  payout: Address,
  sell: Asset,
  buy: Asset,
  /// Limit at or before `decay_start`, in buy units per `price_denom` sell units.
  price_start: Int,
  /// Limit at or after `decay_end`.
  price_min: Int,
  price_denom: Int,
  /// POSIX milliseconds.
  decay_start: Int,
  decay_end: Int,
  expiry: Int,
  /// Total fee the owner tolerates, in basis points.
  max_fee_bps: Int,
  /// Smallest fill and smallest remainder, in sell units.
  min_fill: Int,
  /// Lovelace that is never for sale.
  deposit: Int,
  /// `None` at creation; the order input a remainder continues.
  prev_input: Option<OutputReference>,
}

/// Spend redeemer of an order.
pub type OrderAction {
  /// The owner takes the order back.
  Cancel
  /// The order is settled; the withdraw handler checks it.
  Settle
}

/// Withdraw redeemer: the pair and the one clearing price of the batch,
/// `price_num / price_den` quote units per base unit.
pub type Clearing {
  base: Asset,
  quote: Asset,
  price_num: Int,
  price_den: Int,
}

/// Protocol parameters held in the Settings UTxO.
pub type KlokParams {
  paused: Bool,
  fee_bps: Int,
  treasury: Address,
}

/// The Settings value. A single-field record, the shape the library's typed
/// Settings validator requires.
pub type ProtocolSettings {
  params: KlokParams,
}

/// Hard cap on the protocol fee rate: 1%.
pub const max_protocol_fee_bps = 100

/// The basis-point denominator.
pub const bps = 10_000
