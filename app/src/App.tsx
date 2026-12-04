import { StopReason, lockPriceUsd } from "@tilt/client";
import { useCallback, useEffect, useState } from "react";
import { AccountCard, Positions } from "./components/Account.tsx";
import { DemoPanel } from "./components/DemoPanel.tsx";
import { Journal } from "./components/Journal.tsx";
import { MandateCard } from "./components/MandateCard.tsx";
import { Onboarding } from "./components/Onboarding.tsx";
import { MarketBar } from "./components/MarketBar.tsx";
import { PriceChart } from "./components/PriceChart.tsx";
import { Ticket, type TicketPreview } from "./components/Ticket.tsx";
import { short } from "./lib/format.ts";
import { useTilt } from "./useTilt.ts";
import { WalletMenu } from "./components/WalletMenu.tsx";

export function App() {
  const tilt = useTilt();
  const { health, wallet } = tilt;
  const [pro, setPro] = useState(() => localStorage.getItem("tilt-pro") === "1");
  useEffect(() => localStorage.setItem("tilt-pro", pro ? "1" : "0"), [pro]);
  const hasMandate = !!(tilt.loaded && tilt.snap?.mandate);
  // Signing happens at the bottom of the intro; the app starts at the top.
  useEffect(() => {
    if (hasMandate) window.scrollTo({ top: 0 });
  }, [hasMandate]);
  const [symbol, setSymbol] = useState("SOL");
  const [projected, setProjected] = useState<number | null>(null);
  const [plannedStop, setPlannedStop] = useState<number | null>(null);
  const [plannedRange, setPlannedRange] = useState<{ min: number; max: number } | null>(null);
  const [draggedStop, setDraggedStop] = useState<{ price: number; n: number } | null>(null);
  const [plannedTp, setPlannedTp] = useState<number | null>(null);
  const [plannedTpRange, setPlannedTpRange] = useState<{ min: number; max: number } | null>(null);
  const [draggedTp, setDraggedTp] = useState<{ price: number; n: number } | null>(null);
  useEffect(() => {
    setDraggedStop(null);
    setDraggedTp(null);
  }, [symbol]);
  const onProjected = useCallback((x: TicketPreview) => {
    setProjected(x.liqUsd);
    setPlannedStop(x.stopUsd);
    setPlannedRange(x.stopRange);
    setPlannedTp(x.tpUsd);
    setPlannedTpRange(x.tpRange);
  }, []);
  const pos = tilt.snap?.positions.find((x) => x.market.symbol === symbol) ?? null;
  const lock = tilt.snap?.mandate && tilt.cfg ? lockPriceUsd(tilt.snap, pos, tilt.now, tilt.cfg.daySecs) : null;
  // Your stop can be dragged between the price and the mandate's limit (a hair inside it).
  const live = tilt.priceOf(symbol) || pos?.markUsd || 0;
  const stopDrag =
    pos?.stop && live > 0 && !tilt.busy
      ? pos.size > 0
        ? { price: pos.stop.triggerUsd, min: lock ? lock * 1.003 : live * 0.85, max: live * 0.9995 }
        : { price: pos.stop.triggerUsd, min: live * 1.0005, max: lock ? lock * 0.997 : live * 1.15 }
      : null;
  // Your take-profit moves anywhere beyond the price (a hair past it at least).
  const tpDrag =
    pos?.stop?.tpUsd && live > 0 && !tilt.busy
      ? pos.size > 0
        ? { price: pos.stop.tpUsd, min: live * 1.0005, max: live * 3 }
        : { price: pos.stop.tpUsd, min: live / 3, max: live * 0.9995 }
      : null;
  const keeperFresh = health?.lastKeeper ? Date.now() - health.lastKeeper.at < 120_000 : health?.seeded;

  return (
    <div className={`app ${tilt.loaded && tilt.snap?.mandate ? "" : "is-intro"} ${pro ? "pro" : ""}`}>
      <header className="top wrap">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          <span className="name">Tilt</span>
          <span className="tagline">your limits, enforced by the program</span>
        </div>
        <div className="status">
          {health ? (
            <span className={`dot ${health.seeded && keeperFresh ? "good" : "warn"}`} title="demo network slot">
              demo network, slot {health.slot}
            </span>
          ) : null}
          <WalletMenu tilt={tilt} />
          {tilt.snap?.mandate ? (
            <button
              className={`pro-toggle ${pro ? "on" : ""}`}
              aria-pressed={pro}
              title="Pro mode: fewer words, keyboard shortcuts"
              onClick={() => setPro((x) => !x)}
            >
              Pro
            </button>
          ) : null}
        </div>
      </header>

      {tilt.fatal ? (
        <div className="wrap">
          <div className="banner bad">{tilt.fatal}</div>
        </div>
      ) : null}
      {!tilt.fatal && !tilt.loaded ? <div className="loading">Connecting to the demo network…</div> : null}

      {!hasMandate ? (
        <>
          <Onboarding tilt={tilt.loaded && tilt.snap && tilt.cfg && !tilt.fatal ? tilt : null} />
          {tilt.journal.length ? (
            <div className="wrap intro-journal">
              <Journal tilt={tilt} />
            </div>
          ) : null}
        </>
      ) : null}

      {tilt.loaded && tilt.snap?.mandate ? (
        <div className="wrap terminal-shell">
          <main className="terminal">
            <div className="col main-col">
              <section className="card chart-card">
                <MarketBar tilt={tilt} symbol={symbol} onSelect={setSymbol} />
                <PriceChart
                  symbol={symbol}
                  live={tilt.priceOf(symbol)}
                  levels={{
                    mine: pos?.liquidationUsd ?? null,
                    projected,
                    lock,
                    stop: pos?.stop?.triggerUsd ?? null,
                    plannedStop,
                    tp: pos?.stop?.tpUsd ?? null,
                    plannedTp,
                    limits: tilt.snap.orders.filter((o) => o.market.symbol === symbol).map((o) => o.limitUsd),
                  }}
                  drag={{
                    stop:
                      stopDrag && pos && stopDrag.min < stopDrag.max
                        ? {
                            ...stopDrag,
                            onDrop: (p) =>
                              tilt.actions.setStop(pos, {
                                priceUsd: p,
                                trailBps: pos.stop?.trailBps ? Math.max(10, Math.round((Math.abs(live - p) / live) * 10_000)) : 0,
                                reason: StopReason.Manual,
                                // keep the 1R activation only while it still fits (the hook checks)
                              }),
                          }
                        : null,
                    planned:
                      plannedStop && plannedRange && (!pos?.stop || Math.abs(plannedStop - pos.stop.triggerUsd) / plannedStop > 0.001)
                        ? { price: plannedStop, ...plannedRange, onDrop: (p) => setDraggedStop((d) => ({ price: p, n: (d?.n ?? 0) + 1 })) }
                        : null,
                    tp:
                      tpDrag && pos?.stop
                        ? { ...tpDrag, onDrop: (p) => tilt.actions.setTakeProfit(pos, p, pos.stop?.tpBps || 10_000) }
                        : null,
                    plannedTp:
                      plannedTp && plannedTpRange && (!pos?.stop?.tpUsd || Math.abs(plannedTp - pos.stop.tpUsd) / plannedTp > 0.001)
                        ? { price: plannedTp, ...plannedTpRange, onDrop: (p) => setDraggedTp((d) => ({ price: p, n: (d?.n ?? 0) + 1 })) }
                        : null,
                  }}
                />
              </section>
              <Positions tilt={tilt} />
              <div className="below">
                <AccountCard tilt={tilt} />
                <Journal tilt={tilt} />
              </div>
              <DemoPanel tilt={tilt} />
            </div>
            <div className="col side-col">
              <Ticket tilt={tilt} symbol={symbol} onProjected={onProjected} draggedStop={draggedStop} draggedTp={draggedTp} pro={pro} />
              <MandateCard tilt={tilt} />
            </div>
          </main>
        </div>
      ) : null}

      <footer className="foot">
        <div className="wrap foot-mast">
          <p className="foot-word">Tilt</p>
          <ul className="foot-lines">
            <li>Perps &amp; Prediction Markets hackathon, Solana Foundation</li>
            <li>Demo network with fake USDC, no real funds</li>
            <li>Pinocchio program, Phoenix CPI (Rise), Hawkeye</li>
          </ul>
        </div>
      </footer>
    </div>
  );
}
