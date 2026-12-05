// All the state and actions of the Tilt demo app.
import { type Address, type Instruction, type TransactionSigner, createSolanaRpc } from "@solana/kit";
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
  setStopIx,
  setOrderIx,
  type OpenOrder,
  stopExtras,
  type TradeStats,
  tradeStats,
  type StdWallet,
  connectWallet,
  watchWallets,
  StopReason,
  ticksToPrice,
  tiltAccounts,
  updateLimitsIx,
  withdrawIx,
} from "@tilt/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Health, api } from "./lib/api.ts";
import { clock, lev, pctBps, usd } from "./lib/format.ts";
import { chooseWallet, chosenWallet, demoWallet, forgetWallet } from "./lib/wallet.ts";

/** Wait for a wallet extension to register (they inject after the page loads). */
function findWallet(name: string, ms: number): Promise<StdWallet | null> {
  return new Promise((resolve) => {
    let stop = () => {};
    const t = setTimeout(() => {
      stop();
      resolve(null);
    }, ms);
    stop = watchWallets(window, (ws) => {
      const w = ws.find((x) => x.name === name);
      if (w) {
        clearTimeout(t);
        setTimeout(() => stop());
        resolve(w);
      }
    });
  });
}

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

/** A stop to place with an order, or on an open position. */
export type StopPlan = {
  priceUsd: number;
  trailBps: number;
  reason: number;
  /** take-profit price (null = none; undefined on a move = keep the current one) */
  tpUsd?: number | null;
  /** share of the position the take-profit closes, bps */
  tpBps?: number;
  /** trailing starts once the price is 1R in profit, from breakeven */
  trailAfterR?: boolean;
};

export const STOP_REASON_TEXT: Record<number, string> = {
  [StopReason.Manual]: "set by you",
  [StopReason.Volatility]: "volatility",
  [StopReason.LiquidationCluster]: "beyond a liquidation cluster",
  [StopReason.Mandate]: "mandate limit",
};

/** Ticks for a stop, rounded towards the price (never looser than asked). */
function stopTicks(m: DemoMarket, priceUsd: number, long: boolean): bigint {
  const t = priceToTicks(m, priceUsd);
  const back = ticksToPrice(m, t);
  if (long && back < priceUsd) return t + 1n;
  if (!long && back > priceUsd) return t - 1n;
  return t;
}

const journalKey = (owner: string) => `tilt-journal-v1-${owner}`;

export function useTilt() {
  const [cfg, setCfg] = useState<DemoConfig | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [wallet, setWallet] = useState<TransactionSigner | null>(null);
  /** "demo" for the built-in key, else the browser wallet's name */
  const [walletKind, setWalletKind] = useState<string>("demo");
  const [wallets, setWallets] = useState<StdWallet[]>([]);
  useEffect(() => watchWallets(window, setWallets), []);
  const [accts, setAccts] = useState<{ t: TiltAccounts; ownerUsdc: Address } | null>(null);
  const [snap, setSnap] = useState<AccountSnapshot | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [journal, setJournal] = useState<JournalEntry[]>([]);
  const [onboardStage, setOnboardStage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [stats, setStats] = useState<TradeStats | null>(null);
  const txLogs = useRef(new Map<string, string[]>());
  // The program reads the validator's clock, which drifts from the wall clock (on the
  // throttled demo validator it runs slow). Day boundaries and lock times use chain time.
  const skew = useRef(0);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const chainClock = useCallback((chainUnix: number) => clock(chainUnix - skew.current), []);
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
        // A browser wallet the trader picked before, reconnected silently; else the demo key.
        let w: TransactionSigner = await demoWallet();
        const name = chosenWallet();
        if (name) {
          const std = await findWallet(name, 2_000);
          const real = std ? await connectWallet(std, true).catch(() => null) : null;
          if (real) {
            w = real;
            setWalletKind(name);
          } else chooseWallet(null);
        }
        const t = await tiltAccounts(w.address, c.mints.phoenix);
        const ownerUsdc = await associatedTokenAddress(w.address, c.mints.usdc);
        setCfg(c);
        setWallet(w);
        setAccts({ t, ownerUsdc });
        setJournal(JSON.parse(localStorage.getItem(journalKey(w.address)) ?? "[]"));
      } catch (e) {
        setFatal(`The demo network is not responding (${String(e)}). Try again in a minute.`);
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

  const prevSnap = useRef<AccountSnapshot | null>(null);
  const cancelled = useRef(new Set<string>());
  const closing = useRef(false);
  const refresh = useCallback(async () => {
    if (!rpc || !cfg || !accts || refreshing.current) return;
    refreshing.current = true;
    try {
      try {
        const slot = await rpc.getSlot({ commitment: "confirmed" }).send();
        const bt = await rpc.getBlockTime(slot).send();
        if (bt) skew.current = Number(bt) - Date.now() / 1000;
      } catch {
        /* keep the last known skew */
      }
      const chainNow = Date.now() / 1000 + skew.current;
      setNow(chainNow);
      const [h, s] = await Promise.all([api.health().catch(() => null), readAccount(rpc, cfg, accts.t, accts.ownerUsdc, chainNow)]);
      if (h) setHealth(h);
      // A position that had a stop and is gone, without the trader closing it: the stop fired.
      const before = prevSnap.current;
      if (before && !closing.current) {
        for (const p of before.positions) {
          const now = s.positions.find((x) => x.market.symbol === p.market.symbol);
          if (p.stop?.tpUsd && now && Math.abs(now.size) < Math.abs(p.size) && !now.stop?.tpUsd) {
            log({
              kind: "info",
              title: `Take-profit hit: ${Math.round((1 - Math.abs(now.size) / Math.abs(p.size)) * 100)}% of ${p.market.symbol} closed`,
              detail: `The price reached ${usd(p.stop.tpUsd)}. The rest stays protected by its stop at ${usd(now.stop?.triggerUsd ?? p.stop.triggerUsd)}.`,
            });
          }
          if (p.stop && !now) {
            log({
              kind: "info",
              title: `Stop hit: ${p.market.symbol} position closed`,
              detail: `The price reached your stop at ${usd(p.stop.triggerUsd)}. The Tilt program closed it, reduce-only; anyone can trigger a stop, no one can add risk with it.`,
            });
          }
        }
      }
      // A limit order gone without a cancel from us: filled, or refused by the mandate at the fill.
      if (before) {
        for (const o of before.orders) {
          const key = `${o.index}:${o.createdAt}`;
          if (s.orders.some((x) => x.index === o.index && x.createdAt === o.createdAt) || cancelled.current.has(key)) continue;
          const was = before.positions.find((x) => x.market.symbol === o.market.symbol);
          const isNow = s.positions.find((x) => x.market.symbol === o.market.symbol);
          const grew = (isNow ? isNow.size : 0) * (o.long ? 1 : -1) > (was ? was.size : 0) * (o.long ? 1 : -1) + 1e-12;
          log(
            grew
              ? {
                  kind: "ok",
                  title: `Limit ${o.long ? "buy" : "sell"} ${o.market.symbol} filled near ${usd(o.limitUsd)}`,
                  detail: `The price reached your limit; the program checked your mandate at that moment and filled it${o.stopUsd ? ", with its stop" : ""}.`,
                }
              : {
                  kind: "refused",
                  by: "tilt",
                  title: `Limit ${o.market.symbol} cancelled by your mandate`,
                  detail: "When the price reached it, your mandate refused the new risk (daily loss threshold, cooling off or leverage). Nothing was traded.",
                },
          );
        }
      }
      prevSnap.current = s;
      setSnap(s);
      setLoaded(true);
    } catch {
      /* transient RPC error: next tick */
    } finally {
      refreshing.current = false;
    }
  }, [rpc, cfg, accts, log]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 3_000);
    const tick = setInterval(() => setNow(Date.now() / 1000 + skew.current), 1_000);
    return () => {
      clearInterval(id);
      clearInterval(tick);
    };
  }, [refresh]);

  // The trader's record, from the logs of every transaction that touched their mandate
  // (their orders and refusals, and the keeper's stop, take-profit and limit cranks).
  const loadStats = useCallback(async () => {
    if (!rpc || !accts) return;
    try {
      const sigs = await rpc.getSignaturesForAddress(accts.t.mandate, { limit: 200, commitment: "confirmed" }).send();
      const missing = sigs.map((x) => x.signature).filter((sig) => !txLogs.current.has(sig));
      for (let i = 0; i < missing.length; i += 10) {
        await Promise.all(
          missing.slice(i, i + 10).map(async (sig) => {
            const tx = await rpc
              .getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" })
              .send()
              .catch(() => null);
            if (tx?.meta) txLogs.current.set(sig, [...(tx.meta.logMessages ?? [])]);
          }),
        );
      }
      const keep = new Set(sigs.map((x) => x.signature as string));
      setStats(tradeStats([...txLogs.current].filter(([sig]) => keep.has(sig)).map(([, l]) => l)));
    } catch {
      /* next time */
    }
  }, [rpc, accts]);
  useEffect(() => {
    if (!snap?.mandate) return;
    loadStats();
    const id = setInterval(loadStats, 20_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadStats, !!snap?.mandate]);

  const run = useCallback(
    async (label: string, f: () => Promise<void>) => {
      setBusy(label);
      if (label.startsWith("close")) closing.current = true;
      try {
        await f();
      } catch (e) {
        log({ kind: "error", title: "Error", detail: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy(null);
        await refresh();
        // A closing refresh may still be in flight: don't mistake our own close for a stop.
        setTimeout(() => (closing.current = false), 8_000);
      }
    },
    [log, refresh],
  );

  const send = useCallback(
    (ixs: Instruction[], skipPreflight = false): Promise<TxResult> => {
      if (!rpc || !wallet) throw new Error("not ready");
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
      const why = explainFailure(r.logs, { formatTime: chainClock });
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
      if (!cfg || !wallet || !accts || !rpc) throw new Error("The demo wallet is still connecting.");
      setOnboardStage("Preparing the demo wallet…");
      log({ kind: "info", title: "Demo wallet preparation requested", detail: "Waiting for the demo server before submitting the mandate." });
      const prepareTimeout = AbortSignal.timeout(90_000);
      const prep = await api.prepare(wallet.address, prepareTimeout).catch((error) => {
        if (prepareTimeout.aborted) throw new Error("Demo wallet preparation timed out. The deposit has not been submitted. Reload with the same demo wallet.");
        throw error;
      });
      setOnboardStage(walletKind === "demo" ? "Signing with the demo wallet…" : "Waiting for your wallet signature…");
      log({
        kind: "info",
        title: walletKind === "demo" ? "Demo wallet ready" : `${walletKind} ready on the demo network`,
        detail: "SOL for fees, 10,000 fake USDC, Phoenix account owned by the Tilt program created.",
        signature: prep.signature,
      });
      const amount = BigInt(ONBOARD_DEPOSIT_USDC) * USDC;
      const depositTimeout = AbortSignal.timeout(90_000);
      const r = await sendTx(rpc, [
        setComputeUnitLimitIx(400_000),
        initMandateIx(wallet, accts.t, limits),
        emberDepositIx(wallet, cfg, accts.ownerUsdc, accts.t.ownerToken, amount),
        depositIx(wallet, accts.t, cfg.env, amount),
      ], wallet, {
        abortSignal: depositTimeout,
        onSubmitted(signature) {
          setOnboardStage("Deposit sent · waiting for confirmation…");
          log({ kind: "info", title: "Demo deposit sent", detail: "Waiting for the demo network to confirm your mandate.", signature });
        },
      }).catch((error) => {
        if (depositTimeout.aborted) throw new Error("Deposit status unknown. Reload with the same demo wallet to check your mandate.");
        throw error;
      });
      if (!r.landed && r.logs.includes("No confirmation after 60 s")) {
        log({ kind: "error", title: "Deposit confirmation pending", detail: "Reload with the same demo wallet to check your mandate.", signature: r.signature });
        return;
      }
      const names = limits.markets.map((id) => cfg.markets.find((m) => m.assetId === id)?.symbol).join(", ");
      report(r, "Mandate signed, 1,000 USDC deposited", `Max leverage ${lev(limits.maxLeverageX100)}, max loss ${pctBps(limits.maxDailyLossBps)} per day, markets ${names}.`);
    });

  const order = (symbol: string, side: Side, notionalUsd: number, label: string, stop: StopPlan | null = null) =>
    run(`order-${symbol}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const m = market(symbol);
      const p = priceOf(symbol);
      if (!p) throw new Error("Price unavailable, try again in a moment");
      const lots = baseToLots(m, notionalUsd / p);
      if (lots <= 0n) throw new Error("Size too small");
      const worst = side === Side.Bid ? p * 1.01 : p * 0.99;
      if (!rpc) return;
      const routed = await routeOrder(rpc, wallet, accts.t, cfg.env, m, marketOrder(m, side, lots, worst), cfg.flightBuilder);
      const long = side === Side.Bid;
      const stopIx = (ticks: bigint, s: StopPlan) =>
        setStopIx(wallet, accts.t, cfg.env, { orderbook: m.orderbook, spline: m.spline }, {
          triggerTicks: ticks,
          trailBps: s.trailBps,
          reason: s.reason,
          ...stopExtras(m, { long, markUsd: p, entryUsd: p, triggerTicks: ticks, trailBps: s.trailBps, tpUsd: s.tpUsd, tpBps: s.tpBps, trailAfterR: s.trailAfterR, stopUsd: s.priceUsd }),
        });
      // The stop goes in the same transaction: the position is never unprotected.
      let r = await send(
        [setComputeUnitLimitIx(1_400_000), routed.ix, ...(stop ? [stopIx(stopTicks(m, stop.priceUsd, long), stop)] : [])],
        true,
      );
      let stopNote = stop
        ? ` Stop at ${usd(stop.priceUsd)} (${STOP_REASON_TEXT[stop.reason]}${stop.trailBps ? `, trails ${pctBps(stop.trailBps)}${stop.trailAfterR ? " from +1R" : ""}` : ""}).${stop.tpUsd ? ` Take-profit at ${usd(stop.tpUsd)}${(stop.tpBps ?? 10_000) < 10_000 ? ` for ${Math.round((stop.tpBps ?? 0) / 100)}%` : ""}.` : ""}`
        : "";
      const refusedStop = !r.ok && stop && parseTiltEvents(r.logs).find((e) => e.kind === "REFUSED" && ["6009", "6010"].includes(e.fields.code));
      if (refusedStop && stop) {
        // Our estimate of the mandate's lock price was a hair off: order alone, then the stop at the program's own cap.
        r = await send([setComputeUnitLimitIx(1_000_000), routed.ix], true);
        if (r.ok) {
          const ev = parseTiltEvents(r.logs).find((e) => e.kind === "OK");
          const pos = ev ? (await readAccount(rpc, cfg, accts.t, accts.ownerUsdc)).positions.find((x) => x.market.symbol === symbol) : null;
          const cap = refusedStop.fields.cap ? BigInt(refusedStop.fields.cap) : 0n;
          if (pos && cap > 0n) {
            const s2 = await send([setComputeUnitLimitIx(400_000), stopIx(cap, { ...stop, reason: StopReason.Mandate })], true);
            stopNote = s2.ok ? ` Stop at ${usd(ticksToPrice(m, cap))} (mandate limit).` : " The stop could not be placed: set it from Positions.";
          }
        }
      }
      const ok = parseTiltEvents(r.logs).find((e) => e.kind === "OK");
      report(
        r,
        `${label}: accepted`,
        ok
          ? `Leverage after the order ${lev(Number(ok.fields.lev_x100))} (max ${lev(Number(ok.fields.limit_lev_x100))}), today's loss ${pctBps(Number(ok.fields.loss_bps))}.${stopNote} ${feeNote(routed)}`
          : undefined,
      );
    });

  const setStop = (pos: Position, plan: StopPlan | null, tpOnly = false) =>
    run(`stop-${pos.market.symbol}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const m = pos.market;
      const long = pos.size > 0;
      const mark = priceOf(m.symbol) || pos.markUsd;
      const cur = pos.stop;
      const sendStop = (ticks: bigint) =>
        send([
          setComputeUnitLimitIx(400_000),
          setStopIx(wallet, accts.t, cfg.env, { orderbook: m.orderbook, spline: m.spline }, {
            triggerTicks: ticks,
            trailBps: plan?.trailBps ?? 0,
            reason: plan?.reason ?? StopReason.Manual,
            // A move keeps the take-profit and the 1R activation, when they still fit.
            ...(plan && ticks > 0n
              ? stopExtras(m, {
                  long,
                  markUsd: mark,
                  entryUsd: pos.entryUsd,
                  triggerTicks: ticks,
                  trailBps: plan.trailBps,
                  tpUsd: plan.tpUsd === undefined ? cur?.tpUsd : plan.tpUsd,
                  tpBps: plan.tpBps ?? cur?.tpBps ?? 10_000,
                  activate: plan.trailAfterR
                    ? null
                    : cur?.activateUsd && cur.breakevenUsd
                      ? { atUsd: cur.activateUsd, breakevenUsd: cur.breakevenUsd }
                      : null,
                  trailAfterR: plan.trailAfterR,
                  stopUsd: plan.priceUsd,
                })
              : {}),
          }),
        ], true);
      let r = await sendStop(plan ? stopTicks(m, plan.priceUsd, long) : 0n);
      let placedUsd = plan?.priceUsd ?? 0;
      // Asked a hair past the mandate's limit (our estimate vs the program's): take the program's own limit.
      const refused = !r.ok && plan ? parseTiltEvents(r.logs).find((e) => e.kind === "REFUSED" && ["6009", "6010"].includes(e.fields.code)) : undefined;
      if (refused?.fields.cap) {
        const cap = BigInt(refused.fields.cap) + (long ? 1n : -1n);
        r = await sendStop(cap);
        placedUsd = ticksToPrice(m, cap);
      }
      report(
        r,
        tpOnly
          ? plan?.tpUsd
            ? `${m.symbol} take-profit moved to ${usd(plan.tpUsd)}`
            : `${m.symbol} take-profit removed`
          : plan
            ? `${m.symbol} stop moved to ${usd(placedUsd)}${refused ? " (your mandate's limit)" : ""}`
            : `${m.symbol} stop removed`,
        tpOnly
          ? plan?.tpUsd
            ? `Closes ${Math.round((plan.tpBps ?? 10_000) / 100)}% of the position there, once; the stop stays at ${usd(pos.stop?.triggerUsd ?? 0)}.`
            : "The stop stays where it is."
          : plan
            ? "A stop can be anywhere between the price and your mandate's limit."
            : "Your mandate still blocks new risk past the daily loss limit.",
      );
    });

  /** Take-profit on an open position (null removes it); the stop stays where it is. */
  const setTakeProfit = (pos: Position, tpUsd: number | null, tpBps = 10_000) => {
    if (!pos.stop) return;
    return setStop(pos, { priceUsd: pos.stop.triggerUsd, trailBps: pos.stop.trailBps, reason: pos.stop.reason, tpUsd, tpBps }, true);
  };

  /**
   * A limit order kept by Tilt: nothing goes to Phoenix now. When the price reaches the
   * limit, anyone (the keeper) cranks it; the program then checks the mandate at that
   * moment and fills it with its stop, or cancels it.
   */
  const placeLimit = (symbol: string, side: Side, notionalUsd: number, limitUsd: number, label: string, stop: StopPlan | null) =>
    run(`order-${symbol}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const m = market(symbol);
      const lots = baseToLots(m, notionalUsd / limitUsd);
      if (lots <= 0n) throw new Error("Size too small");
      const long = side === Side.Bid;
      const triggerTicks = stop ? stopTicks(m, stop.priceUsd, long) : 0n;
      const tp = stop?.tpUsd ? priceToTicks(m, stop.tpUsd) : 0n;
      const r = await send([
        setOrderIx(wallet, accts.t, { orderbook: m.orderbook, spline: m.spline }, {
          bid: long,
          lots,
          limitTicks: priceToTicks(m, limitUsd),
          stopTicks: triggerTicks,
          trailBps: stop?.trailBps ?? 0,
          tpTicks: tp,
          tpBps: tp ? Math.min(10_000, stop?.tpBps ?? 10_000) : 0,
          trailAfterR: !!(stop?.trailAfterR && stop.trailBps > 0),
          reason: stop?.reason ?? StopReason.Manual,
        }),
      ]);
      report(
        r,
        `${label}: limit at ${usd(limitUsd)} placed`,
        `Kept by Tilt, not on the book: when the price reaches ${usd(limitUsd)}, the program checks your mandate at that moment, then fills it${stop ? ` with its stop at ${usd(stop.priceUsd)}` : ""}, or cancels it.`,
      );
    });

  const cancelOrder = (o: OpenOrder) =>
    run(`cancel-${o.index}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const r = await send([setOrderIx(wallet, accts.t, { orderbook: o.market.orderbook, spline: o.market.spline }, null, o.index)]);
      if (r.ok) cancelled.current.add(`${o.index}:${o.createdAt}`);
      report(r, `${o.market.symbol} limit order cancelled`);
    });

  const close = (pos: Position, fraction = 1) =>
    run(`close-${pos.market.symbol}`, async () => {
      if (!cfg || !wallet || !accts) return;
      const p = priceOf(pos.market.symbol) || pos.markUsd;
      const side = pos.size > 0 ? Side.Ask : Side.Bid;
      const lots = baseToLots(pos.market, Math.abs(pos.size) * Math.min(1, Math.max(0, fraction)));
      if (lots <= 0n) throw new Error("Size too small");
      const worst = side === Side.Ask ? p * 0.97 : p * 1.03;
      if (!rpc) return;
      const routed = await routeOrder(rpc, wallet, accts.t, cfg.env, pos.market, marketOrder(pos.market, side, lots, worst, true), cfg.flightBuilder);
      const r = await send([setComputeUnitLimitIx(1_000_000), routed.ix], true);
      report(
        r,
        fraction >= 1 ? `${pos.market.symbol} position closed` : `${Math.round(fraction * 100)}% of the ${pos.market.symbol} position closed`,
        `Reducing risk is always allowed, even when locked. ${feeNote(routed)}`,
      );
    });

  const closeAll = () =>
    run("close-all", async () => {
      if (!cfg || !wallet || !accts || !rpc || !snap) return;
      const ixs: Instruction[] = [setComputeUnitLimitIx(1_400_000)];
      for (const pos of snap.positions) {
        const p = priceOf(pos.market.symbol) || pos.markUsd;
        const side = pos.size > 0 ? Side.Ask : Side.Bid;
        const lots = baseToLots(pos.market, Math.abs(pos.size));
        const worst = side === Side.Ask ? p * 0.97 : p * 1.03;
        ixs.push(placeMarketOrderIx(wallet, accts.t, cfg.env, pos.market, marketOrder(pos.market, side, lots, worst, true)));
      }
      if (ixs.length === 1) throw new Error("No open position");
      const r = await send(ixs, true);
      report(r, "All positions closed", "One transaction, reduce-only: allowed even when your day is locked.");
    });

  const withdrawAll = () =>
    run("withdraw", async () => {
      if (!cfg || !wallet || !accts || !snap) return;
      const atoms = BigInt(Math.floor(snap.withdrawableUsd * 1e6));
      if (atoms <= 0n) throw new Error("Nothing to withdraw yet");
      const r = await send([setComputeUnitLimitIx(600_000), withdrawIx(wallet, accts.t, cfg.env, atoms)]);
      report(r, `${usd(Number(atoms) / 1e6)} withdrawn to your wallet`, "Tilt never locks your money, only your risk-taking.");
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
      report(r, `${usd(usdAmount, 0)} deposited`, "A deposit does not count as a gain: today's loss excludes deposits and withdrawals.");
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
        title: pending ? `Loosening scheduled for ${chainClock(m.pendingEffectiveAt)}` : "Limits tightened: effective now",
        detail: pending
          ? `Tightening applies now; loosening waits ${Math.round((m.pendingEffectiveAt - Date.now() / 1000 - skew.current) / 60)} min. Ulysses and the mast.`
          : `Max leverage ${lev(m.active.maxLeverageX100)}, max loss ${pctBps(m.active.maxDailyLossBps)}.`,
      });
    });

  /** Demo control; `why` is the (parody) post shown as the reason. Resolves to the new price, or null on failure. */
  const movePrice = async (symbol: string, pct: number, why?: string) => {
    let moved: number | null = null;
    await run(`price-${symbol}`, async () => {
      const r = await api.price(symbol, pct);
      moved = r.priceUsd;
      log({
        kind: "info",
        title: `${symbol} price ${pct > 0 ? "+" : ""}${pct}%`,
        detail: `${why ? `${why} ` : ""}New price: ${usd(r.priceUsd)} (demo network oracle and book).`,
      });
    });
    return moved as number | null;
  };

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
      report(r, "Direct Phoenix order accepted (unexpected)");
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
    if (walletKind === "demo") forgetWallet();
    chooseWallet(null);
    location.reload();
  };

  /** Switch to a browser wallet (connect asks the wallet now, on the click), or back to the demo key. */
  const switchWallet = async (w: StdWallet | null) => {
    if (w) {
      try {
        await connectWallet(w);
      } catch (e) {
        log({ kind: "error", title: `${w.name}: connection refused`, detail: e instanceof Error ? e.message : String(e) });
        return;
      }
    }
    chooseWallet(w?.name ?? null);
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
    stats,
    busy,
    onboardStage,
    now,
    chainClock,
    priceOf,
    preview,
    walletKind,
    wallets,
    actions: { switchWallet, onboard, order, placeLimit, cancelOrder, setTakeProfit, close, closeAll, setStop, withdrawAll, deposit, updateLimits, movePrice, bypass, newWallet },
  };
}

export type Tilt = ReturnType<typeof useTilt>;

/** Tilt's revenue, said in the journal: a 1 bp builder fee via Phoenix Flight. */
function feeNote(r: { viaFlight: boolean; reason?: string }): string {
  if (r.viaFlight) return "Tilt fee: 1 bp, via Phoenix Flight.";
  if (r.reason === "deposit-cooldown") return "No Tilt fee: right after a deposit, Phoenix blocks the Flight fee transfer (~150 slots).";
  return "";
}
