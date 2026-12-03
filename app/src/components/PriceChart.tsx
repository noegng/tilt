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

// Same validated pair as the liquidation map: blue = longs, orange = shorts.
const LONG = "#5b9cf2";
const SHORT = "#e07b39";
const STEP_PCT = 0.5;
const RANGE_PCT = 30;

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
};

/**
 * The market as a trader reads it: real 1 min candles (the demo network follows
 * Hyperliquid), with your mandate drawn on the price axis and every other Phoenix
 * trader's liquidation stacked at the price where it happens.
 */
export function PriceChart({ symbol, live, levels }: { symbol: string; live: number; levels: ChartLevels }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const lines = useRef<IPriceLine[]>([]);
  const last = useRef<Candle | null>(null);
  const extra = useRef<number[]>([]);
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
        textColor: "#7a8296",
        fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
        fontSize: 11,
        attributionLogo: true,
      },
      grid: { vertLines: { color: "rgba(238,240,245,0.04)" }, horzLines: { color: "rgba(238,240,245,0.04)" } },
      rightPriceScale: { borderColor: "rgba(238,240,245,0.08)", scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: "rgba(238,240,245,0.08)", timeVisible: true, secondsVisible: false, rightOffset: 8 },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const s = c.addSeries(CandlestickSeries, {
      upColor: "#4cc38a",
      downColor: "#e5484d",
      borderVisible: false,
      wickUpColor: "#4cc38a",
      wickDownColor: "#e5484d",
      priceLineColor: "#a3a9b8",
      // Keep your own levels on screen even when they sit outside the candles' range.
      autoscaleInfoProvider: (base: () => { priceRange: { minValue: number; maxValue: number } } | null) => {
        const r = base();
        if (!r) return r;
        const xs = extra.current;
        return {
          priceRange: {
            minValue: Math.min(r.priceRange.minValue, ...xs),
            maxValue: Math.max(r.priceRange.maxValue, ...xs),
          },
        };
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
      if (first) chart.current?.timeScale().scrollToRealTime();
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
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    for (const l of lines.current) s.removePriceLine(l);
    lines.current = [];
    const add = (p: number | null, color: string, title: string, style = LineStyle.Solid) => {
      if (p && p > 0) lines.current.push(s.createPriceLine({ price: p, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }));
    };
    add(lock, "#a9c8ff", "mandate locks the day", LineStyle.Solid);
    add(stop, "#d9a54e", "stop", LineStyle.Solid);
    if (plannedStop && (!stop || Math.abs(plannedStop - stop) / plannedStop > 0.001)) add(plannedStop, "#d9a54e", "stop with this order", LineStyle.Dashed);
    add(mine, "#e5484d", "your liquidation", LineStyle.Solid);
    if (projected && (!mine || Math.abs(projected - mine) / projected > 0.001))
      add(projected, "#e5484d", "after this order", LineStyle.Dashed);
    // The mandate's line always fits on screen; a liquidation only when it is near (else the candles flatten).
    const near = (p: number | null) => !!p && p > 0 && live > 0 && Math.abs(p / live - 1) < 0.08;
    extra.current = [lock, stop, plannedStop, near(mine) ? mine : null, near(projected) ? projected : null].filter((x): x is number => !!x && x > 0);
    chart.current?.priceScale("right").applyOptions({ autoScale: true });
    redraw((x) => x + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, projected, lock, stop, plannedStop, symbol]);
  const far = (p: number | null) => (p && live > 0 && Math.abs(p / live - 1) >= 0.08 ? p : null);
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

  return (
    <div className="chart">
      <div className="chart-box" ref={box}>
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
          {liq ? `every Phoenix account read (${liq.positions.length} positions), liquidation prices by Hawkeye` : "reading Phoenix accounts…"}
        </span>
        {farMine || farProjected ? (
          <span className="far-liq">
            {farMine ? `your liquidation ${price(farMine)} (${(((farMine - live) / live) * 100).toFixed(1)}%)` : ""}
            {farMine && farProjected ? " · " : ""}
            {farProjected ? `after this order ${price(farProjected)}` : ""}
            <span className="muted"> · drag the price axis to see it</span>
          </span>
        ) : null}
        {below || above ? (
          <span className="muted">
            off screen: {below ? `${usd(below, 0)} below` : ""}
            {below && above ? " · " : ""}
            {above ? `${usd(above, 0)} above` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}
