import { type LiqMap as LiqMapData, liqBuckets } from "@tilt/client";
import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import { price, usd } from "../lib/format.ts";

// Colors validated for colour-blind readers on the card surface (dataviz validator, dark mode).
const LONG = "#5b9cf2";
const SHORT = "#e07b39";
const STEP_PCT = 2;
const RANGE_PCT = 30;

type Marker = { usd: number; label: string; dashed?: boolean };

/** Exact liquidation map: every Phoenix trader's position and Hawkeye liquidation price. */
export function LiqMap({
  symbol,
  mine,
  projected,
}: {
  symbol: string;
  mine: number | null;
  projected: number | null;
}) {
  const [data, setData] = useState<LiqMapData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    const load = () =>
      api
        .liqmap(symbol)
        .then((d) => alive && (setData(d), setErr(null)))
        .catch((e) => alive && setErr(String(e.message ?? e)));
    load();
    const id = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [symbol]);

  if (err && !data)
    return (
      <section className="card">
        <h2>Liquidation map · {symbol}</h2>
        <p className="muted">Unavailable: {err}</p>
      </section>
    );
  if (!data)
    return (
      <section className="card">
        <h2>Liquidation map · {symbol}</h2>
        <p className="muted">Reading Phoenix accounts…</p>
      </section>
    );

  const mark = data.markUsd;
  // Highest price at the top.
  const buckets = liqBuckets(data.positions, mark, {
    stepPct: STEP_PCT,
    rangePct: RANGE_PCT,
  }).reverse();
  const max = Math.max(
    1,
    ...buckets.map((b) => Math.max(b.longUsd, b.shortUsd)),
  );
  const others = data.positions.length;

  const W = 560;
  const LEFT = 92;
  const ROW = 14;
  const H = buckets.length * ROW;
  const hi = mark * (1 + RANGE_PCT / 100);
  const lo = mark * (1 - RANGE_PCT / 100);
  const y = (usdPrice: number) => ((hi - usdPrice) / (hi - lo)) * H;
  const barW = (v: number) => (v / max) * (W - LEFT - 8);
  const markers: Marker[] = [{ usd: mark, label: `price ${price(mark)}` }];
  if (mine) markers.push({ usd: mine, label: `your liquidation ${price(mine)}` });
  if (projected && (!mine || Math.abs(projected - mine) / mine > 0.002))
    markers.push({
      usd: projected,
      label: `after the order ${price(projected)}`,
      dashed: true,
    });

  // Notional liquidated between Hugo's level and the price: the cascade that reaches him first.
  const ref = projected ?? mine;
  const before = ref
    ? data.positions
        .filter(
          (p) =>
            p.long === ref < mark &&
            (ref < mark
              ? p.liqUsd > ref && p.liqUsd < mark
              : p.liqUsd < ref && p.liqUsd > mark),
        )
        .reduce((s, p) => s + p.valueUsd, 0)
    : 0;
  const hb = hover !== null ? buckets[hover] : null;

  return (
    <section className="card liqmap">
      <div className="card-head">
        <h2>Liquidation map · {symbol}</h2>
        <span className="muted small">
          exact: {data.traders} Phoenix accounts read, liquidations by Hawkeye
        </span>
      </div>
      {ref ? (
        <p className="note">
          Your liquidation{projected ? " after the order" : ""}:{" "}
          <strong>{price(ref)}</strong>. Between the price and that level,{" "}
          <strong>{usd(before, 0)}</strong> of other{" "}
          {ref < mark ? "longs" : "shorts"} get liquidated before you.
        </p>
      ) : (
        <p className="note">
          No {symbol} position yet: the map shows where other traders
          would be liquidated.
        </p>
      )}
      <div className="legend small">
        <span>
          <i style={{ background: LONG }} /> longs liquidated (below the price)
        </span>
        <span>
          <i style={{ background: SHORT }} /> shorts liquidated (above)
        </span>
        <span className="muted">
          {STEP_PCT}% steps, ±{RANGE_PCT}% around the price
        </span>
      </div>
      <div className="liq-plot">
        <svg
          viewBox={`0 0 ${W} ${H + 4}`}
          role="img"
          aria-label={`Liquidation map ${symbol}`}
          onMouseLeave={() => setHover(null)}
        >
          {buckets.map((b, i) =>
            i % 5 === 0 ? (
              <text
                key={`t${i}`}
                x={LEFT - 8}
                y={i * ROW + ROW - 1}
                className="axis"
                textAnchor="end"
              >
                {price((b.fromUsd + b.toUsd) / 2)}
              </text>
            ) : null,
          )}
          {buckets.map((b, i) => {
            const v = b.longUsd + b.shortUsd;
            return (
              <g key={i} onMouseEnter={() => setHover(i)}>
                <rect
                  x={LEFT}
                  y={i * ROW}
                  width={W - LEFT}
                  height={ROW}
                  fill={hover === i ? "rgba(255,255,255,0.05)" : "transparent"}
                />
                {v > 0 ? (
                  <rect
                    x={LEFT}
                    y={i * ROW + 1}
                    width={Math.max(3, barW(v))}
                    height={ROW - 2}
                    rx={3}
                    fill={b.longUsd >= b.shortUsd ? LONG : SHORT}
                  />
                ) : null}
              </g>
            );
          })}
          {markers.map((m) => {
            const yy = Math.min(H, Math.max(0, y(m.usd)));
            return (
              <g key={m.label} className="marker">
                <line
                  x1={LEFT}
                  x2={W}
                  y1={yy}
                  y2={yy}
                  strokeDasharray={
                    m.dashed
                      ? "4 3"
                      : m.label.startsWith("price")
                        ? undefined
                        : "1 0"
                  }
                />
                <text x={W - 4} y={yy - 3} textAnchor="end">
                  {m.label}
                </text>
              </g>
            );
          })}
        </svg>
        {hb ? (
          <div className="tip small">
            {price(hb.fromUsd)} – {price(hb.toUsd)}:{" "}
            {hb.longUsd ? `${usd(hb.longUsd, 0)} of longs` : ""}
            {hb.longUsd && hb.shortUsd ? " · " : ""}
            {hb.shortUsd ? `${usd(hb.shortUsd, 0)} of shorts` : ""}
            {!hb.longUsd && !hb.shortUsd
              ? "no liquidation"
              : ` (${hb.traders} trader${hb.traders > 1 ? "s" : ""})`}
          </div>
        ) : (
          <div className="tip small muted">
            Hover a bar for details.
          </div>
        )}
      </div>
      <details className="small">
        <summary>View the {others} positions (table)</summary>
        <table className="table">
          <thead>
            <tr>
              <th>Trader</th>
              <th>Side</th>
              <th>Value</th>
              <th>Liquidation</th>
            </tr>
          </thead>
          <tbody>
            {[...data.positions]
              .sort((a, b) => b.liqUsd - a.liqUsd)
              .map((p) => (
                <tr key={p.trader}>
                  <td className="num">
                    {p.trader.slice(0, 4)}…{p.trader.slice(-4)}
                  </td>
                  <td>{p.long ? "Long" : "Short"}</td>
                  <td className="num">{usd(p.valueUsd, 0)}</td>
                  <td className="num">{price(p.liqUsd)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}
