import { address, getBase58Decoder } from "@solana/kit";
import { discriminant, mandateAddress, TILT_PROGRAM_ID } from "@tilt/client";
import { expect, test } from "vitest";
import fixture from "../../../fixtures/tilt-contract.json";
import { reviewEvidence } from "../src/review.ts";

const owner = address(fixture.owner);
const mandate = await mandateAddress(owner);
function receipt(kind: string, time: bigint, term = 5) {
  const data = getBase58Decoder().decode(Uint8Array.from([...discriminant(kind), term]));
  return {
    blockTime: time, meta: { err: null },
    transaction: { message: {
      accountKeys: [{ pubkey: owner, signer: true }],
      instructions: [{ programId: TILT_PROGRAM_ID, accounts: [owner, mandate], data }],
    } },
  };
}

test("uses a full 24 hours on the ledger and distinguishes changed terms", async () => {
  const first = receipt("init_mandate", 10n);
  expect(await reviewEvidence(first, receipt("update_limits", 86409n))).toEqual({
    elapsedSeconds: 86399, atLeast24Hours: false, requestedTermsMatchCreation: true,
  });
  expect(await reviewEvidence(first, receipt("update_limits", 86410n, 4))).toEqual({
    elapsedSeconds: 86400, atLeast24Hours: true, requestedTermsMatchCreation: false,
  });
});

test("rejects a keeper transaction, an unsigned request, a mismatched account or a failed receipt", async () => {
  const first = receipt("init_mandate", 1n);
  await expect(reviewEvidence(first, receipt("crank_order", 90_000n))).rejects.toThrow("owner-signed");
  const later = receipt("update_limits", 90_000n);
  later.transaction.message.accountKeys[0].signer = false;
  await expect(reviewEvidence(first, later)).rejects.toThrow("owner-signed");
  later.transaction.message.accountKeys[0].signer = true;
  later.transaction.message.instructions[0].accounts[1] = owner;
  await expect(reviewEvidence(first, later)).rejects.toThrow("owner-signed");
  await expect(reviewEvidence(first, { ...later, meta: { err: "failed" } })).rejects.toThrow("successful");
});
