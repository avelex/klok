import {
  type Asset,
  BPS,
  ceilDiv,
  type Clearing,
  meetsLimit,
  orderLimit,
  owed,
  protocolFee,
  sameAsset,
  unitOf,
  wellFormed,
} from "./klok.js";
import type { Fill, Klok, OpenOrder } from "./protocol.js";
import type { ProtocolSettings } from "./settings.js";

// The open reference solver (openspec `solver`, spec/klok.md §7.5). One pass
// per tick: load the pair's orders, compute every limit at the chain's now,
// pick one clearing price, and settle if the solver's margin is covered.
// Prices are fixed-point: quote units per base unit, times PRICE_SCALE.

export const PRICE_SCALE = 1_000_000n;

/** How long a settlement stays valid, at most. */
export const SETTLE_TTL_MS = 120_000;

/**
 * The least lovelace an order must leave for its own payout (spec T27). Under
 * the ledger minimum the builder tops the payout up from the solver's wallet:
 * a cost outside `pnl`, paid to an address the order's creator chose.
 */
// ponytail: a flat floor above the ~1.4 ADA a token payout needs at 4310
// lovelace per byte; compute each payout's minimum if that parameter moves.
export const MIN_PAYOUT_LOVELACE = 2_000_000n;

export type SolverConfig = {
  base: Asset;
  quote: Asset;
  /** The solver's margin on what it supplies from its own funds, in basis points. */
  marginBps: bigint;
  /** Most orders in one settlement; never above the measured maximum batch. */
  maxBatch: number;
  /** Overrides `MIN_PAYOUT_LOVELACE`. */
  minPayoutLovelace?: bigint;
};

export type Plan = {
  clearing: Clearing;
  fills: Fill[];
  /** The solver's profit at the reference price, in quote units. */
  pnl: bigint;
  /** What the solver supplies from its own funds, valued in quote units. */
  imbalance: bigint;
};

type Side = "base" | "quote";

type Candidate = { o: OpenOrder; side: Side; bound: bigint };

/**
 * The fixed-point price bound an order puts on the clearing price at `t`:
 * an order selling base needs `price >= bound`, one selling quote needs
 * `price <= bound`. Exact: `meetsLimit` holds at the bound.
 */
export function priceBound(o: OpenOrder, side: Side, t: bigint): bigint {
  const l = orderLimit(o.order, t);
  const k = BPS - o.order.maxFeeBps;
  return side === "base"
    ? ceilDiv(l * BPS * PRICE_SCALE, o.order.priceDenom * k)
    : (PRICE_SCALE * k * o.order.priceDenom) / (l * BPS);
}

/**
 * Whether the order's whole-fill payout holds at least `floor` lovelace of the
 * order's own. The payout returns everything the order held and did not sell,
 * so a token the order does not sell would raise the minimum further: such
 * orders are refused outright.
 */
function fundsOwnPayout(o: OpenOrder, floor: bigint): boolean {
  const sell = unitOf(o.order.sell);
  if (Object.keys(o.value).some((unit) => unit !== "lovelace" && unit !== sell)) return false;
  const sold = o.order.sell.policy === "" ? o.available : 0n;
  return (o.value.lovelace ?? 0n) - sold >= floor;
}

/** Value a quantity of `side` in quote units at the reference price. */
const inQuote = (qty: bigint, side: Side, ref: bigint) =>
  side === "base" ? (qty * ref) / PRICE_SCALE : qty;

/**
 * The best settlement at time `t` with reference price `ref`, or null to wait.
 * Every order is filled whole. Candidate prices are the orders' own bounds;
 * for each, the batch is every order that accepts it (most willing first, up
 * to the cap). A batch is taken when the solver loses nothing on it and earns
 * its margin on the imbalance it supplies from its own funds. Among valid
 * batches the largest wins, then the most profitable.
 */
export function planSettlement(
  orders: OpenOrder[],
  t: bigint,
  ref: bigint,
  feeBps: bigint,
  cfg: SolverConfig,
): Plan | null {
  const latest = t + BigInt(SETTLE_TTL_MS);
  const floor = cfg.minPayoutLovelace ?? MIN_PAYOUT_LOVELACE;
  const candidates: Candidate[] = [];
  for (const o of orders) {
    if (o.order.expiry < latest || o.available < o.order.minFill) continue;
    // Order data is written by strangers: terms settlement would reject, or a
    // payout the solver would have to fund, are not worth a transaction.
    if (!wellFormed(o.order) || !fundsOwnPayout(o, floor)) continue;
    const side: Side | null =
      sameAsset(o.order.sell, cfg.base) && sameAsset(o.order.buy, cfg.quote)
        ? "base"
        : sameAsset(o.order.sell, cfg.quote) && sameAsset(o.order.buy, cfg.base)
          ? "quote"
          : null;
    if (side === null) continue;
    candidates.push({ o, side, bound: priceBound(o, side, t) });
  }

  let best: Plan | null = null;
  for (const price of new Set(candidates.map((c) => c.bound))) {
    if (price <= 0n) continue;
    const sellers = candidates
      .filter((c) => c.side === "base" && c.bound <= price)
      .sort((a, b) => (a.bound < b.bound ? -1 : a.bound > b.bound ? 1 : 0));
    const buyers = candidates
      .filter((c) => c.side === "quote" && c.bound >= price)
      .sort((a, b) => (a.bound > b.bound ? -1 : a.bound < b.bound ? 1 : 0));
    const chosen: Candidate[] = [];
    for (let i = 0; chosen.length < cfg.maxBatch && (i < sellers.length || i < buyers.length); i++) {
      if (i < sellers.length) chosen.push(sellers[i]!);
      if (i < buyers.length && chosen.length < cfg.maxBatch) chosen.push(buyers[i]!);
    }
    const plan = evaluate(chosen, price, ref, feeBps, t, cfg);
    if (plan === null) continue;
    if (
      best === null ||
      plan.fills.length > best.fills.length ||
      (plan.fills.length === best.fills.length && plan.pnl > best.pnl)
    )
      best = plan;
  }
  return best;
}

function evaluate(
  chosen: Candidate[],
  price: bigint,
  ref: bigint,
  feeBps: bigint,
  t: bigint,
  cfg: SolverConfig,
): Plan | null {
  if (chosen.length === 0) return null;
  const clearing: Clearing = { base: cfg.base, quote: cfg.quote, priceNum: price, priceDen: PRICE_SCALE };
  let pnl = 0n;
  let netBase = 0n; // base the solver receives minus base it pays out
  for (const { o, side } of chosen) {
    const [rN, rD] = side === "base" ? [price, PRICE_SCALE] : [PRICE_SCALE, price];
    if (!meetsLimit(o.order, rN, rD, t)) return null;
    const f = o.available;
    const paid = owed(f, rN, rD, o.order.maxFeeBps) + protocolFee(f, rN, rD, feeBps);
    const other: Side = side === "base" ? "quote" : "base";
    pnl += inQuote(f, side, ref) - inQuote(paid, other, ref);
    netBase += side === "base" ? f : -paid;
  }
  const imbalance = inQuote(netBase < 0n ? -netBase : netBase, "base", ref);
  if (pnl < 0n || pnl * BPS < cfg.marginBps * imbalance) return null;
  return {
    clearing,
    fills: chosen.map(({ o }) => ({ utxo: o.utxo, order: o.order, amount: o.available })),
    pnl,
    imbalance,
  };
}

// ------------------------------------------------------------------------------
// Reference price
// ------------------------------------------------------------------------------

/** The reference price, fixed-point, or null when it cannot be read this cycle. */
export type PriceSource = () => Promise<bigint | null>;

/** Parse a decimal string such as "0.8512" into fixed-point. */
export function parsePrice(text: string): bigint {
  const match = /^\s*(\d+)(?:\.(\d+))?\s*$/.exec(text);
  if (!match) throw new Error(`"${text}" is not a decimal price`);
  const frac = (match[2] ?? "").padEnd(6, "0").slice(0, 6);
  return BigInt(match[1]!) * PRICE_SCALE + BigInt(frac);
}

export const formatPrice = (p: bigint): string =>
  `${p / PRICE_SCALE}.${(p % PRICE_SCALE).toString().padStart(6, "0")}`;

export function fixedPrice(price: bigint): PriceSource {
  return async () => price;
}

/**
 * A public exchange ticker returning JSON with a decimal `price` field, such as
 * Binance's `https://api.binance.com/api/v3/ticker/price?symbol=ADAUSDT`.
 * Any failure yields null, and the solver skips the cycle.
 */
export function tickerPrice(url: string, fetchImpl: typeof fetch = fetch): PriceSource {
  return async () => {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      const body = (await res.json()) as { price?: unknown };
      return typeof body.price === "string" || typeof body.price === "number"
        ? parsePrice(String(body.price))
        : null;
    } catch {
      return null;
    }
  };
}

// ------------------------------------------------------------------------------
// Runner
// ------------------------------------------------------------------------------

export type TickResult = "skipped" | "paused" | "waited" | "settled" | "lost-race" | "failed";

export type SolverContext = {
  klok: Pick<Klok, "listOrders" | "settle">;
  settings: Pick<ProtocolSettings, "read">;
  price: PriceSource;
  config: SolverConfig;
  /** The chain's now (POSIX ms). */
  now: () => Promise<number>;
  /** Wait until a submitted settlement is on chain. */
  confirm: (txHash: string) => Promise<void>;
  log: (line: string) => void;
};

/** A rejection caused by another solver spending an order first. */
export function isLostRace(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${String(err.cause ?? "")}` : String(err);
  return /BadInputsUTxO|already (been )?spent|UTxO.*(not found|unknown)|Unknown transaction input|missing input|ValueNotConserved/i.test(
    text,
  );
}

/** One solver cycle. Never throws. */
export async function solverTick(ctx: SolverContext): Promise<TickResult> {
  try {
    const ref = await ctx.price();
    if (ref === null) {
      ctx.log("reference price unavailable; submitting nothing this cycle");
      return "skipped";
    }
    const { params } = await ctx.settings.read();
    if (params.paused) {
      ctx.log("protocol paused; waiting");
      return "paused";
    }
    const now = await ctx.now();
    const orders = await ctx.klok.listOrders();
    const plan = planSettlement(orders, BigInt(now), ref, params.feeBps, ctx.config);
    if (plan === null) {
      ctx.log(`${orders.length} order(s), none worth settling at ${formatPrice(ref)}; waiting`);
      return "waited";
    }
    const expiry = plan.fills.reduce(
      (min, f) => (f.order.expiry < min ? f.order.expiry : min),
      BigInt(now + SETTLE_TTL_MS),
    );
    const built = await ctx.klok.settle({
      fills: plan.fills,
      clearing: plan.clearing,
      feeBps: params.feeBps,
      treasury: params.treasury,
      validFrom: now,
      validUntil: Number(expiry),
    });
    await built.sign();
    await built.submit();
    ctx.log(
      `settled ${plan.fills.length} order(s) at ${formatPrice(plan.clearing.priceNum)}: tx ${built.txHash}`,
    );
    await ctx.confirm(built.txHash);
    return "settled";
  } catch (err) {
    if (isLostRace(err)) {
      ctx.log("lost the race: an order was already settled or cancelled; refreshing");
      return "lost-race";
    }
    ctx.log(`cycle failed: ${err instanceof Error ? err.message : String(err)}`);
    return "failed";
  }
}

/** Run cycles every `intervalMs` until `signal` aborts. */
export async function runSolver(
  ctx: SolverContext,
  intervalMs: number,
  signal?: AbortSignal,
): Promise<void> {
  while (!signal?.aborted) {
    await solverTick(ctx);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

