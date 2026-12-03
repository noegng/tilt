import { price } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

/** Market picker and the live price, at the head of the chart. */
export function MarketBar({ tilt, symbol, onSelect }: { tilt: Tilt; symbol: string; onSelect: (s: string) => void }) {
  const cfg = tilt.cfg!;
  const m = tilt.snap!.mandate!;
  return (
    <div className="market-bar">
      <div className="market-tabs" role="tablist">
        {cfg.markets.map((x) => {
          const inMandate = m.active.markets.includes(x.assetId);
          return (
            <button
              key={x.symbol}
              role="tab"
              aria-selected={x.symbol === symbol}
              className={`market-tab ${x.symbol === symbol ? "on" : ""}`}
              onClick={() => onSelect(x.symbol)}
              title={inMandate ? undefined : "Not in your mandate"}
            >
              <span className="market-name">{x.symbol}-PERP</span>
              <span className="market-price">{price(tilt.priceOf(x.symbol))}</span>
              {!inMandate ? <span className="market-off">not in mandate</span> : null}
            </button>
          );
        })}
      </div>
      <span className="muted small feed-note">Price follows the real market (Hyperliquid), shifted by the demo buttons</span>
    </div>
  );
}
