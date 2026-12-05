import { generateKeyPairSigner } from "@solana/kit";
import { expect, it, vi } from "vitest";
import { sendTx } from "../src/tx.ts";
import type { TiltRpc } from "../src/views.ts";

it("reports submission after RPC acceptance and before confirmation", async () => {
  const payer = await generateKeyPairSigner();
  const onSubmitted = vi.fn();
  const rpc = {
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }) }),
    sendTransaction: () => ({ send: async () => { expect(onSubmitted).not.toHaveBeenCalled(); } }),
    getSignatureStatuses: () => ({ send: async () => {
      expect(onSubmitted).toHaveBeenCalledTimes(1);
      return { value: [{ confirmationStatus: "confirmed", err: null }] };
    } }),
    getTransaction: () => ({ send: async () => ({ meta: { logMessages: ["confirmed"] } }) }),
  } as unknown as TiltRpc;
  const result = await sendTx(rpc, [], payer, { onSubmitted });
  expect(result.ok).toBe(true);
  expect(onSubmitted).toHaveBeenCalledWith(result.signature);
});
