// Minimal RPC wrapper: send a transaction, wait for it, return its logs.
import {
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSolanaError,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

export type Sent = { signature: string; ok: boolean; logs: string[]; err?: unknown };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Chain {
  readonly rpc: Rpc<SolanaRpcApi>;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    this.rpc = createSolanaRpc(url);
  }

  async send(ixs: Instruction[], feePayer: KeyPairSigner, opts: { skipPreflight?: boolean } = {}): Promise<Sent> {
    const { value: bh } = await this.rpc.getLatestBlockhash({ commitment: "processed" }).send();
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    const tx = await signTransactionMessageWithSigners(msg);
    const signature = getSignatureFromTransaction(tx);
    try {
      await this.rpc
        .sendTransaction(getBase64EncodedWireTransaction(tx), {
          encoding: "base64",
          skipPreflight: opts.skipPreflight ?? false,
          preflightCommitment: "processed",
        })
        .send();
    } catch (e) {
      const logs = isSolanaError(e) ? (((e.context as { logs?: string[] }).logs ?? []) as string[]) : [];
      return { signature, ok: false, logs: logs.length ? logs : [String(e)], err: e };
    }
    return this.wait(signature);
  }

  async wait(signature: string, timeoutMs = 60_000): Promise<Sent> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const { value } = await this.rpc.getSignatureStatuses([signature as never]).send();
      const st = value[0];
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        const logs = await this.logs(signature);
        return { signature, ok: st.err === null, logs, err: st.err ?? undefined };
      }
      await sleep(400);
    }
    return { signature, ok: false, logs: ["timeout waiting for confirmation"] };
  }

  async logs(signature: string): Promise<string[]> {
    for (let i = 0; i < 10; i++) {
      const tx = await this.rpc
        .getTransaction(signature as never, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" })
        .send();
      if (tx) return [...(tx.meta?.logMessages ?? [])];
      await sleep(300);
    }
    return [];
  }

  async exists(a: Address): Promise<boolean> {
    const { value } = await this.rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
    return value !== null;
  }

  async data(a: Address): Promise<Uint8Array | null> {
    const { value } = await this.rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
    return value ? Uint8Array.from(Buffer.from(value.data[0], "base64")) : null;
  }

  async balance(a: Address): Promise<bigint> {
    const { value } = await this.rpc.getBalance(a, { commitment: "confirmed" }).send();
    return value;
  }

  async airdrop(a: Address, amount: bigint): Promise<void> {
    const sig = await this.rpc.requestAirdrop(a, lamports(amount), { commitment: "confirmed" }).send();
    await this.wait(sig);
  }

  async ready(timeoutMs = 600_000): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      try {
        await this.rpc.getSlot().send();
        return;
      } catch (e) {
        if (Date.now() - t0 > timeoutMs) throw e;
        await sleep(2_000);
      }
    }
  }
}
