// A participant may share two public demo receipts after reviewing the same mandate.
// The browser issues both instructions directly, with owner then mandate as accounts.
import { type Address, getBase58Encoder } from "@solana/kit";
import { discriminant, mandateAddress, TILT_PROGRAM_ID } from "@tilt/client";

type ParsedTransaction = {
  blockTime: bigint | null;
  meta: { err: unknown } | null;
  transaction: { message: {
    accountKeys: readonly { pubkey: Address; signer: boolean }[];
    instructions: readonly { programId: Address; accounts?: readonly Address[]; data?: string }[];
  } };
};

async function signedRequest(tx: ParsedTransaction | null, kind: string) {
  if (!tx || !tx.meta || tx.meta.err !== null || tx.blockTime == null) {
    throw new Error("Missing dated, successful transaction on the demo ledger");
  }
  const msg = tx.transaction.message;
  const tag = discriminant(kind);
  const matches = [];
  for (const ix of msg.instructions) {
    if (ix.programId !== TILT_PROGRAM_ID || !ix.data || !ix.accounts) continue;
    const bytes = getBase58Encoder().encode(ix.data);
    if (!tag.every((byte, i) => byte === bytes[i])) continue;
    const [owner, mandate] = ix.accounts;
    if (!msg.accountKeys.some(k => k.signer && k.pubkey === owner)) continue;
    if (await mandateAddress(owner) !== mandate) continue;
    matches.push({ owner, mandate, at: Number(tx.blockTime), terms: Buffer.from(bytes.slice(tag.length)) });
  }
  if (matches.length !== 1) throw new Error(`Expected one owner-signed ${kind} request`);
  return matches[0];
}

export async function reviewEvidence(creation: ParsedTransaction | null, review: ParsedTransaction | null) {
  const first = await signedRequest(creation, "init_mandate");
  const later = await signedRequest(review, "update_limits");
  if (first.mandate !== later.mandate) throw new Error("Different demo mandates");
  const elapsedSeconds = later.at - first.at;
  if (elapsedSeconds < 0) throw new Error("Review precedes creation");
  return {
    elapsedSeconds,
    atLeast24Hours: elapsedSeconds >= 86_400,
    requestedTermsMatchCreation: first.terms.equals(later.terms),
  };
}
