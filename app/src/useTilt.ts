// All the state and actions of the Tilt demo app.
import { type Address, type Instruction, type KeyPairSigner, createSolanaRpc } from "@solana/kit";
import {
  type AccountSnapshot,
  type DemoConfig,
  type DemoMarket,
  type Limits,
  type Mandate,
  type Position,
  type TiltAccounts,
  type TxResult,
  Side,
  baseToLots,
  depositIx,
  directPhoenixOrderIx,
  emberDepositIx,
  explainFailure,
  initMandateIx,
  marketOrder,
  previewOrder,
  routeOrder,
  quoteOrder,
  viewFunding,
  fundingSummary,
  priceToTicks,
  parseTiltEvents,
  placeMarketOrderIx,
  readAccount,
  readMandate,
  associatedTokenAddress,
  sendTx,
  setComputeUnitLimitIx,
  tiltAccounts,
  updateLimitsIx,
  withdrawIx,
} from "@tilt/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Health, api } from "./lib/api.ts";
import { clock, lev, pctBps, usd } from "./lib/format.ts";
import { demoWallet, forgetWallet } from "./lib/wallet.ts";

export type JournalEntry = {
  id: string;
  at: number;
  kind: "ok" | "refused" | "info" | "error";
  title: string;
  detail?: string;
  signature?: string;
  /** who refused: Tilt's program or Phoenix itself */
  by?: "tilt" | "phoenix" | "unknown";
};

const USDC = 1_000_000n;
export const ONBOARD_DEPOSIT_USDC = 1_000;

const journalKey = (owner: string) => `tilt-journal-v1-${owner}`;

export function useTilt() {
  const [cfg, setCfg] = useState<DemoConfig | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [wallet, setWallet] = useState<KeyPairSigner | null>(null);
  const [accts, setAccts] = useState<{ t: TiltAccounts; ownerUsdc: Address } | null>(null);
  const [snap, setSnap] = useState<AccountSnapshot | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [journal, setJournal] = useState<JournalEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const refreshing = useRef(false);

  // Same-origin /rpc: the page's host proxies it (Caddy on the VPS, rewrites on Vercel).
  // cfg.rpcUrl stays the public endpoint, for explorer links.
  const rpc = useMemo(() => (cfg ? createSolanaRpc(`${location.origin}/rpc`) : null), [cfg]);

  // Boot: config, wallet, derived accounts.
  useEffect(() => {
    (async () => {
      try {
        const c = await api.config();
        // The demo market first.
        const rank = (sym: string) => {
          const i = ["SOL", "BTC", "ETH"].indexOf(sym);
          return i < 0 ? 99 : i;
        };
        c.markets = [...c.markets].sort((a, b) => rank(a.symbol) - rank(b.symbol));
        const w = await demoWallet();
        const t = await tiltAccounts(w.address, c.mints.phoenix);
        const ownerUsdc = await associatedTokenAddress(w.address, c.mints.usdc);
        setCfg(c);
        setWallet(w);
        setAccts({ t, ownerUsdc });
        setJournal(JSON.parse(localStorage.getItem(journalKey(w.address)) ?? "[]"));
      } catch (e) {
        setFatal(`Le réseau de démo ne répond pas (${String(e)}). Réessaie dans une minute.`);
      }
    })();
  }, []);

  const log = useCallback(
    (e: Omit<JournalEntry, "id" | "at">) => {
      setJournal((j) => {
        const next = [{ ...e, id: crypto.randomUUID(), at: Date.now() / 1000 }, ...j].slice(0, 60);
        if (wallet) localStorage.setItem(journalKey(wallet.address), JSON.stringify(next));
        return next;
      });
    },
    [wallet],
  );

  const refresh = useCallback(async () => {
    if (!rpc || !cfg || !accts || refreshing.current) return;
    refreshing.current = true;
    try {
      const [h, s] = await Promise.all([api.health().catch(() => null), readAccount(rpc, cfg, accts.t, accts.ownerUsdc)]);
      if (h) setHealth(h);
      setSnap(s);
      setLoaded(true);
    } catch {
      /* transient RPC error: next tick */
    } finally {
      refreshing.current = false;
    }
  }, [rpc, cfg, accts]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 3_000);
    const tick = setInterval(() => setNow(Date.now() / 1000), 1_000);
    return () => {
      clearInterval(id);
      clearInterval(tick);
    };
  }, [refresh]);

  // A daily network reset wipes accounts: at boot, forget a journal whose mandate is gone.
  const bootChecked = useRef(false);
  useEffect(() => {
    if (!loaded || !snap || !wallet || bootChecked.current) return;
    bootChecked.current = true;
    if (!snap.mandate) {
      setJournal([]);
      localStorage.removeItem(journalKey(wallet.address));
    }
  }, [loaded, snap, wallet]);

  const run = useCallback(
    async (label: string, f: () => Promise<void>) => {
      setBusy(label);
      try {
        await f();
      } catch (e) {
        log({ kind: "error", title: "Erreur", detail: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy(null);
        refresh();
      }
    },
    [log, refresh],
  );

  const send = useCallback(
    (ixs: Instruction[], skipPreflight = false): Promise<TxResult> => {
      if (!rpc || !wallet) throw new Error("pas prêt");
      return sendTx(rpc, ixs, wallet, { skipPreflight });
    },
    [rpc, wallet],
  );

  const report = useCallback(
    (r: TxResult, okTitle: string, okDetail?: string) => {
      if (r.ok) {
        log({ kind: "ok", title: okTitle, detail: okDetail, signature: r.signature });
        return;
      }
      const why = explainFailure(r.logs, { formatTime: clock });
      log({
        kind: why.by === "unknown" && !r.landed ? "error" : "refused",
        title: why.title,
        detail: why.detail,
        by: why.by,
        signature: r.landed ? r.signature : undefined,
      });
    },
    [log],
  );

  const market = useCallback((symbol: string): DemoMarket => cfg!.markets.find((m) => m.symbol === symbol)!, [cfg]);
  const priceOf = useCallback((symbol: string) => health?.prices[symbol] ?? 0, [health]);

  const onboard = (limits: Limits) =>
    run("onboard", async () => {
      if (!cfg || !wallet || !accts) return;
      const prep = await api.prepare(wallet.address);
      log({ kind: "info", title: "Wallet de démo prêt", detail: "SOL pour les frais, 10 000 USDC factices, compte Phoenix du programme Tilt créé.", signature: prep.signature });
      const amount = BigInt(ONBOARD_DEPOSIT_USDC) * USDC;
      const r = await send([
        setComputeUnitLimitIx(400_000),
        initMandateIx(wallet, accts.t, limits),
        emberDepositIx(wallet, cfg, accts.ownerUsdc, accts.t.ownerToken, amount),
        depositIx(wallet, accts.t, cfg.env, amount),
      ]);
      const names = limits.markets.map((id) => cfg.markets.find((m) => m.assetId === id)?.symbol).join(", ");
      report(r, "Mandat signé, 1 000 USDC déposés", `Levier max ${lev(limits.maxLeverageX100)}, perte max ${pctBps(limits.maxDailyLossBps)} par jour, marchés ${names}.`);
    });

  const order = (symbol: string, side: Side, notionalUsd: number, label: string) =>
    run(`order-${symbol}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const m = market(symbol);
      const p = priceOf(symbol);
      if (!p) throw new Error("Prix indisponible, réessaie dans un instant");
      const lots = baseToLots(m, notionalUsd / p);
      if (lots <= 0n) throw new Error("Taille trop petite");
      const worst = side === Side.Bid ? p * 1.01 : p * 0.99;
      if (!rpc) return;
      const routed = await routeOrder(rpc, wallet, accts.t, cfg.env, m, marketOrder(m, side, lots, worst), cfg.flightBuilder);
      const r = await send([setComputeUnitLimitIx(1_000_000), routed.ix], true);
      const ok = parseTiltEvents(r.logs).find((e) => e.kind === "OK");
      report(
        r,
        `${label} : accepté`,
        ok
          ? `Levier après l'ordre ${lev(Number(ok.fields.lev_x100))} (max ${lev(Number(ok.fields.limit_lev_x100))}), perte du jour ${pctBps(Number(ok.fields.loss_bps))}. ${feeNote(routed)}`
          : undefined,
      );
    });

  const close = (pos: Position) =>
    run(`close-${pos.market.symbol}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const p = priceOf(pos.market.symbol) || pos.markUsd;
      const side = pos.size > 0 ? Side.Ask : Side.Bid;
      const lots = baseToLots(pos.market, Math.abs(pos.size));
      const worst = side === Side.Ask ? p * 0.97 : p * 1.03;
      if (!rpc) return;
      const routed = await routeOrder(rpc, wallet, accts.t, cfg.env, pos.market, marketOrder(pos.market, side, lots, worst, true), cfg.flightBuilder);
      const r = await send([setComputeUnitLimitIx(1_000_000), routed.ix], true);
      report(r, `Position ${pos.market.symbol} fermée`, `Réduire le risque est toujours permis, même verrouillé. ${feeNote(routed)}`);
    });

  const withdrawAll = () =>
    run("withdraw", async () => {
      if (!cfg || !wallet || !accts || !snap) return;
      const atoms = BigInt(Math.floor(snap.withdrawableUsd * 1e6));
      if (atoms <= 0n) throw new Error("Rien de retirable pour l'instant");
      const r = await send([setComputeUnitLimitIx(600_000), withdrawIx(wallet, accts.t, cfg.env, atoms)]);
      report(r, `${usd(Number(atoms) / 1e6)} retirés vers ton wallet`, "Tilt ne bloque jamais ton argent, seulement ta prise de risque.");
    });

  const deposit = (usdAmount: number) =>
    run("deposit", async () => {
      if (!cfg || !wallet || !accts) return;
      const amount = BigInt(Math.round(usdAmount)) * USDC;
      const r = await send([
        setComputeUnitLimitIx(400_000),
        emberDepositIx(wallet, cfg, accts.ownerUsdc, accts.t.ownerToken, amount),
        depositIx(wallet, accts.t, cfg.env, amount),
      ]);
      report(r, `${usd(usdAmount, 0)} déposés`, "Un dépôt ne compte pas comme un gain : la perte du jour est calculée hors dépôts et retraits.");
    });

  const updateLimits = (limits: Limits) =>
    run("limits", async () => {
      if (!cfg || !wallet || !accts || !rpc) return;
      const r = await send([updateLimitsIx(wallet, accts.t, limits)]);
      if (!r.ok) return report(r, "");
      const m = (await readMandate(rpc, accts.t.mandate)) as Mandate;
      const pending = m.pendingEffectiveAt > 0;
      log({
        kind: "ok",
        signature: r.signature,
        title: pending ? `Assouplissement programmé pour ${clock(m.pendingEffectiveAt)}` : "Limites resserrées : effectif tout de suite",
        detail: pending
          ? `Ce qui resserre s'applique tout de suite ; ce qui assouplit attend ${Math.round((m.pendingEffectiveAt - Date.now() / 1000) / 60)} min. C'est le contrat d'Ulysse.`
          : `Levier max ${lev(m.active.maxLeverageX100)}, perte max ${pctBps(m.active.maxDailyLossBps)}.`,
      });
    });

  const movePrice = (symbol: string, pct: number) =>
    run(`price-${symbol}`, async () => {
      const r = await api.price(symbol, pct);
      log({ kind: "info", title: `Prix ${symbol} ${pct > 0 ? "+" : ""}${pct} %`, detail: `Nouveau prix : ${usd(r.priceUsd)} (oracle et carnet du réseau de démo).` });
    });

  const bypass = (symbol: string, notionalUsd: number) =>
    run("bypass", async () => {
      if (!cfg || !wallet || !accts) return;
      const m = market(symbol);
      const p = priceOf(symbol);
      const lots = baseToLots(m, notionalUsd / p);
      const r = await send(
        [setComputeUnitLimitIx(600_000), directPhoenixOrderIx(wallet, accts.t, cfg.env, m, marketOrder(m, Side.Bid, lots, p * 1.01))],
        true,
      );
      report(r, "Ordre direct chez Phoenix accepté (inattendu !)");
    });

  /** "Before you click": Hawkeye quote + funding, and the simulated Tilt transaction. Nothing is sent. */
  const preview = useCallback(
    async (symbol: string, side: Side, notionalUsd: number) => {
      if (!cfg || !wallet || !accts || !rpc) return null;
      const m = market(symbol);
      const p = priceOf(symbol);
      if (!p) return null;
      const lots = baseToLots(m, notionalUsd / p);
      if (lots <= 0n) return null;
      const o = marketOrder(m, side, lots, side === Side.Bid ? p * 1.01 : p * 0.99);
      const [quote, funding, verdict] = await Promise.all([
        quoteOrder(rpc, cfg.env, m, accts.t.traderAccount, wallet.address, o, priceToTicks(m, p)).catch(() => null),
        viewFunding(rpc, cfg.env, accts.t.traderAccount, m.assetId, wallet.address)
          .then(fundingSummary)
          .catch(() => null),
        previewOrder(rpc, wallet, accts.t, cfg.env, m, o).catch(() => null),
      ]);
      return { quote, funding, verdict, priceUsd: p };
    },
    [cfg, wallet, accts, rpc, market, priceOf],
  );

  const newWallet = () => {
    forgetWallet();
    location.reload();
  };

  return {
    cfg,
    fatal,
    wallet,
    accts,
    snap,
    loaded,
    health,
    journal,
    busy,
    now,
    priceOf,
    preview,
    actions: { onboard, order, close, withdrawAll, deposit, updateLimits, movePrice, bypass, newWallet },
  };
}

export type Tilt = ReturnType<typeof useTilt>;

/** Tilt's revenue, said in the journal: a 1 bp builder fee via Phoenix Flight. */
function feeNote(r: { viaFlight: boolean; reason?: string }): string {
  if (r.viaFlight) return "Frais Tilt : 1 pb, via Phoenix Flight.";
  if (r.reason === "deposit-cooldown") return "Sans frais Tilt : juste après un dépôt, Phoenix bloque le prélèvement Flight (~150 slots).";
  return "";
}
