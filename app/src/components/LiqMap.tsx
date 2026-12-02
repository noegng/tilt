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
        <h2>Carte des liquidations · {symbol}</h2>
        <p className="muted">Indisponible : {err}</p>
      </section>
    );
  if (!data)
    return (
      <section className="card">
        <h2>Carte des liquidations · {symbol}</h2>
        <p className="muted">Lecture des comptes Phoenix…</p>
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
  const markers: Marker[] = [{ usd: mark, label: `prix ${price(mark)}` }];
  if (mine) markers.push({ usd: mine, label: `ta liquidation ${price(mine)}` });
  if (projected && (!mine || Math.abs(projected - mine) / mine > 0.002))
    markers.push({
      usd: projected,
      label: `après l'ordre ${price(projected)}`,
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
        <h2>Carte des liquidations · {symbol}</h2>
        <span className="muted small">
          exacte : {data.traders} comptes Phoenix lus, liquidations par Hawkeye
        </span>
      </div>
      {ref ? (
        <p className="note">
          Ta liquidation{projected ? " après l'ordre" : ""} :{" "}
          <strong>{price(ref)}</strong>. Entre le prix et ce niveau,{" "}
          <strong>{usd(before, 0)}</strong> d'autres{" "}
          {ref < mark ? "longs" : "shorts"} sont liquidés avant toi.
        </p>
      ) : (
        <p className="note">
          Pas encore de position {symbol} : la carte montre où les autres
          traders seraient liquidés.
        </p>
      )}
      <div className="legend small">
        <span>
          <i style={{ background: LONG }} /> longs liquidés (sous le prix)
        </span>
        <span>
          <i style={{ background: SHORT }} /> shorts liquidés (au-dessus)
        </span>
        <span className="muted">
          pas de {STEP_PCT} %, ±{RANGE_PCT} % autour du prix
        </span>
      </div>
      <div className="liq-plot">
        <svg
          viewBox={`0 0 ${W} ${H + 4}`}
          role="img"
          aria-label={`Carte des liquidations ${symbol}`}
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
                      : m.label.startsWith("prix")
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
            {price(hb.fromUsd)} – {price(hb.toUsd)} :{" "}
            {hb.longUsd ? `${usd(hb.longUsd, 0)} de longs` : ""}
            {hb.longUsd && hb.shortUsd ? " · " : ""}
            {hb.shortUsd ? `${usd(hb.shortUsd, 0)} de shorts` : ""}
            {!hb.longUsd && !hb.shortUsd
              ? "aucune liquidation"
              : ` (${hb.traders} trader${hb.traders > 1 ? "s" : ""})`}
          </div>
        ) : (
          <div className="tip small muted">
            Survole une barre pour le détail.
          </div>
        )}
      </div>
      <details className="small">
        <summary>Voir les {others} positions (tableau)</summary>
        <table className="table">
          <thead>
            <tr>
              <th>Trader</th>
              <th>Sens</th>
              <th>Valeur</th>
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
