import { type OpenOrder, orderLimit, type OrderDatum } from "klok-off-chain";

// Every price on screen is tUSD per ADA, whichever side the order is on.

export const SCALE = 1_000_000n;

const sellsAda = (o: OrderDatum) => o.sell.policy === "";

/** A limit (buy units per priceDenom sell units) as tUSD per ADA. */
export function asUsdPerAda(o: OrderDatum, l: bigint): number {
  return sellsAda(o) ? Number(l) / Number(o.priceDenom) : Number(o.priceDenom) / Number(l);
}

export const limitNow = (o: OrderDatum, now: number) => asUsdPerAda(o, orderLimit(o, BigInt(now)));
export const startPrice = (o: OrderDatum) => asUsdPerAda(o, o.priceStart);
export const endPrice = (o: OrderDatum) => asUsdPerAda(o, o.priceMin);

/** Where the order is in its decay, 0 (start) to 1 (floor reached). */
export function progress(o: OrderDatum, now: number): number {
  const ds = Number(o.decayStart);
  const de = Number(o.decayEnd);
  return de <= ds ? 1 : Math.min(1, Math.max(0, (now - ds) / (de - ds)));
}

export const isAsk = (o: OpenOrder) => sellsAda(o.order);

/**
 * What the owner got (or paid) per ADA when a batch cleared at `p`: the
 * clearing price after the order's fee cap, as the validator's payout bound
 * computes it. A seller of ADA receives a little less than `p`, a buyer pays
 * a little more.
 */
export function ownerPrice(o: OrderDatum, p: number): number {
  const kept = 1 - Number(o.maxFeeBps) / 10_000;
  return sellsAda(o) ? p * kept : p / kept;
}

/** How much better for the owner `p` is than `other`, as a fraction: a seller wants more, a buyer less. */
export const betterBy = (o: OrderDatum, p: number, other: number) =>
  sellsAda(o) ? p / other - 1 : 1 - p / other;

/** A fraction as an unsigned percentage, such as "0.6%". */
export const pct = (x: number) => `${(Math.abs(x) * 100).toFixed(1)}%`;

export const fmt = (x: number, digits = 4) =>
  x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** Three significant digits, for axis labels and ranges. */
export const sig = (x: number) => Number(x.toPrecision(3)).toString();

export const units = (q: bigint) => Number(q) / 1e6;

export const amount = (q: bigint) =>
  units(q).toLocaleString("en-US", { maximumFractionDigits: 2 });

export function untilText(ms: number): string {
  if (ms <= 0) return "now";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.round(m / 60)} h`;
}

export const short = (s: string) => `${s.slice(0, 10)}…${s.slice(-6)}`;
