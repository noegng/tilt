import { Fine, Info, useDetails } from "./Info.tsx";
import { useState } from "react";
import { type Position, StopReason, atR, clampStop, clampTp, lockPriceUsd } from "@tilt/client";
import { lev, price, qty, usd } from "../lib/format.ts";
import { STOP_REASON_TEXT, type Tilt } from "../useTilt.ts";

export function AccountCard({ tilt }: { tilt: Tilt }) {
  const s = tilt.snap!;
  const [amount, setAmount] = useState(500);
  // Today's P&L = what the mandate measures: equity against the day's base (deposits and withdrawals excluded).
  const m = s.mandate;
  const today = tilt.cfg ? Math.floor(tilt.now / tilt.cfg.daySecs) : -1;
  const base = m ? (m.dayIndex === today ? Number(m.dayStartEquity + m.dayNetFlows) / 1e6 : s.equityUsd) : null;
  const dayPnl = base !== null ? s.equityUsd - base : null;
  const dayPct = base && dayPnl !== null ? (dayPnl / base) * 100 : null;
  const tone = (x: number) => (x < -0.005 ? "bad" : x > 0.005 ? "good" : "");
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          Account{" "}
          <Info>
            Read by Hawkeye, Phoenix’s risk engine. Tilt never locks your money, only your risk-taking. Phoenix holds a deposit for ~150
            slots before it can leave.
          </Info>
        </h2>
        {useDetails() ? <span className="muted small">read by Hawkeye, Phoenix’s risk engine</span> : null}
      </div>
      <div className="kpis">
        <div>
          <span className="muted">Equity</span>
          <strong className="num">{usd(s.equityUsd, Math.abs(s.equityUsd) >= 100 ? 0 : 2)}</strong>
        </div>
        {dayPnl !== null ? (
          <div>
            <span className="muted">
              P&amp;L today{" "}
              <Info label="How today's P&L is counted">
                Equity now against the start of the Tilt day, deposits and withdrawals excluded: closed trades with their fees and
                spread, plus open positions. It is what your daily loss limit measures. The journal’s “Realized” counts closed trades
                over every day.
              </Info>
            </span>
            <strong className={`num ${tone(dayPnl)}`}>
              {usd(dayPnl, Math.abs(dayPnl) >= 100 ? 0 : 2)}
              {dayPct !== null ? <span className="muted small"> {dayPct > 0 ? "+" : ""}{dayPct.toFixed(2)}%</span> : null}
            </strong>
            <span className={`small ${tone(s.pnlUsd)}`}>open: {usd(s.pnlUsd)}</span>
          </div>
        ) : (
          <div>
            <span className="muted">Unrealized PnL</span>
            <strong className={`num ${tone(s.pnlUsd)}`}>{usd(s.pnlUsd, Math.abs(s.pnlUsd) >= 100 ? 0 : 2)}</strong>
          </div>
        )}
        <div>
          <span className="muted">Exposure</span>
          <strong className="num">{usd(s.notionalUsd, 0)}</strong>
        </div>
        <div>
          <span className="muted">Leverage</span>
          <strong className="num">{lev(s.leverageX100)}</strong>
        </div>
      </div>
      <div className="wallet-line muted small">
        Wallet: {usd(s.walletUsdc, 0)} USDC, {usd(s.walletPhoenix, 0)} in Phoenix collateral.<br />
        Withdrawable now:{" "}
        {usd(s.withdrawableUsd)}
      </div>
      <div className="row">
        <button className="ghost" disabled={!!tilt.busy || s.withdrawableUsd <= 0} onClick={tilt.actions.withdrawAll}>
          {tilt.busy === "withdraw" ? "Withdrawing…" : "Withdraw to my wallet"}
        </button>
      </div>
      <div className="row">
        <input className="num-input" type="number" min={10} step={50} value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
        <button className="ghost" disabled={!!tilt.busy || amount <= 0 || amount > s.walletUsdc} onClick={() => tilt.actions.deposit(amount)}>
          {tilt.busy === "deposit" ? "Depositing…" : "Deposit (USDC)"}
        </button>
      </div>
      <Fine>Tilt never locks your money, only your risk-taking. Phoenix holds a deposit for ~150 slots before it can leave.</Fine>
    </section>
  );
}

export function Positions({ tilt }: { tilt: Tilt }) {
  const s = tilt.snap!;
  const busy = !!tilt.busy;
  return (
    <section className="card positions">
      <div className="card-head">
        <h2>Positions</h2>
        {s.positions.length > 0 ? (
          <button className="small-btn" disabled={busy} onClick={() => tilt.actions.closeAll()}>
            {tilt.busy === "close-all" ? "Closing…" : "Close all"}
          </button>
        ) : null}
      </div>
      {s.positions.length === 0 && s.orders.length === 0 ? (
        <p className="muted">No open position. Your next order comes with its stop.</p>
      ) : s.positions.length === 0 ? null : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Market</th>
                <th className="num">Size</th>
                <th className="num">Entry</th>
                <th className="num">Mark</th>
                <th className="num">PnL</th>
                <th className="num">Liquidation</th>
                <th>Stop</th>
                <th className="num">Close</th>
              </tr>
            </thead>
            <tbody>
              {s.positions.map((p) => (
                <tr key={p.market.symbol}>
                  <td>
                    <span className={`side ${p.size > 0 ? "long" : "short"}`}>{p.size > 0 ? "Long" : "Short"}</span> {p.market.symbol}
                  </td>
                  <td className="num">{qty(Math.abs(p.size), p.market.baseLotDecimals)}</td>
                  <td className="num">{price(p.entryUsd)}</td>
                  <td className="num">{price(p.markUsd)}</td>
                  <td className={`num ${p.pnlUsd < 0 ? "bad" : "good"}`}>{usd(p.pnlUsd)}</td>
                  <td className="num">{p.liquidationUsd ? price(p.liquidationUsd) : "—"}</td>
                  <td>
                    <StopCell tilt={tilt} p={p} />
                  </td>
                  <td className="num">
                    <div className="close-btns">
                      {[0.25, 0.5].map((f) => (
                        <button key={f} className="small-btn ghost" disabled={busy} onClick={() => tilt.actions.close(p, f)}>
                          {f * 100}%
                        </button>
                      ))}
                      <button className="small-btn" disabled={busy} onClick={() => tilt.actions.close(p)}>
                        {tilt.busy === `close-${p.market.symbol}` ? "…" : "Close"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {s.orders.length > 0 ? <OpenOrders tilt={tilt} /> : null}
    </section>
  );
}

function OpenOrders({ tilt }: { tilt: Tilt }) {
  const s = tilt.snap!;
  return (
    <div className="orders">
      <h3>
        Limit orders kept by Tilt <Info>Checked against your mandate when the price reaches them, not now.</Info>
      </h3>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Market</th>
              <th className="num">Size</th>
              <th className="num">Limit</th>
              <th className="num">From price</th>
              <th>Stop and target</th>
              <th className="num" />
            </tr>
          </thead>
          <tbody>
            {s.orders.map((o) => {
              const live = tilt.priceOf(o.market.symbol);
              return (
                <tr key={`${o.index}-${o.createdAt}`}>
                  <td>
                    <span className={`side ${o.long ? "long" : "short"}`}>{o.long ? "Buy" : "Sell"}</span> {o.market.symbol}
                  </td>
                  <td className="num">{qty(o.size, o.market.baseLotDecimals)}</td>
                  <td className="num">{price(o.limitUsd)}</td>
                  <td className="num muted">{live ? `${(((o.limitUsd - live) / live) * 100).toFixed(2)}%` : "—"}</td>
                  <td className="small">
                    {o.stopUsd ? `stop ${price(o.stopUsd)}` : "no stop"}
                    {o.tpUsd ? `, target ${price(o.tpUsd)}${o.tpBps < 10_000 ? ` (${o.tpBps / 100}%)` : ""}` : ""}
                    {o.trailAfterR ? ", trails from +1R" : o.trailBps ? ", trails" : ""}
                  </td>
                  <td className="num">
                    <button className="small-btn ghost" disabled={!!tilt.busy} onClick={() => tilt.actions.cancelOrder(o)}>
                      {tilt.busy === `cancel-${o.index}` ? "…" : "Cancel"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Fine>Checked against your mandate when the price reaches them, not now.</Fine>
    </div>
  );
}

function StopCell({ tilt, p }: { tilt: Tilt; p: Position }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const long = p.size > 0;
  const cap = lockPriceUsd(tilt.snap!, p, tilt.now, tilt.cfg!.daySecs);
  const busy = !!tilt.busy;
  const mark = tilt.priceOf(p.market.symbol) || p.markUsd;
  const n = Number(value);
  // Past the limits, the stop is held at the limit (never refused, never removed).
  const held = n > 0 ? clampStop(n, { long, markUsd: mark, capUsd: cap }) : null;
  const problem = !editing || held ? null : "Enter a price";
  const note =
    held?.held === "mandate"
      ? `Will be held at your mandate's limit, ${price(held.priceUsd)}`
      : held?.held === "price"
        ? `Will be held just ${long ? "below" : "above"} the price, ${price(held.priceUsd)}`
        : null;

  if (editing) {
    return (
      <div className="stop-edit">
        <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" aria-label="Stop price" autoFocus />
        <button
          className="small-btn"
          disabled={busy || !!problem}
          onClick={() => {
            if (!held) return;
            const to = held.priceUsd;
            const trailBps = p.stop?.trailBps ? Math.max(10, Math.round((Math.abs(mark - to) / mark) * 10_000)) : 0;
            tilt.actions.setStop(p, { priceUsd: to, trailBps, reason: StopReason.Manual });
            setEditing(false);
          }}
        >
          Set
        </button>
        <button className="small-btn ghost" onClick={() => setEditing(false)}>
          Cancel
        </button>
        {problem ? <div className="stop-problem small">{problem}</div> : null}
        {note ? <div className="warn-text small">{note}</div> : null}
      </div>
    );
  }
  if (!p.stop) {
    return (
      <button
        className="small-btn ghost"
        disabled={busy}
        onClick={() => {
          setValue(cap ? cap.toFixed(2) : "");
          setEditing(true);
        }}
      >
        Add stop
      </button>
    );
  }
  const dist = ((p.stop.triggerUsd - p.markUsd) / p.markUsd) * 100;
  return (
    <div className="stop-cell">
      <span className="stop-price">{price(p.stop.triggerUsd)}</span>
      <span className="stop-risk">−{usd(Math.abs(p.size) * Math.abs(p.markUsd - p.stop.triggerUsd))} if hit</span>
      <span className="muted small">
        {dist.toFixed(1)}%, {STOP_REASON_TEXT[p.stop.reason]}
        {p.stop.trailBps ? (p.stop.activateUsd ? `, trails from ${price(p.stop.activateUsd)}` : `, trails ${(p.stop.trailBps / 100).toFixed(1)}%`) : ""}
      </span>
      {p.stop.tpUsd ? (
        <span className="small tp-line">
          Target {price(p.stop.tpUsd)}
          {p.stop.tpBps < 10_000 ? ` (${p.stop.tpBps / 100}%)` : ""}{" "}
          <span className="good">+{usd(Math.abs(p.size) * (p.stop.tpBps / 10_000) * Math.abs(p.stop.tpUsd - p.entryUsd))}</span>{" "}
        </span>
      ) : (
        <span className="small">
          {[2, 3].map((r) => {
            const tp = atR({ entryUsd: p.entryUsd, stopUsd: p.stop!.triggerUsd }, r);
            const ahead = long ? tp > mark : tp < mark;
            return ahead ? (
              <button key={r} className="link-btn" disabled={busy} onClick={() => tilt.actions.setTakeProfit(p, tp)}>
                Target {r}R
              </button>
            ) : null;
          })}
        </span>
      )}
      {p.stop.tpUsd ? (
        <TpEdit tilt={tilt} p={p} />
      ) : null}
      <span className="stop-actions">
        <button
          className="link-btn"
          disabled={busy}
          onClick={() => {
            setValue(p.stop!.triggerUsd.toFixed(2));
            setEditing(true);
          }}
        >
          Move
        </button>
        <button className="link-btn" disabled={busy} onClick={() => tilt.actions.setStop(p, null)}>
          Remove
        </button>
      </span>
    </div>
  );
}

/** Move or remove the take-profit, like the stop: a price past the market is held just beyond it. */
function TpEdit({ tilt, p }: { tilt: Tilt; p: Position }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const busy = !!tilt.busy;
  const long = p.size > 0;
  const mark = tilt.priceOf(p.market.symbol) || p.markUsd;
  const n = Number(value);
  const held = n > 0 ? clampTp(n, { long, markUsd: mark }) : null;
  const bps = p.stop?.tpBps || 10_000;
  if (!editing) {
    return (
      <span className="stop-actions tp-actions">
        <button
          className="link-btn"
          disabled={busy}
          onClick={() => {
            setValue(p.stop!.tpUsd!.toFixed(2));
            setEditing(true);
          }}
        >
          Move target
        </button>
        <button className="link-btn" disabled={busy} onClick={() => tilt.actions.setTakeProfit(p, null)}>
          Remove target
        </button>
      </span>
    );
  }
  return (
    <div className="stop-edit">
      <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" aria-label="Take-profit price" autoFocus />
      <button
        className="small-btn"
        disabled={busy || !held}
        onClick={() => {
          if (!held) return;
          tilt.actions.setTakeProfit(p, held.priceUsd, bps);
          setEditing(false);
        }}
      >
        Set
      </button>
      <button className="small-btn ghost" onClick={() => setEditing(false)}>
        Cancel
      </button>
      {!held ? <div className="stop-problem small">Enter a price</div> : null}
      {held?.held ? <div className="warn-text small">Will be held just {long ? "above" : "below"} the price, {price(held.priceUsd)}</div> : null}
    </div>
  );
}
