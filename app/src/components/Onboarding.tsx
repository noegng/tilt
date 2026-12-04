import authorityLog from "../../../fixtures/phoenix-authority.txt?raw";
import contract from "../../../fixtures/tilt-contract.json";
import { parseTiltEvents } from "@tilt/client";
import { useState } from "react";
import { CooldownField, DEFAULT_COOLDOWN } from "./CooldownField.tsx";
import { duration } from "../lib/format.ts";
import { ONBOARD_DEPOSIT_USDC, type Tilt } from "../useTilt.ts";
import { LimitBar } from "./LimitBar.tsx";

const PAPER =
  "https://drops.dagstuhl.de/storage/00lipics/lipics-vol395-aft2026/LIPIcs.AFT.2026.36/LIPIcs.AFT.2026.36.pdf";

export function Onboarding({ tilt }: { tilt: Tilt | null }) {
  const go = () => document.getElementById("mandate")?.scrollIntoView({ behavior: "smooth", block: "start" });
  return (
    <div className="onboarding">
      <div className="hero-scene">
        <section className="hero wrap">
          <div className="hero-text settle">
            <h1>Set your limits cold</h1>
            <p className="lead">Choose a limit for one simulated Phoenix account. See who can enforce it when you change interfaces. Fake funds, browser wallet included.</p>
            <div className="actions">
              <button type="button" className="primary big" onClick={go}>
                {tilt ? "Try the demo mandate" : "Check live connection"}
              </button>
              <a className="quiet-link" href="/tilt-walkthrough.mp4">
                Watch the 35-second walkthrough
              </a>
            </div>
          </div>
          <Replay />
        </section>
      </div>

      <section className="figure-band" aria-label="Who gets liquidated">
        <div className="wrap figure-row">
          <p className="fig">96%</p>
          <div className="fig-text">
            <p className="display-s">
              of liquidated volume in a study of ten Hyperliquid contracts came from manual traders.
            </p>
            <cite>
              <a href={PAPER} target="_blank" rel="noreferrer">
                Stanford and Columbia, AFT 2026
              </a>
            </cite>
          </div>
        </div>
      </section>

      <section className="how" id="how">
        <div className="wrap stack">
          <div className="stack-pane">
            <h2>Sign calm, trade as usual</h2>
            <p>You sign your max leverage and max daily loss while calm.</p>
          </div>
          <ol className="steps">
            <Step title="Sign your limits while calm" shot="/shots/mandate.png" alt="The mandate card in the Tilt terminal: leverage and today's loss against their limits, the allowed markets, the Phoenix account owned by the program">
              Max leverage, max loss per day, allowed markets. Only the Tilt program can authorize orders on this demo account.
            </Step>
            <Step title="Trade on Phoenix as usual" shot="/shots/before.png" alt="The Before you click panel: size, leverage after the order, the Hawkeye fill quote, the fee and the program's verdict">
              Before each order you see the fill, the fee, your liquidation price and the program’s verdict.
            </Step>
            <Step title="On tilt, the program says no" shot="/shots/refused.png" alt="A 20x order in the Tilt ticket, with the program's verdict: refused, leverage past the mandate">
              An order past your limits fails on-chain. Loosening a rule waits a day; tightening is immediate.
            </Step>
          </ol>
        </div>
      </section>

      <section className="rules" aria-labelledby="rules-head">
        <div className="wrap">
          <h2 id="rules-head">Refused, even from a terminal</h2>
          <p className="lead rules-lead">After a bad day, the 20x “win it back” trade fails on-chain.</p>
          <div className="rules-grid">
            <div className="no">
              <h3>The program refuses</h3>
              <ul>
                <li>
                  An order past your max leverage <span>fails on-chain</span>
                </li>
                <li>
                  New risk at or above the daily loss threshold <span>checked on each order</span>
                </li>
                <li>
                  New risk after losing trades in a row <span>your pause</span>
                </li>
                <li>
                  Loosening a rule <span>waits a day</span>
                </li>
              </ul>
            </div>
            <div className="yes">
              <h3>The mandate permits</h3>
              <ul>
                <li>
                  Reducing a position <span>subject to a fill</span>
                </li>
                <li>
                  Requesting a withdrawal <span>Phoenix settlement rules apply</span>
                </li>
                <li>
                  Tightening a rule <span>at once</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      {tilt ? <MandateForm tilt={tilt} /> : (
        <section id="mandate" className="wrap card">
          <h2>Live simulator connection</h2>
          <p>The interactive example above works independently of the validator. Signing a demo mandate requires a connection.</p>
          <button type="button" className="ghost" onClick={() => window.location.reload()}>Reconnect</button>
        </section>
      )}
    </div>
  );
}

function Step({ title, shot, alt, children }: { title: string; shot: string; alt: string; children: React.ReactNode }) {
  return (
    <li className="step">
      <div className="step-text">
        <h3>{title}</h3>
        <p>{children}</p>
      </div>
      <figure className="shot">
        <img src={shot} alt={alt} width={800} height={600} decoding="async" />
      </figure>
    </li>
  );
}

function Replay() {
  const [i, setI] = useState(0);
  const line = i === 0 ? contract.logs.ok : contract.logs.refused;
  const event = parseTiltEvents([line])[0];
  const leverage = Number(event.fields.lev_x100) / 100;
  const limit = Number(event.fields.limit_lev_x100) / 100;
  const accepted = event.kind === "OK";
  return (
    <figure className="replay" aria-label="Recorded program results">
      <div className="replay-head">
        <strong>Recorded test · SOL-PERP</strong>
        <span className="num">Limit {limit.toFixed(1)}x</span>
      </div>
      <div className="replay-order" aria-live="polite">
        <span className="replay-label">{leverage.toFixed(1)}x</span>
        <span className={`replay-stamp ${accepted ? "ok" : "bad"}`}>{accepted ? "Filled" : "Refused"}</span>
      </div>
      <LimitBar value={leverage} max={limit} label="Leverage checked against the mandate" />
      <figcaption className={`replay-why ${accepted ? "" : "bad"}`}>
        {accepted ? "Phoenix filled the first simulated order." : "The next order exceeded the same account’s limit. Tilt refused it before execution."}
      </figcaption>
      <details className="replay-log">
        <summary>Inspect program log</summary>
        <code>{line}</code>
        <p>Captured by the Rust integration test in LiteSVM with the Phoenix binaries.</p>
      </details>
      <button type="button" className="ghost" onClick={() => setI(i === 0 ? 1 : 0)}>
        {i === 0 ? "Compare an order over the limit" : "Show the order within the limit"}
      </button>
      <details className="replay-log">
        <summary>What if the owner switches interfaces?</summary>
        <p>In a separate test the wallet sent its request straight to Phoenix. Only the program could authorize it on this account.</p>
        <code>{authorityLog.trim()}</code>
      </details>
    </figure>
  );
}

function MandateForm({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const [levX, setLevX] = useState(5);
  const [lossPct, setLossPct] = useState(3);
  const [markets, setMarkets] = useState<string[]>(["SOL", "BTC"]);
  const [cooldown, setCooldown] = useState(DEFAULT_COOLDOWN);
  const busy = tilt.busy === "onboard";
  const toggle = (s: string) => setMarkets((m) => (m.includes(s) ? m.filter((x) => x !== s) : [...m, s]));
  const demoDay = cfg.daySecs !== 86_400;
  const dep = ONBOARD_DEPOSIT_USDC.toLocaleString("en-US");

  const submit = () =>
    tilt.actions.onboard({
      maxLeverageX100: Math.round(levX * 100),
      maxDailyLossBps: Math.round(lossPct * 100),
      loosenDelaySecs: cfg.daySecs,
      markets: cfg.markets.filter((m) => markets.includes(m.symbol)).map((m) => m.assetId),
      cooldown,
    });

  return (
    <section className="try" id="mandate">
      <div className="wrap try-grid">
      <div className="try-text">
        <h2>Write your mandate</h2>
        <p>
          The demo prepares a browser wallet with fee tokens and fake USDC. One signature creates your mandate
          on-chain and deposits {dep} USDC into a Phoenix account that only the Tilt program can trade.
        </p>
        <p>Then try a 20x, drop the price with the demo buttons, and try to go around Tilt from a terminal.</p>
        <p className="muted small">Demo network running the real Phoenix programs. No real funds.</p>
      </div>
      <div className="card mandate-form">
        <label className="field">
          <span>
            Max leverage <strong>{levX}x</strong>
          </span>
          <input type="range" min={1} max={20} step={1} value={levX} onChange={(e) => setLevX(Number(e.target.value))} />
        </label>
        <label className="field">
          <span>
            Max loss per day <strong>{lossPct}%</strong>
          </span>
          <input type="range" min={1} max={10} step={0.5} value={lossPct} onChange={(e) => setLossPct(Number(e.target.value))} />
        </label>
        <div className="field">
          <span>Allowed markets</span>
          <div className="chips">
            {cfg.markets.map((m) => (
              <button key={m.symbol} type="button" className={`chip ${markets.includes(m.symbol) ? "on" : ""}`} onClick={() => toggle(m.symbol)}>
                {m.symbol}-PERP
              </button>
            ))}
          </div>
        </div>
        <CooldownField value={cooldown} onChange={setCooldown} />
        <p className="note">
          Loosening a rule takes effect after <strong>1 day</strong>
          {demoDay ? ` (${duration(cfg.daySecs)} here: a demo day lasts ${duration(cfg.daySecs)})` : ""}. Tightening applies at once.
        </p>
        <button type="button" className="primary big" disabled={busy || markets.length === 0} onClick={submit}>
          {busy ? tilt.onboardStage : `Sign my mandate and deposit ${dep} USDC`}
        </button>
        {!busy && tilt.journal[0]?.kind === "error" && <p role="alert">{tilt.journal[0].detail}</p>}
      </div>
      </div>
    </section>
  );
}
