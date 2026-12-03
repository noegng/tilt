import { useEffect } from "react";
import { AccountCard, Positions } from "./components/Account.tsx";
import { DemoPanel } from "./components/DemoPanel.tsx";
import { Journal } from "./components/Journal.tsx";
import { MandateCard } from "./components/MandateCard.tsx";
import { Onboarding } from "./components/Onboarding.tsx";
import { Ticket } from "./components/Ticket.tsx";
import { short } from "./lib/format.ts";
import { useTilt } from "./useTilt.ts";

export function App() {
  const tilt = useTilt();
  const { health, wallet } = tilt;
  const hasMandate = !!(tilt.loaded && tilt.snap?.mandate);
  // Signing happens at the bottom of the intro; the app starts at the top.
  useEffect(() => {
    if (hasMandate) window.scrollTo({ top: 0 });
  }, [hasMandate]);
  const keeperFresh = health?.lastKeeper ? Date.now() - health.lastKeeper.at < 120_000 : health?.seeded;

  return (
    <div className={`app ${tilt.loaded && tilt.snap?.mandate ? "" : "is-intro"}`}>
      <header className="top">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          <span className="name">Tilt</span>
          <span className="tagline">your limits, enforced by the program</span>
        </div>
        <div className="status">
          {health ? (
            <span className={`dot ${health.seeded && keeperFresh ? "good" : "warn"}`} title="demo network slot">
              demo network · slot {health.slot}
            </span>
          ) : null}
          {wallet ? <span className="wallet">wallet {short(wallet.address)}</span> : null}
        </div>
      </header>

      {tilt.fatal ? <div className="card banner bad">{tilt.fatal}</div> : null}
      {!tilt.fatal && !tilt.loaded ? <div className="loading">Connecting to the demo network…</div> : null}

      {tilt.loaded && tilt.snap && !tilt.snap.mandate ? (
        <>
          <Onboarding tilt={tilt} />
          {tilt.journal.length ? <Journal tilt={tilt} /> : null}
        </>
      ) : null}

      {tilt.loaded && tilt.snap?.mandate ? (
        <>
          <main className="grid">
            <div className="col">
              <MandateCard tilt={tilt} />
              <AccountCard tilt={tilt} />
            </div>
            <div className="col">
              <Ticket tilt={tilt} />
              <Positions tilt={tilt} />
            </div>
            <div className="col">
              <Journal tilt={tilt} />
            </div>
          </main>
          <DemoPanel tilt={tilt} />
        </>
      ) : null}

      <footer className="foot muted small">
        Tilt · Perps &amp; Prediction Markets hackathon (Solana Foundation) · demo network with fake USDC, no real funds ·
        Pinocchio program + Phoenix CPI (Rise) + Hawkeye
      </footer>
    </div>
  );
}
