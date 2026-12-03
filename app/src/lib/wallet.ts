// Built-in demo wallet: a key generated in the browser, kept in localStorage.
// Demo network only (fake USDC); said plainly on screen.
import { type KeyPairSigner, createKeyPairSignerFromPrivateKeyBytes } from "@solana/kit";

const KEY = "tilt-demo-wallet-v1";

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => Number.parseInt(x, 16)));

export async function demoWallet(): Promise<KeyPairSigner> {
  let hex = localStorage.getItem(KEY);
  if (!hex || hex.length !== 64) {
    hex = toHex(crypto.getRandomValues(new Uint8Array(32)));
    localStorage.setItem(KEY, hex);
  }
  return createKeyPairSignerFromPrivateKeyBytes(fromHex(hex));
}

export function forgetWallet() {
  localStorage.removeItem(KEY);
}

// A real wallet (Phantom, Backpack…) chosen by name; the demo wallet otherwise.
const STD_KEY = "tilt-wallet-std";
export const chosenWallet = () => localStorage.getItem(STD_KEY);
export function chooseWallet(name: string | null) {
  if (name) localStorage.setItem(STD_KEY, name);
  else localStorage.removeItem(STD_KEY);
}
