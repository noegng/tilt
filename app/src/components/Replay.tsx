import authorityLog from "../../../fixtures/phoenix-authority.txt?raw";
import contract from "../../../fixtures/tilt-contract.json";
import { parseTiltEvents } from "@tilt/client";
import { useState } from "react";
import { LimitBar } from "./LimitBar.tsx";

export function Replay() {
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
