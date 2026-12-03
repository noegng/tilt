// A trader's record, read from the logs of their own mandate's transactions: every close
// (by hand, by a stop, by a take-profit) logs `realized=`, every refusal its code.
import { parseTiltEvents } from "./logs.ts";

export type TradeStats = {
  /** closes that realized a gain or a loss */
  closes: number;
  wins: number;
  losses: number;
  realizedUsd: number;
  avgWinUsd: number | null;
  avgLossUsd: number | null;
  stopHits: number;
  takeProfits: number;
  limitFills: number;
  /** cooling-off pauses started */
  cooldowns: number;
  /** orders the program refused, by reason */
  refused: { leverage: number; dayLocked: number; coolingOff: number; other: number };
};

/** `txLogs`: the log lines of each transaction (one array per transaction). */
export function tradeStats(txLogs: readonly (readonly string[])[]): TradeStats {
  const s: TradeStats = {
    closes: 0,
    wins: 0,
    losses: 0,
    realizedUsd: 0,
    avgWinUsd: null,
    avgLossUsd: null,
    stopHits: 0,
    takeProfits: 0,
    limitFills: 0,
    cooldowns: 0,
    refused: { leverage: 0, dayLocked: 0, coolingOff: 0, other: 0 },
  };
  let winSum = 0;
  let lossSum = 0;
  for (const logs of txLogs) {
    for (const e of parseTiltEvents(logs)) {
      const f = e.fields;
      if (e.kind === "REFUSED") {
        const c = Number(f.code);
        if (c === 6001) s.refused.leverage++;
        else if (c === 6002) s.refused.dayLocked++;
        else if (c === 6013) s.refused.coolingOff++;
        else if (c !== 6009 && c !== 6010 && c !== 6014) s.refused.other++;
        continue;
      }
      if (e.kind === "STOP" && f.event === "hit") s.stopHits++;
      if (e.kind === "STOP" && f.event === "tp") s.takeProfits++;
      if (e.kind === "ORDER" && f.event === "filled") s.limitFills++;
      if (f.cooldown_until && Number(f.cooldown_until) > 0) s.cooldowns++;
      const r = f.realized ? Number(f.realized) / 1e6 : 0;
      if (r === 0) continue;
      s.closes++;
      s.realizedUsd += r;
      if (r > 0) {
        s.wins++;
        winSum += r;
      } else {
        s.losses++;
        lossSum += r;
      }
    }
  }
  s.avgWinUsd = s.wins ? winSum / s.wins : null;
  s.avgLossUsd = s.losses ? lossSum / s.losses : null;
  return s;
}
