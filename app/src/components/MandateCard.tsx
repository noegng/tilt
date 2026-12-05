import { Fine, Info } from "./Info.tsx";
import { type Limits, explorerTxUrl } from "@tilt/client";
import { useState } from "react";
import { clock, countdown, duration, lev, pctBps, short } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";
import { LimitBar } from "./LimitBar.tsx";
import { CooldownField, NO_COOLDOWN } from "./CooldownField.tsx";

function Gauge({ label, value, max, fmt }: { label: string; value: number; max: number; fmt: (x: number) => string }) {
  const ratio = max > 0 ? value / max : 0;
  const tone = ratio >= 1 ? "bad" : ratio >= 0.8 ? "warn" : "";
  return (
    <div className="gauge">
      <div className="gauge-head">
        <span>{label}</span>
        <span className={`num ${tone}`}>
          {fmt(value)} <span className="muted">/ {fmt(max)}</span>
        </span>
      </div>
      <LimitBar value={value} max={max} label={label} />
    </div>
  );
}

export function MandateCard({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const s = tilt.snap!;
  const m = s.mandate!;
  const [editing, setEditing] = useState(false);
  const names = (ids: number[]) => ids.map((id) => cfg.markets.find((x) => x.assetId === id)?.symbol ?? `#${id}`).join(", ");
  const today = Math.floor(tilt.now / cfg.daySecs);
  const locked = m.dayIndex === today && s.dayLossBps >= m.active.maxDailyLossBps;
  const pending = m.pendingEffectiveAt > 0;
  const addr = (a: string) => explorerTxUrl("", cfg.rpcUrl).replace("/tx/", `/address/${a}`);

  return (
    <section className="card">
      <div className="card-head">
        <h2>
          My mandate <Info>The program signs for this demo account. Your wallet can request changes within its mandate.</Info>
        </h2>
        <span className={`state ${locked ? "bad" : "good"}`}>{locked ? "Locked" : "Open"}</span>
      </div>

      {locked ? (
        <div className="banner bad">
          Today’s loss {pctBps(s.dayLossBps)} ≥ {pctBps(m.active.maxDailyLossBps)}. New risk is refused while the loss is at or above this threshold. Tilt permits reductions.
        </div>
      ) : null}

      {!locked && m.cooldownUntil > tilt.now ? (
        <div className="banner warn">
          Cooling off after losing trades: new risk refused until <strong>{tilt.chainClock(m.cooldownUntil)}</strong> (
          {countdown(m.cooldownUntil - tilt.now)}). Closing is still allowed. You chose this rule, cold.
        </div>
      ) : null}

      <Gauge label="Leverage" value={s.leverageX100} max={m.active.maxLeverageX100} fmt={lev} />
      <Gauge label="Today’s loss" value={s.dayLossBps} max={m.active.maxDailyLossBps} fmt={pctBps} />

      <dl className="facts">
        <dt>Markets</dt>
        <dd>{names(m.active.markets)}</dd>
        <dt>Pause</dt>
        <dd>
          {m.active.cooldown?.losses
            ? `${m.active.cooldown.losses} losing ${m.active.cooldown.losses > 1 ? "closes" : "close"} in ${duration(m.active.cooldown.windowSecs)} → ${duration(m.active.cooldown.secs)} without new risk`
            : "off"}
          {m.active.cooldown?.losses
            ? `; recent losses: ${m.lossTimes.filter((t) => t > 0 && tilt.now - t <= (m.active.cooldown?.windowSecs ?? 0)).length}`
            : ""}
        </dd>
        <dt>Loosening takes</dt>
        <dd>{duration(m.active.loosenDelaySecs)}</dd>
        <dt>Phoenix account</dt>
        <dd>
          <a href={addr(tilt.accts!.t.traderAccount)} target="_blank" rel="noreferrer">
            {short(tilt.accts!.t.traderAccount)}
          </a>{" "}
          (owner: the Tilt program)
        </dd>
      </dl>
      <a className="quiet-link" href="/?view=receipts" target="_blank" rel="noreferrer">Inspect the recorded authority check</a>
      <Fine>The program signs for this demo account. Your wallet can request changes within its mandate.</Fine>

      {pending ? (
        <div className="banner warn">
          Pending loosening: leverage {lev(m.pending.maxLeverageX100)}, loss {pctBps(m.pending.maxDailyLossBps)}, markets{" "}
          {names(m.pending.markets)}, effective at <strong>{tilt.chainClock(m.pendingEffectiveAt)}</strong> ({countdown(m.pendingEffectiveAt - tilt.now)}).
        </div>
      ) : null}

      {editing ? (
        <EditLimits tilt={tilt} current={m.active} onDone={() => setEditing(false)} />
      ) : (
        <button className="ghost" onClick={() => setEditing(true)}>
          Edit my limits
        </button>
      )}
    </section>
  );
}

function EditLimits({ tilt, current, onDone }: { tilt: Tilt; current: Limits; onDone: () => void }) {
  const cfg = tilt.cfg!;
  const [levX, setLevX] = useState(current.maxLeverageX100 / 100);
  const [lossPct, setLossPct] = useState(current.maxDailyLossBps / 100);
  const [markets, setMarkets] = useState<number[]>(current.markets);
  const [cooldown, setCooldown] = useState(current.cooldown ?? NO_COOLDOWN);
  const cur = current.cooldown ?? NO_COOLDOWN;
  // Same rule as the program: fewer losses, longer window or longer pause is stricter.
  const coolLooser =
    cur.losses > 0 &&
    (cooldown.losses === 0 || cooldown.losses > cur.losses || cooldown.windowSecs < cur.windowSecs || cooldown.secs < cur.secs);
  const looser =
    levX * 100 > current.maxLeverageX100 ||
    lossPct * 100 > current.maxDailyLossBps ||
    markets.some((id) => !current.markets.includes(id)) ||
    coolLooser;
  const submit = async () => {
    await tilt.actions.updateLimits({
      maxLeverageX100: Math.round(levX * 100),
      maxDailyLossBps: Math.round(lossPct * 100),
      loosenDelaySecs: current.loosenDelaySecs,
      markets,
      cooldown,
    });
    onDone();
  };
  return (
    <div className="edit">
      <label className="field">
        <span>
          Max leverage <strong>{levX}x</strong>
        </span>
        <input type="range" min={1} max={20} value={levX} onChange={(e) => setLevX(Number(e.target.value))} />
      </label>
      <label className="field">
        <span>
          Max loss per day <strong>{lossPct}%</strong>
        </span>
        <input type="range" min={1} max={10} step={0.5} value={lossPct} onChange={(e) => setLossPct(Number(e.target.value))} />
      </label>
      <div className="chips">
        {cfg.markets.map((x) => (
          <button
            key={x.symbol}
            type="button"
            className={`chip ${markets.includes(x.assetId) ? "on" : ""}`}
            onClick={() => setMarkets((m) => (m.includes(x.assetId) ? m.filter((y) => y !== x.assetId) : [...m, x.assetId]))}
          >
            {x.symbol}
          </button>
        ))}
      </div>
      <CooldownField value={cooldown} onChange={setCooldown} />
      <p className={`note ${looser ? "warn-text" : ""}`}>
        {looser
          ? `This loosens your mandate: the looser part takes effect in ${duration(current.loosenDelaySecs)}.`
          : "This tightens your mandate: it applies at once."}
      </p>
      <div className="row">
        <button className="primary" disabled={tilt.busy === "limits" || markets.length === 0} onClick={submit}>
          {tilt.busy === "limits" ? "Signing…" : "Sign"}
        </button>
        <button className="ghost" onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}
