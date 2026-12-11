import { type OrderDatum, owed } from "klok-off-chain";
import { describe, expect, it } from "vitest";

import { betterBy, ownerPrice } from "./price";

const ADA = { policy: "", name: "" };
const TUSD = { policy: "def6", name: "74555344" };

/** Only the fields the price helpers read. */
const order = (sell: typeof ADA, maxFeeBps: bigint) =>
  ({ sell, buy: sell === ADA ? TUSD : ADA, maxFeeBps }) as OrderDatum;

describe("ownerPrice", () => {
  it("is the validator's payout bound for a seller of ADA", () => {
    // 1 000 ADA at a clearing price of 0.1244 tUSD per ADA, fee cap 0.30%.
    const paid = owed(1_000_000_000n, 124_400n, 1_000_000n, 30n);
    expect(ownerPrice(order(ADA, 30n), 0.1244)).toBeCloseTo(Number(paid) / 1e9, 9);
    expect(ownerPrice(order(ADA, 30n), 0.1244)).toBeCloseTo(0.1240268, 7);
  });

  it("is what a buyer of ADA pays per ADA", () => {
    // 1 000 tUSD at the same price: the rate is inverted for the tUSD seller.
    const ada = owed(1_000_000_000n, 1_000_000n, 124_400n, 30n);
    expect(ownerPrice(order(TUSD, 30n), 0.1244)).toBeCloseTo(1e9 / Number(ada), 9);
  });
});

describe("betterBy", () => {
  it("is positive when a seller got more or a buyer paid less", () => {
    expect(betterBy(order(ADA, 0n), 0.11, 0.1)).toBeCloseTo(0.1, 12);
    expect(betterBy(order(TUSD, 0n), 0.09, 0.1)).toBeCloseTo(0.1, 12);
    expect(betterBy(order(ADA, 0n), 0.09, 0.1)).toBeLessThan(0);
  });
});
