import type { DemoConfig, LiqMap } from "@tilt/client";

export type Health = {
  seeded: boolean;
  slot: string;
  prices: Record<string, number>;
  lastKeeper: { at: number; ok: boolean } | null;
};

export type Candle = { t: number; o: number; h: number; l: number; c: number };

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

export const api = {
  config: () => call<DemoConfig>("/config"),
  health: () => call<Health>("/health"),
  prepare: (owner: string) => call<{ ownerUsdc: string; signature: string }>("/prepare", { owner }),
  liqmap: (symbol: string) => call<LiqMap>(`/liqmap?symbol=${encodeURIComponent(symbol)}`),
  candles: (symbol: string) => call<{ candles: Candle[]; source: string }>(`/candles?symbol=${encodeURIComponent(symbol)}`),
  price: (symbol: string, pct: number) => call<{ priceUsd: number }>("/price", { symbol, pct }),
};
