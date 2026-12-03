import { useEffect, useState } from "react";
import { CooldownField, DEFAULT_COOLDOWN } from "./CooldownField.tsx";
import { duration } from "../lib/format.ts";
import { ONBOARD_DEPOSIT_USDC, type Tilt } from "../useTilt.ts";
import { LimitBar } from "./LimitBar.tsx";

const PAPER =
  "https://drops.dagstuhl.de/storage/00lipics/lipics-vol395-aft2026/LIPIcs.AFT.2026.36/LIPIcs.AFT.2026.36.pdf";

export function Onboarding({ tilt }: { tilt: Tilt }) {
  const go = () => document.getElementById("mandate")?.scrollIntoView({ behavior: "smooth", block: "start" });
  return (
    <div className="onboarding">
      <div className="hero-scene">
        <section className="hero wrap">
          <div className="hero-text settle">
            <h1>Set your limits cold</h1>
            <p className="lead">A risk mandate for Phoenix perps: the Solana program enforces it hot.</p>
            <div className="actions">
              <button type="button" className="primary big" onClick={go}>
                Try it in 2 minutes
              </button>
              <a className="quiet-link" href="#how">
                How it works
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
              of the volume liquidated on Hyperliquid comes from manual traders, who lost $1.11B in 15&nbsp;months.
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
              Max leverage, max loss per day, allowed markets. Your Phoenix account now belongs to the Tilt program.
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
                  New risk after a bad day <span>the day locks</span>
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
              <h3>Always works</h3>
              <ul>
                <li>
                  Closing a position <span>always</span>
                </li>
                <li>
                  Withdrawing <span>always</span>
                </li>
                <li>
                  Tightening a rule <span>at once</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <MandateForm tilt={tilt} />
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

/** The product's moment, replayed: a calm order goes through, the revenge 20x is refused. */
const SCENES = [
  { order: "Long SOL 3x", lev: 300, loss: 120, ok: true },
  { order: "Long SOL 20x", lev: 2000, loss: 310, ok: false },
] as const;

function Replay() {
  const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [i, setI] = useState(reduced ? 1 : 0);
  useEffect(() => {
    if (reduced) return;
    const t = setInterval(() => setI((x) => (x + 1) % SCENES.length), 3600);
    return () => clearInterval(t);
  }, [reduced]);
  const s = SCENES[i];
  return (
    <figure className="replay" aria-label="Example: a 3x order accepted, then a 20x order refused by the Tilt program">
      <div className="replay-head">
        <span>
          <strong>Hugo</strong> on SOL-PERP
        </span>
        <span className="num">Mandate 5.0x, 3.00% a day</span>
      </div>
      <div className="replay-order" key={s.order}>
        <span className="replay-label">{s.order}</span>
        <span className={`replay-stamp ${s.ok ? "ok" : "bad"}`}>{s.ok ? "Accepted" : "Refused on-chain"}</span>
      </div>
      <div className="replay-gauge">
        <div className="gauge-head">
          <span>Leverage after the order</span>
          <span className="num">{(s.lev / 100).toFixed(1)}x / 5.0x</span>
        </div>
        <LimitBar value={s.lev} max={500} label="Leverage after the order" />
      </div>
      <div className="replay-gauge">
        <div className="gauge-head">
          <span>Today’s loss</span>
          <span className="num">{(s.loss / 100).toFixed(2)}% / 3.00%</span>
        </div>
        <LimitBar value={s.loss} max={300} label="Today's loss" />
      </div>
      <figcaption className={`replay-why ${s.ok ? "" : "bad"}`}>
        {s.ok ? (
          <>Within the mandate: Phoenix fills it, through the Tilt program.</>
        ) : (
          <>
            <strong>Leverage 20.0x &gt; 5.0x allowed.</strong> The transaction fails in the program, nothing is filled. Closing the
            position still works.
          </>
        )}
      </figcaption>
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
          A demo wallet already sits in your browser, with SOL for fees and 10,000 fake USDC. One signature creates your mandate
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
          {busy ? "Signing and depositing…" : `Sign my mandate and deposit ${dep} USDC`}
        </button>
      </div>
      </div>
    </section>
  );
}
