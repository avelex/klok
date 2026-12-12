//// Price arithmetic of klok (spec §5). Integer only; every rounding favours the
//// owner of the order.

use aiken/fuzz
use contracts_library/vesting/linear.{vested_quantity}
use klok/types.{Asset, Clearing, OrderDatum, bps}

/// The order's limit at time `t`, in buy units per `price_denom` sell units.
/// Falls linearly from `price_start` to `price_min` over the decay window. The
/// drop is floored, so the limit is rounded up.
pub fn limit(
  price_start: Int,
  price_min: Int,
  decay_start: Int,
  decay_end: Int,
  t: Int,
) -> Int {
  price_start - vested_quantity(
    price_start - price_min,
    decay_start,
    decay_end,
    t,
  )
}

/// The order's rate at the clearing price as `(r_n, r_d)` buy units per sell
/// unit, or `None` when the order does not trade the declared pair (R17).
pub fn rate(sell: Asset, buy: Asset, clearing: Clearing) -> Option<(Int, Int)> {
  if sell == clearing.base && buy == clearing.quote {
    Some((clearing.price_num, clearing.price_den))
  } else if sell == clearing.quote && buy == clearing.base {
    Some((clearing.price_den, clearing.price_num))
  } else {
    None
  }
}

/// The rate net of the order's maximum fee is no worse than its limit at `t`
/// (R20).
pub fn meets_limit(datum: OrderDatum, r_n: Int, r_d: Int, t: Int) -> Bool {
  let current = limit(
    datum.price_start,
    datum.price_min,
    datum.decay_start,
    datum.decay_end,
    t,
  )
  r_n * ( bps - datum.max_fee_bps ) * datum.price_denom >= current * r_d * bps
}

/// `ceil(a / b)` for `a >= 0`, `b > 0`.
pub fn ceil_div(a: Int, b: Int) -> Int {
  ( a + b - 1 ) / b
}

/// The least payout, in buy units, for a fill of `f` sell units (R26).
pub fn owed(f: Int, r_n: Int, r_d: Int, max_fee_bps: Int) -> Int {
  ceil_div(f * r_n * ( bps - max_fee_bps ), r_d * bps)
}

/// The protocol fee, in buy units, for a fill of `f` sell units (R27).
pub fn protocol_fee(f: Int, r_n: Int, r_d: Int, fee_bps: Int) -> Int {
  ceil_div(f * r_n * fee_bps, r_d * bps)
}

// --------------------------------- TESTS --------------------------------------

test limit_before_window_is_start() {
  limit(1050, 900, 1000, 2000, 0) == 1050 && limit(1050, 900, 1000, 2000, 1000) == 1050
}

test limit_after_window_is_min() {
  limit(1050, 900, 1000, 2000, 2000) == 900 && limit(
    1050,
    900,
    1000,
    2000,
    9999,
  ) == 900
}

test limit_midway() {
  // 1.05 to 0.90 over ten minutes, five minutes in: 0.975 (spec §5.1).
  limit(1050, 900, 0, 600_000, 300_000) == 975
}

test limit_rounds_up() {
  // A drop of 100 over 3 ms, 1 ms in: 33.33 dropped, the limit is 967 not 966.
  limit(1000, 900, 0, 3, 1) == 967
}

test limit_empty_window_never_divides_by_zero() {
  limit(1000, 900, 5, 5, 4) == 1000 && limit(1000, 900, 5, 5, 5) == 1000 && limit(
    1000,
    900,
    5,
    5,
    6,
  ) == 900
}

test rate_inverts_for_quote_seller() {
  let ada = Asset { policy: "", name: "" }
  let usd = Asset { policy: #"aa", name: "tUSD" }
  let c = Clearing { base: ada, quote: usd, price_num: 1, price_den: 2 }
  rate(ada, usd, c) == Some((1, 2)) && rate(usd, ada, c) == Some((2, 1)) && rate(
    ada,
    ada,
    c,
  ) == None
}

test owed_rounds_up() {
  // 1000 units at 1/3 with no fee owe 333.33, so 334.
  owed(1000, 1, 3, 0) == 334 && owed(900, 1, 3, 0) == 300
}

test owed_applies_max_fee() {
  // 10 000 units at 1.0 with a 30 bps tolerance owe 9 970.
  owed(10_000, 1, 1, 30) == 9_970
}

test protocol_fee_rounds_up() {
  // 5 bps of 10 000 is exactly 5; of 10 001 it is 5.0005, so 6.
  protocol_fee(10_000, 1, 1, 5) == 5 && protocol_fee(10_001, 1, 1, 5) == 6 && protocol_fee(
    10_000,
    1,
    1,
    0,
  ) == 0
}

/// Random well-formed curve: start >= min > 0, any window, two ordered times.
fn curve_fuzzer() -> Fuzzer<(Int, Int, Int, Int, Int, Int)> {
  let price_min <- fuzz.and_then(fuzz.int_between(1, 1_000_000))
  let spread <- fuzz.and_then(fuzz.int_between(0, 1_000_000))
  let decay_start <- fuzz.and_then(fuzz.int_between(0, 1_000_000))
  let window <- fuzz.and_then(fuzz.int_between(-10, 1_000_000))
  let t1 <- fuzz.and_then(fuzz.int_between(-10, 3_000_000))
  let gap <- fuzz.map(fuzz.int_between(0, 1_000_000))
  (
    price_min + spread,
    price_min,
    decay_start,
    decay_start + window,
    t1,
    t1 + gap,
  )
}

test prop_limit_never_rises(c via curve_fuzzer()) {
  let (start, min, ds, de, t1, t2) = c
  limit(start, min, ds, de, t2) <= limit(start, min, ds, de, t1)
}

test prop_limit_within_bounds(c via curve_fuzzer()) {
  let (start, min, ds, de, t, _) = c
  let l = limit(start, min, ds, de, t)
  min <= l && l <= start
}

/// Random fill, rate and fee tolerance.
fn payout_fuzzer() -> Fuzzer<(Int, Int, Int, Int)> {
  let f <- fuzz.and_then(fuzz.int_between(1, 1_000_000_000_000))
  let r_n <- fuzz.and_then(fuzz.int_between(1, 1_000_000_000))
  let r_d <- fuzz.and_then(fuzz.int_between(1, 1_000_000_000))
  let fee <- fuzz.map(fuzz.int_between(0, 9_999))
  (f, r_n, r_d, fee)
}

test prop_owed_never_below_exact(p via payout_fuzzer()) {
  // owed * r_d * bps >= f * r_n * (bps - fee): never below the exact rational
  // amount, and less than one unit above it.
  let (f, r_n, r_d, fee) = p
  let o = owed(f, r_n, r_d, fee)
  let exact_num = f * r_n * ( bps - fee )
  let den = r_d * bps
  o * den >= exact_num && ( o - 1 ) * den < exact_num
}
