import { Fine, Info } from "./Info.tsx";
import { Side, StopReason, atR, capAfterOrder, clampStop, clampTp, rMultiple, dayBudget, leverageAfter, noiseRate, notionalForMultiple, observedCostRate, sizeFromRisk, suggestStop } from "@tilt/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { LimitBar } from "./LimitBar.tsx";
import { lev, pctBps, pctSigned, price, qty, usd } from "../lib/format.ts";
import { STOP_REASON_TEXT, type StopPlan, type Tilt } from "../useTilt.ts";
import { api, type Candle } from "../lib/api.ts";
import type { LiqMap as LiqMapData } from "@tilt/client";

const MULTIPLES = [1, 3, 5, 10, 20];
/** Crossing the book on the demo network before the first simulation tells us better (≈ half the fixture spread). */
const DEFAULT_SPREAD_COST = 0.003;
/** Smallest stop distance worth sending (0.1 %): closer, the stop fires on the spread. */
const MIN_STOP_ROOM = 0.001;
/** risk per trade, as a share of equity */
const RISK_PCTS = [0.5, 1, 2];
/** take-profit targets, in R (the stop distance) */
const TP_RS = [1.5, 2, 3];
type SizeMode = "risk" | "leverage";
type Trail = "off" | "start" | "1r";

export type TicketPreview = {
  liqUsd: number | null;
  stopUsd: number | null;
  /** where a dragged stop may go: between these two prices */
  stopRange: { min: number; max: number } | null;
  /** the take-profit of this order, and where a dragged one may go */
  tpUsd: number | null;
  tpRange: { min: number; max: number } | null;
};

export function Ticket({
  tilt,
  symbol,
  onProjected,
  draggedStop,
  draggedTp,
  details = false,
}: {
  tilt: Tilt;
  symbol: string;
  onProjected: (p: TicketPreview) => void;
  /** a stop price dragged on the chart (n changes on each drag) */
  draggedStop?: { price: number; n: number } | null;
  /** a take-profit dragged on the chart */
  draggedTp?: { price: number; n: number } | null;
  /** details mode: explanations inline (sober otherwise) */
  details?: boolean;
}) {
  const cfg = tilt.cfg!;
  const s = tilt.snap!;
  const m = s.mandate!;
  const [side, setSide] = useState<Side>(Side.Bid);
  const [multiple, setMultiple] = useState(3);
  const [mode, setMode] = useState<SizeMode>("risk");
  const [riskPct, setRiskPct] = useState<number | "max">(1);
  const [riskTyped, setRiskTyped] = useState<string | null>(null);
  const market = cfg.markets.find((x) => x.symbol === symbol)!;
  const live = tilt.priceOf(symbol);
  // Market: the order fills now at the price. Limit: it waits in Tilt for the price to reach
  // the limit; sizing, stop and target are computed from the limit.
  const [kind, setKind] = useState<"market" | "limit">("market");
  const [limitTyped, setLimitTyped] = useState<string | null>(null);
  useEffect(() => setLimitTyped(null), [symbol]);
  const limitN = limitTyped !== null && Number(limitTyped) > 0 ? Number(limitTyped) : null;
  const isLimit = kind === "limit";
  const defaultLimit = live > 0 ? live * (side === Side.Bid ? 0.995 : 1.005) : 0;
  const limitPrice = isLimit ? (limitN ?? defaultLimit) : 0;
  const p = isLimit ? limitPrice : live;
  const equity = s.equityUsd;
  const pos = s.positions.find((x) => x.market.symbol === symbol);
  const today = Math.floor(tilt.now / cfg.daySecs);
  const base = m.dayIndex === today ? Number(m.dayStartEquity + m.dayNetFlows) / 1e6 : equity;
  const budget = dayBudget({ baseUsd: base, equityUsd: equity, maxDailyLossBps: m.active.maxDailyLossBps });
  const budgetTotal = (base * m.active.maxDailyLossBps) / 10_000;
  // Already committed: what open positions lose if their stops are hit; a position without a stop can lose it all.
  const committed = s.positions.reduce(
    (a, x) => a + (x.stop ? Math.abs(x.size) * Math.abs((tilt.priceOf(x.market.symbol) || x.markUsd) - x.stop.triggerUsd) : budget),
    0,
  );
  const free = Math.max(0, budget - committed);
  const dirSign = side === Side.Bid ? 1 : -1;
  // Sizing by risk applies to opening or adding; against an open position, size by leverage.
  const riskMode = mode === "risk" && (!pos || Math.sign(pos.size) === dirSign);

  // Candles and the liquidation map feed the stop (volatility, clusters) and the noise check.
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
  const liqPoints = (liq?.positions ?? []).map((x) => ({ long: x.long, valueUsd: x.valueUsd, liqUsd: x.liqUsd }));
  const [manual, setManual] = useState<string | null>(null);
  const typedStop = manual === null ? null : Number(manual);

  // Risk mode: the stop comes from the market (no cap: the size keeps it inside the mandate).
  const marketStop = riskMode && p > 0 ? suggestStop({ long: dirSign > 0, markUsd: p, candles, liquidations: liqPoints, capUsd: null }) : null;
  const riskStop =
    marketStop && typedStop !== null && typedStop > 0
      ? clampStop(typedStop, { long: dirSign > 0, markUsd: p, capUsd: null }).priceUsd
      : (marketStop?.priceUsd ?? null);
  const riskWanted =
    riskTyped !== null && Number(riskTyped) > 0 ? Number(riskTyped) : riskPct === "max" ? free : (equity * riskPct) / 100;
  // Adding to this market moves its stop: its committed risk is recounted at the new stop.
  const ownCommitted = pos?.stop ? Math.abs(pos.size) * Math.abs(p - pos.stop.triggerUsd) : pos ? budget : 0;
  const existingRisk = pos && riskStop ? Math.abs(pos.size) * Math.abs(p - riskStop) : 0;
  const freeForOrder = Math.max(0, budget - (committed - ownCommitted) - existingRisk);
  const signedNow0 = pos ? Math.sign(pos.size) * pos.valueUsd : 0;
  // What the fill costs (fee + crossing the book), as a share of the notional. The program measures leverage after it:
  // learned from its own simulated verdict, an estimate until then.
  const [costRates, setCostRates] = useState<Record<string, number>>({});
  const costRate =
    costRates[symbol] ?? market.takerFeeMicro / 1e6 + (cfg.flightBuilder ? cfg.flightBuilder.feeBps / 10_000 : 0) + DEFAULT_SPREAD_COST;
  const maxNotional = Math.max(
    0,
    notionalForMultiple({ multiple: m.active.maxLeverageX100 / 100, equityUsd: equity, costRate }) - (s.notionalUsd - Math.abs(signedNow0)) - Math.abs(signedNow0),
  );
  const sized =
    riskMode && riskStop
      ? sizeFromRisk({
          riskUsd: riskWanted,
          entryUsd: p,
          stopUsd: riskStop,
          feeRate: market.takerFeeMicro / 1e6,
          budgetUsd: freeForOrder * 0.97,
          maxNotionalUsd: maxNotional * 0.995,
        })
      : null;
  const notional = riskMode ? (sized?.notionalUsd ?? 0) : notionalForMultiple({ multiple, equityUsd: equity, costRate });

  // Projection with the program's rule: leverage = Σ |position value| / equity.
  const signedNow = pos ? Math.sign(pos.size) * pos.valueUsd : 0;
  const signedAfter = signedNow + (side === Side.Bid ? notional : -notional);
  const otherNotional = s.notionalUsd - Math.abs(signedNow);
  const notionalAfter = otherNotional + Math.abs(signedAfter);
  const increases = Math.abs(signedAfter) > Math.abs(signedNow);
  const levAfter = equity > 0 ? leverageAfter({ notionalAfterUsd: notionalAfter, equityUsd: equity, orderNotionalUsd: increases ? notional : 0, costRate }) * 100 : 0;
  const fee = (notional * market.takerFeeMicro) / 1e6;
  const allowed = m.active.markets.includes(market.assetId);
  const locked =
    m.dayIndex === today && s.dayLossBps >= m.active.maxDailyLossBps;
  const coolingUntil = m.cooldownUntil > tilt.now && increases ? m.cooldownUntil : 0;

  const warnings: string[] = [];
  if (increases && !allowed)
    warnings.push(`${symbol} is not in your mandate.`);
  if (increases && locked)
    warnings.push(
      `Today's loss ${pctBps(s.dayLossBps)} ≥ ${pctBps(m.active.maxDailyLossBps)}: new risk is blocked.`,
    );
  if (coolingUntil)
    warnings.push(`Cooling off after losing trades: new risk waits until ${tilt.chainClock(coolingUntil)}.`);
  if (increases && levAfter > m.active.maxLeverageX100)
    warnings.push(
      `Leverage after the order ≈ ${lev(levAfter)} > ${lev(m.active.maxLeverageX100)} allowed.`,
    );

  // Hawkeye + simulated Tilt transaction, refreshed when the order or the account changes.
  type Preview = Awaited<ReturnType<Tilt["preview"]>>;
  const [pv, setPv] = useState<{ key: string; data: Preview } | null>(null);
  const previewRef = useRef(tilt.preview);
  previewRef.current = tilt.preview;
  const key = `${symbol}|${side}|${Math.round(notional)}|${Math.round(equity)}|${Math.round(s.notionalUsd)}|${m.dayIndex}|${p.toFixed(2)}|${m.active.maxLeverageX100}|${m.active.maxDailyLossBps}`;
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
  // Read the real fill cost back from the program's simulation, so the next sizing lands inside the mandate.
  useEffect(() => {
    if (!v?.ok || v.reduced || !increases) return;
    const c = observedCostRate({ notionalAfterUsd: notionalAfter, equityUsd: equity, orderNotionalUsd: notional, programLevX100: v.levX100 });
    if (c !== null && Math.abs(c - costRate) > 0.0005) setCostRates((x) => ({ ...x, [symbol]: c }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v]);

  const projected = v && v.ok ? (v.liquidationUsd ?? null) : null;

  // ---- the stop that comes with the order ----
  const [autoStop, setAutoStop] = useState(true);
  const [trail, setTrail] = useState<Trail>("1r");
  const [tpR, setTpR] = useState<number | null>(2);
  const [tpHalf, setTpHalf] = useState(false);
  const sizeNow = pos?.size ?? 0;
  const sizeAfter = p > 0 ? sizeNow + (side === Side.Bid ? 1 : -1) * (notional / p) : 0;
  const longAfter = sizeAfter > 0;
  const opensOrAdds = increases && Math.abs(sizeAfter) > 1e-9;
  const costs = Math.max(
    fee + (q?.slippageBps ? (notional * q.slippageBps) / 10_000 : 0) + (cfg.flightBuilder ? (notional * cfg.flightBuilder.feeBps) / 10_000 : 0),
    notional * costRate,
  );
  const capRaw = capAfterOrder({ baseUsd: base, equityAfterUsd: equity - costs, maxDailyLossBps: m.active.maxDailyLossBps, sizeAfter, markUsd: p });
  // A hair inside our estimate, so the program's own cap (computed after the fill) accepts it.
  const cap = capRaw === null ? null : capRaw * (longAfter ? 1.0015 : 0.9985);
  // At this size the day's limit sits at (or past) the price: any stop would fire on entry.
  // (An order the program refuses anyway stays sendable: that refusal on-chain is the demo.)
  const noRoom =
    autoStop && opensOrAdds && p > 0 && cap !== null && (longAfter ? cap >= p * (1 - MIN_STOP_ROOM) : cap <= p * (1 + MIN_STOP_ROOM)) &&
    warnings.length === 0 && !(v && !v.ok);
  const suggestion =
    opensOrAdds && p > 0
      ? suggestStop({ long: longAfter, markUsd: p, candles, liquidations: liqPoints, capUsd: cap })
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
  // Take-profit: from the R chips, or a price typed or dragged (held just beyond the price).
  const [tpManual, setTpManual] = useState<string | null>(null);
  useEffect(() => {
    if (draggedTp) {
      setTpManual(draggedTp.price.toFixed(draggedTp.price >= 1000 ? 0 : 2));
      setTpR((r) => r ?? 2);
    }
  }, [draggedTp]);
  useEffect(() => setTpManual(null), [symbol, side]);
  const tpTyped = tpManual !== null && Number(tpManual) > 0 && p > 0 ? clampTp(Number(tpManual), { long: longAfter, markUsd: p }) : null;
  const tpUsd = !stopPrice || !tpR ? null : (tpTyped?.priceUsd ?? atR({ entryUsd: p, stopUsd: stopPrice }, tpR));
  const tpRNow = tpUsd && stopPrice ? rMultiple({ entryUsd: p, stopUsd: stopPrice }, tpUsd) : null;
  const sizeOrder = p > 0 ? notional / p : 0;
  const plan: StopPlan | null =
    autoStop && suggestion && stopPrice
      ? {
          priceUsd: stopPrice,
          trailBps: trail !== "off" ? Math.max(10, Math.round((Math.abs(p - stopPrice) / p) * 10_000)) : 0,
          reason: manualN !== null ? StopReason.Manual : suggestion.reason,
          tpUsd,
          tpBps: tpHalf ? 5_000 : 10_000,
          trailAfterR: trail === "1r",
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
  // Measured on the price history, not guessed: how often a stop this close got hit within 1 h.
  const distFrac = stopPrice && p > 0 ? Math.abs(p - stopPrice) / p : 0;
  const atrMult = suggestion?.atrUsd && stopPrice ? Math.abs(p - stopPrice) / suggestion.atrUsd : null;
  const distKey = distFrac.toFixed(4);
  const noise = useMemo(
    () => (distFrac > 0 ? noiseRate(candles, { long: longAfter, distFrac, horizonMin: 60 }) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candles, distKey, longAfter],
  );
  const near = p * 0.0005;
  const rangeMin = longAfter ? (cap ?? p * 0.85) : p + near;
  const rangeMax = longAfter ? p - near : (cap ?? p * 1.15);
  const stopRange = suggestion && autoStop && rangeMin < rangeMax ? { min: rangeMin, max: rangeMax } : null;
  const rMin = stopRange?.min ?? null;
  const rMax = stopRange?.max ?? null;
  const plannedTp = plan && opensOrAdds ? (plan.tpUsd ?? null) : null;
  // A take-profit goes anywhere beyond the price (up to 3x away on the chart).
  const tMin = plannedTp ? (longAfter ? p + near : p / 3) : null;
  const tMax = plannedTp ? (longAfter ? p * 3 : p - near) : null;
  useEffect(
    () =>
      onProjected({
        liqUsd: projected,
        stopUsd: planned,
        stopRange: rMin !== null && rMax !== null ? { min: rMin, max: rMax } : null,
        tpUsd: plannedTp,
        tpRange: tMin !== null && tMax !== null ? { min: tMin, max: tMax } : null,
      }),
    [projected, planned, rMin, rMax, plannedTp, tMin, tMax, onProjected],
  );

  const label =
    (riskMode
      ? `${side === Side.Bid ? "Long" : "Short"} ${symbol} · ${usd(sized?.riskUsd ?? 0, 0)} at risk`
      : `${side === Side.Bid ? "Long" : "Short"} ${symbol} ${multiple}x`) + (isLimit ? `, limit ${price(limitPrice)}` : "");
  const busy = tilt.busy === `order-${symbol}`;
  const tiltFee = cfg.flightBuilder
    ? `Tilt fee: ${cfg.flightBuilder.feeBps} bp ≈ ${usd((notional * cfg.flightBuilder.feeBps) / 10_000)}, charged by Phoenix Flight`
    : null;
  const funding = `Funding ${symbol}: ${f ? `${pctSigned(f.currentPct)} now, ${pctSigned(f.projected1hPct)} projected over 1 h` : "…"}`;

  // Shortcuts: B / S pick the side, Enter sends, Shift+X closes everything.
  const send = () =>
    isLimit
      ? tilt.actions.placeLimit(symbol, side, notional, limitPrice, label, opensOrAdds ? plan : null)
      : tilt.actions.order(symbol, side, notional, label, opensOrAdds ? plan : null);
  const sendRef = useRef(send);
  sendRef.current = send;
  const canSend = !tilt.busy && p > 0 && equity > 0 && notional > 0 && !(coolingUntil && !isLimit) && !noRoom;
  const canSendRef = useRef(canSend);
  canSendRef.current = canSend;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (!typing && (e.key === "b" || e.key === "B")) setSide(Side.Bid);
      else if (!typing && (e.key === "s" || e.key === "S")) setSide(Side.Ask);
      else if (e.key === "X" && e.shiftKey && !typing) tilt.actions.closeAll();
      else if (e.key === "Enter" && canSendRef.current && !el?.closest("button, a, select, summary") && (!typing || el?.closest(".ticket"))) {
        e.preventDefault();
        sendRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <section className="card ticket">
        <div className="card-head">
          <h2>{symbol}-PERP</h2>
          <span className="muted small">through the Tilt program</span>
        </div>
        <div className="budget">
          <div className="budget-head">
            <span>Risk left today</span>
            <span className="budget-num">
              {usd(free)} <span className="muted">/ {usd(budgetTotal, 0)}</span>
            </span>
          </div>
          <LimitBar value={budgetTotal - free} max={budgetTotal} label="Today's loss limit used or committed at your stops" />
          {committed > 0 ? (
            <div className="small muted">
              {committed >= budget && s.positions.some((x) => !x.stop)
                ? "A position without a stop can use the whole day's limit."
                : `${usd(committed)} committed at your stops${budget < budgetTotal ? `, ${usd(budgetTotal - budget)} already lost today` : ""}.`}
            </div>
          ) : null}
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
        <div className="size-mode">
          <span className="muted small">Order</span>
          <div className="mini-seg" role="tablist">
            <button className={!isLimit ? "on" : ""} onClick={() => setKind("market")}>
              Market
            </button>
            <button className={isLimit ? "on" : ""} onClick={() => setKind("limit")}>
              Limit
            </button>
          </div>
        </div>
        {isLimit ? (
          <div className="field">
            <span>{side === Side.Bid ? "Buy" : "Sell"} when the price reaches</span>
            <div className="stop-line">
              <input
                className="stop-input"
                inputMode="decimal"
                aria-label="Limit price"
                value={limitTyped ?? defaultLimit.toFixed(defaultLimit >= 1000 ? 0 : 2)}
                onChange={(e) => setLimitTyped(e.target.value)}
                onBlur={() => limitTyped !== null && limitN === null && setLimitTyped(null)}
              />
              <span className="muted small">{live > 0 ? `${pctSigned(((limitPrice - live) / live) * 100)} from ${price(live)}` : ""}</span>
            </div>
            {details ? (
              <div className="small muted explain">
                Kept by Tilt, not on the book: when the price gets there, your mandate is checked at that moment, then the order fills with its stop, or is cancelled.
              </div>
            ) : (
              <div className="small muted">
                Kept by Tilt, checked when it fills{" "}
                <Info>
                  Kept by Tilt, not on the book: when the price gets there, your mandate is checked at that moment, then the order fills with its stop, or is cancelled.
                </Info>
              </div>
            )}
          </div>
        ) : null}
        <div className="size-mode">
          <span className="muted small">Size by</span>
          <div className="mini-seg" role="tablist">
            <button className={mode === "risk" ? "on" : ""} onClick={() => setMode("risk")}>
              Risk
            </button>
            <button className={mode === "leverage" ? "on" : ""} onClick={() => setMode("leverage")}>
              Leverage
            </button>
          </div>
        </div>
        {riskMode ? (
          <div className="field">
            <span>If the stop is hit, I lose</span>
            <div className="risk-row">
              <input
                className="stop-input"
                inputMode="decimal"
                aria-label="Risk in dollars"
                value={riskTyped ?? riskWanted.toFixed(2)}
                onChange={(e) => setRiskTyped(e.target.value)}
                onBlur={() => riskTyped !== null && !(Number(riskTyped) > 0) && setRiskTyped(null)}
              />
              <div className="chips">
                {RISK_PCTS.map((x) => (
                  <button
                    key={x}
                    className={`chip ${riskTyped === null && riskPct === x ? "on" : ""}`}
                    onClick={() => {
                      setRiskPct(x);
                      setRiskTyped(null);
                    }}
                  >
                    {x}%
                  </button>
                ))}
                <button
                  className={`chip ${riskTyped === null && riskPct === "max" ? "on" : ""}`}
                  onClick={() => {
                    setRiskPct("max");
                    setRiskTyped(null);
                  }}
                >
                  Max
                </button>
              </div>
            </div>
            <div className="sized">
              <span className="sized-main">
                {usd(notional, 0)} <span className="muted">≈ {p ? qty(notional / p, market.baseLotDecimals) : "—"} {symbol}</span>
              </span>
              <span className="sized-lev">{lev(levAfter)}</span>
            </div>
            {sized?.cappedBy ? (
              <div className="small warn-text">
                {sized.cappedBy === "budget"
                  ? `Held to ${usd(sized.riskUsd)} at risk: that is what is left of today's loss limit.`
                  : `Held at your mandate's ${lev(m.active.maxLeverageX100)}: ${usd(sized.riskUsd)} at risk.`}
              </div>
            ) : (
              details ? (
                <div className="small muted explain">The stop is set by the market; the size makes a stop-out cost what you chose.</div>
              ) : null
            )}
          </div>
        ) : (
          <div className="field">
            <span>Size (multiple of your equity)</span>
            <div className="chips">
              {MULTIPLES.map((x) => (
                <button key={x} className={`chip ${x === multiple ? "on" : ""}`} onClick={() => setMultiple(x)}>
                  {x}x
                </button>
              ))}
            </div>
            {mode === "risk" ? <div className="small muted">You hold the other side: this order reduces your position.</div> : null}
          </div>
        )}

        {opensOrAdds ? (
          <div className="stop-box">
            <div className="stop-head">
              <label className="check">
                <input type="checkbox" checked={autoStop} onChange={(e) => setAutoStop(e.target.checked)} />
                Stop-loss
              </label>
              {autoStop ? (
                <div className="mini-seg" role="tablist" aria-label="Trailing">
                  <button className={trail === "off" ? "on" : ""} onClick={() => setTrail("off")} title="The stop stays where it is">
                    Fixed
                  </button>
                  <button className={trail === "start" ? "on" : ""} onClick={() => setTrail("start")} title="Follows the best price from now">
                    Trails
                  </button>
                  <button className={trail === "1r" ? "on" : ""} onClick={() => setTrail("1r")} title="Fixed until +1R, then breakeven, then follows">
                    Trails from +1R
                  </button>
                </div>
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
                    {plan?.trailBps ? `, follows the price at this distance` : ""}
                  </span>
                  {manual !== null ? (
                    <button className="link-btn" onClick={() => setManual(null)}>
                      Auto
                    </button>
                  ) : null}
                </div>
                <div className={`small ${stopNote ? "warn-text" : "muted"}`}>{stopNote ?? `Why here: ${stopWhy}`}</div>
                {trail === "1r" && stopPrice ? (
                  <div className="small muted">
                    Fixed until {price(atR({ entryUsd: p, stopUsd: stopPrice }, 1))} (+1R), then moves to breakeven {price(p)} and follows.
                  </div>
                ) : null}
                <div className="tp-row">
                  <span className="small">Take-profit</span>
                  <div className="chips">
                    <button className={`chip ${tpR === null ? "on" : ""}`} onClick={() => setTpR(null)}>
                      Off
                    </button>
                    {TP_RS.map((r) => (
                      <button
                        key={r}
                        className={`chip ${tpR === r && tpManual === null ? "on" : ""}`}
                        onClick={() => {
                          setTpR(r);
                          setTpManual(null);
                        }}
                      >
                        {r}R
                      </button>
                    ))}
                  </div>
                  {tpR ? (
                    <div className="mini-seg" role="tablist" aria-label="Share closed at the take-profit">
                      <button className={tpHalf ? "on" : ""} onClick={() => setTpHalf(true)}>
                        50%
                      </button>
                      <button className={!tpHalf ? "on" : ""} onClick={() => setTpHalf(false)}>
                        All
                      </button>
                    </div>
                  ) : null}
                </div>
                {tpUsd ? (
                  <div className="stop-line">
                    <input
                      className="stop-input"
                      inputMode="decimal"
                      aria-label="Take-profit price"
                      value={tpManual ?? tpUsd.toFixed(tpUsd >= 1000 ? 0 : 2)}
                      onChange={(e) => setTpManual(e.target.value)}
                      onBlur={() => {
                        if (tpManual === null) return;
                        if (!tpTyped) setTpManual(null);
                        else if (tpTyped.held) setTpManual(tpTyped.priceUsd.toFixed(tpTyped.priceUsd >= 1000 ? 0 : 2));
                      }}
                    />
                    <span className="muted small">
                      {(((tpUsd - p) / p) * 100).toFixed(2)}%{tpRNow !== null ? ` (${tpRNow.toFixed(1)}R)` : ""}
                    </span>
                    {tpManual !== null ? (
                      <button className="link-btn" onClick={() => setTpManual(null)}>
                        {tpR}R
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {tpTyped?.held ? (
                  <div className="small warn-text">Held just {longAfter ? "above" : "below"} the price, {price(tpTyped.priceUsd)}: a take-profit is on the winning side</div>
                ) : null}
                {tpUsd && stopPrice ? (
                  <div className="small muted">
                    At {price(tpUsd)}: <span className="good">+{usd(sizeOrder * Math.abs(tpUsd - p) * (tpHalf ? 0.5 : 1))}</span> on{" "}
                    {tpHalf ? "half" : "the whole"} position, for <span className="bad">−{usd(sizeOrder * Math.abs(p - stopPrice))}</span> at the stop.
                    {tpHalf ? " The rest keeps its stop." : ""}
                  </div>
                ) : null}
                {atrMult !== null && atrMult < 1 ? (
                  <div className="small warn-text noise">
                    Inside the noise: {atrMult.toFixed(1)} × the 15-min volatility.
                    {noise ? ` Over the last ${Math.round(noise.hours)} h, the price moved that far against a ${longAfter ? "long" : "short"} within 1 h ${Math.round(noise.rate * 100)}% of the time.` : ""}
                    {mode === "leverage" ? " Size by risk to keep a wider stop with a smaller size." : ""}
                  </div>
                ) : null}
              </>
            ) : null}
            {!autoStop ? <div className="small muted">No stop selected. The daily threshold restricts new exposure. The existing position can keep losing value.</div> : null}
          </div>
        ) : null}

        <div className="before">
          {details ? <h3>Before you click</h3> : null}
          <ul>
            {details ? (
            <li className="detail">
              Size: <strong>{usd(notional, 0)}</strong> ≈{" "}
              {p ? qty(notional / p, market.baseLotDecimals) : "—"} {symbol},
              {isLimit ? ` fills at ${price(limitPrice)} or better` : ` limit price ${price(p * (side === Side.Bid ? 1.01 : 0.99))} (1%)`}
            </li>
            ) : null}
            <li>
              Leverage after the order:{" "}
              <strong
                className={
                  levAfter > m.active.maxLeverageX100 && increases ? "bad" : ""
                }
              >
                {lev(levAfter)}
              </strong>{" "}
              (your mandate: {lev(m.active.maxLeverageX100)})
              <LimitBar value={levAfter} max={m.active.maxLeverageX100} label="Leverage after the order" />
            </li>
            {isLimit ? null : (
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
                        , fills only {qty(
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
            )}
            {details ? (
              <>
                {tiltFee ? <li className="detail">{tiltFee}</li> : null}
                <li className="detail">{funding}</li>
              </>
            ) : (
              <li className="muted small">
                Size, fees and funding{" "}
                <Info label="Size, fees and funding">
                  Size {usd(notional, 0)} ≈ {p ? qty(notional / p, market.baseLotDecimals) : "—"} {symbol},
                  {isLimit ? ` fills at ${price(limitPrice)} or better` : ` limit price ${price(p * (side === Side.Bid ? 1.01 : 0.99))} (1%)`}.
                  {tiltFee ? <> {tiltFee}.</> : null} {funding}.
                </Info>
              </li>
            )}
            {pos?.liquidationUsd ? (
              <li>
                Your {symbol} position is liquidated at{" "}
                <strong>{price(pos.liquidationUsd)}</strong> (
                {(((pos.liquidationUsd - p) / p) * 100).toFixed(1)}% from the price)
              </li>
            ) : null}
          </ul>
          {isLimit ? (
            <div className="verdict pending">
              <div>
                <strong>Checked when it fills.</strong> The program applies your mandate at the moment the price reaches {price(limitPrice)}:
                daily loss threshold, cooling-off, leverage. Refused then, the order is cancelled and nothing is traded.
              </div>
            </div>
          ) : (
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
                        , official liquidation (Hawkeye) at{" "}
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
            <Fine as="div">The real transaction, simulated on the network; nothing is sent.</Fine>
          </div>
          )}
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
            <div className="fine">You can still send it: the refusal is recorded on-chain.</div>
          ) : null}
        </div>

        {noRoom ? (
          <div className="banner warn small">
            At this size, your {pctBps(m.active.maxDailyLossBps)} daily limit leaves no room for a stop once the entry costs are paid. Pick a smaller
            size, or size by risk.
          </div>
        ) : null}
        <button
          className={`primary big ${side === Side.Bid ? "long" : "short"}`}
          disabled={!canSend}
          onClick={send}
        >
          {busy ? "Sending…" : label}
        </button>
        {details ? (
          <div className="keys small muted">
            <kbd>B</kbd> long <kbd>S</kbd> short <kbd>Enter</kbd> send <kbd>Shift</kbd>+<kbd>X</kbd> close all
          </div>
        ) : null}
      </section>

    </>
  );
}
