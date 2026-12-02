import { explorerTxUrl } from "@tilt/client";
import { clock } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

const ICON = { ok: "✓", refused: "×", info: "•", error: "!" } as const;

export function Journal({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  return (
    <section className="card journal">
      <h2>Journal</h2>
      {tilt.journal.length === 0 ? <p className="muted">Tes ordres, refus et réglages apparaîtront ici, avec la transaction.</p> : null}
      <ol>
        {tilt.journal.map((e) => (
          <li key={e.id} className={`entry ${e.kind}`}>
            <span className="icon">{ICON[e.kind]}</span>
            <div>
              <div className="entry-title">
                {e.title}
                {e.kind === "refused" && e.by ? <span className="tag">{e.by === "tilt" ? "refusé par le programme Tilt" : "refusé par Phoenix"}</span> : null}
              </div>
              {e.detail ? <div className="entry-detail">{e.detail}</div> : null}
              <div className="entry-meta">
                {clock(e.at)}
                {e.signature ? (
                  <>
                    {" · "}
                    <a href={explorerTxUrl(e.signature, cfg.rpcUrl)} target="_blank" rel="noreferrer">
                      voir la transaction
                    </a>
                  </>
                ) : null}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
