// Reading Tilt's structured log lines (`TILT|v1|KIND|key=value|...`) and turning
// refusals (Tilt's or Phoenix's) into plain English.

export type TiltEvent = { kind: string; fields: Record<string, string> };

export function parseTiltEvents(logs: readonly string[]): TiltEvent[] {
  const out: TiltEvent[] = [];
  for (const line of logs) {
    const i = line.indexOf("TILT|v1|");
    if (i < 0) continue;
    const parts = line.slice(i).trim().replace(/"$/, "").split("|");
    const fields: Record<string, string> = {};
    for (const p of parts.slice(3)) {
      const eq = p.indexOf("=");
      if (eq > 0) fields[p.slice(0, eq)] = p.slice(eq + 1);
    }
    out.push({ kind: parts[2] ?? "", fields });
  }
  return out;
}

export const TILT_ERRORS: Record<number, string> = {
  6001: "LeverageAboveMandate",
  6002: "DailyLossLocked",
  6003: "MarketNotAllowed",
  6004: "InvalidLimits",
  6005: "HawkeyeDecode",
  6006: "WrongWithdrawDestination",
  6007: "InvalidMandate",
  6008: "InvalidOrderbook",
  6009: "StopWrongSide",
  6010: "StopBeyondMandate",
  6011: "NoPosition",
  6012: "InvalidStops",
  6013: "CoolingOff",
  6014: "TakeProfitWrongSide",
  6015: "InvalidOrders",
};

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const x = (x100: number) => `${(x100 / 100).toFixed(1)}x`;

function hhmmUtc(unix: number): string {
  const d = new Date(unix * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

export type Explained = {
  /** "tilt" = refused by the Tilt program; "phoenix" = refused by Phoenix itself */
  by: "tilt" | "phoenix" | "unknown";
  code?: number;
  title: string;
  detail: string;
};

/** Phoenix log lines look like "Program log: MarginInsufficient: Insufficient margin". */
const PHOENIX_ERRORS: Record<string, { title: string; detail: string }> = {
  MarginInsufficient: {
    title: "Phoenix refused: insufficient margin",
    detail: "This order is more than Phoenix allows with your collateral.",
  },
  WithdrawDepositCooldownActive: {
    title: "Too soon after a deposit",
    detail: "Phoenix blocks collateral transfers for 150 slots (about 1 min) after a deposit.",
  },
  OracleMarkPriceUnavailable: {
    title: "Market price is stale",
    detail: "The oracle price is out of date; try again in a few seconds.",
  },
};

export type ExplainOptions = {
  /** how to show the reopening time (default: HH:MM UTC) */
  formatTime?: (unix: number) => string;
};

export function explainFailure(logs: readonly string[], opts: ExplainOptions = {}): Explained {
  const fmtTime = opts.formatTime ?? hhmmUtc;
  if (logs.some((l) => l.includes("Incorrect authority provided"))) {
    return {
      by: "phoenix",
      title: "Phoenix refused: this account is not your wallet's",
      detail: "Your Phoenix account is owned by the Tilt program. Even calling Phoenix directly, your wallet cannot trade on it.",
    };
  }
  const refused = parseTiltEvents(logs).find((e) => e.kind === "REFUSED");
  if (refused) {
    const f = refused.fields;
    const code = Number(f.code);
    if (code === 6002) {
      return {
        by: "tilt",
        code,
        title: `Today's loss ${pct(Number(f.loss_bps))} ≥ ${pct(Number(f.limit_bps))}`,
        detail: `New risk is blocked while the loss meets or exceeds the limit. The next daily period starts at ${fmtTime(Number(f.reopen))}. Closing is still allowed.`,
      };
    }
    if (code === 6001) {
      return {
        by: "tilt",
        code,
        title: `Leverage ${x(Number(f.lev_x100))} > ${x(Number(f.limit_lev_x100))} allowed`,
        detail: "Refused by the program: nothing was executed.",
      };
    }
    if (code === 6003) {
      return {
        by: "tilt",
        code,
        title: "This market is not in your mandate",
        detail: "Adding a market loosens the mandate: it takes effect after your delay.",
      };
    }
    if (code === 6006) {
      return { by: "tilt", code, title: "Withdrawal refused", detail: "Funds can only go to your own wallet." };
    }
    if (code === 6010) {
      return {
        by: "tilt",
        code,
        title: "Stop looser than your mandate",
        detail: "A stop can be tighter than your daily loss limit, never further from the price.",
      };
    }
    if (code === 6009) {
      return {
        by: "tilt",
        code,
        title: "Stop on the wrong side of the price",
        detail: "A long's stop goes below the price, a short's above.",
      };
    }
    if (code === 6013) {
      return {
        by: "tilt",
        code,
        title: "Cooling off after losing trades",
        detail: `Your mandate pauses new risk until ${fmtTime(Number(f.until))}. Closing is still allowed.`,
      };
    }
    if (code === 6014) {
      return {
        by: "tilt",
        code,
        title: "Take-profit on the wrong side of the price",
        detail: "A long's take-profit goes above the price, a short's below.",
      };
    }
    if (code === 6011) {
      return { by: "tilt", code, title: "No position to protect", detail: "Open a position first; its stop comes with it." };
    }
  }
  for (const line of logs) {
    const m = line.match(/Program log: ([A-Za-z]+): /);
    if (m && PHOENIX_ERRORS[m[1]]) return { by: "phoenix", ...PHOENIX_ERRORS[m[1]] };
  }
  const custom = logs.join("\n").match(/custom program error: (0x[0-9a-f]+)/);
  if (custom) {
    const code = Number.parseInt(custom[1], 16);
    if (TILT_ERRORS[code]) return { by: "tilt", code, title: TILT_ERRORS[code], detail: "" };
  }
  return { by: "unknown", title: "Transaction refused", detail: "See the transaction logs." };
}
