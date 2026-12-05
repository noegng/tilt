// HTTP API of the demo network (behind Caddy at /api).
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { address } from "@solana/kit";
import { type DemoConfig, TILT_PROGRAM_ID } from "@tilt/client";
import { EMBER, ENV, MARKETS, MINTS } from "./fixture.ts";
import type { Ops } from "./ops.ts";

export type ServerConfig = {
  publicRpcUrl: string;
  publicWsUrl: string;
  daySecs: number;
  minLoosenDelaySecs: number;
  flightBuilder?: DemoConfig["flightBuilder"];
};

/** Fixed-window rate limiter. */
export class RateLimit {
  private hits = new Map<string, number[]>();
  readonly max: number;
  readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  allow(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

/** Usage counting: a person's browser vs. our own scripts and headless test browsers. */
export function clientKind(userAgent: string | undefined): "browser" | "automated" {
  if (!userAgent || /HeadlessChrome|^node|undici|curl|bot|python/i.test(userAgent)) return "automated";
  return /Mozilla\//.test(userAgent) ? "browser" : "automated";
}

export function demoConfig(c: ServerConfig): DemoConfig {
  return {
    rpcUrl: c.publicRpcUrl,
    wsUrl: c.publicWsUrl,
    tiltProgramId: TILT_PROGRAM_ID,
    daySecs: c.daySecs,
    minLoosenDelaySecs: c.minLoosenDelaySecs,
    env: ENV,
    mints: MINTS,
    ember: EMBER,
    markets: MARKETS,
    flightBuilder: c.flightBuilder,
  };
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2_048) throw new HttpError(413, "body too large");
  }
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function prepareInQueue(ops: Pick<Ops, "log" | "serial" | "prepare">, owner: ReturnType<typeof address>, disconnected: () => boolean) {
  const receivedAt = Date.now();
  ops.log("prepare queued", { owner });
  let expired = false;
  let timer: ReturnType<typeof setTimeout>;
  const queueDeadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      ops.log("prepare queue timeout", { owner, waitMs: Date.now() - receivedAt });
      reject(new HttpError(503, "Demo wallet preparation queue is busy. Try again with the same demo wallet."));
    }, 15_000);
  });
  const preparation = ops.serial(async () => {
    clearTimeout(timer);
    if (expired || Date.now() - receivedAt >= 15_000 || disconnected()) throw new HttpError(503, "Preparation request expired in the queue");
    ops.log("prepare started", { owner, waitMs: Date.now() - receivedAt });
    return ops.prepare(owner);
  });
  return await Promise.race([preparation, queueDeadline]).finally(() => clearTimeout(timer));
}

const json = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

export function startServer(ops: Ops, cfg: ServerConfig, port: number, host = "127.0.0.1") {
  const prepareGlobal = new RateLimit(120, 3_600_000);
  const preparePerOwner = new RateLimit(3, 60_000);
  const priceGlobal = new RateLimit(20, 60_000);
  const config = demoConfig(cfg);

  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0].replace(/^\/api(?=\/)/, "");
    try {
      if (req.method === "OPTIONS") return json(res, 204, null);
      if (req.method === "GET" && path === "/config") return json(res, 200, config);
      if (req.method === "GET" && (path === "/health" || path === "/prices")) {
        const slot = await ops.chain.rpc.getSlot({ commitment: "confirmed" }).send();
        return json(res, ops.seeded ? 200 : 503, {
          seeded: ops.seeded,
          slot,
          prices: ops.state.prices,
          lastKeeper: ops.lastKeeper,
        });
      }
      if (req.method === "GET" && path === "/liqmap") {
        const symbol = new URL(req.url ?? "/", "http://x").searchParams.get("symbol") ?? "";
        if (!MARKETS.some((m) => m.symbol === symbol)) throw new HttpError(400, "unknown symbol");
        if (!ops.seeded) throw new HttpError(503, "demo network is starting");
        return json(res, 200, await ops.liqMap(symbol));
      }
      if (req.method === "GET" && path === "/candles") {
        const symbol = new URL(req.url ?? "/", "http://x").searchParams.get("symbol") ?? "";
        if (!MARKETS.some((m) => m.symbol === symbol)) throw new HttpError(400, "unknown symbol");
        return json(res, 200, await ops.candles(symbol));
      }
      if (req.method === "GET" && path === "/usage") {
        // Counts only (no addresses): people's browsers vs. our own scripted and headless runs.
        return json(res, 200, ops.usage.summary());
      }
      if (req.method === "POST" && path === "/prepare") {
        const b = await body(req);
        let owner;
        try {
          owner = address(String(b.owner ?? ""));
        } catch {
          throw new HttpError(400, "owner must be a base58 address");
        }
        if (!ops.seeded) throw new HttpError(503, "demo network is starting, retry in a minute");
        if (!preparePerOwner.allow(owner) || !prepareGlobal.allow("all")) throw new HttpError(429, "too many requests");
        const r = await prepareInQueue(ops, owner, () => res.destroyed);
        const client = clientKind(req.headers["user-agent"]);
        ops.usage.wallet(owner, client, Date.now());
        ops.log("usage", { event: "demo-wallet", client });
        return json(res, 200, r);
      }
      if (req.method === "POST" && path === "/price") {
        const b = await body(req);
        const symbol = String(b.symbol ?? "");
        const pct = Number(b.pct);
        if (!MARKETS.some((m) => m.symbol === symbol)) throw new HttpError(400, "unknown symbol");
        if (!ops.seeded) throw new HttpError(503, "demo network is starting");
        if (!priceGlobal.allow("all")) throw new HttpError(429, "too many price moves");
        try {
          const r = await ops.serial(() => ops.movePrice(symbol, pct));
          return json(res, 200, r);
        } catch (e) {
          if (e instanceof RangeError) throw new HttpError(400, e.message);
          throw e;
        }
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) ops.log("http error", { path, error: String(e) });
      return json(res, status, { error: e instanceof Error ? e.message : String(e) });
    }
  });
  server.listen(port, host);
  return server;
}
