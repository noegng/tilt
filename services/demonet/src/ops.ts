// What keeps the demo network alive: seeding after a validator reset, the oracle
// keeper, the tight maker ladder, price moves for the demo, and the onboarding faucet.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AccountRole, type AccountMeta, type Address, type Instruction, type KeyPairSigner, address, getAddressDecoder } from "@solana/kit";
import {
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  ATA_PROGRAM_ID,
  type TiltAccounts,
  Writer,
  associatedTokenAddress,
  priceToTicks,
  setComputeUnitLimitIx,
  tiltAccounts,
  type LiqMap,
  readLiqMap,
  STOPS_ACCOUNT_LEN,
  ORDERS_ACCOUNT_LEN,
  ORDERS_DISCRIMINATOR,
  MANDATE_DISCRIMINATOR,
  decodeOrders,
  crankOrderIx,
  STOPS_DISCRIMINATOR,
  TILT_PROGRAM_ID,
  crankStopIx,
  decodeStops,
  ticksToPrice,
} from "@tilt/client";
import { needsCrank, orderReached } from "./stopkeeper.ts";
import { BUILDER_FEE_BPS, CROWD, builderSigner, crowdOrderIx, crowdSetupIxs, crowdSigner, flightInitIx, registerBuilderIx } from "./crowd.ts";
import { flightBuilderState, flightGlobalState } from "@tilt/client";
import type { Chain, Sent } from "./chain.ts";
import { Usage } from "./usage.ts";
import { ladder, makerLevelsData, nextOracleTimestamp, oracleUpdateData, splineUpdateData } from "./encode.ts";
import { type Candle, PriceHistory, fetchCandles, fetchMids, mergeCandles, moveOffset } from "./feed.ts";
import { ENV, FIXTURE, INITIAL_PRICES, MARKETS, MINTS, type Keys, findInstruction, market, toInstruction } from "./fixture.ts";

export const USDC = 1_000_000n;
export const SOL = 1_000_000_000n;
/** Each demo wallet gets topped up to this much fake USDC. */
export const FAUCET_USDC = 10_000n * USDC;
/** Price moves allowed by /price: per call, and in total around the fixture price. */
export const MAX_MOVE_PCT = 10;
export const PRICE_BAND = { min: 0.5, max: 1.5 };

/** seededGenesis: set only when seeding ran to the end on that genesis (an interrupted one is resumed). */
type State = {
  genesisHash: string;
  prices: Record<string, number>;
  lastOracleTs: string;
  seededGenesis?: string;
  /** Last real market prices, and the demo buttons' factor on top of them. */
  real?: Record<string, number>;
  offsets?: Record<string, number>;
};

export type Log = (msg: string, extra?: Record<string, unknown>) => void;

export class Ops {
  private queue: Promise<unknown> = Promise.resolve();
  state: State = { genesisHash: "", prices: { ...INITIAL_PRICES }, lastOracleTs: "0" };
  seeded = false;
  lastKeeper: { at: number; ok: boolean; signature?: string; error?: string } | null = null;
  private ticks = 0;
  readonly history: PriceHistory;
  private quotedAt: Record<string, number> = {};
  private feedDown = false;
  private priceTicks = 0;
  private external = new Map<string, { at: number; candles: Promise<Candle[]> }>();

  readonly chain: Chain;
  readonly keys: Keys;
  readonly statePath: string | null;
  readonly log: Log;
  readonly usage: Usage;
  constructor(chain: Chain, keys: Keys, statePath: string | null, log?: Log) {
    this.chain = chain;
    this.keys = keys;
    this.statePath = statePath;
    this.usage = new Usage(statePath ? statePath.replace(/\.json$/, "") + "-usage.json" : null);
    this.history = new PriceHistory();
    const hp = this.historyPath();
    if (hp && existsSync(hp)) {
      try {
        this.history = PriceHistory.from(JSON.parse(readFileSync(hp, "utf8")));
      } catch {
        /* corrupt history: start fresh */
      }
    }
    this.log = log ?? ((m, e) => console.log(JSON.stringify({ t: new Date().toISOString(), m, ...e })));
  }

  /** Run operations one at a time (oracle timestamps must increase; signers are shared). */
  serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.queue.then(f, f);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private key(seed: string): KeyPairSigner {
    const k = this.keys.bySeed.get(seed);
    if (!k) throw new Error(`no key ${seed}`);
    return k;
  }

  private historyPath(): string | null {
    return this.statePath ? this.statePath.replace(/\.json$/, "") + "-prices.json" : null;
  }

  private save() {
    if (this.statePath) writeFileSync(this.statePath, JSON.stringify(this.state, null, 2));
  }

  /** Load saved prices; forget them if the validator was reset (new genesis). */
  async init(): Promise<void> {
    const genesisHash = await this.chain.rpc.getGenesisHash().send();
    if (this.statePath && existsSync(this.statePath)) {
      try {
        const saved = JSON.parse(readFileSync(this.statePath, "utf8")) as State;
        if (saved.genesisHash === genesisHash) this.state = saved;
      } catch {
        /* corrupt state: start fresh */
      }
    }
    if (this.state.genesisHash !== genesisHash) {
      // A fresh network starts at the real market price when the feed answers.
      const real = await fetchMids();
      this.state = { genesisHash, prices: real ? { ...real } : { ...INITIAL_PRICES }, lastOracleTs: "0" };
      if (real) this.state.real = real;
      this.history.clear();
      this.save();
    }
  }

  async isSeeded(): Promise<boolean> {
    if (!this.state.genesisHash || this.state.seededGenesis !== this.state.genesisHash) return false;
    const orderbookTrader = FIXTURE.actors.find((a) => a.name === "orderbookTrader")!;
    const checks = [ENV.globalConfig, ...MARKETS.map((m) => m.spline), address(orderbookTrader.traderAccount)];
    for (const a of checks) if (!(await this.chain.exists(a))) return false;
    return true;
  }

  /** Replay the Phoenix fixture (best effort, one instruction per transaction), then quote. */
  async seedIfNeeded(): Promise<void> {
    if (await this.isSeeded()) {
      this.seeded = true;
      this.log("already seeded");
      await this.seedCrowd();
      await this.setupFlight();
      return;
    }
    const t0 = Date.now();
    this.log("seeding: airdrops");
    for (const s of FIXTURE.signers) {
      if (s.initialLamports <= 0) continue;
      const k = this.key(s.seed);
      const want = BigInt(Math.min(s.initialLamports, 500_000 * 1e9));
      if ((await this.chain.balance(k.address)) < want / 2n) await this.chain.airdrop(k.address, want);
    }
    for (const t of FIXTURE.setupTransactions) {
      if (t.name === "orderbookPlaceLevels") continue; // replaced by our own ladder
      const payerSeed = t.signerSeeds.includes("payer") ? "payer" : t.signerSeeds[0];
      for (const fx of t.instructions) {
        const r = await this.chain.send([toInstruction(fx, this.keys)], this.key(payerSeed));
        if (!r.ok) this.log("seed step failed (continuing)", { step: `${t.name}/${fx.name}`, logs: r.logs.slice(-3) });
      }
      this.log("seed", { tx: t.name });
    }
    this.state.seededGenesis = this.state.genesisHash;
    if (!(await this.isSeeded())) {
      this.state.seededGenesis = undefined;
      throw new Error("seeding did not produce the expected accounts");
    }
    this.save();
    this.seeded = true;
    await this.refreshPrices();
    for (const m of MARKETS) await this.requote(m.symbol);
    this.log("seeded", { secs: Math.round((Date.now() - t0) / 1000) });
    await this.seedCrowd();
    await this.setupFlight();
  }

  /** Other Phoenix traders with open positions (idempotent: existing traders are skipped). */
  async seedCrowd(): Promise<void> {
    const payer = this.key("payer");
    let opened = 0;
    for (const c of CROWD) {
      const w = await crowdSigner(c);
      const setup = await crowdSetupIxs(this.keys, w, c.collateralUsd);
      if (await this.chain.exists(setup.trader)) continue;
      const r = await this.chain.send(setup.ixs, payer);
      if (!r.ok) {
        this.log("crowd setup failed (continuing)", { seed: c.seed, logs: r.logs.slice(-3) });
        continue;
      }
      const o = await this.chain.send(crowdOrderIx(w, setup.trader, c, this.state.prices[c.symbol]), payer);
      if (!o.ok) this.log("crowd order failed (continuing)", { seed: c.seed, logs: o.logs.slice(-3) });
      else opened++;
    }
    if (opened) {
      for (const m of MARKETS) await this.requote(m.symbol);
      this.log("crowd seeded", { opened });
    }
  }

  /** Flight on the demo network: global state, then Tilt's builder (Phoenix trader + 1 bp). Idempotent. */
  async setupFlight(): Promise<void> {
    const payer = this.key("payer");
    if (!(await this.chain.exists(await flightGlobalState()))) {
      const r = await this.chain.send([await flightInitIx(payer, 10n)], payer);
      this.log(r.ok ? "flight initialised" : "flight init failed", r.ok ? {} : { logs: r.logs.slice(-3) });
      if (!r.ok) return;
    }
    const b = await builderSigner();
    const setup = await crowdSetupIxs(this.keys, b, 10);
    if (!(await this.chain.exists(setup.trader))) {
      const r = await this.chain.send(setup.ixs, payer);
      if (!r.ok) return this.log("builder trader failed", { logs: r.logs.slice(-3) });
    }
    if (!(await this.chain.exists(await flightBuilderState(b.address)))) {
      const r = await this.chain.send(
        [transferSol(payer, b.address, SOL / 10n), await registerBuilderIx(b, setup.trader, BUILDER_FEE_BPS)],
        payer,
      );
      this.log(r.ok ? "flight builder registered" : "flight builder failed", r.ok ? { builder: b.address } : { logs: r.logs.slice(-4) });
    }
  }

  private liqCache = new Map<string, Promise<LiqMap>>();
  private liqAt = new Map<string, number>();

  /** The exact liquidation map of a market (cached 15 s: one Hawkeye read per trader). */
  liqMap(symbol: string): Promise<LiqMap> {
    const at = this.liqAt.get(symbol) ?? 0;
    const hit = this.liqCache.get(symbol);
    if (hit && Date.now() - at < 15_000) return hit;
    const p = readLiqMap(this.chain.rpc, ENV, market(symbol), this.key("payer").address);
    this.liqCache.set(symbol, p);
    this.liqAt.set(symbol, Date.now());
    p.catch(() => this.liqAt.set(symbol, 0));
    return p;
  }

  /** Oracle (mark + spot) for every market and every spline mid, at the current demo prices. */
  async refreshPrices(): Promise<Sent> {
    const ts = nextOracleTimestamp(BigInt(this.state.lastOracleTs), Date.now() / 1000);
    const oracle = toInstruction(findInstruction("oracleSetPrices", "updateOraclePrices"), this.keys, {
      data: oracleUpdateData(
        ts,
        MARKETS.map((m) => ({ symbol: m.symbol, priceUsd: this.state.prices[m.symbol] })),
      ),
    });
    const splines = MARKETS.map((m) =>
      toInstruction(findInstruction("splineUpdatePrices", `update${m.symbol}SplinePrice`), this.keys, {
        data: splineUpdateData(priceToTicks(m, this.state.prices[m.symbol])),
      }),
    );
    const r = await this.chain.send([oracle, ...splines], this.key("price-oracle"));
    if (r.ok) {
      this.state.lastOracleTs = ts.toString();
      this.save();
    } else {
      this.log("price refresh failed", { logs: r.logs.slice(-4) });
    }
    return r;
  }

  /** Cancel the maker's orders on one market and post a tight ladder around the price. */
  async requote(symbol: string): Promise<Sent> {
    const m = market(symbol);
    const cancel = toInstruction(findInstruction("orderbookCancelLevels", `cancel${symbol}MakerLevels`), this.keys);
    const { bids, asks } = ladder(m, this.state.prices[symbol]);
    const place = toInstruction(findInstruction("orderbookPlaceLevels", `place${symbol}MakerLevels`), this.keys, {
      data: makerLevelsData(bids, asks),
    });
    const r = await this.chain.send([setComputeUnitLimitIx(1_000_000), cancel, place], this.key("orderbook-trader"));
    if (!r.ok) this.log("requote failed", { symbol, logs: r.logs.slice(-4) });
    return r;
  }

  /** Demo control: move one market by `pct` % (bounded), then re-quote it. */
  async movePrice(symbol: string, pct: number): Promise<{ priceUsd: number; signatures: string[] }> {
    const m = market(symbol);
    if (!Number.isFinite(pct) || Math.abs(pct) > MAX_MOVE_PCT) throw new RangeError(`pct must be within ±${MAX_MOVE_PCT}`);
    const real = this.state.real?.[m.symbol];
    if (real) {
      // On top of the real market: the move persists as a factor the feed keeps applying.
      const offsets = (this.state.offsets ??= {});
      offsets[m.symbol] = moveOffset(offsets[m.symbol] ?? 1, pct);
      this.state.prices[m.symbol] = Number((real * offsets[m.symbol]).toPrecision(8));
    } else {
      const initial = INITIAL_PRICES[m.symbol];
      const next = this.state.prices[m.symbol] * (1 + pct / 100);
      const bounded = Math.min(initial * PRICE_BAND.max, Math.max(initial * PRICE_BAND.min, next));
      this.state.prices[m.symbol] = Number(bounded.toPrecision(8));
    }
    const a = await this.refreshPrices();
    if (a.ok) this.history.record(m.symbol, Date.now(), this.state.prices[m.symbol]);
    const b = await this.requote(m.symbol);
    if (b.ok) this.quotedAt[m.symbol] = this.state.prices[m.symbol];
    if (!a.ok || !b.ok) throw new Error("price move failed on-chain");
    this.log("price moved", { symbol, pct, price: this.state.prices[m.symbol] });
    return { priceUsd: this.state.prices[m.symbol], signatures: [a.signature, b.signature] };
  }

  /**
   * Every ~10 s: follow the real market (times the demo factor), refresh the oracle,
   * record the price, and re-quote a market once it drifted 0.2 % from its last quote.
   * The fetch runs outside the queue; if the feed is down, prices stay where they are.
   */
  async priceTick(): Promise<void> {
    if (!this.seeded) return;
    const real = await fetchMids();
    if (!real) {
      if (!this.feedDown) this.log("price feed unavailable: prices frozen");
      this.feedDown = true;
      await this.crankStops().catch((e) => this.log("stop keeper error", { error: String(e) }));
      await this.crankOrders().catch((e) => this.log("order keeper error", { error: String(e) }));
      return;
    }
    if (this.feedDown) this.log("price feed back");
    this.feedDown = false;
    await this.serial(async () => {
      this.state.real = real;
      for (const m of MARKETS) {
        const f = this.state.offsets?.[m.symbol] ?? 1;
        this.state.prices[m.symbol] = Number((real[m.symbol] * f).toPrecision(8));
      }
      const r = await this.refreshPrices();
      if (!r.ok) return;
      const now = Date.now();
      for (const m of MARKETS) this.history.record(m.symbol, now, this.state.prices[m.symbol]);
      for (const m of MARKETS) {
        const q = this.quotedAt[m.symbol];
        if (!q || Math.abs(this.state.prices[m.symbol] / q - 1) > 0.002) {
          if ((await this.requote(m.symbol)).ok) this.quotedAt[m.symbol] = this.state.prices[m.symbol];
        }
      }
    });
    await this.crankStops().catch((e) => this.log("stop keeper error", { error: String(e) }));
    await this.crankOrders().catch((e) => this.log("order keeper error", { error: String(e) }));
    const hp = this.historyPath();
    if (hp && this.priceTicks++ % 6 === 0) writeFileSync(hp, JSON.stringify(this.history.toJSON()));
  }

  /**
   * Stop keeper: read every Tilt stops account and crank the ones the price reached or
   * whose trailing stop would move. Cranking is permissionless; the program decides.
   */
  async crankStops(): Promise<void> {
    const accounts = (await this.chain.rpc
      .getProgramAccounts(TILT_PROGRAM_ID, {
        encoding: "base64",
        commitment: "confirmed",
        filters: [
          { dataSize: BigInt(STOPS_ACCOUNT_LEN) },
          { memcmp: { offset: 0n, bytes: Buffer.from(STOPS_DISCRIMINATOR).toString("base64") as never, encoding: "base64" } },
        ],
      })
      .send()) as unknown as { pubkey: Address; account: { data: [string, string] } }[];
    for (const a of accounts) {
      let s;
      try {
        s = decodeStops(Uint8Array.from(Buffer.from(a.account.data[0], "base64")));
      } catch {
        continue;
      }
      const owner = address(getAddressDecoder().decode(s.owner));
      for (const e of s.entries) {
        const m = MARKETS.find((x) => x.assetId === e.assetId);
        if (!m) continue;
        const priceUsd = this.state.prices[m.symbol];
        const stop = {
          long: e.long,
          triggerUsd: ticksToPrice(m, e.triggerTicks),
          trailBps: e.trailBps,
          peakUsd: ticksToPrice(m, e.peakTicks),
          tpUsd: e.tpTicks ? ticksToPrice(m, e.tpTicks) : null,
          activateUsd: e.activateTicks ? ticksToPrice(m, e.activateTicks) : null,
        };
        if (!needsCrank(stop, priceUsd)) continue;
        const t = await tiltAccounts(owner, MINTS.phoenix);
        const r = await this.serial(() =>
          this.chain.send([setComputeUnitLimitIx(1_400_000), crankStopIx(this.key("payer"), t, ENV, m)], this.key("payer")),
        );
        const ev = r.logs.find((l) => l.includes("TILT|v1|STOP|"));
        this.log("stop crank", { owner: owner.slice(0, 6), symbol: m.symbol, ok: r.ok, event: ev?.split("|")[3] ?? null });
      }
    }
  }

  /** Orders whose crank keeps failing in simulation, skipped for a while (key → retry after, ms). */
  private orderBackoff = new Map<string, number>();

  /**
   * Limit-order keeper: crank the orders the price reached. The program checks the
   * mandate at that moment and fills, or cancels the order and records the refusal.
   */
  async crankOrders(): Promise<void> {
    const accounts = (await this.chain.rpc
      .getProgramAccounts(TILT_PROGRAM_ID, {
        encoding: "base64",
        commitment: "confirmed",
        filters: [
          { dataSize: BigInt(ORDERS_ACCOUNT_LEN) },
          { memcmp: { offset: 0n, bytes: Buffer.from(ORDERS_DISCRIMINATOR).toString("base64") as never, encoding: "base64" } },
        ],
      })
      .send()) as unknown as { pubkey: Address; account: { data: [string, string] } }[];
    for (const a of accounts) {
      let book;
      try {
        book = decodeOrders(Uint8Array.from(Buffer.from(a.account.data[0], "base64")));
      } catch {
        continue;
      }
      const owner = address(getAddressDecoder().decode(book.owner));
      for (const e of book.entries) {
        const m = MARKETS.find((x) => x.assetId === e.assetId);
        if (!m) continue;
        const key = `${owner}:${e.index}:${e.createdAt}`;
        if ((this.orderBackoff.get(key) ?? 0) > Date.now()) continue;
        if (!orderReached({ long: e.bid, limitUsd: ticksToPrice(m, e.limitTicks) }, this.state.prices[m.symbol])) continue;
        const t = await tiltAccounts(owner, MINTS.phoenix);
        const r = await this.serial(() =>
          this.chain.send([setComputeUnitLimitIx(1_400_000), crankOrderIx(this.key("payer"), t, ENV, m, e.index)], this.key("payer")),
        );
        const ev = r.logs.find((l) => l.includes("TILT|v1|ORDER|"));
        if (!r.ok) this.orderBackoff.set(key, Date.now() + 120_000);
        this.log("order crank", { owner: owner.slice(0, 6), symbol: m.symbol, ok: r.ok, event: ev?.split("|")[3] ?? null });
      }
    }
  }

  /** 1 min candles: the real market's before we started recording, then the demo's own prices. */
  async candles(symbol: string): Promise<{ candles: Candle[]; source: string }> {
    let ext = this.external.get(symbol);
    if (!ext || Date.now() - ext.at > 60_000) {
      ext = { at: Date.now(), candles: fetchCandles(symbol, 360).catch(() => []) };
      this.external.set(symbol, ext);
    }
    return { candles: mergeCandles(await ext.candles, this.history.candles(symbol)), source: "hyperliquid mids + demo moves" };
  }

  /** Demo wallets whose owner has since signed a mandate (the mandate account exists). */
  async countMandates(): Promise<void> {
    const owners = this.usage.waitingForMandate();
    if (!owners.length) return;
    const mandates = await Promise.all(owners.map(async (o) => (await tiltAccounts(address(o), MINTS.phoenix)).mandate));
    const { value } = await this.chain.rpc.getMultipleAccounts(mandates, { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: MANDATE_DISCRIMINATOR.length } }).send();
    value.forEach((acc, i) => {
      if (acc?.owner === TILT_PROGRAM_ID && Buffer.from(acc.data[0], "base64").equals(MANDATE_DISCRIMINATOR)) {
        this.usage.mandate(owners[i], Date.now());
      }
    });
  }

  /** Every ~30 s: re-seed after a validator reset, refresh oracles; re-quote every 10th tick. */
  async keeperTick(): Promise<void> {
    try {
      const genesisHash = await this.chain.rpc.getGenesisHash().send();
      if (genesisHash !== this.state.genesisHash || !this.seeded) {
        this.log("validator reset detected: reseeding");
        this.seeded = false;
        await this.init();
        await this.seedIfNeeded();
      }
      const r = await this.refreshPrices();
      await this.countMandates().catch((e) => this.log("usage error", { error: String(e) }));
      if (this.ticks++ % 10 === 0) for (const m of MARKETS) await this.requote(m.symbol);
      this.lastKeeper = { at: Date.now(), ok: r.ok, signature: r.signature };
    } catch (e) {
      this.lastKeeper = { at: Date.now(), ok: false, error: String(e) };
      this.log("keeper error", { error: String(e) });
    }
  }

  /**
   * Faucet + Phoenix onboarding for a demo wallet: SOL for fees, fake USDC, token
   * accounts, and the guard's Phoenix trader account (registered and enabled).
   * The wallet then signs one transaction: init mandate + wrap + Tilt deposit.
   */
  async prepare(owner: Address): Promise<{ accounts: TiltAccounts; ownerUsdc: Address; signature: string }> {
    const payer = this.key("payer");
    const t = await tiltAccounts(owner, MINTS.phoenix);
    const ownerUsdc = await associatedTokenAddress(owner, MINTS.usdc);
    const ixs: Instruction[] = [setComputeUnitLimitIx(600_000)];
    if ((await this.chain.balance(owner)) < SOL) ixs.push(transferSol(payer, owner, 2n * SOL));
    ixs.push(createAtaIdempotent(payer, ownerUsdc, owner, MINTS.usdc));
    if ((await tokenAmount(this.chain, ownerUsdc)) < FAUCET_USDC / 10n) {
      ixs.push(mintTo(MINTS.usdc, ownerUsdc, payer, FAUCET_USDC - (await tokenAmount(this.chain, ownerUsdc))));
    }
    ixs.push(createAtaIdempotent(payer, t.ownerToken, owner, MINTS.phoenix));
    if (!(await this.chain.exists(t.traderAccount))) {
      const taker0 = FIXTURE.actors.find((a) => a.name === "taker0")!;
      ixs.push(
        toInstruction(findInstruction("seedTaker0Collateral", "registerTaker0Trader"), this.keys, {
          replace: { [taker0.pubkey]: t.guard, [taker0.traderAccount]: t.traderAccount },
        }),
        toInstruction(findInstruction("seedTaker0Collateral", "enableTaker0TraderCapabilities"), this.keys, {
          replace: { [taker0.traderAccount]: t.traderAccount },
        }),
      );
    }
    ixs.push(createAtaIdempotent(payer, t.guardToken, t.guard, MINTS.phoenix));
    const r = await this.chain.send(ixs, payer);
    if (!r.ok) throw new Error(`prepare failed: ${r.logs.slice(-4).join(" | ")}`);
    this.log("prepared wallet", { owner, signature: r.signature });
    return { accounts: t, ownerUsdc, signature: r.signature };
  }
}

export async function tokenAmount(chain: Chain, account: Address): Promise<bigint> {
  const d = await chain.data(account);
  if (!d || d.length < 72) return 0n;
  return Buffer.from(d).readBigUInt64LE(64);
}

const signerMeta = (s: KeyPairSigner, writable: boolean): AccountMeta =>
  ({ address: s.address, role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER, signer: s }) as AccountMeta;

export function transferSol(from: KeyPairSigner, to: Address, amount: bigint): Instruction {
  return {
    programAddress: SYSTEM_PROGRAM_ID,
    accounts: [signerMeta(from, true), { address: to, role: AccountRole.WRITABLE }],
    data: new Writer().u32(2).u64(amount).done(),
  };
}

export function createAtaIdempotent(payer: KeyPairSigner, ata: Address, owner: Address, mint: Address): Instruction {
  return {
    programAddress: ATA_PROGRAM_ID,
    accounts: [
      signerMeta(payer, true),
      { address: ata, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: Uint8Array.from([1]),
  };
}

export function mintTo(mint: Address, dest: Address, authority: KeyPairSigner, amount: bigint): Instruction {
  return {
    programAddress: SPL_TOKEN_PROGRAM_ID,
    accounts: [
      { address: mint, role: AccountRole.WRITABLE },
      { address: dest, role: AccountRole.WRITABLE },
      signerMeta(authority, false),
    ],
    data: new Writer().u8(7).u64(amount).done(),
  };
}
