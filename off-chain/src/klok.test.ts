import { deserializeDatum, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA,
  type Asset,
  type Clearing,
  limit,
  meetsLimit,
  type OrderDatum,
  orderData,
  orderOf,
  owed,
  protocolFee,
  rate,
  settingsValueData,
  settingsValueOf,
  termsProblem,
  vestedQuantity,
} from "./klok.js";

// The vectors below are the Aiken unit tests in on-chain/lib/klok/curve.ak and
// on-chain/validators/klok.ak, number for number: the off-chain math must agree
// with the validator exactly.

const USD: Asset = { policy: "33".repeat(28), name: "74555344" };
const OWNER = "addr_test1vpzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q5drxww";

const order = (o: Partial<OrderDatum> = {}): OrderDatum => ({
  owner: { type: "key", hash: "44".repeat(28) },
  payout: OWNER,
  sell: ADA,
  buy: USD,
  priceStart: 1050n,
  priceMin: 900n,
  priceDenom: 1000n,
  decayStart: 0n,
  decayEnd: 600_000n,
  expiry: 1_000_000n,
  maxFeeBps: 30n,
  minFill: 10_000_000n,
  deposit: 2_000_000n,
  prevInput: null,
  ...o,
});

describe("curve (on-chain/lib/klok/curve.ak)", () => {
  it("limit_before_window_is_start", () => {
    expect(limit(1050n, 900n, 1000n, 2000n, 0n)).toBe(1050n);
    expect(limit(1050n, 900n, 1000n, 2000n, 1000n)).toBe(1050n);
  });
  it("limit_after_window_is_min", () => {
    expect(limit(1050n, 900n, 1000n, 2000n, 2000n)).toBe(900n);
    expect(limit(1050n, 900n, 1000n, 2000n, 9999n)).toBe(900n);
  });
  it("limit_midway", () => expect(limit(1050n, 900n, 0n, 600_000n, 300_000n)).toBe(975n));
  it("limit_rounds_up", () => expect(limit(1000n, 900n, 0n, 3n, 1n)).toBe(967n));
  it("limit_empty_window_never_divides_by_zero", () => {
    expect(limit(1000n, 900n, 5n, 5n, 4n)).toBe(1000n);
    expect(limit(1000n, 900n, 5n, 5n, 5n)).toBe(1000n);
    expect(limit(1000n, 900n, 5n, 5n, 6n)).toBe(900n);
  });
  it("rate_inverts_for_quote_seller", () => {
    const c: Clearing = { base: ADA, quote: USD, priceNum: 1n, priceDen: 2n };
    expect(rate(ADA, USD, c)).toEqual([1n, 2n]);
    expect(rate(USD, ADA, c)).toEqual([2n, 1n]);
    expect(rate(ADA, ADA, c)).toBeNull();
  });
  it("owed_rounds_up", () => {
    expect(owed(1000n, 1n, 3n, 0n)).toBe(334n);
    expect(owed(900n, 1n, 3n, 0n)).toBe(300n);
  });
  it("owed_applies_max_fee", () => expect(owed(10_000n, 1n, 1n, 30n)).toBe(9_970n));
  it("protocol_fee_rounds_up", () => {
    expect(protocolFee(10_000n, 1n, 1n, 5n)).toBe(5n);
    expect(protocolFee(10_001n, 1n, 1n, 5n)).toBe(6n);
    expect(protocolFee(10_000n, 1n, 1n, 0n)).toBe(0n);
  });
  it("vested_quantity floors", () => expect(vestedQuantity(100n, 0n, 3n, 1n)).toBe(33n));
});

describe("settlement vectors (on-chain/validators/klok.ak)", () => {
  it("whole fill owes 997 tUSD for 1 000 ADA at 1.00", () =>
    expect(owed(1_000_000_000n, 1n, 1n, 30n)).toBe(997_000_000n));
  it("settle_at_limit_exactly / settle_just_below_limit_fails", () => {
    expect(meetsLimit(order(), 902_709n, 1_000_000n, 600_000n)).toBe(true);
    expect(meetsLimit(order(), 902_708n, 1_000_000n, 600_000n)).toBe(false);
  });
  it("settle_price_below_limit_fails: 1.00 at t = 0", () =>
    expect(meetsLimit(order(), 1n, 1n, 0n)).toBe(false));
  it("partial fill of 400 ADA owes 398.8 tUSD", () =>
    expect(owed(400_000_000n, 1n, 1n, 30n)).toBe(398_800_000n));
  it("fee_paid: 5 bps of 1 000 tUSD is 0.5 tUSD", () =>
    expect(protocolFee(1_000_000_000n, 1n, 1n, 5n)).toBe(500_000n));
});

describe("datum codecs", () => {
  const roundTrip = (o: OrderDatum) =>
    orderOf(deserializeDatum(serializeData(orderData(o), "Mesh")), 0);

  it("round-trips an order", () => expect(roundTrip(order())).toEqual(order()));
  it("round-trips a remainder with a back reference and a script owner", () => {
    const o = order({
      owner: { type: "script", hash: "77".repeat(28) },
      sell: USD,
      buy: ADA,
      prevInput: { txHash: "ab".repeat(32), outputIndex: 3 },
    });
    expect(roundTrip(o)).toEqual(o);
  });
  it("round-trips a staked payout address", () => {
    const staked =
      "addr_test1qpzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3yenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvenxvs06qslm";
    expect(roundTrip(order({ payout: staked })).payout).toBe(staked);
  });
  it("rejects data that is not an order", () => {
    expect(() => orderOf(deserializeDatum(serializeData(42, "Mesh")), 0)).toThrow();
  });
  it("round-trips the Settings value", () => {
    const p = { paused: true, feeBps: 5n, treasury: OWNER };
    expect(settingsValueOf(deserializeDatum(serializeData(settingsValueData(p), "Mesh")), 0)).toEqual(p);
  });
});

describe("builder term checks (order-lifecycle)", () => {
  it.each<[string, Partial<OrderDatum>, RegExp]>([
    ["non-positive denominator", { priceDenom: 0n }, /denominator/],
    ["non-positive minimum price", { priceStart: 0n, priceMin: 0n }, /minimum price 0/],
    ["start below minimum", { priceStart: 900n, priceMin: 1050n }, /start price 900 is below minimum price 1050/],
    ["decay end not after start", { decayEnd: 0n }, /decay end/],
    ["expiry not after decay start", { expiry: 0n }, /expiry/],
    ["same assets", { buy: ADA }, /differ/],
    ["fee of 100%", { maxFeeBps: 10_000n }, /maximum fee/],
    ["non-positive minimum fill", { minFill: 0n }, /minimum fill/],
  ])("refuses %s", (_, change, message) => {
    expect(termsProblem(order(change))).toMatch(message);
  });
  it("refuses an amount below the minimum fill", () =>
    expect(termsProblem(order(), 9_999_999n)).toMatch(/below the minimum fill/));
  it("accepts well-formed terms", () => expect(termsProblem(order(), 1_000_000_000n)).toBeNull());
});
