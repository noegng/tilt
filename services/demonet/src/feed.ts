// The demo network's prices follow the real market (Hyperliquid's public info API,
// no key), shifted by the demo buttons through a bounded factor. Also keeps the
// price history the app draws as candles.

export const FEED_SYMBOLS = ["SOL", "BTC", "ETH"] as const;
export const HL_INFO = "https://api.hyperliquid.xyz/info";
export const OFFSET_BAND = { min: 0.5, max: 1.5 };

export type Mids = Record<string, number>;
export type Candle = { t: number; o: number; h: number; l: number; c: number };

/** Our markets from an `allMids` answer; null unless every one is a positive number. */
export function parseMids(raw: unknown): Mids | null {
  if (!raw || typeof raw !== "object") return null;
  const out: Mids = {};
  for (const s of FEED_SYMBOLS) {
    const v = Number((raw as Record<string, unknown>)[s]);
    if (!Number.isFinite(v) || v <= 0) return null;
    out[s] = v;
  }
  return out;
}

/** A demo move of `pct` % on top of the real price, kept within the band. */
export function moveOffset(offset: number, pct: number): number {
  const next = offset * (1 + pct / 100);
  return Math.min(OFFSET_BAND.max, Math.max(OFFSET_BAND.min, Number(next.toPrecision(8))));
}

async function post(body: unknown, timeoutMs: number): Promise<unknown> {
  const r = await fetch(HL_INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`hyperliquid ${r.status}`);
  return r.json();
}

export async function fetchMids(timeoutMs = 5_000): Promise<Mids | null> {
  try {
    return parseMids(await post({ type: "allMids" }, timeoutMs));
  } catch {
    return null;
  }
}

/** Real 1 min candles for the last `minutes`. */
export async function fetchCandles(symbol: string, minutes: number, timeoutMs = 8_000): Promise<Candle[]> {
  const endTime = Date.now();
  const raw = (await post(
    { type: "candleSnapshot", req: { coin: symbol, interval: "1m", startTime: endTime - minutes * 60_000, endTime } },
    timeoutMs,
  )) as { t: number; o: string; h: string; l: string; c: string }[];
  return raw.map((k) => ({ t: Math.floor(k.t / 1000), o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c) }));
}

type Sample = [t: number, p: number];

/** Price samples per market (ms, usd), aggregated to 1 min candles on read. */
export class PriceHistory {
  private samples = new Map<string, Sample[]>();
  private readonly max: number;
  constructor(max = 8_640) {
    this.max = max;
  }

  record(symbol: string, atMs: number, price: number): void {
    const list = this.samples.get(symbol) ?? [];
    list.push([atMs, price]);
    if (list.length > this.max) list.splice(0, list.length - this.max);
    this.samples.set(symbol, list);
  }

  candles(symbol: string, resSecs = 60): Candle[] {
    const out: Candle[] = [];
    for (const [ms, p] of this.samples.get(symbol) ?? []) {
      const t = Math.floor(ms / 1000 / resSecs) * resSecs;
      const last = out.at(-1);
      if (last && last.t === t) {
        last.h = Math.max(last.h, p);
        last.l = Math.min(last.l, p);
        last.c = p;
      } else out.push({ t, o: p, h: p, l: p, c: p });
    }
    return out;
  }

  clear(): void {
    this.samples.clear();
  }

  toJSON(): Record<string, Sample[]> {
    return Object.fromEntries(this.samples);
  }

  static from(json: Record<string, Sample[]>, max?: number): PriceHistory {
    const h = new PriceHistory(max);
    for (const [s, list] of Object.entries(json ?? {})) h.samples.set(s, list.slice(-(max ?? 8_640)));
    return h;
  }
}

/** Real bars up to the first recorded bar, then ours. */
export function mergeCandles(external: Candle[], own: Candle[]): Candle[] {
  if (!own.length) return external;
  const start = own[0].t;
  return [...external.filter((c) => c.t < start), ...own];
}
