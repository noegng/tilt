import { short } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

/** Which key signs: the demo key kept in this browser, or the trader's own wallet. */
export function WalletMenu({ tilt }: { tilt: Tilt }) {
  const { wallet, walletKind, wallets } = tilt;
  if (!wallet) return null;
  const others = wallets.filter((w) => w.name !== walletKind);
  return (
    <details className="wallet-menu">
      <summary className="wallet">
        {walletKind === "demo" ? "demo wallet" : walletKind} {short(wallet.address)}
      </summary>
      <div className="wallet-pop">
        <p className="small muted">
          Sign with your own wallet: it only signs, on this demo network, with fake USDC. It may warn that it cannot simulate the
          transaction: its own network is not this one.
        </p>
        {others.map((w) => (
          <button key={w.name} className="wallet-opt" onClick={() => tilt.actions.switchWallet(w)}>
            <img src={w.icon} alt="" width={18} height={18} /> {w.name}
          </button>
        ))}
        {walletKind !== "demo" ? (
          <button className="wallet-opt" onClick={() => tilt.actions.switchWallet(null)}>
            Demo wallet (key kept in this browser)
          </button>
        ) : null}
        {others.length === 0 && walletKind === "demo" ? (
          <p className="small muted">No wallet found in this browser. Phantom, Backpack or Solflare appear here once installed.</p>
        ) : null}
      </div>
    </details>
  );
}
