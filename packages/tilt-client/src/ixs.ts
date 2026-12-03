// Tilt instruction builders (@solana/kit). Account order = Rust processor.rs.
import {
  AccountRole,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/kit";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  type LimitOrderArgs,
  type Limits,
  type MarketOrder,
  type SetStopArgs,
  Writer,
  encodeMarketOrder,
  encodeSetOrder,
  encodeSetStop,
} from "./codec.ts";

/** Program id of Tilt (same on the demo network and in tests). */
export const TILT_PROGRAM_ID: Address = address("TiX6EPBiwmSssTqAB3LmdfSuhsEyo25qjcXFSFAVyEy");
export const PHOENIX_PROGRAM_ID: Address = address("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
export const HAWKEYE_PROGRAM_ID: Address = address("RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj");
export const EMBER_PROGRAM_ID: Address = address("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
export const SPL_TOKEN_PROGRAM_ID: Address = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID: Address = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM_ID: Address = address("11111111111111111111111111111111");
export const PHOENIX_GLOBAL_CONFIG: Address = address("2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ");

/** Phoenix accounts that change per network (served by the demo network's /config). */
export type PhoenixEnv = {
  globalConfig: Address;
  logAuthority: Address;
  perpAssetMap: Address;
  globalVault: Address;
  withdrawQueue: Address;
  globalTraderIndex: Address[];
  activeTraderBuffer: Address[];
};

export type MarketAccounts = { orderbook: Address; spline: Address };

const enc = new TextEncoder();

export function discriminant(name: string): Uint8Array {
  return sha256(enc.encode(`global:${name}`)).slice(0, 8);
}

export async function guardAddress(owner: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: TILT_PROGRAM_ID,
    seeds: [enc.encode("tilt"), getAddressEncoder().encode(owner)],
  });
  return a;
}

export async function mandateAddress(owner: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: TILT_PROGRAM_ID,
    seeds: [enc.encode("mandate"), getAddressEncoder().encode(owner)],
  });
  return a;
}

export async function stopsAddress(owner: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: TILT_PROGRAM_ID,
    seeds: [enc.encode("stops"), getAddressEncoder().encode(owner)],
  });
  return a;
}

export async function ordersAddress(owner: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: TILT_PROGRAM_ID,
    seeds: [enc.encode("orders"), getAddressEncoder().encode(owner)],
  });
  return a;
}

/** The guard's Phoenix trader account: PDA(["trader", guard, [0, 0]], Phoenix). */
export async function traderAccountAddress(guard: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: PHOENIX_PROGRAM_ID,
    seeds: [enc.encode("trader"), getAddressEncoder().encode(guard), new Uint8Array([0, 0])],
  });
  return a;
}

export async function associatedTokenAddress(owner: Address, mint: Address): Promise<Address> {
  const e = getAddressEncoder();
  const [a] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM_ID,
    seeds: [e.encode(owner), e.encode(SPL_TOKEN_PROGRAM_ID), e.encode(mint)],
  });
  return a;
}

/** Every address Tilt derives for one owner. */
export type TiltAccounts = {
  owner: Address;
  guard: Address;
  mandate: Address;
  stops: Address;
  orders: Address;
  traderAccount: Address;
  guardToken: Address;
  ownerToken: Address;
};

export async function tiltAccounts(owner: Address, phoenixMint: Address): Promise<TiltAccounts> {
  const guard = await guardAddress(owner);
  return {
    owner,
    guard,
    mandate: await mandateAddress(owner),
    stops: await stopsAddress(owner),
    orders: await ordersAddress(owner),
    traderAccount: await traderAccountAddress(guard),
    guardToken: await associatedTokenAddress(guard, phoenixMint),
    ownerToken: await associatedTokenAddress(owner, phoenixMint),
  };
}

const ro = (a: Address): AccountMeta => ({ address: a, role: AccountRole.READONLY });
const w = (a: Address): AccountMeta => ({ address: a, role: AccountRole.WRITABLE });
function signer(s: TransactionSigner, writable: boolean): AccountSignerMeta {
  return {
    address: s.address,
    role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER,
    signer: s,
  };
}
const arenas = (env: PhoenixEnv): AccountMeta[] => [
  ...env.globalTraderIndex.map(w),
  ...env.activeTraderBuffer.map(w),
];

function ix(name: string, args: Uint8Array, accounts: AccountMeta[]): Instruction {
  const data = new Uint8Array(8 + args.length);
  data.set(discriminant(name));
  data.set(args, 8);
  return { programAddress: TILT_PROGRAM_ID, accounts, data };
}

export function initMandateIx(owner: TransactionSigner, t: TiltAccounts, limits: Limits): Instruction {
  return ix("init_mandate", new Writer().limits(limits).done(), [
    signer(owner, true),
    w(t.mandate),
    ro(SYSTEM_PROGRAM_ID),
  ]);
}

export function updateLimitsIx(owner: TransactionSigner, t: TiltAccounts, limits: Limits): Instruction {
  return ix("update_limits", new Writer().limits(limits).done(), [signer(owner, false), w(t.mandate)]);
}

const flowArgs = (amount: bigint, env: PhoenixEnv) =>
  new Writer()
    .u64(amount)
    .u8(env.globalTraderIndex.length)
    .u8(env.activeTraderBuffer.length)
    .done();

/** `amount` in Phoenix collateral atoms (6 decimals). Bundle an Ember deposit before it. */
export function depositIx(owner: TransactionSigner, t: TiltAccounts, env: PhoenixEnv, amount: bigint): Instruction {
  return ix("deposit", flowArgs(amount, env), [
    ro(PHOENIX_PROGRAM_ID),
    ro(env.logAuthority),
    w(env.globalConfig),
    signer(owner, false),
    w(t.mandate),
    ro(t.guard),
    w(t.ownerToken),
    w(t.guardToken),
    w(t.traderAccount),
    w(env.globalVault),
    ro(SPL_TOKEN_PROGRAM_ID),
    ...arenas(env),
  ]);
}

/** Withdraw to the owner's Phoenix-collateral ATA (`t.ownerToken`): the only allowed destination. */
export function withdrawIx(
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  amount: bigint,
  destination: Address = t.ownerToken,
): Instruction {
  return ix("withdraw", flowArgs(amount, env), [
    ro(PHOENIX_PROGRAM_ID),
    ro(env.logAuthority),
    w(env.globalConfig),
    signer(owner, false),
    w(t.mandate),
    ro(t.guard),
    w(t.traderAccount),
    w(env.perpAssetMap),
    w(env.globalVault),
    w(t.guardToken),
    w(destination),
    ro(SPL_TOKEN_PROGRAM_ID),
    w(env.withdrawQueue),
    ...arenas(env),
  ]);
}

export function placeMarketOrderIx(
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: MarketAccounts,
  order: MarketOrder,
): Instruction {
  const args = encodeMarketOrder(order, env.globalTraderIndex.length, env.activeTraderBuffer.length);
  return ix("place_market_order", args, [
    ro(PHOENIX_PROGRAM_ID),
    ro(HAWKEYE_PROGRAM_ID),
    ro(env.logAuthority),
    w(env.globalConfig),
    signer(owner, false),
    w(t.mandate),
    ro(t.guard),
    w(t.traderAccount),
    w(env.perpAssetMap),
    w(market.orderbook),
    w(market.spline),
    ...arenas(env),
  ]);
}

/**
 * What Hugo "in tilt" would try: place the order on Phoenix directly, signing with his
 * own wallet, on the account his guard owns. Phoenix refuses (IncorrectAuthority):
 * only Tilt's PDA can trade this account. Used by the demo to show the bypass fails.
 */
export function directPhoenixOrderIx(
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: MarketAccounts,
  order: MarketOrder,
): Instruction {
  const packet = encodeMarketOrder(order, 0, 0).slice(0, -2); // Phoenix IOC packet = Tilt's order args minus the 2 counts
  const data = new Uint8Array(9 + packet.length);
  data.set(discriminant("place_market_order"));
  data[8] = 2; // OrderPacket::ImmediateOrCancel
  data.set(packet, 9);
  return {
    programAddress: PHOENIX_PROGRAM_ID,
    accounts: [
      ro(PHOENIX_PROGRAM_ID),
      ro(env.logAuthority),
      w(env.globalConfig),
      signer(owner, false),
      w(t.traderAccount),
      w(env.perpAssetMap),
      ...arenas(env),
      w(market.orderbook),
      w(market.spline),
    ],
    data,
  };
}

/** Compute budget for a guarded order (measured: ~138k CU with 1 market; 4 markets stay < 400k). */
export const ORDER_COMPUTE_UNITS = 600_000;

// ---------- Flight (builder fee): Tilt's revenue ----------

export const FLIGHT_PROGRAM_ID: Address = address("F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W");

export type FlightBuilder = { authority: Address; traderAccount: Address };

export async function flightGlobalState(): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: FLIGHT_PROGRAM_ID,
    seeds: [getAddressEncoder().encode(PHOENIX_PROGRAM_ID), enc.encode("global_state")],
  });
  return a;
}

export async function flightBuilderState(authority: Address): Promise<Address> {
  const [a] = await getProgramDerivedAddress({
    programAddress: FLIGHT_PROGRAM_ID,
    seeds: [getAddressEncoder().encode(PHOENIX_PROGRAM_ID), getAddressEncoder().encode(authority), enc.encode("builder_state")],
  });
  return a;
}

/** The same Tilt order, routed through Flight: the builder fee goes to `builder`. */
export async function placeMarketOrderViaFlightIx(
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: MarketAccounts,
  order: MarketOrder,
  builder: FlightBuilder,
): Promise<Instruction> {
  const base = placeMarketOrderIx(owner, t, env, market, order);
  return {
    ...base,
    accounts: [
      ...(base.accounts ?? []),
      ro(FLIGHT_PROGRAM_ID),
      ro(builder.authority),
      w(builder.traderAccount),
      ro(await flightGlobalState()),
      ro(await flightBuilderState(builder.authority)),
    ],
  };
}

/**
 * Place, move or remove (triggerTicks = 0) the stop on one market. The program refuses a
 * stop on the wrong side of the price (6009) or looser than the mandate (6010). Sent in
 * the same transaction as the order, the stop protects the new position from the start.
 */
export function setStopIx(
  owner: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: MarketAccounts,
  args: SetStopArgs,
): Instruction {
  return ix("set_stop", encodeSetStop(args, env.globalTraderIndex.length, env.activeTraderBuffer.length), [
    ro(PHOENIX_PROGRAM_ID),
    ro(HAWKEYE_PROGRAM_ID),
    ro(env.globalConfig),
    signer(owner, true),
    w(t.mandate),
    ro(t.guard),
    ro(t.traderAccount),
    ro(env.perpAssetMap),
    ro(market.orderbook),
    w(t.stops),
    ro(SYSTEM_PROGRAM_ID),
    ...arenas(env),
  ]);
}

/** Anyone may send it: trails the stop towards the price, or closes the position at the stop. */
export function crankStopIx(cranker: TransactionSigner, t: TiltAccounts, env: PhoenixEnv, market: MarketAccounts): Instruction {
  return ix("crank_stop", new Writer().u8(env.globalTraderIndex.length).u8(env.activeTraderBuffer.length).done(), [
    ro(PHOENIX_PROGRAM_ID),
    ro(HAWKEYE_PROGRAM_ID),
    ro(env.logAuthority),
    w(env.globalConfig),
    signer(cranker, false),
    ro(t.owner),
    w(t.mandate),
    ro(t.guard),
    w(t.traderAccount),
    w(env.perpAssetMap),
    w(market.orderbook),
    w(market.spline),
    w(t.stops),
    ...arenas(env),
  ]);
}

/**
 * Place a limit order kept by Tilt (`args`), or cancel the one in slot `cancelIndex`
 * (`args` = null). It executes later only through `crankOrderIx`, with the mandate
 * checked at that moment; the stop is placed at the fill.
 */
export function setOrderIx(
  owner: TransactionSigner,
  t: TiltAccounts,
  market: MarketAccounts,
  args: LimitOrderArgs | null,
  cancelIndex?: number,
): Instruction {
  return ix("set_order", encodeSetOrder(args, cancelIndex), [
    signer(owner, true),
    w(t.mandate),
    ro(market.orderbook),
    w(t.orders),
    w(t.stops),
    ro(SYSTEM_PROGRAM_ID),
  ]);
}

/** Anyone may send it: fills the order in slot `index` once the price reached its limit. */
export function crankOrderIx(
  cranker: TransactionSigner,
  t: TiltAccounts,
  env: PhoenixEnv,
  market: MarketAccounts,
  index: number,
): Instruction {
  return ix("crank_order", new Writer().u8(index).u8(env.globalTraderIndex.length).u8(env.activeTraderBuffer.length).done(), [
    ro(PHOENIX_PROGRAM_ID),
    ro(HAWKEYE_PROGRAM_ID),
    ro(env.logAuthority),
    w(env.globalConfig),
    signer(cranker, false),
    ro(t.owner),
    w(t.mandate),
    ro(t.guard),
    w(t.traderAccount),
    w(env.perpAssetMap),
    w(market.orderbook),
    w(market.spline),
    w(t.orders),
    w(t.stops),
    ...arenas(env),
  ]);
}
