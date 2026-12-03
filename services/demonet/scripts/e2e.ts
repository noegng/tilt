// End-to-end demo over the public endpoints, exactly what the front does:
// prepare → sign mandate + deposit → order OK → order refused (leverage) →
// price drop → order refused (daily loss) → reduce-only close → withdraw.
// Usage: API_URL=https://…/api node scripts/e2e.ts   (defaults to a local ops service)
import { type Instruction, type KeyPairSigner, generateKeyPairSigner } from "@solana/kit";
import {
  type DemoConfig,
  Side,
  decodeMandate,
  directPhoenixOrderIx,
  depositIx,
  emberDepositIx,
  explainFailure,
  explorerTxUrl,
  initMandateIx,
  marketOrder,
  parseTiltEvents,
  placeMarketOrderIx,
  previewOrder,
  routeOrder,
  viewMargin,
  priceToTicks,
  quoteOrder,
  viewFunding,
  viewLiquidation,
  fundingSummary,
  setComputeUnitLimitIx,
  setStopIx,
  StopReason,
  decodeStops,
  decodeOrders,
  setOrderIx,
  viewAsset,
  tiltAccounts,
  withdrawIx,
} from "@tilt/client";
import { Chain, type Sent } from "../src/chain.ts";

const API = process.env.API_URL ?? "http://127.0.0.1:8787";
const USDC = 1_000_000n;

async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(`${path}: ${r.status} ${j.error}`);
  return j;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label: string, cond: boolean, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}

const cfg = await api<DemoConfig>("/config");
const chain = new Chain(process.env.RPC_URL ?? cfg.rpcUrl);
const sol = cfg.markets.find((m) => m.symbol === "SOL")!;
const btc = cfg.markets.find((m) => m.symbol === "BTC")!;
const link = (s: Sent) => explorerTxUrl(s.signature, cfg.rpcUrl);

const hugo: KeyPairSigner = await generateKeyPairSigner();
console.log(`Hugo = ${hugo.address}`);

// 1. Faucet + Phoenix onboarding of Hugo's guard.
const prep = await api<{ ownerUsdc: string; signature: string }>("/prepare", { owner: hugo.address });
check("prepare (SOL, USDC, guard registered on Phoenix)", !!prep.signature);
const t = await tiltAccounts(hugo.address, cfg.mints.phoenix);

// 2. Hugo signs his mandate and deposits 1 000 USDC, in one transaction.
const limits = { maxLeverageX100: 500, maxDailyLossBps: 300, loosenDelaySecs: Math.max(120, cfg.minLoosenDelaySecs), markets: [sol.assetId, btc.assetId] };
const amount = 1_000n * USDC;
const onboard = await chain.send(
  [
    setComputeUnitLimitIx(400_000),
    initMandateIx(hugo, t, limits),
    emberDepositIx(hugo, cfg, prep.ownerUsdc as never, t.ownerToken, amount),
    depositIx(hugo, t, cfg.env, amount),
  ],
  hugo,
);
check("mandate signed + 1 000 USDC deposited", onboard.ok, link(onboard));
const m0 = decodeMandate((await chain.data(t.mandate))!);
check("mandate on-chain: 5x, 3 %/day", m0.active.maxLeverageX100 === 500 && m0.active.maxDailyLossBps === 300);

const order = (side: Side, lots: bigint, worst: number, reduceOnly = false): Instruction[] => [
  setComputeUnitLimitIx(1_000_000),
  placeMarketOrderIx(hugo, t, cfg.env, sol, marketOrder(sol, side, lots, worst, reduceOnly)),
];
const prices = async () => (await api<{ prices: Record<string, number> }>("/prices")).prices;

// 3. Within the mandate: ~4x long SOL.
let p = (await prices()).SOL;
const lots4x = BigInt(Math.floor(((4_000 / p) * 10 ** sol.baseLotDecimals)));
// 3a. Before clicking: Hawkeye quote, funding, and the program's verdict + liquidation, simulated.
const rpc = chain.rpc;
const quote = await quoteOrder(rpc, cfg.env, sol, t.traderAccount, hugo.address, marketOrder(sol, Side.Bid, lots4x, p * 1.01), priceToTicks(sol, p));
check("Hawkeye quote: fully filled, fee > 0", quote.fullyFilled && quote.feeUsd > 0, `avg ${quote.avgPriceUsd?.toFixed(3)} $, slippage ${quote.slippageBps} bps, fee ${quote.feeUsd.toFixed(2)} $`);
const fund = fundingSummary(await viewFunding(rpc, cfg.env, t.traderAccount, sol.assetId, hugo.address));
check("Hawkeye funding read", Number.isFinite(fund.currentPct), `${fund.currentPct} % now, ${fund.projected1hPct} % projected 1 h`);
const pre = await previewOrder(rpc, hugo, t, cfg.env, sol, marketOrder(sol, Side.Bid, lots4x, p * 1.01));
check("preview: Tilt would accept, with a liquidation price", pre.ok && !!pre.liquidationUsd, pre.ok ? `liq ${pre.liquidationUsd?.toFixed(2)} $, lev ${pre.levX100}` : pre.why.title);
const pre20 = await previewOrder(rpc, hugo, t, cfg.env, sol, marketOrder(sol, Side.Bid, BigInt(Math.floor((20_000 / p) * 10 ** sol.baseLotDecimals)), p * 1.01));
check("preview: Tilt would refuse a 20x (6001), nothing sent", !pre20.ok && pre20.why.code === 6001, pre20.ok ? "" : pre20.why.title);

const ok = await chain.send(order(Side.Bid, lots4x, p * 1.01), hugo);
const okEv = parseTiltEvents(ok.logs).find((e) => e.kind === "OK");
check("order within mandate accepted", ok.ok && !!okEv, `lev ${okEv?.fields.lev_x100} / loss ${okEv?.fields.loss_bps} bps — ${link(ok)}`);
const liq = await viewLiquidation(rpc, cfg.env, t.traderAccount, sol.assetId, hugo.address);
const liqUsd = Number(liq.liquidationPriceTicks) * sol.tickSize / 10 ** (6 - sol.baseLotDecimals);
const predicted = pre.ok ? (pre.liquidationUsd ?? 0) : 0;
check("predicted liquidation = Hawkeye's after the order (±0.5 %)", Math.abs(liqUsd - predicted) <= 0.005 * liqUsd, `predicted ${predicted.toFixed(2)} $, actual ${liqUsd.toFixed(2)} $`);

// 3b. The exact liquidation map shows Hugo among the other Phoenix traders.
// The map is cached 15 s by the service: wait for the refresh that includes Hugo's order.
let map = { traders: 0, positions: [] as { trader: string; liqUsd: number }[] };
let mineOnMap: { trader: string; liqUsd: number } | undefined;
for (let i = 0; i < 8 && !mineOnMap; i++) {
  if (i) await sleep(4_000);
  map = await api<typeof map>("/liqmap?symbol=SOL");
  mineOnMap = map.positions.find((x) => x.trader === t.traderAccount);
}
check("liquidation map lists Hugo with Hawkeye's price", !!mineOnMap && Math.abs(mineOnMap.liqUsd - liqUsd) <= 0.005 * liqUsd, `${map.traders} traders, ${map.positions.length} SOL positions`);

// 4. Over the mandate: +2x more → refused by the program, recorded on-chain.
const lots2x = BigInt(Math.floor(((2_000 / p) * 10 ** sol.baseLotDecimals)));
const lev = await chain.send(order(Side.Bid, lots2x, p * 1.01), hugo, { skipPreflight: true });
const levWhy = explainFailure(lev.logs);
check("order over 5x refused on-chain (6001)", !lev.ok && levWhy.code === 6001, `${levWhy.title} — ${link(lev)}`);

// 4b. A 20x: beyond Phoenix's own margin too, but the refusal is Tilt's, with its reason.
const lots20x = BigInt(Math.floor(((20_000 / p) * 10 ** sol.baseLotDecimals)));
const big = await chain.send(order(Side.Bid, lots20x, p * 1.01), hugo, { skipPreflight: true });
const bigWhy = explainFailure(big.logs);
check("20x refused by Tilt (6001), not by Phoenix's margin", !big.ok && bigWhy.code === 6001, `${bigWhy.title} — ${link(big)}`);

// 5. SOL drops: the day's loss passes 3 % → any new risk is refused (6002).
const moved = await api<{ priceUsd: number }>("/price", { symbol: "SOL", pct: -1.2 });
p = moved.priceUsd;
const small = BigInt(Math.max(1, Math.floor(((50 / p) * 10 ** sol.baseLotDecimals))));
const loss = await chain.send(order(Side.Bid, small, p * 1.01), hugo, { skipPreflight: true });
const lossWhy = explainFailure(loss.logs);
check("after the drop, new risk refused (6002)", !loss.ok && lossWhy.code === 6002, `${lossWhy.title} — ${lossWhy.detail} — ${link(loss)}`);

// 5b. The revenge 20x on a locked day: Tilt's reason again.
const revenge = await chain.send(order(Side.Bid, lots20x, p * 1.01), hugo, { skipPreflight: true });
const revengeWhy = explainFailure(revenge.logs);
check("revenge 20x refused for the day's loss (6002)", !revenge.ok && revengeWhy.code === 6002, link(revenge));

// 5c. Bypass: Hugo signs the order himself, straight to Phoenix, on his Tilt account.
const direct = await chain.send(
  [setComputeUnitLimitIx(600_000), directPhoenixOrderIx(hugo, t, cfg.env, sol, marketOrder(sol, Side.Bid, lots2x, p * 1.01))],
  hugo,
  { skipPreflight: true },
);
const directWhy = explainFailure(direct.logs);
check("direct Phoenix order refused (only Tilt's PDA can trade)", !direct.ok && directWhy.by === "phoenix" && /wallet/.test(directWhy.title), `${directWhy.title} — ${link(direct)}`);

// 6. Closing is always allowed.
const close = await chain.send(order(Side.Ask, lots4x / 2n, p * 0.98, true), hugo); // half now, half through Flight below
const closeEv = parseTiltEvents(close.logs).find((e) => e.kind === "OK");
check("reduce-only close accepted while locked", close.ok && closeEv?.fields.reduced === "1", link(close));

// 7. Withdraw to Hugo's wallet (Phoenix keeps deposits 150 slots before they can leave).
let wd: Sent | null = null;
for (let i = 0; i < 20; i++) {
  wd = await chain.send([setComputeUnitLimitIx(600_000), withdrawIx(hugo, t, cfg.env, 500n * USDC)], hugo);
  if (wd.ok) break;
  const why = explainFailure(wd.logs);
  if (why.by !== "phoenix") break;
  console.log(`   … ${why.title}, retry in 15 s`);
  await sleep(15_000);
}
check("withdraw 500 USDC to Hugo's wallet", !!wd?.ok, wd ? link(wd) : "");

// 8. Tilt's revenue: once the deposit cooldown is over (the withdrawal proves it), orders go
// through Flight with a 1 bp builder fee. Closing the other half, still allowed while locked.
if (cfg.flightBuilder) {
  const builder = cfg.flightBuilder;
  const before = (await viewMargin(rpc, cfg.env, builder.traderAccount, hugo.address)).collateralQuoteLots;
  const px = (await prices()).SOL;
  const routed = await routeOrder(rpc, hugo, t, cfg.env, sol, marketOrder(sol, Side.Ask, lots4x, px * 0.98, true), builder);
  const viaFlight = await chain.send([setComputeUnitLimitIx(1_000_000), routed.ix], hugo);
  const after = (await viewMargin(rpc, cfg.env, builder.traderAccount, hugo.address)).collateralQuoteLots;
  const fee = Number(after - before) / 1e6;
  check(
    "close routed through Flight, 1 bp builder fee paid to Tilt",
    routed.viaFlight && viaFlight.ok && fee > 0,
    `${routed.viaFlight ? "via Flight" : `direct (${routed.reason})`}, fee ${fee.toFixed(4)} $ — ${link(viaFlight)}`,
  );
} else {
  check("demo config exposes Tilt's Flight builder", false);
}

// 9. Usage is counted apart from our own runs: this script is "ours", never a visitor.
{
  const u = await api<{ visitors: { wallets: number }; ours: { wallets: number; mandates: number } }>("/usage");
  check("usage counts this run as ours, not as a visitor", u.ours.wallets >= 1, `visitors ${u.visitors.wallets} wallets · ours ${u.ours.wallets} wallets / ${u.ours.mandates} mandates`);
}

// 10. Stops: Lea opens a 2x BTC long with its stop in the same transaction, 1 % below.
// BTC drops 1.3 %: the demo network's keeper (anyone could) cranks it, the program closes her.
{
  const lea: KeyPairSigner = await generateKeyPairSigner();
  const prepL = await api<{ ownerUsdc: string }>("/prepare", { owner: lea.address });
  const tl = await tiltAccounts(lea.address, cfg.mints.phoenix);
  const lim = { ...limits, markets: [btc.assetId] };
  const on = await chain.send(
    [setComputeUnitLimitIx(400_000), initMandateIx(lea, tl, lim), emberDepositIx(lea, cfg, prepL.ownerUsdc as never, tl.ownerToken, amount), depositIx(lea, tl, cfg.env, amount)],
    lea,
  );
  check("Lea: mandate + deposit", on.ok, link(on));
  const pb = (await prices()).BTC;
  const lots = BigInt(Math.floor((2_000 / pb) * 10 ** btc.baseLotDecimals));
  const stopTicks = priceToTicks(btc, pb * 0.99);
  const withStop = await chain.send(
    [
      setComputeUnitLimitIx(1_400_000),
      placeMarketOrderIx(lea, tl, cfg.env, btc, marketOrder(btc, Side.Bid, lots, pb * 1.01)),
      setStopIx(lea, tl, cfg.env, btc, { triggerTicks: stopTicks, trailBps: 0, reason: StopReason.Volatility }),
    ],
    lea,
  );
  const setEv = parseTiltEvents(withStop.logs).find((e) => e.kind === "STOP");
  check("order + stop in one transaction", withStop.ok && setEv?.fields.event === "set", `stop ${setEv?.fields.trigger} ticks, mandate cap ${setEv?.fields.cap} — ${link(withStop)}`);
  const loose = await chain.send(
    [setComputeUnitLimitIx(400_000), setStopIx(lea, tl, cfg.env, btc, { triggerTicks: priceToTicks(btc, pb * 0.9), trailBps: 0, reason: StopReason.Manual })],
    lea,
    { skipPreflight: true },
  );
  check("a stop looser than the mandate is refused (6010)", !loose.ok && explainFailure(loose.logs).code === 6010, link(loose));
  await api("/price", { symbol: "BTC", pct: -1.3 });
  let left = 1n;
  for (let i = 0; i < 12 && left !== 0n; i++) {
    await sleep(5_000);
    left = (await viewAsset(rpc, cfg.env, tl.traderAccount, btc.assetId, lea.address)).baseLots;
  }
  const st = decodeStops((await chain.data(tl.stops))!);
  check("keeper cranked the stop: position closed, stop cleared", left === 0n && st.entries.length === 0, `base lots left ${left}`);
  await api("/price", { symbol: "BTC", pct: Number(((1 / (1 - 0.013) - 1) * 100).toFixed(4)) });
}

// 11. The trader's tools: Max places a limit buy kept by Tilt, with its stop and a 2R
// take-profit on half. The keeper fills it when BTC dips to the limit (mandate checked then),
// then takes profit on half. A losing close starts the cooling-off he chose: the next order
// is refused (6013) while closing stays allowed.
{
  let btcFactor = 1;
  const move = async (pct: number) => {
    await api("/price", { symbol: "BTC", pct });
    btcFactor *= 1 + pct / 100;
  };
  const max: KeyPairSigner = await generateKeyPairSigner();
  const prepM = await api<{ ownerUsdc: string }>("/prepare", { owner: max.address });
  const tm = await tiltAccounts(max.address, cfg.mints.phoenix);
  const lim = { ...limits, maxDailyLossBps: 1_000, markets: [btc.assetId], cooldown: { losses: 1, windowSecs: 1_800, secs: 900 } };
  const on = await chain.send(
    [setComputeUnitLimitIx(400_000), initMandateIx(max, tm, lim), emberDepositIx(max, cfg, prepM.ownerUsdc as never, tm.ownerToken, amount), depositIx(max, tm, cfg.env, amount)],
    max,
  );
  check("Max: mandate with a cooling-off rule + deposit", on.ok, link(on));
  const pb = (await prices()).BTC;
  const limitUsd = pb * 0.995;
  const stopUsd = limitUsd * 0.985;
  const tpUsd = limitUsd + 2 * (limitUsd - stopUsd);
  const lots = BigInt(Math.floor((2_000 / limitUsd) * 10 ** btc.baseLotDecimals));
  const placed = await chain.send(
    [
      setOrderIx(max, tm, btc, {
        bid: true,
        lots,
        limitTicks: priceToTicks(btc, limitUsd),
        stopTicks: priceToTicks(btc, stopUsd),
        trailBps: 0,
        tpTicks: priceToTicks(btc, tpUsd),
        tpBps: 5_000,
        trailAfterR: false,
        reason: StopReason.Manual,
      }),
    ],
    max,
  );
  const book = decodeOrders((await chain.data(tm.orders))!);
  check("limit buy kept by Tilt (nothing on the book yet)", placed.ok && book.entries.length === 1, link(placed));
  await move(-0.8);
  let size = 0n;
  for (let i = 0; i < 12 && size === 0n; i++) {
    await sleep(5_000);
    size = (await viewAsset(rpc, cfg.env, tm.traderAccount, btc.assetId, max.address)).baseLots;
  }
  const st = decodeStops((await chain.data(tm.stops))!);
  const e = st.entries[0];
  check(
    "keeper filled the limit at the dip, with its stop and take-profit",
    size > 0n && decodeOrders((await chain.data(tm.orders))!).entries.length === 0 && !!e && e.tpTicks > 0n,
    `base lots ${size}, stop ${e?.triggerTicks} tp ${e?.tpTicks}`,
  );
  await move(Number(((tpUsd / (pb * btcFactor) - 1) * 100 + 0.3).toFixed(3)));
  let after = size;
  for (let i = 0; i < 12 && after === size; i++) {
    await sleep(5_000);
    after = (await viewAsset(rpc, cfg.env, tm.traderAccount, btc.assetId, max.address)).baseLots;
  }
  check("keeper took profit on about half, the rest keeps its stop", after > 0n && after < size && after * 10n >= size * 4n, `${size} → ${after} lots`);
  // Back under the entry, still above the stop: Max closes the rest at a loss himself.
  await move(Number(((limitUsd * 0.993 / (pb * btcFactor) - 1) * 100).toFixed(3)));
  const pNow = (await prices()).BTC;
  const closeRest = await chain.send(
    [setComputeUnitLimitIx(1_000_000), placeMarketOrderIx(max, tm, cfg.env, btc, marketOrder(btc, Side.Ask, after, pNow * 0.97, true))],
    max,
    { skipPreflight: true },
  );
  const okEv = parseTiltEvents(closeRest.logs).find((x) => x.kind === "OK");
  check("a losing close starts the cooling-off", closeRest.ok && Number(okEv?.fields.realized) < 0 && Number(okEv?.fields.cooldown_until) > 0, `realized ${okEv?.fields.realized} — ${link(closeRest)}`);
  const revenge = await chain.send(
    [setComputeUnitLimitIx(1_000_000), placeMarketOrderIx(max, tm, cfg.env, btc, marketOrder(btc, Side.Bid, lots, pNow * 1.01))],
    max,
    { skipPreflight: true },
  );
  const why = explainFailure(revenge.logs);
  check("the revenge trade is refused while cooling off (6013)", !revenge.ok && why.code === 6013, `${why.title} — ${link(revenge)}`);
  const m = decodeMandate((await chain.data(tm.mandate))!);
  check("the mandate records the pause on-chain", m.cooldownUntil > 0, `until ${m.cooldownUntil}`);
  await api("/price", { symbol: "BTC", pct: Number(((1 / btcFactor - 1) * 100).toFixed(4)) });
}

// Leave the market where we found it.
await api("/price", { symbol: "SOL", pct: Number(((1 / (1 - 0.012) - 1) * 100).toFixed(4)) });

console.log(failures ? `\n${failures} check(s) failed` : "\nAll demo steps passed");
process.exit(failures ? 1 : 0);
