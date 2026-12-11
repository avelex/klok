// The exchange price the reference solver trades against: Binance ADA/USDT,
// the default SOLVER_TICKER_URL in off-chain/.env.example. The app shows it
// next to limits and settlements so a reader sees what an order gave up
// against the market. Any failure yields null and the app shows nothing:
// Binance refuses requests from some regions.
// ponytail: one hard-coded public ticker; make it a VITE_ variable when
// solvers price against something else.
const BINANCE = "https://api.binance.com/api/v3";

async function get<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${BINANCE}/${path}`, { signal: AbortSignal.timeout(8_000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

const positive = (x: unknown): number | null => (Number(x) > 0 ? Number(x) : null);

/** The exchange price now, in USDT per ADA. */
export const marketNow = async (): Promise<number | null> =>
  positive((await get<{ price?: string }>("ticker/price?symbol=ADAUSDT"))?.price);

const closes = new Map<number, Promise<number | null>>();

/** The exchange price in the minute of `time` (POSIX ms). Asked once per minute; a failure is asked again. */
export function marketAt(time: number): Promise<number | null> {
  const minute = Math.floor(time / 60_000) * 60_000;
  let close = closes.get(minute);
  if (!close) {
    // A kline is [open time, open, high, low, close, ...].
    close = get<unknown[][]>(`klines?symbol=ADAUSDT&interval=1m&startTime=${minute}&limit=1`).then((rows) => {
      const price = positive(rows?.[0]?.[4]);
      if (price === null) closes.delete(minute);
      return price;
    });
    closes.set(minute, close);
  }
  return close;
}
