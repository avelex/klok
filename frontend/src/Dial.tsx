import { fmt } from "./price";

// The auction clock. As on the flower-auction clocks Dutch auctions are named
// after, a light runs round the dial while the price falls; here one lap is
// the order's decay window, and the face reads the limit right now.

const BULBS = 60;

export type DialProps = {
  caption: string;
  price: number;
  from: number;
  to: number;
  /** 0 at the decay start, 1 at the floor. */
  progress: number;
  footnote: string;
};

export function Dial({ caption, price, from, to, progress, footnote }: DialProps) {
  const lit = Math.round(progress * BULBS);
  const bulbs = Array.from({ length: BULBS }, (_, i) => {
    const angle = (i / BULBS) * 2 * Math.PI - Math.PI / 2;
    const r = 132;
    const state = i < lit ? "past" : i === lit || (lit === BULBS && i === BULBS - 1) ? "now" : "ahead";
    return (
      <circle
        key={i}
        cx={160 + r * Math.cos(angle)}
        cy={160 + r * Math.sin(angle)}
        r={state === "now" ? 7 : 4.5}
        className={`bulb bulb-${state}`}
      />
    );
  });
  return (
    <figure className="dial" aria-label={`${caption}: ${fmt(price)} tUSD per ADA`}>
      <figcaption className="dial-caption">{caption}</figcaption>
      <svg viewBox="0 0 320 320" role="img" aria-hidden="true">
        <circle cx="160" cy="160" r="152" className="dial-rim" />
        <circle cx="160" cy="160" r="116" className="dial-face" />
        {bulbs}
        <text x="160" y="156" className="dial-price">
          {fmt(price)}
        </text>
        <text x="160" y="186" className="dial-unit">
          tUSD per ADA
        </text>
        <text x="160" y="226" className="dial-range">
          {fmt(from, 2)} to {fmt(to, 2)}
        </text>
      </svg>
      <p className="dial-foot">{footnote}</p>
    </figure>
  );
}
