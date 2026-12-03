// A real browser wallet (Phantom, Backpack, Solflare…) through the Wallet Standard, with no
// extra dependency: discovery by the standard's two window events, signing with its
// `solana:signTransaction` feature. The wallet only signs; the app sends to the demo network.
import {
  type Address,
  type Transaction,
  type TransactionModifyingSigner,
  address,
  getTransactionDecoder,
  getTransactionEncoder,
} from "@solana/kit";

export type StdAccount = { address: string; publicKey: Uint8Array };
export type StdWallet = {
  name: string;
  icon: string;
  chains: readonly string[];
  accounts: readonly StdAccount[];
  features: Record<string, unknown>;
};
type ConnectFeature = { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly StdAccount[] }> };
type SignFeature = {
  signTransaction(...inputs: { account: StdAccount; transaction: Uint8Array; chain?: string }[]): Promise<{ signedTransaction: Uint8Array }[]>;
};

/** Wallets that can sign Solana transactions. */
export function canSign(w: StdWallet): boolean {
  return "standard:connect" in w.features && "solana:signTransaction" in w.features;
}

/** Wallets registered in this page (now or later): calls `onChange` with the current list. */
export function watchWallets(win: Window, onChange: (ws: StdWallet[]) => void): () => void {
  const all = new Set<StdWallet>();
  const emit = () => onChange([...all].filter(canSign));
  const api = {
    register(...ws: StdWallet[]) {
      for (const w of ws) all.add(w);
      emit();
      return () => {
        for (const w of ws) all.delete(w);
        emit();
      };
    },
  };
  const onRegister = (e: Event) => (e as CustomEvent<(a: typeof api) => void>).detail(api);
  win.addEventListener("wallet-standard:register-wallet", onRegister);
  win.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
  return () => win.removeEventListener("wallet-standard:register-wallet", onRegister);
}

/**
 * Connect and return a kit signer. A "modifying" signer: if the wallet changes the
 * transaction before signing (some add instructions), what it signed is what is sent.
 */
export async function connectWallet(w: StdWallet, silent = false): Promise<TransactionModifyingSigner & { walletName: string }> {
  const { accounts } = await (w.features["standard:connect"] as ConnectFeature).connect(silent ? { silent: true } : undefined);
  const account = accounts[0] ?? w.accounts[0];
  if (!account) throw new Error(`${w.name}: no account`);
  const addr: Address = address(account.address);
  const sign = w.features["solana:signTransaction"] as SignFeature;
  const enc = getTransactionEncoder();
  const dec = getTransactionDecoder();
  return {
    address: addr,
    walletName: w.name,
    modifyAndSignTransactions: (async (txs: readonly Transaction[]) => {
      const out = await sign.signTransaction(...txs.map((tx) => ({ account, transaction: new Uint8Array(enc.encode(tx)) })));
      return out.map((o, i) => {
        const t = dec.decode(o.signedTransaction);
        if (!t.signatures[addr]) throw new Error(`${w.name} did not sign`);
        // Keep the lifetime the app set; the bytes and signatures are the wallet's.
        return { ...txs[i], ...t };
      });
    }) as unknown as TransactionModifyingSigner["modifyAndSignTransactions"],
  };
}
