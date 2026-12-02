# Tilt — set your limits cold, the program enforces them hot

**Tilt is an on-chain risk mandate for Phoenix perps.** You sign your limits while you are calm (max leverage, max daily loss, allowed markets). Your Phoenix trader account is then owned by Tilt's program, not by your wallet and not by us. Every order goes through the program, which reads your real margin from Hawkeye in the same transaction and refuses whatever breaks the mandate. Loosening a limit takes time; tightening is immediate; closing is always allowed.

**Live demo (demo network, fake USDC):** https://tilt-umber.vercel.app/

(The app is a static site on Vercel; `/api` and `/rpc` are proxied to the demo network's server, also reachable at https://tilt.46-62-214-3.sslip.io/.)

> "Tilt", in poker, is what happens after a bad hand: you stop thinking and play anything. On perps, that is the 20x revenge trade after a losing day. Tilt makes the calm you win the argument against the tilted you.

## Try it in 2 minutes (judge path)

1. Open https://tilt-umber.vercel.app/. A demo wallet is created in your browser with SOL for fees and 10 000 fake USDC.
2. **Mon mandat**: keep 5x / 3 % per day, click *Signer mon mandat et déposer 1 000 USDC*. Your Phoenix account is created **owned by Tilt's PDA**.
3. **Avant de cliquer**: pick SOL, Long, 3x. Before signing you see Hawkeye's quote on the real book, the funding rate, Tilt's 1 bp fee, and **the program's own verdict**, which comes from simulating the exact transaction, plus your **official liquidation price after the order**. Below is the **exact liquidation map**: every Phoenix trader account, read through Hawkeye.
4. Send it: accepted. Try 20x: refused by the program (`6001 LeverageAboveMandate`), and the refusal is on-chain.
5. Use the demo price control to drop SOL. Once the day's loss passes 3 %, any new risk is refused (`6002 DailyLossLocked`), the 20x revenge trade included. Closing still works.
6. *Contourner Tilt*: call Phoenix directly with your wallet. It is refused: only Tilt's PDA can trade that account.

The whole path is a script too: `API_URL=https://tilt.46-62-214-3.sslip.io/api node services/demonet/scripts/e2e.ts` (18 checks, all green on the public URL on 2026-12-02).

## What uses what

| Feature | Phoenix primitive | Code |
|---|---|---|
| Trader account owned by a program (no admin key) | Phoenix trader PDA owned by Tilt's `guard` PDA | `programs/tilt/src/processor.rs` (`init_mandate`) |
| Mandate checked before and after each order, in the same transaction | CPI `PlaceMarketOrder`, then **Hawkeye** `ViewMargin` / per-asset views | `processor.rs` (`place_market_order`), `rules.rs` |
| Refusal is Tilt's, not Phoenix's margin (a 20x is refused even if Phoenix would allow it) | pre-check on the order's own size and mark | `rules.rs` (`precheck`), decision #11 |
| Daily loss lock that deposits cannot game | Hawkeye equity, net flows tracked by the program | `rules.rs`, `state.rs` |
| Withdraw only to the owner's wallet | Phoenix `Withdraw` to the guard's token account, then a token transfer to the owner, both signed by the PDA | `processor.rs` (`withdraw`) |
| "Before you click": quote, funding, verdict, post-trade liquidation | Hawkeye `ViewOrderQuote`, `ViewFunding`, `ViewLiquidationPrice` + simulation of the real Tilt transaction | `packages/tilt-client/src/preview.ts` |
| Exact liquidation map | every Phoenix trader account (`getProgramAccounts`) + Hawkeye per trader | `packages/tilt-client/src/liqmap.ts` |
| Revenue: 1 bp builder fee | **Phoenix Flight** `ProxyInstruction`, optional route checked by the program | `programs/tilt/src/cpi.rs` (`flight_market_order`), decision #14 |

## Architecture

```
 wallet ──signs──▶ Tilt program (Pinocchio) ──CPI──▶ Phoenix Eternal ──▶ order book
                     │   │                    └─(optional) Flight proxy: 1 bp builder fee
                     │   └─ reads Hawkeye (margin, equity, liquidation) in the same tx
                     └─ Mandate account: limits, pending loosening, day start equity, net flows
 browser app (React) ─ simulates the exact tx + Hawkeye views before you click
 demo network: solana-test-validator with the real Phoenix mainnet programs + an ops service
               (oracle keeper, maker ladder, 18 ordinary traders, Flight builder, faucet)
```

## Status (honest)

- **Works, tested:** everything in the judge path, on a local validator running the **real Phoenix mainnet programs** (Eternal, Hawkeye, Ember, Flight), and on the public demo network.
- **Tests:** 42 Rust tests (23 rules unit tests; 14 invariant tests and 4 Flight tests in LiteSVM with Phoenix's own test harness; 1 contract fixture), 17 TypeScript client tests (byte-for-byte contract with the Rust side), 7 service tests, and the 18-step end-to-end script.
- **Not on mainnet.** The program is not deployed to mainnet. On mainnet a Flight builder must be onboarded by Phoenix, and the treasury key would be a real one (on the demo network the builder key is public and deterministic).
- **Demo network specifics:** a Tilt "day" lasts 10 minutes (build feature `demo-clock`), prices are moved by a demo control, funding is 0.
- **Known Phoenix constraint:** right after a deposit, Phoenix blocks collateral transfers for ~150 slots, and so Flight's fee transfer. The client then sends the order directly to Phoenix, without the fee, instead of failing (`routeOrder`).
- **Liquidation map on mainnet:** it needs an RPC that allows `getProgramAccounts` on Phoenix (to verify).

## Run it locally

Requires the Solana CLI (`solana-test-validator`, `cargo build-sbf`) and Node (tested with 24).

```bash
npm install
cd programs/tilt && cargo build-sbf --features demo-clock --sbf-out-dir target/deploy-demo && cargo test && cd ../..
services/demonet/scripts/local-validator.sh /tmp/tilt-ledger      # validator with Phoenix + Tilt
(cd services/demonet && node src/main.ts)                         # ops service on :8787 (seeds everything)
(cd app && TILT_DEV_TARGET=http://127.0.0.1:8787 npx vite)         # app on :5173
(cd services/demonet && node scripts/e2e.ts)                       # the judge path, scripted
```

## Repository

- `programs/tilt`: the on-chain program (Pinocchio), rules, invariant tests, Flight tests, contract fixture generator.
- `packages/tilt-client`: TypeScript client (instructions, decoding, Hawkeye views, preview, liquidation map).
- `services/demonet`: the demo network operator and the end-to-end script.
- `app`: the React app (`app/scripts/vercel-output.sh` builds the prebuilt Vercel output).
- `fixtures/tilt-contract.json`: the Rust ↔ TypeScript contract, generated by the Rust tests.

Program id: `TiX6EPBiwmSssTqAB3LmdfSuhsEyo25qjcXFSFAVyEy` (demo network).

## Prior work and open-source components (declared)

- **Phoenix Rise SDK** (Ellipsis Labs, MIT): Rust crates `phoenix-rise*` 0.14.0, npm `@ellipsis-labs/rise` 0.11.1, the LiteSVM test harness and the localnet fixture used to seed the demo network.
- **Rise example programs** (MIT): `example-program` (CPI and params pattern) was the starting point for `cpi.rs`; `close-position-and-withdraw` gave the Flight account order. Both are rewritten for Pinocchio.
- **Preparation spikes** (2026-12-02, before the build): PDA-owned trader account and demo network. They were ported into this repo at the first milestone.
- Everything else was written during the hackathon.

## License

MIT, see `LICENSE`.
