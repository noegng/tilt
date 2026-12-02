// Reading Tilt's structured log lines (`TILT|v1|KIND|key=value|...`) and turning
// refusals (Tilt's or Phoenix's) into plain French.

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
};

const pct = (bps: number) => `${(bps / 100).toFixed(2).replace(".", ",")} %`;
const x = (x100: number) => `${(x100 / 100).toFixed(1).replace(".", ",")}x`;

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
    title: "Phoenix refuse : marge insuffisante",
    detail: "Cet ordre dépasse ce que Phoenix autorise avec ton collatéral.",
  },
  WithdrawDepositCooldownActive: {
    title: "Retrait trop tôt après un dépôt",
    detail: "Phoenix bloque les retraits pendant 150 slots (environ 1 min) après un dépôt.",
  },
  OracleMarkPriceUnavailable: {
    title: "Prix de marché pas à jour",
    detail: "Le prix d'oracle est périmé ; réessaie dans quelques secondes.",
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
      title: "Phoenix refuse : ce compte n'est pas à ton wallet",
      detail: "Ton compte Phoenix appartient au programme Tilt. Même en appelant Phoenix directement, ton wallet ne peut pas trader dessus.",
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
        title: `Perte du jour ${pct(Number(f.loss_bps))} ≥ ${pct(Number(f.limit_bps))}`,
        detail: `Ton mandat bloque toute nouvelle prise de risque jusqu'à ${fmtTime(Number(f.reopen))}. Fermer reste possible.`,
      };
    }
    if (code === 6001) {
      return {
        by: "tilt",
        code,
        title: `Levier ${x(Number(f.lev_x100))} > ${x(Number(f.limit_lev_x100))} autorisé`,
        detail: "Ordre refusé par le programme : rien n'a été exécuté.",
      };
    }
    if (code === 6003) {
      return {
        by: "tilt",
        code,
        title: "Ce marché n'est pas dans ton mandat",
        detail: "Ajouter un marché est un assouplissement : il prend effet après ton délai.",
      };
    }
    if (code === 6006) {
      return { by: "tilt", code, title: "Retrait refusé", detail: "Les fonds ne peuvent aller que vers ton propre wallet." };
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
  return { by: "unknown", title: "Transaction refusée", detail: "Voir les logs de la transaction." };
}
