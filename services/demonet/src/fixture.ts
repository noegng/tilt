// The Phoenix "default localnet" fixture (Rise SDK, MIT): keys, accounts and the
// setup/action instructions we replay on the demo validator.
import fixture from "@ellipsis-labs/rise/test-fixtures/default-localnet.json" with { type: "json" };
import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  type AccountMeta,
  type Address,
  type Instruction,
  type KeyPairSigner,
  address,
  createKeyPairSignerFromPrivateKeyBytes,
} from "@solana/kit";
import type { DemoMarket, PhoenixEnv } from "@tilt/client";

type FxAccount = { pubkey: string; isSigner: boolean; isWritable: boolean };
export type FxInstruction = { name: string; programId: string; accounts: FxAccount[]; dataBase64: string };
export type FxTransaction = { name: string; signerSeeds: string[]; instructions: FxInstruction[] };

export const FIXTURE = fixture as unknown as {
  keypairBaseSeed: string;
  addresses: Record<string, string | string[]>;
  mints: { name: string; pubkey: string; decimals: number }[];
  signers: { seed: string; initialLamports: number }[];
  markets: {
    symbol: string;
    orderbook: string;
    spline: string;
    baseLotDecimals: number;
    tickSizeInQuoteLotsPerBaseLot: number;
    initialMarkPriceAtoms: number;
    defaultTakerFeeMicro: number;
  }[];
  actors: { name: string; seed: string; pubkey: string; traderAccount: string; fakeUsdcTokenAccount: string; phoenixTokenAccount: string }[];
  setupTransactions: FxTransaction[];
  actionTemplates: FxTransaction[];
};

const s = (k: string) => address(FIXTURE.addresses[k] as string);
const list = (k: string) => (FIXTURE.addresses[k] as string[]).map((a) => address(a));

export const ENV: PhoenixEnv = {
  globalConfig: s("globalConfig"),
  logAuthority: s("logAuthority"),
  perpAssetMap: s("perpAssetMap"),
  globalVault: s("globalVault"),
  withdrawQueue: s("withdrawQueue"),
  globalTraderIndex: list("globalTraderIndex"),
  activeTraderBuffer: list("activeTraderBuffer"),
};

export const MINTS = {
  usdc: address(FIXTURE.mints.find((m) => m.name === "fakeUsdc")!.pubkey),
  phoenix: address(FIXTURE.mints.find((m) => m.name === "phoenixCollateral")!.pubkey),
};
export const EMBER = { state: s("emberState"), vault: s("emberVault") };

/** Fixture price at genesis, in USD (oracle atoms have 3 decimals). */
export const INITIAL_PRICES: Record<string, number> = Object.fromEntries(
  FIXTURE.markets.map((m) => [m.symbol, m.initialMarkPriceAtoms / 1_000]),
);

/** Asset ids are assigned by Phoenix in market-creation order (checked on-chain by Tilt's tests). */
export const MARKETS: DemoMarket[] = FIXTURE.markets.map((m, i) => ({
  symbol: m.symbol,
  assetId: i,
  orderbook: address(m.orderbook),
  spline: address(m.spline),
  baseLotDecimals: m.baseLotDecimals,
  tickSize: m.tickSizeInQuoteLotsPerBaseLot,
  takerFeeMicro: m.defaultTakerFeeMicro,
}));

export function market(symbol: string): DemoMarket {
  const m = MARKETS.find((x) => x.symbol === symbol);
  if (!m) throw new Error(`unknown market ${symbol}`);
  return m;
}

export function seedBytes(seed: string): Uint8Array {
  return sha256(new TextEncoder().encode(`${FIXTURE.keypairBaseSeed}-${seed}`));
}

export type Keys = { bySeed: Map<string, KeyPairSigner>; byAddress: Map<Address, KeyPairSigner> };

export async function loadKeys(): Promise<Keys> {
  const seeds = new Set<string>(FIXTURE.signers.map((x) => x.seed));
  for (const t of [...FIXTURE.setupTransactions, ...FIXTURE.actionTemplates]) for (const x of t.signerSeeds) seeds.add(x);
  for (const a of FIXTURE.actors) seeds.add(a.seed);
  const bySeed = new Map<string, KeyPairSigner>();
  const byAddress = new Map<Address, KeyPairSigner>();
  for (const seed of seeds) {
    const k = await createKeyPairSignerFromPrivateKeyBytes(seedBytes(seed));
    bySeed.set(seed, k);
    byAddress.set(k.address, k);
  }
  return { bySeed, byAddress };
}

export function findInstruction(tx: string, name: string): FxInstruction {
  const t = [...FIXTURE.setupTransactions, ...FIXTURE.actionTemplates].find((x) => x.name === tx);
  const ix = t?.instructions.find((i) => i.name === name);
  if (!ix) throw new Error(`fixture instruction ${tx}/${name} not found`);
  return ix;
}

/**
 * A fixture instruction as a kit Instruction, with signers attached.
 * `replace` swaps accounts (e.g. the template trader account for ours);
 * a replaced account is never a signer.
 */
export function toInstruction(
  ix: FxInstruction,
  keys: Keys,
  /** `signers`: wallets that keep signing when their address is swapped in. */
  opts: { replace?: Record<string, Address>; data?: Uint8Array; signers?: KeyPairSigner[] } = {},
): Instruction {
  const accounts: AccountMeta[] = ix.accounts.map((a) => {
    const swapped = opts.replace?.[a.pubkey];
    const addr = swapped ?? address(a.pubkey);
    const kept = swapped ? opts.signers?.find((s) => s.address === swapped) : undefined;
    const isSigner = a.isSigner && (!swapped || !!kept);
    const role = isSigner
      ? a.isWritable
        ? AccountRole.WRITABLE_SIGNER
        : AccountRole.READONLY_SIGNER
      : a.isWritable
        ? AccountRole.WRITABLE
        : AccountRole.READONLY;
    if (!isSigner) return { address: addr, role };
    const signer = kept ?? keys.byAddress.get(addr);
    if (!signer) throw new Error(`no fixture key for signer ${addr} in ${ix.name}`);
    return { address: addr, role, signer } as AccountMeta;
  });
  return {
    programAddress: address(ix.programId),
    accounts,
    data: opts.data ?? Uint8Array.from(Buffer.from(ix.dataBase64, "base64")),
  };
}
