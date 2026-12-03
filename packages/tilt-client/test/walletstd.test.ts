// The Wallet Standard adapter, against a fake wallet that signs with a real key.
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signTransaction,
  type Blockhash,
} from "@solana/kit";
import { describe, expect, test } from "vitest";
import { type StdWallet, connectWallet, watchWallets } from "../src/index.ts";

async function fakeWallet(): Promise<{ w: StdWallet; key: CryptoKeyPair; address: string }> {
  const s = await generateKeyPairSigner();
  const account = { address: s.address as string, publicKey: new Uint8Array(32) };
  const w: StdWallet = {
    name: "Fake",
    icon: "data:,",
    chains: ["solana:devnet"],
    accounts: [],
    features: {
      "standard:connect": { connect: async () => ({ accounts: [account] }) },
      "solana:signTransaction": {
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) =>
          Promise.all(
            inputs.map(async (i) => {
              const tx = getTransactionDecoder().decode(i.transaction);
              const signed = await signTransaction([s.keyPair], tx);
              return { signedTransaction: new Uint8Array(getTransactionEncoder().encode(signed)) };
            }),
          ),
      },
    },
  };
  return { w, key: s.keyPair, address: s.address };
}

describe("a real wallet through the Wallet Standard", () => {
  test("discovery: wallets registered before or after the app is ready", async () => {
    const { w } = await fakeWallet();
    const win = new EventTarget() as unknown as Window;
    const seen: string[][] = [];
    watchWallets(win, (ws) => seen.push(ws.map((x) => x.name)));
    win.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: (api: { register: (w: StdWallet) => void }) => api.register(w) }));
    expect(seen.at(-1)).toEqual(["Fake"]);
    // A wallet without Solana signing is not listed.
    win.dispatchEvent(
      new CustomEvent("wallet-standard:register-wallet", { detail: (api: { register: (w: StdWallet) => void }) => api.register({ ...w, name: "EthOnly", features: {} }) }),
    );
    expect(seen.at(-1)).toEqual(["Fake"]);
  });

  test("the wallet signs the transaction the app builds, as fee payer", async () => {
    const { w, address } = await fakeWallet();
    const signer = await connectWallet(w);
    expect(signer.address).toBe(address);
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n }, m),
      (m) => appendTransactionMessageInstructions([], m),
    );
    const tx = await signTransactionMessageWithSigners(msg);
    expect(getSignatureFromTransaction(tx)).toBeTruthy();
    expect(tx.signatures[signer.address]).toBeInstanceOf(Uint8Array);
  });
});
