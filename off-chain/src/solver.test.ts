import type { UTxO } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import { ADA, type Asset, meetsLimit, type OrderDatum } from "./klok.js";
import { type OpenOrder, orderValue } from "./protocol.js";
import {
  isLostRace,
  MIN_PAYOUT_LOVELACE,
  parsePrice,
  planSettlement,
  type SolverConfig,
  type SolverContext,
  solverTick,
  tickerPrice,
} from "./solver.js";

const USD: Asset = { policy: "33".repeat(28), name: "74555344" };
const OWNER = "addr_test1vpzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q5drxww";
const ONE = 1_000_000n; // 1.00 tUSD per ADA

const sellAda = (o: Partial<OrderDatum> = {}): OrderDatum => ({
  owner: { type: "key", hash: "44".repeat(28) },
  payout: OWNER,
  sell: ADA,
  buy: USD,
  priceStart: 1_050_000n,
  priceMin: 900_000n,
  priceDenom: 1_000_000n,
  decayStart: 0n,
  decayEnd: 600_000n,
  expiry: 10_000_000n,
  maxFeeBps: 30n,
  minFill: 1_000_000n,
  deposit: 3_000_000n,
  prevInput: null,
  ...o,
});

// Buys ADA with tUSD: limit 1/0.95 ADA per tUSD falling to 1/1.05.
const sellUsd = (o: Partial<OrderDatum> = {}): OrderDatum =>
  sellAda({ sell: USD, buy: ADA, priceStart: 1_052_631n, priceMin: 952_380n, ...o });

let index = 0;
const open = (order: OrderDatum, amount = 100_000_000n): OpenOrder => ({
  utxo: { input: { txHash: "ab".repeat(32), outputIndex: index++ }, output: { address: OWNER, amount: [] } } as UTxO,
  order,
  value: orderValue(order, amount),
  available: amount,
});

const cfg = (marginBps = 50n, maxBatch = 10): SolverConfig => ({ base: ADA, quote: USD, marginBps, maxBatch });

describe("planSettlement", () => {
  it("waits while the limit is above the reference price less the margin", () => {
    expect(planSettlement([open(sellAda())], 0n, ONE, 0n, cfg())).toBeNull();
  });

  it("fills once the decaying limit reaches the reference price less the margin", () => {
    const plan = planSettlement([open(sellAda())], 300_000n, ONE, 0n, cfg());
    expect(plan?.fills).toHaveLength(1);
    const { priceNum, priceDen } = plan!.clearing;
    expect(meetsLimit(sellAda(), priceNum, priceDen, 300_000n)).toBe(true);
    // The price is the order's bound: the owner gets its limit, above the minimum.
    expect(meetsLimit(sellAda(), priceNum - 1n, priceDen, 300_000n)).toBe(false);
  });

  it("lower margin settles first", () => {
    const first = (margin: bigint) => {
      for (let t = 0n; t <= 600_000n; t += 1_000n)
        if (planSettlement([open(sellAda())], t, ONE, 0n, cfg(margin))) return t;
      return -1n;
    };
    expect(first(50n)).toBeGreaterThan(0n);
    expect(first(50n)).toBeLessThan(first(100n));
  });

  it("matches crossing orders at one price inside the overlap", () => {
    // At t = 300 000 the ADA seller needs >= 0.978 and the tUSD seller <= 0.995.
    const plan = planSettlement([open(sellAda()), open(sellUsd())], 300_000n, ONE, 0n, cfg(50n));
    expect(plan?.fills).toHaveLength(2);
    const { priceNum, priceDen } = plan!.clearing;
    expect(meetsLimit(sellAda(), priceNum, priceDen, 300_000n)).toBe(true);
    expect(meetsLimit(sellUsd(), priceDen, priceNum, 300_000n)).toBe(true);
    expect(plan!.imbalance).toBeLessThan(100_000_000n);
  });

  it("never exceeds the batch cap", () => {
    const orders = Array.from({ length: 5 }, () => open(sellAda()));
    expect(planSettlement(orders, 300_000n, ONE, 0n, cfg(50n, 3))?.fills).toHaveLength(3);
  });

  it("skips orders of another pair and orders about to expire", () => {
    const other = open(sellAda({ buy: { policy: USD.policy, name: "00" } }));
    const expiring = open(sellAda({ expiry: 310_000n }));
    expect(planSettlement([other, expiring], 300_000n, ONE, 0n, cfg())).toBeNull();
  });

  // T27: the payout of such an order would hold less than the ledger minimum,
  // and the builder would make up the difference from the solver's wallet.
  describe("orders that do not fund their own payout", () => {
    const AT_MIN = 600_000n; // every limit is at its minimum: nothing else holds the solver back

    it("skips an ADA order with no deposit, however profitable the trade looks", () => {
      const dust = open(sellAda({ deposit: 0n, minFill: 1n, maxFeeBps: 0n }), 1_850_000n);
      expect(planSettlement([dust], AT_MIN, ONE, 0n, cfg())).toBeNull();
    });

    it("skips a deposit just under the floor and takes one at it", () => {
      const under = open(sellAda({ deposit: MIN_PAYOUT_LOVELACE - 1n }));
      const at = open(sellAda({ deposit: MIN_PAYOUT_LOVELACE }));
      expect(planSettlement([under], AT_MIN, ONE, 0n, cfg())).toBeNull();
      expect(planSettlement([at], AT_MIN, ONE, 0n, cfg())?.fills).toHaveLength(1);
    });

    it("skips a token order holding too little ADA", () => {
      expect(planSettlement([open(sellUsd({ deposit: 0n }))], AT_MIN, ONE, 0n, cfg())).toBeNull();
    });

    it("skips an order holding a token it does not sell", () => {
      const junk = open(sellAda());
      junk.value[`${"55".repeat(28)}6a756e6b`] = 1n;
      expect(planSettlement([junk], AT_MIN, ONE, 0n, cfg())).toBeNull();
    });

    it("still settles the honest orders around them", () => {
      const dust = () => open(sellAda({ deposit: 0n, minFill: 1n, maxFeeBps: 0n }), 1_850_000n);
      const honest = open(sellAda());
      const plan = planSettlement([dust(), honest, dust()], AT_MIN, ONE, 0n, cfg());
      expect(plan?.fills.map((f) => f.utxo)).toEqual([honest.utxo]);
    });

    it("honours a floor set in the config", () => {
      const order = () => open(sellAda({ deposit: 3_000_000n }));
      const strict: SolverConfig = { ...cfg(), minPayoutLovelace: 5_000_000n };
      expect(planSettlement([order()], AT_MIN, ONE, 0n, strict)).toBeNull();
      expect(planSettlement([order()], AT_MIN, ONE, 0n, cfg())?.fills).toHaveLength(1);
    });
  });

  it("skips malformed orders instead of failing the cycle", () => {
    const broken = [
      open(sellAda({ priceDenom: 0n })),
      open(sellAda({ priceStart: 0n, priceMin: 0n })),
      open(sellAda({ maxFeeBps: 10_000n })),
    ];
    expect(planSettlement(broken, 300_000n, ONE, 0n, cfg())).toBeNull();
    expect(planSettlement([...broken, open(sellAda())], 300_000n, ONE, 0n, cfg())?.fills).toHaveLength(1);
  });
});

describe("reference price", () => {
  it("parses decimals", () => expect(parsePrice("0.8512")).toBe(851_200n));

  it("reads a ticker", async () => {
    const fetchOk = vi.fn(async () => new Response(JSON.stringify({ price: "0.85000000" })));
    expect(await tickerPrice("https://ticker", fetchOk as never)()).toBe(850_000n);
  });

  it("yields null when the ticker fails", async () => {
    const fetchDown = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(await tickerPrice("https://ticker", fetchDown as never)()).toBeNull();
  });
});

describe("solverTick", () => {
  const context = (over: Partial<SolverContext>): SolverContext => ({
    klok: { listOrders: async () => [open(sellAda())], settle: vi.fn() },
    settings: { read: async () => ({ params: { paused: false, feeBps: 0n, treasury: OWNER }, pending: null }) },
    price: async () => ONE,
    config: cfg(),
    now: async () => 300_000,
    confirm: async () => {},
    log: () => {},
    ...over,
  });

  it("submits nothing when the ticker is down", async () => {
    const settle = vi.fn();
    const log = vi.fn();
    const result = await solverTick(
      context({ price: async () => null, log, klok: { listOrders: async () => [], settle } }),
    );
    expect(result).toBe("skipped");
    expect(settle).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/price unavailable/));
  });

  it("treats a rejected submission for a spent input as a lost race", async () => {
    const built = {
      sign: async () => {},
      submit: async () => {
        throw new Error("ConwayUtxowFailure (BadInputsUTxO ...)");
      },
      txHash: "00",
    };
    const result = await solverTick(
      context({ klok: { listOrders: async () => [open(sellAda())], settle: async () => built as never } }),
    );
    expect(result).toBe("lost-race");
  });

  it("settles when the margin is covered", async () => {
    const built = { sign: vi.fn(), submit: vi.fn(), txHash: "11" };
    const settle = vi.fn(async () => built as never);
    expect(await solverTick(context({ klok: { listOrders: async () => [open(sellAda())], settle } }))).toBe("settled");
    expect(settle).toHaveBeenCalledOnce();
  });

  it("waits while paused", async () => {
    const result = await solverTick(
      context({ settings: { read: async () => ({ params: { paused: true, feeBps: 0n, treasury: OWNER }, pending: null }) } }),
    );
    expect(result).toBe("paused");
  });

  it("recognises lost races", () => {
    expect(isLostRace(new Error("BadInputsUTxO"))).toBe(true);
    expect(isLostRace(new Error("script failed"))).toBe(false);
  });
});
