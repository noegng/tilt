// Byte layouts shared with the Rust program (frozen contract: fixtures/tilt-contract.json).

export const MAX_MARKETS = 4;

export type Limits = {
  /** 500 = 5x */
  maxLeverageX100: number;
  /** 300 = 3 % */
  maxDailyLossBps: number;
  loosenDelaySecs: number;
  /** Phoenix asset ids (BTC 0, ETH 1, SOL 2 on the demo network) */
  markets: number[];
  /** Cooling-off: after `losses` losing closes within `windowSecs`, no new risk for `secs`. Absent = off. */
  cooldown?: Cooldown;
};

export type Cooldown = { losses: number; windowSecs: number; secs: number };
export const MAX_COOLDOWN_LOSSES = 3;

export type Mandate = {
  version: number;
  guardBump: number;
  mandateBump: number;
  owner: Uint8Array;
  active: Limits;
  pending: Limits;
  /** unix seconds, 0 = nothing pending */
  pendingEffectiveAt: number;
  tracked: number[];
  /** floor(unix / daySecs), -1 before the first order */
  dayIndex: number;
  /** quote lots (= USDC atoms, 6 decimals) */
  dayStartEquity: bigint;
  dayNetFlows: bigint;
  createdAt: number;
  /** unix seconds of the recent losing closes (0 = empty slot) */
  lossTimes: number[];
  /** unix seconds; new risk refused before this */
  cooldownUntil: number;
};

export const MANDATE_DISCRIMINATOR = new Uint8Array([113, 216, 98, 159, 185, 63, 55, 18]);
export const MANDATE_SERIALIZED_LEN = 200;
export const LIMITS_LEN = 34;

export class Writer {
  private buf: number[] = [];
  u8(v: number) {
    this.buf.push(v & 0xff);
    return this;
  }
  bool(v: boolean) {
    return this.u8(v ? 1 : 0);
  }
  u16(v: number) {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number) {
    for (let i = 0; i < 4; i++) this.u8(Math.floor(v / 2 ** (8 * i)));
    return this;
  }
  u64(v: bigint | number) {
    let x = BigInt(v);
    for (let i = 0; i < 8; i++) {
      this.u8(Number(x & 0xffn));
      x >>= 8n;
    }
    return this;
  }
  u128(v: bigint | number) {
    const x = BigInt(v);
    return this.u64(x & 0xffff_ffff_ffff_ffffn).u64(x >> 64n);
  }
  optU64(v: bigint | number | null | undefined) {
    if (v === null || v === undefined) return this.u8(0);
    return this.u8(1).u64(v);
  }
  bytes(b: Uint8Array) {
    for (const x of b) this.u8(x);
    return this;
  }
  limits(l: Limits) {
    if (l.markets.length < 1 || l.markets.length > MAX_MARKETS) throw new Error("1 to 4 markets");
    this.u16(l.maxLeverageX100).u16(l.maxDailyLossBps).u32(l.loosenDelaySecs).u8(l.markets.length);
    for (let i = 0; i < MAX_MARKETS; i++) this.u32(l.markets[i] ?? 0);
    const c = l.cooldown ?? { losses: 0, windowSecs: 0, secs: 0 };
    this.u8(c.losses).u32(c.windowSecs).u32(c.secs);
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

class Reader {
  private o = 0;
  private v: DataView;
  private b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u8() {
    return this.v.getUint8(this.o++);
  }
  u16() {
    const x = this.v.getUint16(this.o, true);
    this.o += 2;
    return x;
  }
  u32() {
    const x = this.v.getUint32(this.o, true);
    this.o += 4;
    return x;
  }
  i64() {
    const x = this.v.getBigInt64(this.o, true);
    this.o += 8;
    return x;
  }
  bytes(n: number) {
    const x = this.b.slice(this.o, this.o + n);
    this.o += n;
    return x;
  }
  limits(): Limits {
    const maxLeverageX100 = this.u16();
    const maxDailyLossBps = this.u16();
    const loosenDelaySecs = this.u32();
    const count = this.u8();
    const all = [this.u32(), this.u32(), this.u32(), this.u32()];
    const cooldown = { losses: this.u8(), windowSecs: this.u32(), secs: this.u32() };
    return { maxLeverageX100, maxDailyLossBps, loosenDelaySecs, markets: all.slice(0, count), cooldown };
  }
}

// ---------- stops ----------

export const STOPS_DISCRIMINATOR = new Uint8Array([201, 14, 164, 92, 90, 29, 211, 76]);
export const STOPS_SERIALIZED_LEN = 246;
export const STOPS_ACCOUNT_LEN = 256;
/** Why the app placed the stop there (display only; the program never trusts it). */
export const StopReason = { Manual: 0, Volatility: 1, LiquidationCluster: 2, Mandate: 3 } as const;
export type StopReason = (typeof StopReason)[keyof typeof StopReason];
export type StopEntry = {
  assetId: number;
  /** protects a long (triggers when the price falls to the stop) */
  long: boolean;
  triggerTicks: bigint;
  trailBps: number;
  peakTicks: bigint;
  reason: number;
  /** take-profit price (0n = none), closes `tpBps` of the position once */
  tpTicks: bigint;
  tpBps: number;
  /** trailing waits for this price (0n = trails from the start), then moves to `breakevenTicks` */
  activateTicks: bigint;
  breakevenTicks: bigint;
};
export type Stops = { bump: number; owner: Uint8Array; entries: StopEntry[] };

/** Active stops only. */
export function decodeStops(data: Uint8Array): Stops {
  if (data.length < STOPS_SERIALIZED_LEN) throw new Error("stops account too small");
  for (let i = 0; i < 8; i++) if (data[i] !== STOPS_DISCRIMINATOR[i]) throw new Error("not a Tilt stops account");
  const r = new Reader(data);
  r.bytes(8);
  r.u8(); // version
  const bump = r.u8();
  const owner = r.bytes(32);
  const entries: StopEntry[] = [];
  for (let i = 0; i < MAX_MARKETS; i++) {
    const assetId = r.u32();
    const active = r.u8();
    const long = r.u8() === 1;
    const triggerTicks = BigInt.asUintN(64, r.i64());
    const trailBps = r.u16();
    const peakTicks = BigInt.asUintN(64, r.i64());
    const reason = r.u8();
    const tpTicks = BigInt.asUintN(64, r.i64());
    const tpBps = r.u16();
    const activateTicks = BigInt.asUintN(64, r.i64());
    const breakevenTicks = BigInt.asUintN(64, r.i64());
    if (active === 1)
      entries.push({ assetId, long, triggerTicks, trailBps, peakTicks, reason, tpTicks, tpBps, activateTicks, breakevenTicks });
  }
  return { bump, owner, entries };
}

export type SetStopArgs = {
  triggerTicks: bigint;
  trailBps: number;
  reason: number;
  tpTicks?: bigint;
  tpBps?: number;
  activateTicks?: bigint;
  breakevenTicks?: bigint;
};

export function encodeSetStop(a: SetStopArgs, gtiCount: number, atbCount: number): Uint8Array {
  return new Writer()
    .u64(a.triggerTicks)
    .u16(a.trailBps)
    .u8(a.reason)
    .u64(a.tpTicks ?? 0n)
    .u16(a.tpBps ?? 0)
    .u64(a.activateTicks ?? 0n)
    .u64(a.breakevenTicks ?? 0n)
    .u8(gtiCount)
    .u8(atbCount)
    .done();
}

// ---------- limit orders ----------

export const ORDERS_DISCRIMINATOR = new Uint8Array([3, 215, 50, 3, 146, 247, 45, 36]);
export const ORDERS_SERIALIZED_LEN = 250;
export const ORDERS_ACCOUNT_LEN = 256;
export const MAX_ORDERS = 4;

export type LimitOrderArgs = {
  /** buy (long) or sell (short) */
  bid: boolean;
  lots: bigint;
  limitTicks: bigint;
  /** stop placed at the fill (0n = none) */
  stopTicks: bigint;
  trailBps: number;
  tpTicks: bigint;
  tpBps: number;
  /** trail only after one stop distance (1R), from breakeven */
  trailAfterR: boolean;
  reason: number;
};
export type OrderEntry = LimitOrderArgs & { index: number; assetId: number; createdAt: number };
export type Orders = { bump: number; owner: Uint8Array; entries: OrderEntry[] };

/** Active orders only, with their slot (needed to cancel or crank one). */
export function decodeOrders(data: Uint8Array): Orders {
  if (data.length < ORDERS_SERIALIZED_LEN) throw new Error("orders account too small");
  for (let i = 0; i < 8; i++) if (data[i] !== ORDERS_DISCRIMINATOR[i]) throw new Error("not a Tilt orders account");
  const r = new Reader(data);
  r.bytes(8);
  r.u8(); // version
  const bump = r.u8();
  const owner = r.bytes(32);
  const entries: OrderEntry[] = [];
  for (let index = 0; index < MAX_ORDERS; index++) {
    const active = r.u8();
    const assetId = r.u32();
    const bid = r.u8() === 1;
    const lots = BigInt.asUintN(64, r.i64());
    const limitTicks = BigInt.asUintN(64, r.i64());
    const stopTicks = BigInt.asUintN(64, r.i64());
    const trailBps = r.u16();
    const tpTicks = BigInt.asUintN(64, r.i64());
    const tpBps = r.u16();
    const trailAfterR = r.u8() === 1;
    const reason = r.u8();
    const createdAt = Number(r.i64());
    if (active === 1)
      entries.push({ index, assetId, bid, lots, limitTicks, stopTicks, trailBps, tpTicks, tpBps, trailAfterR, reason, createdAt });
  }
  return { bump, owner, entries };
}

/** Place (cancel = false) or cancel the order in slot `index`. */
export function encodeSetOrder(a: LimitOrderArgs | null, cancelIndex?: number): Uint8Array {
  const w = new Writer();
  if (!a) return w.u8(1).u8(cancelIndex ?? 0).u8(0).u64(0n).u64(0n).u64(0n).u16(0).u64(0n).u16(0).u8(0).u8(0).done();
  return w
    .u8(0)
    .u8(0)
    .u8(a.bid ? 1 : 0)
    .u64(a.lots)
    .u64(a.limitTicks)
    .u64(a.stopTicks)
    .u16(a.trailBps)
    .u64(a.tpTicks)
    .u16(a.tpBps)
    .u8(a.trailAfterR ? 1 : 0)
    .u8(a.reason)
    .done();
}

export function decodeMandate(data: Uint8Array): Mandate {
  if (data.length < MANDATE_SERIALIZED_LEN) throw new Error("mandate account too small");
  for (let i = 0; i < 8; i++) {
    if (data[i] !== MANDATE_DISCRIMINATOR[i]) throw new Error("not a Tilt mandate");
  }
  const r = new Reader(data);
  r.bytes(8);
  const version = r.u8();
  const guardBump = r.u8();
  const mandateBump = r.u8();
  const owner = r.bytes(32);
  const active = r.limits();
  const pending = r.limits();
  const pendingEffectiveAt = Number(r.i64());
  const trackedCount = r.u8();
  const trackedAll = [r.u32(), r.u32(), r.u32(), r.u32()];
  const dayIndex = Number(r.i64());
  const dayStartEquity = r.i64();
  const dayNetFlows = r.i64();
  const createdAt = Number(r.i64());
  const lossTimes = [Number(r.i64()), Number(r.i64()), Number(r.i64())];
  const cooldownUntil = Number(r.i64());
  return {
    version,
    guardBump,
    mandateBump,
    owner,
    active,
    pending,
    pendingEffectiveAt,
    tracked: trackedAll.slice(0, trackedCount),
    dayIndex,
    dayStartEquity,
    dayNetFlows,
    createdAt,
    lossTimes,
    cooldownUntil,
  };
}

export const Side = { Bid: 0, Ask: 1 } as const;
export type Side = (typeof Side)[keyof typeof Side];
export const OrderFlags = { None: 0, ReduceOnly: 128 } as const;
export type OrderFlags = (typeof OrderFlags)[keyof typeof OrderFlags];
export const SelfTradeBehavior = { Abort: 0, CancelProvide: 1, DecrementTake: 2 } as const;

export type MarketOrder = {
  side: Side;
  priceInTicks?: bigint | null;
  numBaseLots: bigint;
  numQuoteLots?: bigint | null;
  minBaseLotsToFill?: bigint;
  minQuoteLotsToFill?: bigint;
  selfTradeBehavior?: number;
  matchLimit?: bigint | null;
  clientOrderId?: bigint;
  lastValidSlot?: bigint | null;
  orderFlags?: OrderFlags;
  cancelExisting?: boolean;
};

export function encodeMarketOrder(o: MarketOrder, gtiCount: number, atbCount: number): Uint8Array {
  return new Writer()
    .u8(o.side)
    .optU64(o.priceInTicks)
    .u64(o.numBaseLots)
    .optU64(o.numQuoteLots)
    .u64(o.minBaseLotsToFill ?? 0n)
    .u64(o.minQuoteLotsToFill ?? 0n)
    .u8(o.selfTradeBehavior ?? SelfTradeBehavior.CancelProvide)
    .optU64(o.matchLimit)
    .u128(o.clientOrderId ?? 0n)
    .optU64(o.lastValidSlot)
    .u8(o.orderFlags ?? OrderFlags.None)
    .bool(o.cancelExisting ?? false)
    .u8(gtiCount)
    .u8(atbCount)
    .done();
}
