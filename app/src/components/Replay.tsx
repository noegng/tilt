import { useState } from "react";
import contract from "../../../fixtures/tilt-contract.json";
import { parseTiltEvents } from "@tilt/client/logs";
import { short } from "../lib/format.ts";

const { ok, refused, direct } = contract.logs;
const [fill, rejection] = parseTiltEvents([ok, refused]);
const multiple = (value: string) => (Number(value) / 100).toFixed(1) + "×";
const limit = multiple(fill.fields.limit_lev_x100);
const decisions = [
  { title: "Phoenix filled the order", reason: `The account reached ${multiple(fill.fields.lev_x100)} leverage, inside its signed limit.`, log: ok },
  { title: "Tilt refused the next order", reason: `Projected leverage reached ${multiple(rejection.fields.lev_x100)}. The limit was ${limit}.`, log: refused },
  { title: "Phoenix refused the wallet", reason: "The owner sent a request directly to Phoenix. Only Tilt could authorize it for this account.", log: direct },
];

export function Replay({ showAuthority = false }: { showAuthority?: boolean }) {
  const account = contract.derived.traderAccount;
  const [selected, setSelected] = useState(showAuthority ? 2 : 0);
  const decision = decisions[selected];
  return (
    <figure className="replay" aria-label="Three decisions on one Phoenix demo account">
      <figcaption className="replay-head">
        <strong>Recorded simulation · SOL-PERP</strong>
        <span className="num">Limit {limit}</span>
      </figcaption>
      <details className="decision-log">
        <summary>Phoenix account {short(account)}</summary>
        <code>{account}</code>
        <p>One LiteSVM integration run with Phoenix’s program binaries and simulated funds.</p>
      </details>
      <ol className="decision-list" aria-label="Choose a recorded decision">
        {decisions.map(({ title }, index) => (
          <li key={title}>
            <button type="button" aria-pressed={selected === index} onClick={() => setSelected(index)}>
              {title}
            </button>
          </li>
        ))}
      </ol>
      <div className="decision-result" aria-live="polite">
        <strong>{decision.title}</strong>
        <p>{decision.reason}</p>
        <code>{decision.log}</code>
      </div>
    </figure>
  );
}
