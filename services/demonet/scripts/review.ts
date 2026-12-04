// Read-only verification of two voluntarily shared demo receipts.
import { createSolanaRpc, signature } from "@solana/kit";
import { reviewEvidence } from "../src/review.ts";

const args = process.argv.slice(2);
if (args.length !== 2) throw new Error("Usage: node scripts/review.ts <creation signature> <review signature>");
const rpc = createSolanaRpc("https://tilt-umber.vercel.app/rpc");
const [creation, review] = await Promise.all(args.map(s => rpc.getTransaction(signature(s), {
  commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0,
}).send()));
console.log(JSON.stringify(await reviewEvidence(creation, review), null, 2));
