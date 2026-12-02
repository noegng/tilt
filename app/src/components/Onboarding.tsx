import { useState } from "react";
import { duration } from "../lib/format.ts";
import { ONBOARD_DEPOSIT_USDC, type Tilt } from "../useTilt.ts";

export function Onboarding({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const [levX, setLevX] = useState(5);
  const [lossPct, setLossPct] = useState(3);
  const [markets, setMarkets] = useState<string[]>(["SOL", "BTC"]);
  const busy = tilt.busy === "onboard";
  const toggle = (s: string) => setMarkets((m) => (m.includes(s) ? m.filter((x) => x !== s) : [...m, s]));
  const demoDay = cfg.daySecs !== 86_400;

  const submit = () =>
    tilt.actions.onboard({
      maxLeverageX100: Math.round(levX * 100),
      maxDailyLossBps: Math.round(lossPct * 100),
      loosenDelaySecs: cfg.daySecs,
      markets: cfg.markets.filter((m) => markets.includes(m.symbol)).map((m) => m.assetId),
    });

  return (
    <div className="onboarding">
      <section className="hero">
        <p className="eyebrow">A risk mandate for Phoenix perps, on Solana</p>
        <h1>
          Set your limits <em>cold</em>
          <br />
          The program enforces them hot
        </h1>
        <p className="lede">
          After a loss, traders raise their leverage to win it back. Tilt puts your rules in a Solana program that owns your
          Phoenix account: an order outside your mandate is refused on-chain, even from a terminal. Closing and withdrawing are
          always allowed.
        </p>
      </section>

      <section className="card mandate-form">
        <h2>My mandate</h2>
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
        <p className="note">
          Loosening a rule takes effect after <strong>1 day</strong>
          {demoDay ? ` (${duration(cfg.daySecs)} on this demo network, where a day lasts ${duration(cfg.daySecs)})` : ""}.
          Tightening applies at once.
        </p>
        <button className="primary big" disabled={busy || markets.length === 0} onClick={submit}>
          {busy ? "Signing and depositing…" : `Sign my mandate and deposit ${ONBOARD_DEPOSIT_USDC.toLocaleString("en-US")} USDC`}
        </button>
        <p className="fine">
          One signature: creates your mandate on-chain, converts {ONBOARD_DEPOSIT_USDC.toLocaleString("en-US")} fake USDC into Phoenix
          collateral and deposits it in your Phoenix account, which the Tilt program owns. Built-in demo wallet: the key stays in your
          browser.
        </p>
      </section>
    </div>
  );
}
