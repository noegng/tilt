// Send a transaction and come back with its logs, whether it passed or was refused.
import {
  type Instruction,
  type TransactionSigner,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSolanaError,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import type { TiltRpc } from "./views.ts";

export type TxResult = { signature: string; ok: boolean; logs: string[]; landed: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `skipPreflight: true` lets a refused order land on-chain as a failed transaction,
 * so anyone can open it in the explorer and read the TILT REFUSED log.
 */
export async function sendTx(
  rpc: TiltRpc,
  ixs: Instruction[],
  feePayer: TransactionSigner,
  opts: { skipPreflight?: boolean; timeoutMs?: number; onSubmitted?: (signature: string) => void; abortSignal?: AbortSignal } = {},
): Promise<TxResult> {
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send({ abortSignal: opts.abortSignal });
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  const signature = getSignatureFromTransaction(tx);
  try {
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(tx), {
        encoding: "base64",
        skipPreflight: opts.skipPreflight ?? false,
        preflightCommitment: "confirmed",
      })
      .send({ abortSignal: opts.abortSignal });
  } catch (e) {
    if (opts.abortSignal?.aborted) throw e;
    const ctx = isSolanaError(e) ? (e.context as { logs?: string[] }) : {};
    return { signature, ok: false, landed: false, logs: ctx.logs?.length ? ctx.logs : [String(e)] };
  }
  opts.onSubmitted?.(signature);
  const t0 = Date.now();
  while (Date.now() - t0 < (opts.timeoutMs ?? 60_000)) {
    const { value } = await rpc.getSignatureStatuses([signature]).send({ abortSignal: opts.abortSignal });
    const st = value[0];
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
      let logs: string[] = [];
      for (let i = 0; i < 10 && logs.length === 0; i++) {
        const t = await rpc
          .getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" })
          .send({ abortSignal: opts.abortSignal }).catch(() => null);
        if (opts.abortSignal?.aborted) break;
        if (t) logs = [...(t.meta?.logMessages ?? [])];
        else await sleep(300);
      }
      return { signature, ok: st.err === null, landed: true, logs };
    }
    await sleep(400);
  }
  return { signature, ok: false, landed: false, logs: ["No confirmation after 60 s"] };
}
