import { type LiqMap as LiqMapData, liqBuckets } from "@tilt/client";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  LineStyle,
  type UTCTimestamp,
  createChart,
} from "lightweight-charts";
import { useEffect, useRef, useState } from "react";
import { api, type Candle } from "../lib/api.ts";
import { price, usd } from "../lib/format.ts";

// Colours come from the stylesheet's tokens (canvas cannot read var()); blue = longs, orange = shorts.
const tok = (name: string) =>
  typeof document === "undefined" ? "" : getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const LONG = "var(--chart-long-liq)";
const SHORT = "var(--chart-short-liq)";
const STEP_PCT = 0.5;
const RANGE_PCT = 30;

/** A stop line the trader can drag; the price is clamped to [min, max] and sent on release. */
export type DraggableStop = { price: number; min: number; max: number; onDrop: (price: number) => void };

export type ChartLevels = {
  /** your current liquidation price on this market */
  mine: number | null;
  /** your liquidation price if the order in the ticket goes through */
  projected: number | null;
  /** price at which today's loss reaches your mandate's limit */
  lock: number | null;
  /** your stop on this market, and the one the order in the ticket would place */
  stop: number | null;
  plannedStop: number | null;
  /** take-profit of your position, and limit orders waiting in Tilt */
  tp?: number | null;
  /** the take-profit the order in the ticket would place */
  plannedTp?: number | null;
  limits?: number[];
};

/**
 * The market as a trader reads it: real 1 min candles (the demo network follows
 * Hyperliquid), with your mandate drawn on the price axis and every other Phoenix
 * trader's liquidation stacked at the price where it happens.
 */
/** A far level joins the scale only within this many focus spans of it (else the candles flatten into a line). */
const FAR_SPANS = 0.25;
/** One-minute candles shown when a market opens (the rest is a scroll away). */
const DEFAULT_BARS = 45;

export function PriceChart({
  symbol,
  live,
  levels,
  drag = {},
}: {
  symbol: string;
  live: number;
  levels: ChartLevels;
  drag?: { stop?: DraggableStop | null; planned?: DraggableStop | null; tp?: DraggableStop | null; plannedTp?: DraggableStop | null };
}) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lines = useRef<IPriceLine[]>([]);
  const last = useRef<Candle | null>(null);
  const extra = useRef<number[]>([]);
  const optional = useRef<number[]>([]);
  /** Optional levels the last autoscale kept on screen (the others are named in the legend). */
  const visible = useRef<Set<number>>(new Set());
  const [liq, setLiq] = useState<LiqMapData | null>(null);
  const [, redraw] = useState(0);
  const [empty, setEmpty] = useState(false);

  // Chart, created once.
  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: tok("--chart-text"),
        fontFamily: tok("--chart-font"),
        fontSize: 12,
        attributionLogo: true,
      },
      grid: { vertLines: { color: tok("--chart-grid") }, horzLines: { color: tok("--chart-grid") } },
      rightPriceScale: { borderColor: tok("--chart-border"), scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: tok("--chart-border"), timeVisible: true, secondsVisible: false, rightOffset: 8 },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const s = c.addSeries(CandlestickSeries, {
      upColor: tok("--chart-up"),
      downColor: tok("--chart-down"),
      borderVisible: false,
      wickUpColor: tok("--chart-up"),
      wickDownColor: tok("--chart-down"),
      priceLineColor: tok("--chart-price"),
      // Keep your own levels on screen even when they sit outside the candles' range.
      autoscaleInfoProvider: (base: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const r = base();
        if (!r) return r;
        // Focus = the candles and the levels you trade on (stop, take-profit, the day's threshold).
        let lo = Math.min(r.priceRange.minValue, ...extra.current);
        let hi = Math.max(r.priceRange.maxValue, ...extra.current);
        // A far level (a liquidation, mostly) joins only if it does not crush the focus; else it is named in the legend.
        const span = Math.max(hi - lo, hi * 0.002);
        const shown = new Set<number>();
        for (const p of optional.current) {
          if (p >= lo - FAR_SPANS * span && p <= hi + FAR_SPANS * span) shown.add(p);
        }
        for (const p of shown) {
          lo = Math.min(lo, p);
          hi = Math.max(hi, p);
        }
        visible.current = shown;
        return { priceRange: { minValue: lo, maxValue: hi } };
      },
    });
    chart.current = c;
    series.current = s;
    const onRange = () => redraw((x) => x + 1);
    c.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    const ro = new ResizeObserver(onRange);
    ro.observe(box.current);
    return () => {
      ro.disconnect();
      c.remove();
      chart.current = null;
      series.current = null;
      lines.current = [];
    };
  }, []);

  // Candles for this market.
  useEffect(() => {
    let alive = true;
    last.current = null;
    series.current?.setData([]);
    const load = async (first: boolean) => {
      const r = await api.candles(symbol).catch(() => null);
      if (!alive || !r || !series.current) return;
      setEmpty(r.candles.length === 0);
      series.current.setData(r.candles.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })));
      last.current = r.candles.at(-1) ?? null;
      // Open on the last 45 minutes: the vertical scale then follows the recent price, where a leveraged stop lives.
      if (first) {
        const n = r.candles.length;
        if (n > DEFAULT_BARS) chart.current?.timeScale().setVisibleLogicalRange({ from: n - DEFAULT_BARS, to: n + 2 });
        else chart.current?.timeScale().scrollToRealTime();
      }
      redraw((x) => x + 1);
    };
    load(true);
    const id = setInterval(() => load(false), 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [symbol]);

  // The live price moves the last candle between two loads.
  useEffect(() => {
    if (!series.current || !(live > 0)) return;
    const t = Math.floor(Date.now() / 60_000) * 60;
    const prev = last.current;
    const k: Candle =
      prev && prev.t === t
        ? { ...prev, h: Math.max(prev.h, live), l: Math.min(prev.l, live), c: live }
        : prev && prev.t > t
          ? prev
          : { t, o: prev?.c ?? live, h: Math.max(prev?.c ?? live, live), l: Math.min(prev?.c ?? live, live), c: live };
    if (prev && k.t < prev.t) return;
    last.current = k;
    series.current.update({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c });
  }, [live]);

  // Everyone else's liquidations (exact: every Phoenix account, Hawkeye's price).
  useEffect(() => {
    let alive = true;
    setLiq(null);
    const load = () => api.liqmap(symbol).then((d) => alive && setLiq(d)).catch(() => undefined);
    load();
    const id = setInterval(load, 20_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [symbol]);

  // Your levels, drawn on the price axis.
  const { mine, projected, lock, stop, plannedStop } = levels;
  const tp = levels.tp ?? null;
  const plannedTp = levels.plannedTp ?? null;
  const limitsKey = (levels.limits ?? []).join(",");
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    const add = (p: number | null, color: string, title: string, style = LineStyle.Solid) => {
      if (p && p > 0) lines.current.push(s.createPriceLine({ price: p, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }));
    };
    add(lock, tok("--chart-lock"), "daily loss threshold", LineStyle.Solid);
    add(stop, tok("--chart-stop"), "stop", LineStyle.Solid);
    if (plannedStop && (!stop || Math.abs(plannedStop - stop) / plannedStop > 0.001)) add(plannedStop, tok("--chart-stop"), "stop with this order", LineStyle.Dashed);
    add(tp, tok("--chart-tp"), "take-profit", LineStyle.Solid);
    if (plannedTp && (!tp || Math.abs(plannedTp - tp) / plannedTp > 0.001)) add(plannedTp, tok("--chart-tp"), "take-profit with this order", LineStyle.Dashed);
    for (const l of levels.limits ?? []) add(l, tok("--chart-limit"), "limit order", LineStyle.Dotted);
    add(mine, tok("--chart-liq"), "your liquidation", LineStyle.Solid);
    if (projected && (!mine || Math.abs(projected - mine) / projected > 0.001))
      add(projected, tok("--chart-liq"), "after this order", LineStyle.Dashed);
    // The stop and the day's threshold always fit on screen; the rest only when it does not flatten the candles.
    const pos = (xs: (number | null | undefined)[]) => xs.filter((x): x is number => !!x && x > 0);
    extra.current = pos([lock, stop, plannedStop]);
    optional.current = pos([tp, plannedTp, ...(levels.limits ?? []), mine, projected]);
    chart.current?.priceScale("right").applyOptions({ autoScale: true });
    redraw((x) => x + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, projected, lock, stop, plannedStop, tp, plannedTp, limitsKey, symbol]);
  const far = (p: number | null) => (p && p > 0 && !visible.current.has(p) ? p : null);
  const farMine = far(mine);
  const farProjected = far(projected);

  // Liquidation clusters as a histogram along the right edge, at their real price.
  const bars: { top: number; h: number; w: number; long: boolean; label: string }[] = [];
  let below = 0;
  let above = 0;
  const s = series.current;
  const mark = liq?.markUsd ?? live;
  if (s && liq && mark > 0 && box.current) {
    const buckets = liqBuckets(liq.positions, mark, { stepPct: STEP_PCT, rangePct: RANGE_PCT });
    const max = Math.max(1, ...buckets.map((b) => b.longUsd + b.shortUsd));
    const height = box.current.clientHeight - 28;
    for (const b of buckets) {
      const v = b.longUsd + b.shortUsd;
      if (!v) continue;
      const y1 = s.priceToCoordinate(b.toUsd);
      const y2 = s.priceToCoordinate(b.fromUsd);
      if (y1 === null || y2 === null || y2 < 0 || y1 > height) {
        if (b.toUsd < mark) below += v;
        else above += v;
        continue;
      }
      const long = b.longUsd >= b.shortUsd;
      bars.push({
        top: Math.max(0, y1),
        h: Math.max(2, Math.min(height, y2) - Math.max(0, y1) - 1),
        w: 8 + (v / max) * 112,
        long,
        label: `${usd(v, 0)} of ${long ? "longs" : "shorts"} liquidated between ${price(b.fromUsd)} and ${price(b.toUsd)} (${b.traders} trader${b.traders > 1 ? "s" : ""})`,
      });
    }
  }

  const handles = (["stop", "planned", "tp", "plannedTp"] as const)
    .map((k) => ({ k, d: drag[k] }))
    .filter((h): h is { k: HandleKind; d: DraggableStop } => !!h.d);

  return (
    <div className="chart">
      <div className="chart-box" ref={box}>
        {s && box.current
          ? handles.map(({ k, d }) => <StopHandle key={k} kind={k} d={d} series={s} box={box.current!} live={live} />)
          : null}
        <div className="liq-layer" aria-hidden="true">
          {bars.map((b) => (
            <div key={b.top} className="liq-bar" title={b.label} style={{ top: b.top, height: b.h, width: b.w, background: b.long ? LONG : SHORT }} />
          ))}
        </div>
        {empty ? <div className="chart-empty muted small">Price history is loading…</div> : null}
      </div>
      <div className="chart-legend small">
        <span>
          <i style={{ background: LONG }} /> longs liquidated
        </span>
        <span>
          <i style={{ background: SHORT }} /> shorts liquidated
        </span>
        <span className="muted">
          {liq ? `${liq.positions.length} positions with a reported level · ${liq.traders} accounts scanned · ${liq.unread === undefined ? 'coverage unknown' : `${liq.unread} unread`} · ${new Date(liq.at).toLocaleTimeString()}` : "reading Phoenix accounts…"}
        </span>
        {farMine || farProjected ? (
          <span className="far-liq">
            {farMine ? `your liquidation ${price(farMine)} (${(((farMine - live) / live) * 100).toFixed(1)}%)` : ""}
            {farMine && farProjected ? ", " : ""}
            {farProjected ? `after this order ${price(farProjected)}` : ""}
            <span className="muted">; drag the price axis to see it</span>
          </span>
        ) : null}
        {below || above ? (
          <span className="muted">
            off screen: {below ? `${usd(below, 0)} below` : ""}
            {below && above ? ", " : ""}
            {above ? `${usd(above, 0)} above` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A grab bar over a stop line. Drag it up or down: the price follows the pointer within
 * the allowed range (between the price and your mandate's limit); release to apply.
 */
type HandleKind = "stop" | "planned" | "tp" | "plannedTp";
const HANDLE_LABEL: Record<HandleKind, string> = {
  stop: "Drag your stop",
  planned: "Drag the stop of this order",
  tp: "Drag your take-profit",
  plannedTp: "Drag the take-profit of this order",
};

function StopHandle({
  kind,
  d,
  series,
  box,
  live,
}: {
  kind: HandleKind;
  d: DraggableStop;
  series: ISeriesApi<"Candlestick">;
  box: HTMLDivElement;
  live: number;
}) {
  const [dragging, setDragging] = useState<number | null>(null);
  // After a release, show the new level until the chain catches up (or 20 s).
  const [sent, setSent] = useState<{ price: number; from: number } | null>(null);
  useEffect(() => {
    if (sent && Math.abs(d.price - sent.price) / sent.price < 0.0005) setSent(null);
  }, [d.price, sent]);
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => setSent(null), 20_000);
    return () => clearTimeout(t);
  }, [sent]);

  const shown = dragging ?? sent?.price ?? d.price;
  const y = series.priceToCoordinate(shown);
  const height = box.clientHeight - 28;
  if (y === null || y < 0 || y > height) return null;
  const clamp = (p: number) => Math.min(d.max, Math.max(d.min, p));
  const priceAt = (clientY: number) => {
    const p = series.coordinateToPrice(clientY - box.getBoundingClientRect().top);
    return p === null ? null : clamp(p);
  };
  const dist = live > 0 ? ((shown - live) / live) * 100 : 0;
  const decimals = shown >= 1000 ? 0 : 2;
  return (
    <div
      className={`stop-handle ${dragging !== null ? "dragging" : ""} ${kind}`}
      style={{ top: y - 7 }}
      role="slider"
      aria-label={HANDLE_LABEL[kind]}
      aria-valuenow={Number(shown.toFixed(decimals))}
      aria-valuemin={Number(d.min.toFixed(decimals))}
      aria-valuemax={Number(d.max.toFixed(decimals))}
      tabIndex={0}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(clamp(shown));
      }}
      onPointerMove={(e) => {
        if (dragging === null) return;
        const p = priceAt(e.clientY);
        if (p !== null) setDragging(p);
      }}
      onPointerUp={() => {
        if (dragging === null) return;
        const p = dragging;
        setDragging(null);
        if (Math.abs(p - d.price) / d.price > 0.0002) {
          setSent({ price: p, from: d.price });
          d.onDrop(p);
        }
      }}
      onPointerCancel={() => setDragging(null)}
      onKeyDown={(e) => {
        const step = (e.shiftKey ? 0.005 : 0.001) * shown;
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const p = clamp(shown + (e.key === "ArrowUp" ? step : -step));
          setSent({ price: p, from: d.price });
          d.onDrop(p);
        }
      }}
    >
      <span className="stop-grip" aria-hidden="true" />
      {dragging !== null || sent ? (
        <span className="stop-drag-label">
          {price(shown)} ({dist.toFixed(2)}%){dragging === null ? (kind === "stop" || kind === "tp" ? ", sending…" : "") : ""}
        </span>
      ) : (
        <span className="stop-drag-hint">drag</span>
      )}
    </div>
  );
}
