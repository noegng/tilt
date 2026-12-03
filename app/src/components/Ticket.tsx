import { Side, StopReason, capAfterOrder, clampStop, suggestStop } from "@tilt/client";
import { useEffect, useRef, useState } from "react";
import { LimitBar } from "./LimitBar.tsx";
import { lev, pctBps, pctSigned, price, qty, usd } from "../lib/format.ts";
import { STOP_REASON_TEXT, type StopPlan, type Tilt } from "../useTilt.ts";
import { api, type Candle } from "../lib/api.ts";
import type { LiqMap as LiqMapData } from "@tilt/client";

const MULTIPLES = [1, 3, 5, 10, 20];

export type TicketPreview = {
  liqUsd: number | null;
  stopUsd: number | null;
  /** where a dragged stop may go: between these two prices */
  stopRange: { min: number; max: number } | null;
};

export function Ticket({
  tilt,
  symbol,
  onProjected,
  draggedStop,
}: {
  tilt: Tilt;
  symbol: string;
  onProjected: (p: TicketPreview) => void;
  /** a stop price dragged on the chart (n changes on each drag) */
  draggedStop?: { price: number; n: number } | null;
}) {
  const cfg = tilt.cfg!;
  const s = tilt.snap!;
  const m = s.mandate!;
  const [side, setSide] = useState<Side>(Side.Bid);
  const [multiple, setMultiple] = useState(3);
  const market = cfg.markets.find((x) => x.symbol === symbol)!;
  const p = tilt.priceOf(symbol);
  const equity = s.equityUsd;
  const notional = Math.max(0, multiple * equity);

  // Projection with the program's rule: leverage = Σ |position value| / equity.
  const pos = s.positions.find((x) => x.market.symbol === symbol);
  const signedNow = pos ? Math.sign(pos.size) * pos.valueUsd : 0;
  const signedAfter = signedNow + (side === Side.Bid ? notional : -notional);
  const otherNotional = s.notionalUsd - Math.abs(signedNow);
  const notionalAfter = otherNotional + Math.abs(signedAfter);
  const levAfter = equity > 0 ? (notionalAfter / equity) * 100 : 0;
  const increases = Math.abs(signedAfter) > Math.abs(signedNow);
  const fee = (notional * market.takerFeeMicro) / 1e6;
  const allowed = m.active.markets.includes(market.assetId);
  const today = Math.floor(tilt.now / cfg.daySecs);
  const locked =
    m.dayIndex === today && s.dayLossBps >= m.active.maxDailyLossBps;

  const warnings: string[] = [];
  if (increases && !allowed)
    warnings.push(`${symbol} is not in your mandate.`);
  if (increases && locked)
    warnings.push(
      `Today's loss ${pctBps(s.dayLossBps)} ≥ ${pctBps(m.active.maxDailyLossBps)}: new risk is blocked.`,
    );
  if (increases && levAfter > m.active.maxLeverageX100)
    warnings.push(
      `Leverage after the order ≈ ${lev(levAfter)} > ${lev(m.active.maxLeverageX100)} allowed.`,
    );

  // Hawkeye + simulated Tilt transaction, refreshed when the order or the account changes.
  type Preview = Awaited<ReturnType<Tilt["preview"]>>;
  const [pv, setPv] = useState<{ key: string; data: Preview } | null>(null);
  const previewRef = useRef(tilt.preview);
  previewRef.current = tilt.preview;
  const key = `${symbol}|${side}|${multiple}|${Math.round(equity)}|${Math.round(s.notionalUsd)}|${m.dayIndex}|${p.toFixed(2)}|${m.active.maxLeverageX100}|${m.active.maxDailyLossBps}`;
  useEffect(() => {
    let alive = true;
    const id = setTimeout(async () => {
      const data = await previewRef
        .current(symbol, side, notional)
        .catch(() => null);
      if (alive) setPv({ key, data });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(id);
    };
    // key captures every input that changes the answer
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const fresh = pv?.key === key ? pv.data : null;
  const q = fresh?.quote ?? null;
  const v = fresh?.verdict ?? null;
  const f = fresh?.funding ?? null;

  const projected = v && v.ok ? (v.liquidationUsd ?? null) : null;

  // ---- the stop that comes with the order ----
  const [candles, setCandles] = useState<Candle[]>([]);
  const [liq, setLiq] = useState<LiqMapData | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      api.candles(symbol).then((r) => alive && setCandles(r.candles)).catch(() => undefined);
      api.liqmap(symbol).then((d) => alive && setLiq(d)).catch(() => undefined);
    };
    load();
    const id = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [symbol]);
  const [autoStop, setAutoStop] = useState(true);
  const [trailing, setTrailing] = useState(true);
  const [manual, setManual] = useState<string | null>(null);
  const sizeNow = pos?.size ?? 0;
  const sizeAfter = p > 0 ? sizeNow + (side === Side.Bid ? 1 : -1) * (notional / p) : 0;
  const longAfter = sizeAfter > 0;
  const opensOrAdds = increases && Math.abs(sizeAfter) > 1e-9;
  const base = m.dayIndex === today ? Number(m.dayStartEquity + m.dayNetFlows) / 1e6 : equity;
  const costs = fee + (q?.slippageBps ? (notional * q.slippageBps) / 10_000 : 0) + (cfg.flightBuilder ? (notional * cfg.flightBuilder.feeBps) / 10_000 : 0);
  const capRaw = capAfterOrder({ baseUsd: base, equityAfterUsd: equity - costs, maxDailyLossBps: m.active.maxDailyLossBps, sizeAfter, markUsd: p });
  // A hair inside our estimate, so the program's own cap (computed after the fill) accepts it.
  const cap = capRaw === null ? null : capRaw * (longAfter ? 1.0015 : 0.9985);
  const suggestion =
    opensOrAdds && p > 0
      ? suggestStop({
          long: longAfter,
          markUsd: p,
          candles,
          liquidations: (liq?.positions ?? []).map((x) => ({ long: x.long, valueUsd: x.valueUsd, liqUsd: x.liqUsd })),
          capUsd: cap,
        })
      : null;
  useEffect(() => {
    if (draggedStop) setManual(draggedStop.price.toFixed(draggedStop.price >= 1000 ? 0 : 2));
  }, [draggedStop]);
  // A typed price past the limits is held at the limit; an unreadable one falls back to
  // the suggestion. With the stop on, the order never leaves without one.
  const typed = manual === null ? null : Number(manual);
  const manualN = typed !== null && typed > 0 && p > 0 ? typed : null;
  const held = manualN !== null ? clampStop(manualN, { long: longAfter, markUsd: p, capUsd: cap }) : null;
  const stopPrice = held?.priceUsd ?? suggestion?.priceUsd ?? null;
  const stopNote =
    manual !== null && manualN === null
      ? "Not a price: the suggested stop is used"
      : held?.held === "mandate"
        ? `Held at your mandate's limit, ${price(held.priceUsd)}: a stop can be tighter, never looser`
        : held?.held === "price"
          ? `Held just ${longAfter ? "below" : "above"} the price, ${price(held.priceUsd)}`
          : null;
  const plan: StopPlan | null =
    autoStop && suggestion && stopPrice
      ? {
          priceUsd: stopPrice,
          trailBps: trailing ? Math.max(10, Math.round((Math.abs(p - stopPrice) / p) * 10_000)) : 0,
          reason: manualN !== null ? StopReason.Manual : suggestion.reason,
        }
      : null;
  const stopWhy = !suggestion
    ? ""
    : manualN !== null
      ? "set by you"
      : suggestion.reason === StopReason.Volatility
        ? suggestion.atrUsd
          ? `1.5 × the 15-min volatility (${price(suggestion.atrUsd)})`
          : "1% (not enough history for volatility yet)"
        : suggestion.reason === StopReason.LiquidationCluster && suggestion.cluster
          ? `beyond ${usd(suggestion.cluster.valueUsd, 0)} of ${longAfter ? "long" : "short"} liquidations down to ${price(suggestion.cluster.liqUsd)} (price often sweeps them, then turns)`
          : suggestion.clusterBeyondMandate
            ? `your mandate's limit. ${usd(suggestion.clusterBeyondMandate.valueUsd, 0)} of liquidations sit at ${price(suggestion.clusterBeyondMandate.liqUsd)}, past it: a smaller size would let the stop go beyond them`
            : "your mandate's daily loss limit (a stop can be tighter, never looser)";
  const planned = plan?.priceUsd ?? null;
  const near = p * 0.0005;
  const rangeMin = longAfter ? (cap ?? p * 0.85) : p + near;
  const rangeMax = longAfter ? p - near : (cap ?? p * 1.15);
  const stopRange = suggestion && autoStop && rangeMin < rangeMax ? { min: rangeMin, max: rangeMax } : null;
  const rMin = stopRange?.min ?? null;
  const rMax = stopRange?.max ?? null;
  useEffect(
    () => onProjected({ liqUsd: projected, stopUsd: planned, stopRange: rMin !== null && rMax !== null ? { min: rMin, max: rMax } : null }),
    [projected, planned, rMin, rMax, onProjected],
  );

  const label = `${side === Side.Bid ? "Long" : "Short"} ${symbol} ${multiple}x`;
  const busy = tilt.busy === `order-${symbol}`;

  return (
    <>
      <section className="card ticket">
        <div className="card-head">
          <h2>Market order · {symbol}-PERP</h2>
          <span className="muted small">through the Tilt program</span>
        </div>
        {!m.active.markets.includes(market.assetId) ? (
          <div className="banner warn small">{symbol}-PERP is not in your mandate: the program refuses new risk on it.</div>
        ) : null}
        <div className="seg">
          <button
            className={`seg-btn long ${side === Side.Bid ? "on" : ""}`}
            onClick={() => setSide(Side.Bid)}
          >
            Long
          </button>
          <button
            className={`seg-btn short ${side === Side.Ask ? "on" : ""}`}
            onClick={() => setSide(Side.Ask)}
          >
            Short
          </button>
        </div>
        <div className="field">
          <span>Size (multiple of your equity)</span>
          <div className="chips">
            {MULTIPLES.map((x) => (
              <button
                key={x}
                className={`chip ${x === multiple ? "on" : ""}`}
                onClick={() => setMultiple(x)}
              >
                {x}x
              </button>
            ))}
          </div>
        </div>

        {opensOrAdds ? (
          <div className="stop-box">
            <div className="stop-head">
              <label className="check">
                <input type="checkbox" checked={autoStop} onChange={(e) => setAutoStop(e.target.checked)} />
                Stop-loss
              </label>
              {autoStop ? (
                <label className="check muted">
                  <input type="checkbox" checked={trailing} onChange={(e) => setTrailing(e.target.checked)} />
                  Trailing
                </label>
              ) : null}
            </div>
            {autoStop && suggestion ? (
              <>
                <div className="stop-line">
                  <input
                    className="stop-input"
                    inputMode="decimal"
                    aria-label="Stop price"
                    value={manual ?? suggestion.priceUsd.toFixed(p >= 1000 ? 0 : 2)}
                    onChange={(e) => setManual(e.target.value)}
                    onBlur={() => {
                      if (manual === null) return;
                      if (manualN === null) setManual(null);
                      else if (held?.held) setManual(held.priceUsd.toFixed(held.priceUsd >= 1000 ? 0 : 2));
                    }}
                  />
                  <span className="muted small">
                    {stopPrice ? `${(((stopPrice - p) / p) * 100).toFixed(2)}%` : ""}
                    {plan?.trailBps ? ` · follows the price at this distance` : ""}
                  </span>
                  {manual !== null ? (
                    <button className="link-btn" onClick={() => setManual(null)}>
                      Auto
                    </button>
                  ) : null}
                </div>
                <div className={`small ${stopNote ? "warn-text" : "muted"}`}>{stopNote ?? `Why here: ${stopWhy}`}</div>
              </>
            ) : null}
            {!autoStop ? <div className="small muted">No stop: only your mandate's daily lock protects this position.</div> : null}
          </div>
        ) : null}

        <div className="before">
          <h3>Before you click</h3>
          <ul>
            <li>
              Size: <strong>{usd(notional, 0)}</strong> ≈{" "}
              {p ? qty(notional / p, market.baseLotDecimals) : "—"} {symbol},
              limit price {price(p * (side === Side.Bid ? 1.01 : 0.99))} (1%)
            </li>
            <li>
              Leverage after the order:{" "}
              <strong
                className={
                  levAfter > m.active.maxLeverageX100 && increases ? "bad" : ""
                }
              >
                {lev(levAfter)}
              </strong>{" "}
              · your mandate: {lev(m.active.maxLeverageX100)}
              <LimitBar value={levAfter} max={m.active.maxLeverageX100} label="Leverage after the order" />
            </li>
            <li>
              Execution (Hawkeye quote on the book):{" "}
              {q ? (
                q.rejected ? (
                  <span className="warn-text">
                    Phoenix would not fill this order ({q.rejected})
                  </span>
                ) : (
                  <>
                    average price{" "}
                    <strong>
                      {q.avgPriceUsd ? price(q.avgPriceUsd) : "—"}
                    </strong>
                    , slippage {q.slippageBps ?? "—"} bp, fee{" "}
                    {usd(q.feeUsd)}
                    {!q.fullyFilled ? (
                      <span className="warn-text">
                        {" "}
                        · fills only {qty(
                          q.filledBase,
                          market.baseLotDecimals,
                        )}{" "}
                        {symbol}
                      </span>
                    ) : null}
                  </>
                )
              ) : (
                <span className="muted">fee ≈ {usd(fee)}…</span>
              )}
            </li>
            {cfg.flightBuilder ? (
              <li>
                Tilt fee: {cfg.flightBuilder.feeBps} bp ≈ {usd((notional * cfg.flightBuilder.feeBps) / 10_000)}, charged by Phoenix Flight
              </li>
            ) : null}
            <li>
              Funding {symbol}:{" "}
              {f ? (
                `${pctSigned(f.currentPct)} now, ${pctSigned(f.projected1hPct)} projected over 1 h`
              ) : (
                <span className="muted">…</span>
              )}
            </li>
            {pos?.liquidationUsd ? (
              <li>
                Your {symbol} position is liquidated at{" "}
                <strong>{price(pos.liquidationUsd)}</strong> (
                {(((pos.liquidationUsd - p) / p) * 100).toFixed(1)}% from the price)
              </li>
            ) : null}
          </ul>
          <div
            className={`verdict ${v ? (v.ok ? "ok" : "refused") : "pending"}`}
          >
            <div>
              {v ? (
                v.ok ? (
                  <>
                    <strong>The Tilt program would accept.</strong> Leverage after
                    the order {lev(v.levX100)}
                    {v.liquidationUsd ? (
                      <>
                        {" "}
                        · official liquidation (Hawkeye) at{" "}
                        <strong>{price(v.liquidationUsd)}</strong> (
                        {pctSigned(((v.liquidationUsd - p) / p) * 100, 1)} from
                        the price)
                      </>
                    ) : null}
                    .
                  </>
                ) : (
                  <>
                    <strong>
                      The Tilt program would refuse: {v.why.title}.
                    </strong>{" "}
                    {v.why.detail}
                  </>
                )
              ) : (
                <span className="muted">
                  Simulating the Tilt transaction…
                </span>
              )}
            </div>
            <div className="fine">
              The real transaction, simulated on the network; nothing is sent.
            </div>
          </div>
          {warnings.length && !v ? (
            <div className="banner warn">
              {warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
              <div className="small">
                You can send it to see for yourself: the refusal is recorded
                on-chain.
              </div>
            </div>
          ) : null}
          {v && !v.ok ? (
            <div className="fine">
              You can still send it to see for yourself: the refusal is
              recorded on-chain.
            </div>
          ) : null}
        </div>

        <button
          className={`primary big ${side === Side.Bid ? "long" : "short"}`}
          disabled={!!tilt.busy || !p || equity <= 0}
          onClick={() => tilt.actions.order(symbol, side, notional, label, opensOrAdds ? plan : null)}
        >
          {busy ? "Sending…" : label}
        </button>
      </section>

    </>
  );
}
