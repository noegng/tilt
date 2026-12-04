// The exact liquidation map of a Phoenix market: every trader account is on-chain,
// and Hawkeye gives each one's position and official liquidation price.
// No model, no estimate: the levels Phoenix itself would use.
import { ACCOUNT_DISCRIMINANTS, decodeGlobalTraderIndex } from "@ellipsis-labs/rise";
import type { Address } from "@solana/kit";
import { PHOENIX_PROGRAM_ID, type PhoenixEnv } from "./ixs.ts";
import { type DemoMarket, lotsToBase, ticksToPrice } from "./market.ts";
import { type TiltRpc, viewAsset, viewLiquidation } from "./views.ts";

export type LiqPosition = {
  trader: string;
  long: boolean;
  sizeBase: number;
  valueUsd: number;
  liqUsd: number;
};

export type LiqMap = {
  symbol: string;
  markUsd: number;
  /** active traders read from the index */
  traders: number;
  /** Accounts for which at least one requested view failed. Older demo servers omit this field. */
  unread?: number;
  positions: LiqPosition[];
  /** unix ms */
  at: number;
};

export type LiqBucket = { fromUsd: number; toUsd: number; longUsd: number; shortUsd: number; traders: number };

/**
 * Notional liquidated per price step around the mark. Longs are liquidated below the
 * mark, shorts above; a level already crossed (long above the mark…) is left out.
 */
export function liqBuckets(
  positions: readonly Omit<LiqPosition, "trader">[] | readonly LiqPosition[],
  markUsd: number,
  opts: { stepPct: number; rangePct: number },
): LiqBucket[] {
  if (!(markUsd > 0)) return [];
  const step = (markUsd * opts.stepPct) / 100;
  const n = Math.round((2 * opts.rangePct) / opts.stepPct);
  const lo = markUsd * (1 - opts.rangePct / 100);
  const out: LiqBucket[] = Array.from({ length: n }, (_, i) => ({
    fromUsd: lo + i * step,
    toUsd: lo + (i + 1) * step,
    longUsd: 0,
    shortUsd: 0,
    traders: 0,
  }));
  for (const p of positions) {
    if (p.long ? p.liqUsd >= markUsd : p.liqUsd <= markUsd) continue;
    const i = Math.floor((p.liqUsd - lo) / step + 1e-9);
    if (i < 0 || i >= n) continue;
    if (p.long) out[i].longUsd += p.valueUsd;
    else out[i].shortUsd += p.valueUsd;
    out[i].traders += 1;
  }
  return out;
}

async function pool<T, R>(items: readonly T[], width: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i]);
      }
    }),
  );
  return out;
}

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

/**
 * Every Phoenix trader: the Global Trader Index (header + arenas) plus every account
 * with the Trader discriminant. On the demo network the index only holds the fixture
 * traders; the others keep their state in their own trader account.
 */
export async function activeTraders(rpc: TiltRpc, env: PhoenixEnv): Promise<Address[]> {
  const { value } = await rpc.getMultipleAccounts(env.globalTraderIndex, { encoding: "base64" }).send();
  const buffers = value.map((a) => (a ? Uint8Array.from(atob(a.data[0]), (c) => c.charCodeAt(0)) : new Uint8Array()));
  const fromIndex = decodeGlobalTraderIndex(buffers).entries.map((e) => e.trader as Address);
  const accounts = await rpc
    .getProgramAccounts(PHOENIX_PROGRAM_ID, {
      encoding: "base64",
      dataSlice: { offset: 0, length: 0 },
      filters: [{ memcmp: { offset: 0n, bytes: b64(ACCOUNT_DISCRIMINANTS.TRADER as Uint8Array) as never, encoding: "base64" } }],
    })
    .send();
  const all = new Set<Address>(fromIndex);
  for (const a of accounts as unknown as { pubkey: Address }[]) all.add(a.pubkey);
  return [...all];
}

/** Read the exact map for one market: Hawkeye's position and liquidation price for each trader. */
export async function readLiqMap(rpc: TiltRpc, env: PhoenixEnv, market: DemoMarket, feePayer: Address, width = 8): Promise<LiqMap> {
  const traders = await activeTraders(rpc, env);
  let markUsd = 0;
  let unread = 0;
  const rows = await pool(traders, width, async (trader) => {
    const a = await viewAsset(rpc, env, trader, market.assetId, feePayer).catch(() => null);
    if (!a) {
      unread++;
      return null;
    }
    if (a.markPriceTicks > 0n) markUsd = ticksToPrice(market, a.markPriceTicks);
    if (a.baseLots === 0n) return null;
    const l = await viewLiquidation(rpc, env, trader, market.assetId, feePayer).catch(() => null);
    if (!l) {
      unread++;
      return null;
    }
    if (l.liquidationPriceTicks <= 0n) return null;
    return {
      trader,
      long: a.baseLots > 0n,
      sizeBase: Math.abs(lotsToBase(market, a.baseLots)),
      valueUsd: Math.abs(Number(a.positionValueQuoteLots)) / 1e6,
      liqUsd: ticksToPrice(market, l.liquidationPriceTicks),
    } satisfies LiqPosition;
  });
  return { symbol: market.symbol, markUsd, traders: traders.length, unread, positions: rows.filter((x) => x !== null), at: Date.now() };
}
