import { type Limits, explorerTxUrl } from "@tilt/client";
import { useState } from "react";
import { clock, countdown, duration, lev, pctBps, short } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

function Gauge({ label, value, max, fmt }: { label: string; value: number; max: number; fmt: (x: number) => string }) {
  const ratio = max > 0 ? value / max : 0;
  const tone = ratio >= 1 ? "bad" : ratio >= 0.8 ? "warn" : "good";
  return (
    <div className="gauge">
      <div className="gauge-head">
        <span>{label}</span>
        <span className={`num ${tone}`}>
          {fmt(value)} <span className="muted">/ {fmt(max)}</span>
        </span>
      </div>
      <div className="bar">
        <div className={`fill ${tone}`} style={{ width: `${Math.min(100, ratio * 100)}%` }} />
      </div>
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
  const reopen = (m.dayIndex + 1) * cfg.daySecs;
  const pending = m.pendingEffectiveAt > 0;
  const addr = (a: string) => explorerTxUrl("", cfg.rpcUrl).replace("/tx/", `/address/${a}`);

  return (
    <section className="card">
      <div className="card-head">
        <h2>Mon mandat</h2>
        <span className={`pill ${locked ? "bad" : "good"}`}>{locked ? "Verrouillé" : "Ouvert"}</span>
      </div>

      {locked ? (
        <div className="banner bad">
          Perte du jour {pctBps(s.dayLossBps)} ≥ {pctBps(m.active.maxDailyLossBps)}. Nouvelle prise de risque refusée jusqu'à{" "}
          <strong>{clock(reopen)}</strong> ({countdown(reopen - tilt.now)}). Fermer et retirer restent possibles.
        </div>
      ) : null}

      <Gauge label="Levier" value={s.leverageX100} max={m.active.maxLeverageX100} fmt={lev} />
      <Gauge label="Perte du jour" value={s.dayLossBps} max={m.active.maxDailyLossBps} fmt={pctBps} />

      <dl className="facts">
        <dt>Marchés</dt>
        <dd>{names(m.active.markets)}</dd>
        <dt>Assouplir prend</dt>
        <dd>{duration(m.active.loosenDelaySecs)}</dd>
        <dt>Compte Phoenix</dt>
        <dd>
          <a href={addr(tilt.accts!.t.traderAccount)} target="_blank" rel="noreferrer">
            {short(tilt.accts!.t.traderAccount)}
          </a>{" "}
          · propriétaire : programme Tilt
        </dd>
      </dl>
      <p className="fine">Ni toi, ni nous : seul le programme peut trader ce compte, et il n'a pas de clé admin.</p>

      {pending ? (
        <div className="banner warn">
          Assouplissement en attente : levier {lev(m.pending.maxLeverageX100)}, perte {pctBps(m.pending.maxDailyLossBps)}, marchés{" "}
          {names(m.pending.markets)} — effectif à <strong>{clock(m.pendingEffectiveAt)}</strong> ({countdown(m.pendingEffectiveAt - tilt.now)}).
        </div>
      ) : null}

      {editing ? (
        <EditLimits tilt={tilt} current={m.active} onDone={() => setEditing(false)} />
      ) : (
        <button className="ghost" onClick={() => setEditing(true)}>
          Modifier mes limites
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
  const looser =
    levX * 100 > current.maxLeverageX100 || lossPct * 100 > current.maxDailyLossBps || markets.some((id) => !current.markets.includes(id));
  const submit = async () => {
    await tilt.actions.updateLimits({
      maxLeverageX100: Math.round(levX * 100),
      maxDailyLossBps: Math.round(lossPct * 100),
      loosenDelaySecs: current.loosenDelaySecs,
      markets,
    });
    onDone();
  };
  return (
    <div className="edit">
      <label className="field">
        <span>
          Levier maximum <strong>{levX}x</strong>
        </span>
        <input type="range" min={1} max={20} value={levX} onChange={(e) => setLevX(Number(e.target.value))} />
      </label>
      <label className="field">
        <span>
          Perte maximale par jour <strong>{lossPct.toLocaleString("fr-FR")} %</strong>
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
      <p className={`note ${looser ? "warn-text" : ""}`}>
        {looser
          ? `Ce changement assouplit ton mandat : la partie plus souple prendra effet dans ${duration(current.loosenDelaySecs)}.`
          : "Ce changement resserre ton mandat : il s'applique tout de suite."}
      </p>
      <div className="row">
        <button className="primary" disabled={tilt.busy === "limits" || markets.length === 0} onClick={submit}>
          {tilt.busy === "limits" ? "Signature…" : "Signer"}
        </button>
        <button className="ghost" onClick={onDone}>
          Annuler
        </button>
      </div>
    </div>
  );
}
