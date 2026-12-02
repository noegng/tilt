// The demo crowd: ordinary Phoenix traders (no Tilt) with positions at various
// leverages, so the exact liquidation map shows a real-looking market instead of
// Hugo alone. Keys are deterministic and public (demo network only, fake USDC).
import { createHash } from "node:crypto";
import { AccountRole as Role, type Address, type Instruction, type KeyPairSigner, createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";
import { FLIGHT_PROGRAM_ID, PHOENIX_PROGRAM_ID, Writer, discriminant, flightBuilderState, flightGlobalState } from "@tilt/client";
import { Side, associatedTokenAddress, directPhoenixOrderIx, marketOrder, baseToLots, setComputeUnitLimitIx } from "@tilt/client";
import { traderAccountAddress } from "@tilt/client";
import { ENV, FIXTURE, MINTS, type Keys, findInstruction, market, toInstruction } from "./fixture.ts";

export type CrowdMember = { seed: string; symbol: "SOL" | "BTC" | "ETH"; long: boolean; leverage: number; collateralUsd: number };

const spec: [CrowdMember["symbol"], boolean, number, number][] = [
  ["SOL", true, 7, 3000],
  ["SOL", true, 5, 6000],
  ["SOL", true, 3, 8000],
  ["SOL", true, 8, 1500],
  ["SOL", true, 6, 2500],
  ["SOL", true, 2, 5000],
  ["SOL", false, 6, 3000],
  ["SOL", false, 4, 5000],
  ["SOL", false, 8, 1200],
  ["SOL", false, 3, 4000],
  ["BTC", true, 6, 5000],
  ["BTC", true, 3, 8000],
  ["BTC", false, 5, 4000],
  ["BTC", false, 8, 2000],
  ["ETH", true, 5, 3000],
  ["ETH", true, 8, 1500],
  ["ETH", false, 4, 4000],
  ["ETH", false, 7, 2000],
];

export const CROWD: CrowdMember[] = spec.map(([symbol, long, leverage, collateralUsd], i) => ({
  seed: `tilt-crowd-v1-${i}`,
  symbol,
  long,
  leverage,
  collateralUsd,
}));

/** Fixture instructions end with a u64 amount: return a copy with another amount. */
export function withAmount(data: Uint8Array, amount: bigint): Uint8Array {
  const out = Uint8Array.from(data);
  new DataView(out.buffer).setBigUint64(out.length - 8, amount, true);
  return out;
}

export async function crowdSigner(m: CrowdMember): Promise<KeyPairSigner> {
  return createKeyPairSignerFromPrivateKeyBytes(createHash("sha256").update(m.seed).digest());
}

const USDC = 1_000_000n;

/** Fund and register one crowd trader on Phoenix: the fixture's taker0 onboarding, re-targeted. */
export async function crowdSetupIxs(keys: Keys, w: KeyPairSigner, collateralUsd: number): Promise<{ ixs: Instruction[]; trader: Address }> {
  const taker0 = FIXTURE.actors.find((a) => a.name === "taker0")!;
  const trader = await traderAccountAddress(w.address);
  const usdc = await associatedTokenAddress(w.address, MINTS.usdc);
  const phx = await associatedTokenAddress(w.address, MINTS.phoenix);
  const amount = BigInt(collateralUsd) * USDC;
  const replace = {
    [taker0.pubkey]: w.address,
    [taker0.traderAccount]: trader,
    [taker0.fakeUsdcTokenAccount]: usdc,
    [taker0.phoenixTokenAccount]: phx,
  };
  const step = (name: string, amt?: bigint) => {
    const fx = findInstruction("seedTaker0Collateral", name);
    const data = amt === undefined ? undefined : withAmount(Uint8Array.from(Buffer.from(fx.dataBase64, "base64")), amt);
    return toInstruction(fx, keys, { replace, data, signers: [w] });
  };
  return {
    trader,
    ixs: [
      setComputeUnitLimitIx(600_000),
      step("createTaker0FakeUsdcAta"),
      step("mintTaker0FakeUsdc", amount),
      step("createTaker0PhoenixAta"),
      step("emberDepositTaker0", amount),
      step("registerTaker0Trader"),
      step("depositTaker0PhoenixCollateral", amount),
      step("enableTaker0TraderCapabilities"),
    ],
  };
}

/** The crowd member's market order, signed by its own wallet, straight to Phoenix. */
export function crowdOrderIx(w: KeyPairSigner, trader: Address, m: CrowdMember, priceUsd: number): Instruction[] {
  const mk = market(m.symbol);
  const lots = baseToLots(mk, (m.leverage * m.collateralUsd) / priceUsd);
  const side = m.long ? Side.Bid : Side.Ask;
  const worst = m.long ? priceUsd * 1.02 : priceUsd * 0.98;
  return [
    setComputeUnitLimitIx(1_000_000),
    directPhoenixOrderIx(w, { traderAccount: trader } as never, ENV, mk, marketOrder(mk, side, lots, worst)),
  ];
}

// ---------- Tilt's Flight builder on the demo network ----------

/** Public, deterministic demo key: the builder's fees are fake USDC on the demo network. */
export const BUILDER_SEED = "tilt-flight-builder-demo-v1";
export const BUILDER_FEE_BPS = 1n;
const SYSTEM = "11111111111111111111111111111111" as Address;

export async function builderSigner(): Promise<KeyPairSigner> {
  return createKeyPairSignerFromPrivateKeyBytes(createHash("sha256").update(BUILDER_SEED).digest());
}

/** Flight `init` (as in Rise's LiteSVM context: global state, Phoenix, payer, system). */
export async function flightInitIx(payer: KeyPairSigner, maxFeeCapBps: bigint): Promise<Instruction> {
  return {
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      { address: await flightGlobalState(), role: Role.WRITABLE },
      { address: PHOENIX_PROGRAM_ID, role: Role.READONLY },
      { address: payer.address, role: Role.WRITABLE_SIGNER, signer: payer } as never,
      { address: SYSTEM, role: Role.READONLY },
    ],
    data: new Writer().bytes(discriminant("init")).u64(maxFeeCapBps).done(),
  };
}

/** Flight `register_builder` (Rise `create_register_builder_ix`): pda index 0, subaccount 0. */
export async function registerBuilderIx(b: KeyPairSigner, traderAccount: Address, feeBps: bigint): Promise<Instruction> {
  return {
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      { address: await flightGlobalState(), role: Role.READONLY },
      { address: PHOENIX_PROGRAM_ID, role: Role.READONLY },
      { address: b.address, role: Role.WRITABLE_SIGNER, signer: b } as never,
      { address: traderAccount, role: Role.WRITABLE },
      { address: await flightBuilderState(b.address), role: Role.WRITABLE },
      { address: SYSTEM, role: Role.READONLY },
    ],
    data: new Writer().bytes(discriminant("register_builder")).u8(0).u8(0).u64(feeBps).done(),
  };
}
