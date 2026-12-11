import type { NetworkInput } from "@meshsdk/core";
import {
  humanOrder,
  type KlokParams,
  type OpenOrder,
  type OrderRequest,
  type Settlement,
  seriesRequests,
} from "klok-off-chain";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  actor,
  browserWallets,
  connectChain,
  demoWallet,
  enableBrowserWallet,
  type Provider,
  viewer,
  type Wallet,
} from "./chain";
import type { Config } from "./config";
import { Curve, type Part } from "./Curve";
import { Dial } from "./Dial";
import {
  amount,
  endPrice,
  fmt,
  isAsk,
  limitNow,
  progress,

  short,
  startPrice,

  untilText,
} from "./price";

type Ready = Extract<Config, { ok: true }>;
type Chain = { provider: Provider; network: NetworkInput };

/** Ticks every second, so limits move without a reload. */
function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** Runs `load` now and every `ms`, keeping the last good value. */
function usePoll<T>(load: (() => Promise<T>) | null, ms: number, deps: unknown[]): [T | null, () => void] {
  const [value, setValue] = useState<T | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!load) return;
    let live = true;
    const run = () => load().then((v) => live && setValue(v)).catch(() => {});
    run();
    const id = setInterval(run, ms);
    return () => {
      live = false;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return [value, () => setTick((t) => t + 1)];
}

export function App({ config }: { config: Config }) {
  if (!config.ok) {
    return (
      <main className="setup">
        <h1 className="wordmark">klok</h1>
        <h2>{config.title}</h2>
        <p>{config.detail}</p>
      </main>
    );
  }
  return <Connected config={config} />;
}

function Connected({ config }: { config: Ready }) {
  const [chain, setChain] = useState<Chain | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    connectChain(config).then(setChain, (e) => setError(String(e?.message ?? e)));
  }, [config]);
  if (error) {
    return (
      <main className="setup">
        <h1 className="wordmark">klok</h1>
        <h2>Cannot reach the chain</h2>
        <p>{error}</p>
      </main>
    );
  }
  if (!chain) return <main className="setup">Connecting to {config.chain.kind === "yaci" ? "the local devnet" : "preprod"}…</main>;
  return <Exchange config={config} chain={chain} />;
}

type Status = { kind: "busy" | "done" | "error"; text: string } | null;

function Exchange({ config, chain }: { config: Ready; chain: Chain }) {
  const { deployment } = config;
  const { provider, network } = chain;
  const now = useNow();
  const view = useMemo(() => viewer(provider, network, deployment), [provider, network, deployment]);
  const [orders, refreshOrders] = usePoll(() => view.klok.listOrders(), 8000, [view]);
  const [params] = usePoll<KlokParams>(() => view.settings.read().then((s) => s.params), 30000, [view]);
  const [feed, refreshFeed] = usePoll<Settlement[]>(() => view.klok.recentSettlements(8), 20000, [view]);

  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [draft, setDraft] = useState<Part[]>([]);

  useEffect(() => {
    if (config.demoMnemonic && browserWallets().length === 0)
      demoWallet(provider, config.demoMnemonic).then(setWallet, () => {});
  }, [config, provider]);

  const run = useCallback(
    async (busy: string, done: string, act: () => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) => {
      try {
        setStatus({ kind: "busy", text: busy });
        const built = await act();
        setStatus({ kind: "busy", text: "Waiting for your signature…" });
        await built.sign();
        await built.submit();
        setStatus({ kind: "done", text: `${done} Transaction ${short(built.txHash)}; the lists update within a minute.` });
        for (const ms of [8_000, 25_000, 60_000])
          setTimeout(() => {
            refreshOrders();
            refreshFeed();
          }, ms);
      } catch (e) {
        setStatus({ kind: "error", text: e instanceof Error ? e.message : String(e) });
      }
    },
    [refreshOrders, refreshFeed],
  );

  const klok = wallet && actor(provider, network, deployment, wallet);
  const book = orders ?? [];
  const asks = book.filter(isAsk).sort((a, b) => limitNow(a.order, now) - limitNow(b.order, now));
  const bids = book.filter((o) => !isAsk(o)).sort((a, b) => limitNow(b.order, now) - limitNow(a.order, now));
  const mine = wallet ? book.filter((o) => o.order.owner.hash === wallet.keyHash) : [];
  const focused = book.find((o) => refOf(o) === focus) ?? asks[0] ?? bids[0];

  const dial = focused
    ? {
        caption: `${isAsk(focused) ? "Selling" : "Buying ADA with"} ${amount(focused.available)} ${isAsk(focused) ? "ADA" : "tUSD"}`,
        price: limitNow(focused.order, now),
        from: startPrice(focused.order),
        to: endPrice(focused.order),
        progress: progress(focused.order, now),
        footnote:
          progress(focused.order, now) >= 1
            ? `At its floor. Expires in ${untilText(Number(focused.order.expiry) - now)}.`
            : `Reaches its floor in ${untilText(Number(focused.order.decayEnd) - now)}.`,
      }
    : draft[0]
      ? {
          caption: "Your draft order",
          price: draft[0].start,
          from: draft[0].start,
          to: draft[0].end,
          progress: 0,
          footnote: "No open orders yet. Place the first one.",
        }
      : null;

  return (
    <div className="page">
      <header className="top">
        <h1 className="wordmark">klok</h1>
        <p className="tagline">Orders whose price falls until a solver takes them, settled in batches at one price.</p>
        <div className="top-actions">
          <span className="network">{config.chain.kind === "yaci" ? "Local devnet" : "Cardano preprod"}</span>
          {params?.paused && <span className="paused">Settlement paused</span>}
          {klok && (
            <button
              className="quiet"
              onClick={() => run("Building the mint…", "Minted 1 000 tUSD.", () => klok.mintStable(1_000_000_000n))}
            >
              Get 1 000 test tUSD
            </button>
          )}
          <WalletPicker wallet={wallet} onWallet={setWallet} config={config} provider={provider} />
        </div>
      </header>

      {status && (
        <p className={`status status-${status.kind}`} role="status">
          {status.text}
        </p>
      )}

      <section className="stage">
        <div className="clock">{dial ? <Dial {...dial} /> : <p className="dial-empty">The book is empty.</p>}</div>
        <OrderForm
          now={now}
          wallet={wallet}
          stableUnit={deployment.stablecoin}
          reference={feed?.[0] ? Number(feed[0].price) / 1e6 : null}
          onDraft={setDraft}
          onPlace={(requests) =>
            run(
              "Building your order…",
              requests.length > 1 ? `Placed ${requests.length} orders.` : "Order placed.",
              () => klok!.createOrders(requests),
            )
          }
        />
      </section>

      <section className="book" aria-label="Order book">
        <BookSide title="Selling ADA" hint="Asks: lowest limit first" rows={asks} now={now} focus={focused} onFocus={setFocus} />
        <BookSide title="Buying ADA" hint="Bids: highest limit first" rows={bids} now={now} focus={focused} onFocus={setFocus} />
      </section>

      <section className="lower">
        <div className="mine">
          <h2>Your orders</h2>
          {!wallet && <p className="empty">Connect a wallet to see and cancel your orders.</p>}
          {wallet && mine.length === 0 && <p className="empty">You have no open orders.</p>}
          {mine.length > 0 && (
            <ul className="rows">
              {mine.map((o) => (
                <li key={refOf(o)} className="row">
                  <span>
                    {isAsk(o) ? "Sell" : "Buy with"} {amount(o.available)} {isAsk(o) ? "ADA" : "tUSD"}
                  </span>
                  <span className="num">{fmt(limitNow(o.order, now))}</span>
                  <button
                    className="quiet"
                    onClick={() => run("Building the cancel…", "Order cancelled; the funds are back in your wallet.", () => klok!.cancel([o.utxo]))}
                  >
                    Cancel
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <Feed feed={feed} />
      </section>

      <footer className="foot">
        <p>
          Orders sit at <code>{short(deployment.orderAddress)}</code>. Protocol fee {params ? `${params.feeBps} bps` : "…"}. Any
          solver may settle; nobody here can fill an order for you.
        </p>
      </footer>
    </div>
  );
}

const refOf = (o: OpenOrder) => `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}`;

function BookSide(props: {
  title: string;
  hint: string;
  rows: OpenOrder[];
  now: number;
  focus: OpenOrder | undefined;
  onFocus: (ref: string) => void;
}) {
  return (
    <div className="side">
      <h2>{props.title}</h2>
      <p className="hint">{props.hint}</p>
      {props.rows.length === 0 ? (
        <p className="empty">No orders on this side.</p>
      ) : (
        <ul className="rows">
          {props.rows.map((o) => {
            const p = progress(o.order, props.now);
            return (
              <li key={refOf(o)}>
                <button
                  className={`row book-row${props.focus && refOf(props.focus) === refOf(o) ? " focused" : ""}`}
                  onClick={() => props.onFocus(refOf(o))}
                  aria-label={`Show this order on the clock`}
                >
                  <span className="num">{amount(o.available)}</span>
                  <span className="num limit">{fmt(limitNow(o.order, props.now))}</span>
                  <span className="track" aria-hidden="true">
                    <span className="fill" style={{ width: `${(p * 100).toFixed(1)}%` }} />
                  </span>
                  <span className="when">{p >= 1 ? "at floor" : untilText(Number(o.order.decayEnd) - props.now)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Feed({ feed }: { feed: Settlement[] | null }) {
  return (
    <div className="feed">
      <h2>Settlements</h2>
      {feed === null && <p className="empty">Loading settlements…</p>}
      {feed?.length === 0 && <p className="empty">Nothing settled yet. Solvers fill orders once their limits cover a margin.</p>}
      <ul className="rows">
        {feed?.map((s) => (
          <li key={s.txHash} className="settlement">
            <div className="settlement-head">
              <span className="num big">{fmt(Number(s.price) / 1e6)}</span>
              <span>
                {s.orders.length} order{s.orders.length === 1 ? "" : "s"} at one price, by {short(s.solver)}
              </span>
              <time>{new Date(s.time).toLocaleTimeString()}</time>
            </div>
            <ul className="improvements">
              {s.orders.map((o) => (
                <li key={`${o.ref.txHash}#${o.ref.outputIndex}`}>
                  {o.order.sell.policy === "" ? "Sold ADA" : "Bought ADA"}: {fmt(Number(o.improvement) / 1e6)} better than its worst price
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WalletPicker(props: { wallet: Wallet | null; onWallet: (w: Wallet) => void; config: Ready; provider: Provider }) {
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const injected = browserWallets();
  if (props.wallet) return <span className="wallet">{props.wallet.label}: {short(props.wallet.address)}</span>;
  return (
    <div className="picker">
      <button onClick={() => setOpen(!open)} aria-expanded={open}>
        Connect wallet
      </button>
      {open && (
        <div className="picker-menu">
          {injected.map((w) => (
            <button
              key={w.id}
              className="quiet"
              onClick={() => enableBrowserWallet(w.id, props.config.deployment).then(props.onWallet, (e) => setProblem(String(e?.message ?? e)))}
            >
              <img src={w.icon} alt="" width={18} height={18} /> {w.name}
            </button>
          ))}
          {props.config.demoMnemonic && (
            <button className="quiet" onClick={() => demoWallet(props.provider, props.config.demoMnemonic!).then(props.onWallet)}>
              Demo wallet
            </button>
          )}
          {injected.length === 0 && !props.config.demoMnemonic && (
            <p className="empty">No browser wallet found. Install a CIP-30 wallet, or set VITE_DEMO_MNEMONIC.</p>
          )}
          {problem && <p className="status-error">{problem}</p>}
        </div>
      )}
    </div>
  );
}

function OrderForm(props: {
  now: number;
  wallet: Wallet | null;
  stableUnit: { policy: string; name: string };
  /** The last clearing price, to start the form near the market. */
  reference: number | null;
  onDraft: (parts: Part[]) => void;
  onPlace: (requests: OrderRequest[]) => void;
}) {
  const [side, setSide] = useState<"sell-ada" | "sell-usd">("sell-ada");
  const [size, setSize] = useState("100");
  const [start, setStart] = useState("1.05");
  const [end, setEnd] = useState("0.90");
  const [decay, setDecay] = useState("5");
  const [expiry, setExpiry] = useState("60");
  const [parts, setParts] = useState("1");
  const [stagger, setStagger] = useState("5");

  // Start near the last clearing price, once, and when the side changes.
  const [anchored, setAnchored] = useState(false);
  const around = (side: "sell-ada" | "sell-usd", ref: number) => {
    const p = (x: number) => String(Number(x.toPrecision(3)));
    if (side === "sell-ada") { setStart(p(ref * 1.03)); setEnd(p(ref * 0.97)); }
    else { setStart(p(ref * 0.97)); setEnd(p(ref * 1.03)); }
  };
  useEffect(() => {
    if (!anchored && props.reference) {
      around(side, props.reference);
      setAnchored(true);
    }
  }, [props.reference]); // eslint-disable-line react-hooks/exhaustive-deps

  const minute = 60_000;
  const draft = useMemo(() => {
    const n = Math.max(1, Math.min(10, Math.floor(Number(parts) || 1)));
    const t = Math.floor(props.now / minute) * minute;
    return Array.from({ length: n }, (_, i) => {
      const shift = i * (Number(stagger) || 0) * minute;
      return {
        decayStart: t + shift,
        decayEnd: t + shift + (Number(decay) || 0) * minute,
        expiry: t + shift + (Number(expiry) || 0) * minute,
        start: Number(start) || 0,
        end: Number(end) || 0,
      };
    });
  }, [parts, stagger, decay, expiry, start, end, Math.floor(props.now / minute)]);
  useEffect(() => props.onDraft(draft), [draft]); // eslint-disable-line react-hooks/exhaustive-deps

  const problem = (() => {
    if (!(Number(size) > 0)) return "Enter an amount.";
    if (!(Number(start) > 0 && Number(end) > 0)) return "Enter both prices.";
    if (side === "sell-ada" && Number(start) < Number(end)) return "Selling ADA, the price falls: start above the end price.";
    if (side === "sell-usd" && Number(start) > Number(end)) return "Buying ADA, the price rises: start below the end price.";
    if (!(Number(decay) > 0) || !(Number(expiry) > Number(decay))) return "The order must expire after its price stops moving.";
    return null;
  })();

  const place = () => {
    const toFixed = (s: string) => BigInt(Math.round(Number(s) * 1e6));
    const request = humanOrder({
      side,
      amount: toFixed(size),
      startPrice: toFixed(start),
      endPrice: toFixed(end),
      now: BigInt(props.now),
      decayMs: BigInt(Number(decay) * minute),
      expiryMs: BigInt(Number(expiry) * minute),
      maxFeeBps: 30n,
      stable: props.stableUnit,
    });
    props.onPlace(draft.length > 1 ? seriesRequests(request, draft.length, BigInt(Number(stagger) * minute)) : [request]);
  };

  return (
    <form
      className="order-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem && props.wallet) place();
      }}
    >
      <h2>Place an order</h2>
      <div className="sides" role="radiogroup" aria-label="Side">
        <button type="button" role="radio" aria-checked={side === "sell-ada"} onClick={() => { setSide("sell-ada"); if (props.reference) around("sell-ada", props.reference); else { setStart("1.05"); setEnd("0.90"); } }}>
          Sell ADA
        </button>
        <button type="button" role="radio" aria-checked={side === "sell-usd"} onClick={() => { setSide("sell-usd"); if (props.reference) around("sell-usd", props.reference); else { setStart("0.90"); setEnd("1.05"); } }}>
          Buy ADA
        </button>
      </div>
      <div className="fields">
        <label>
          {side === "sell-ada" ? "ADA to sell" : "tUSD to spend"}
          <input inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value)} />
        </label>
        <label>
          Start price
          <input inputMode="decimal" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          {side === "sell-ada" ? "Lowest price" : "Highest price"}
          <input inputMode="decimal" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <label>
          Minutes to reach it
          <input inputMode="numeric" value={decay} onChange={(e) => setDecay(e.target.value)} />
        </label>
        <label>
          Expires after (minutes)
          <input inputMode="numeric" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
        </label>
        <label>
          Split into parts
          <input inputMode="numeric" value={parts} onChange={(e) => setParts(e.target.value)} />
        </label>
        {Number(parts) > 1 && (
          <label>
            Minutes between parts
            <input inputMode="numeric" value={stagger} onChange={(e) => setStagger(e.target.value)} />
          </label>
        )}
      </div>
      <p className="hint">Prices are tUSD per ADA. Solvers may take up to 0.30% in fees; you always get at least your limit.</p>
      <Curve parts={draft} now={props.now} />
      {problem && <p className="form-problem">{problem}</p>}
      <button type="submit" className="primary" disabled={!!problem || !props.wallet}>
        {props.wallet ? (draft.length > 1 ? `Place ${draft.length} orders` : "Place order") : "Connect a wallet to place orders"}
      </button>
    </form>
  );
}
