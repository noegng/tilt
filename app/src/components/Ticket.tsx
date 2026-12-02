import { Side } from "@tilt/client";
import { useEffect, useRef, useState } from "react";
import { LimitBar } from "./LimitBar.tsx";
import { LiqMap } from "./LiqMap.tsx";
import { lev, pctBps, pctSigned, price, qty, usd } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

const MULTIPLES = [1, 3, 5, 10, 20];

export function Ticket({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const s = tilt.snap!;
  const m = s.mandate!;
  const [symbol, setSymbol] = useState("SOL");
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

  const label = `${side === Side.Bid ? "Long" : "Short"} ${symbol} ${multiple}x`;
  const busy = tilt.busy === `order-${symbol}`;

  return (
    <>
      <section className="card ticket">
        <div className="card-head">
          <h2>Market order</h2>
          <span className="muted small">
            goes through the Tilt program, never direct
          </span>
        </div>
        <div className="tabs">
          {cfg.markets.map((x) => (
            <button
              key={x.symbol}
              className={`tab ${x.symbol === symbol ? "on" : ""}`}
              onClick={() => setSymbol(x.symbol)}
            >
              {x.symbol}-PERP{" "}
              <span className="muted">{price(tilt.priceOf(x.symbol))}</span>
              {!m.active.markets.includes(x.assetId) ? (
                <span className="tag">not in mandate</span>
              ) : null}
            </button>
          ))}
        </div>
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
          onClick={() => tilt.actions.order(symbol, side, notional, label)}
        >
          {busy ? "Sending…" : label}
        </button>
      </section>
      <LiqMap
        symbol={symbol}
        mine={pos?.liquidationUsd ?? null}
        projected={v && v.ok ? v.liquidationUsd : null}
      />
    </>
  );
}
