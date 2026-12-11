import { fmt } from "./price";

// The limit over time for each part of a draft order: flat at the start
// price, a straight fall to the end price across the decay window, flat
// until expiry.

export type Part = { decayStart: number; decayEnd: number; expiry: number; start: number; end: number };

const W = 520;
const H = 200;
const PAD = { l: 52, r: 12, t: 14, b: 28 };

export function Curve({ parts, now }: { parts: Part[]; now: number }) {
  if (parts.length === 0) return null;
  const t0 = Math.min(now, ...parts.map((p) => p.decayStart));
  const t1 = Math.max(...parts.map((p) => p.expiry));
  const prices = parts.flatMap((p) => [p.start, p.end]);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  if (hi === lo) {
    hi += 0.01;
    lo -= 0.01;
  }
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0 || 1)) * (W - PAD.l - PAD.r);
  const y = (p: number) => PAD.t + ((hi - p) / (hi - lo)) * (H - PAD.t - PAD.b);
  const minutes = (t1 - t0) / 60_000;
  return (
    <svg className="curve" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Limit price over time for each part">
      <line x1={PAD.l} x2={W - PAD.r} y1={y(hi)} y2={y(hi)} className="curve-grid" />
      <line x1={PAD.l} x2={W - PAD.r} y1={y(lo)} y2={y(lo)} className="curve-grid" />
      <text x={PAD.l - 8} y={y(hi) + 4} className="curve-label" textAnchor="end">
        {fmt(hi, 2)}
      </text>
      <text x={PAD.l - 8} y={y(lo) + 4} className="curve-label" textAnchor="end">
        {fmt(lo, 2)}
      </text>
      <text x={PAD.l} y={H - 8} className="curve-label">
        now
      </text>
      <text x={W - PAD.r} y={H - 8} className="curve-label" textAnchor="end">
        +{Math.round(minutes)} min
      </text>
      {parts.map((p, i) => (
        <polyline
          key={i}
          className="curve-line"
          style={{ opacity: 1 - (i / parts.length) * 0.55 }}
          points={[
            [x(t0), y(p.start)],
            [x(p.decayStart), y(p.start)],
            [x(p.decayEnd), y(p.end)],
            [x(p.expiry), y(p.end)],
          ]
            .map(([a, b]) => `${a!.toFixed(1)},${b!.toFixed(1)}`)
            .join(" ")}
        />
      ))}
      <line x1={x(now)} x2={x(now)} y1={PAD.t} y2={H - PAD.b} className="curve-now" />
    </svg>
  );
}
