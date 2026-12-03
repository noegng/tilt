// What a stop carries besides its level: a take-profit and the 1R trailing activation,
// in ticks, kept only when the program will accept them.
import { type SetStopArgs } from "./codec.ts";
import { type DemoMarket, priceToTicks } from "./market.ts";
import { atR } from "./sizing.ts";

/**
 * Take-profit and 1R activation in ticks, only when the program will accept them:
 * TP beyond the price, breakeven strictly between the stop and the activation price.
 * Anything that no longer fits is left out (the stop itself is never dropped).
 */
export function stopExtras(
  m: Pick<DemoMarket, "baseLotDecimals" | "tickSize">,
  o: { long: boolean; markUsd: number; entryUsd: number; triggerTicks: bigint; trailBps: number; tpUsd?: number | null; tpBps?: number; activate?: { atUsd: number; breakevenUsd: number } | null; trailAfterR?: boolean; stopUsd: number },
): Pick<SetStopArgs, "tpTicks" | "tpBps" | "activateTicks" | "breakevenTicks"> {
  const dir = o.long ? 1 : -1;
  const out = { tpTicks: 0n, tpBps: 0, activateTicks: 0n, breakevenTicks: 0n };
  if (o.tpUsd && (o.tpBps ?? 0) > 0 && dir * (o.tpUsd - o.markUsd) > 0) {
    out.tpTicks = priceToTicks(m, o.tpUsd);
    out.tpBps = Math.min(10_000, o.tpBps ?? 10_000);
  }
  const act = o.activate ?? (o.trailAfterR ? { atUsd: atR({ entryUsd: o.entryUsd, stopUsd: o.stopUsd }, 1), breakevenUsd: o.entryUsd } : null);
  if (act && o.trailBps > 0 && dir * (act.atUsd - o.markUsd) > 0) {
    const a = priceToTicks(m, act.atUsd);
    const be = priceToTicks(m, act.breakevenUsd);
    const ok = o.long ? be > o.triggerTicks && be < a : be < o.triggerTicks && be > a;
    if (ok) {
      out.activateTicks = a;
      out.breakevenTicks = be;
    }
  }
  return out;
}
