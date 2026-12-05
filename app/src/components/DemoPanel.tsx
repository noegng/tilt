import { Fine, Info } from "./Info.tsx";
import { useState } from "react";
import { duration, price } from "../lib/format.ts";
import { type Post, pickPost } from "../lib/posts.ts";
import type { Tilt } from "../useTilt.ts";

type Shown = Post & { priceUsd: number; at: number };

export function DemoPanel({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const equity = tilt.snap?.equityUsd ?? 0;
  const [feed, setFeed] = useState<Shown[]>([]);

  const move = async (symbol: string, pct: number) => {
    const post = pickPost(symbol, pct, feed[0]);
    const priceUsd = await tilt.actions.movePrice(symbol, pct, `${post.persona.name} (parody): “${post.text}”`);
    if (priceUsd != null) setFeed((f) => [{ ...post, priceUsd, at: Date.now() }, ...f].slice(0, 3));
  };

  return (
    <section className="card demo">
      <div className="card-head">
        <h2>
          Demo network{" "}
          <Info>
            Solana validator with the real Phoenix programs; 1 day = {duration(cfg.daySecs)}. These buttons move the oracle and the book, or
            send the order Hugo “on tilt” would try from a terminal, straight to Phoenix. The posts are invented parodies, never real quotes.
          </Info>
        </h2>
        <Fine as="div" className="muted small">
          Solana validator with the real Phoenix programs; 1 day = {duration(cfg.daySecs)}
        </Fine>
      </div>
      <div className="demo-grid">
        {cfg.markets.map((m) => (
          <div key={m.symbol} className="demo-market">
            <span>
              {m.symbol} <strong className="num">{price(tilt.priceOf(m.symbol))}</strong>
            </span>
            <div className="row tight">
              {[-3, -1, 1, 3].map((pct) => (
                <button key={pct} className={`small-btn ${pct < 0 ? "bad" : "good"}`} disabled={!!tilt.busy} onClick={() => move(m.symbol, pct)}>
                  {pct > 0 ? "+" : ""}
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      {feed.length > 0 && (
        <ol className="posts" aria-label="Why the market moved (parody posts)">
          {feed.map((p) => (
            <li key={p.at} className="post">
              <span className="post-avatar" aria-hidden="true">
                {p.persona.initial}
              </span>
              <div className="post-body">
                <div className="post-head">
                  <strong>{p.persona.name}</strong>
                  <span className="post-tag">Parody</span>
                  <span className="muted">
                    {p.persona.handle} · {new Date(p.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                </div>
                <p className="post-text">{p.text}</p>
                <span className={`post-effect num ${p.pct < 0 ? "bad" : "good"}`}>
                  {p.symbol} {p.pct > 0 ? "▲ +" : "▼ "}
                  {p.pct}% → {price(p.priceUsd)}
                </span>
              </div>
            </li>
          ))}
        </ol>
      )}
      <div className="row">
        <button className="ghost" disabled={!!tilt.busy || equity <= 0} onClick={() => tilt.actions.bypass("SOL", 20 * equity)}>
          {tilt.busy === "bypass" ? "Sending…" : "Bypass Tilt: long SOL 20x directly on Phoenix"}
        </button>
        <button className="ghost" disabled={!!tilt.busy} onClick={tilt.actions.newWallet}>
          New demo wallet
        </button>
      </div>
      <Fine>
        These buttons exist only on the demo network: they move the oracle and the book, or send the order Hugo “on tilt” would try
        from a terminal, signed by his wallet, straight to Phoenix. The posts are invented parodies, never real quotes.
      </Fine>
    </section>
  );
}
