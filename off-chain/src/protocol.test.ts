import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA,
  type Asset,
  type Clearing,
  hasBundledBlueprint,
  type OrderDatum,
  orderData,
  outRefData,
  owed,
  protocolFee,
} from "./klok.js";
import {
  deriveDeployment,
  humanOrder,
  improvement,
  Klok,
  type OrderRequest,
  orderValue,
  parseSettlementMessage,
  seriesRequests,
  settlementMessage,
  settlementOutputs,
} from "./protocol.js";

const OWNER = "addr_test1vpzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q5drxww";
const USD: Asset = { policy: "33".repeat(28), name: "74555344" };
const USD_UNIT = USD.policy + USD.name;
const ORDERS = "addr_test1wqgjyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q5drxww";
const SETTINGS = {
  seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 },
  authKeyHash: "00".repeat(28),
  applyDelay: 0,
};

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

function utxo(index: number, o: OrderDatum, amount: bigint): UTxO {
  const value = orderValue(o, amount);
  return {
    input: { txHash: "ab".repeat(32), outputIndex: index },
    output: {
      address: ORDERS,
      amount: Object.entries(value).map(([unit, q]) => ({ unit, quantity: q.toString() })),
    },
  };
}

const atOne: Clearing = { base: ADA, quote: USD, priceNum: 1n, priceDen: 1n };

describe("settlementOutputs (spec R21–R27)", () => {
  it("whole fill: one payout with the deposit and the owed tUSD, tagged with the input", () => {
    const u = utxo(0, order(), 1_000_000_000n);
    const outs = settlementOutputs([{ utxo: u, order: order(), amount: 1_000_000_000n }], atOne, 0n, OWNER);
    expect(outs).toEqual([
      {
        kind: "payout",
        address: OWNER,
        value: { lovelace: 2_000_000n, [USD_UNIT]: owed(1_000_000_000n, 1n, 1n, 30n) },
        datum: outRefData({ txHash: "ab".repeat(32), outputIndex: 0 }),
      },
    ]);
  });

  it("partial fill: payout of the owed amount and a remainder with a back reference", () => {
    const u = utxo(0, order(), 1_000_000_000n);
    const outs = settlementOutputs([{ utxo: u, order: order(), amount: 400_000_000n }], atOne, 0n, OWNER);
    const ref = { txHash: "ab".repeat(32), outputIndex: 0 };
    expect(outs).toEqual([
      { kind: "payout", address: OWNER, value: { [USD_UNIT]: 398_800_000n }, datum: outRefData(ref) },
      {
        kind: "remainder",
        address: ORDERS,
        value: { lovelace: 602_000_000n },
        datum: orderData({ ...order(), prevInput: ref }),
      },
    ]);
  });

  it("two-sided batch with a fee: the treasury gets the fee in each buy asset", () => {
    const usdSeller = order({ sell: USD, buy: ADA, priceStart: 1_000_000n, priceMin: 900_000n, priceDenom: 1_000_000n });
    const outs = settlementOutputs(
      [
        { utxo: utxo(0, order(), 1_000_000_000n), order: order(), amount: 1_000_000_000n },
        { utxo: utxo(1, usdSeller, 1_000_000_000n), order: usdSeller, amount: 1_000_000_000n },
      ],
      atOne,
      5n,
      OWNER,
    );
    const treasury = outs.find((o) => o.kind === "treasury");
    const fee = protocolFee(1_000_000_000n, 1n, 1n, 5n);
    expect(treasury?.value).toEqual({ [USD_UNIT]: fee, lovelace: 2_000_000n });
    expect(outs.find((o) => o.kind === "payout" && o.value.lovelace === 2_000_000n + 997_000_000n)).toBeDefined();
  });

  it("refuses an order of another pair and a fill beyond the order", () => {
    const u = utxo(0, order(), 1_000_000_000n);
    const other = { ...atOne, quote: { policy: USD.policy, name: "00" } };
    expect(() => settlementOutputs([{ utxo: u, order: order(), amount: 1n }], other, 0n, OWNER)).toThrow(/pair/);
    expect(() => settlementOutputs([{ utxo: u, order: order(), amount: 1_000_000_001n }], atOne, 0n, OWNER)).toThrow(/outside/);
  });
});

const request: OrderRequest = {
  sell: ADA,
  buy: USD,
  amount: 500_000_000_000n,
  priceStart: 1_050_000n,
  priceMin: 900_000n,
  priceDenom: 1_000_000n,
  decayStart: 0n,
  decayEnd: 600_000n,
  expiry: 3_600_000n,
  maxFeeBps: 30n,
  minFill: 1_000_000n,
};

describe("settlement feed", () => {
  it("round-trips the clearing price through the CIP-20 message", () => {
    expect(parseSettlementMessage(settlementMessage(atOne))).toEqual([1n, 1n]);
    expect(parseSettlementMessage(["something else"])).toBeNull();
  });

  it("an order with minimum 0.90 settled at 0.995 improved by 0.095", () => {
    const o = order({ priceMin: 900_000n, priceDenom: 1_000_000n });
    expect(improvement(o, 995_000n, ADA)).toBe(95_000n);
  });

  it("a tUSD seller improves when the price is below its maximum", () => {
    // Worst price 1/0.952380 = 1.050000 tUSD/ADA; settled at 1.00.
    const o = order({ sell: USD, buy: ADA, priceMin: 952_381n, priceDenom: 1_000_000n });
    expect(improvement(o, 1_000_000n, ADA)).toBe(49_999n);
  });
});

describe("series", () => {
  it("splits 500 000 ADA into ten parts with staggered windows", () => {
    const parts = seriesRequests(request, 10, 600_000n);
    expect(parts).toHaveLength(10);
    expect(parts.every((p) => p.amount === 50_000_000_000n)).toBe(true);
    for (let i = 1; i < parts.length; i++) expect(parts[i]!.decayStart).toBeGreaterThan(parts[i - 1]!.decayStart);
  });
});

describe("humanOrder", () => {
  it("inverts prices for a tUSD seller", () => {
    const r = humanOrder({
      side: "sell-usd",
      amount: 100_000_000n,
      startPrice: 800_000n,
      endPrice: 1_000_000n,
      now: 0n,
      decayMs: 60_000n,
      expiryMs: 120_000n,
      maxFeeBps: 30n,
      stable: USD,
    });
    expect([r.sell, r.buy, r.priceStart, r.priceMin]).toEqual([USD, ADA, 1_250_000n, 1_000_000n]);
  });
});

describe.runIf(hasBundledBlueprint())("Klok builders", () => {
  const deployment = deriveDeployment({ network: "preprod", networkId: 0, settings: SETTINGS, treasury: OWNER });

  it("derives script hash, order address and stablecoin from the blueprint", () => {
    expect(deployment.scriptHash).toMatch(/^[0-9a-f]{56}$/);
    expect(deployment.orderAddress.startsWith("addr_test1w")).toBe(true);
    expect(deployment.rewardAddress.startsWith("stake_test1")).toBe(true);
    expect(deployment.stablecoin.policy).toMatch(/^[0-9a-f]{56}$/);
  });

  it("refuses to build an order with a start price below its minimum price", async () => {
    const klok = new Klok({
      provider: undefined as never,
      network: "preprod",
      wallet: { changeAddress: OWNER, utxos: [] },
      deployment,
    });
    await expect(
      klok.createOrder({ ...request, priceStart: 900_000n, priceMin: 1_050_000n }),
    ).rejects.toThrow(/start price 900000 is below minimum price 1050000/);
  });
});
