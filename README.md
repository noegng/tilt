# Tilt — set your limits cold, the program enforces them hot

**Retail traders lose on perps by breaking their own rules after a loss.** On Hyperliquid, manual traders lost **$1.11 billion in 15 months** and account for **96% of the volume liquidated**. They open in the direction of the recent move, chasing the price; being liquidated costs about 20 times the half-spread of a voluntary exit.[^1]

Hugo trades SOL perps. He has rules: never above 5x, stop for the day after losing 3%. Today he is down 3%, and he opens a 20x long "to win it back". Nothing stops him: his limits are a promise he made to himself, and the apps he uses let him change his mind in one click.

**Tilt turns those rules into a contract Hugo cannot break in the heat of the moment.** He signs his limits once, while calm: max leverage, max daily loss, allowed markets. From then on, an order that breaks them is **refused on-chain**, whether it comes from our app, a bot or a terminal. Loosening a rule only takes effect a day later; tightening is immediate; **closing a position and withdrawing his money are always allowed**. Neither Hugo nor we can switch it off on the spot.

**Live demo, 2 minutes, nothing to install:** https://tilt-umber.vercel.app/ (demo network, fake USDC, a wallet is created in your browser)

[^1]: Jia, Moallemi, Wang, Zeng (Stanford, Columbia), "Who Loses and Why? Market Microstructure of Perpetual Futures", AFT 2026, [paper](https://drops.dagstuhl.de/storage/00lipics/lipics-vol395-aft2026/LIPIcs.AFT.2026.36/LIPIcs.AFT.2026.36.pdf). On-chain data from Hyperliquid, 27 March 2025 to 30 June 2026, the 10 most traded contracts, 729,540 wallets. Phoenix has the same mechanics (an on-chain order book with leverage and liquidations); Tilt is built to measure the same behaviour there.

## Try it (judge path)

1. Open https://tilt-umber.vercel.app/. A demo wallet is created in your browser with SOL for fees and 10,000 fake USDC.
2. **My mandate**: keep 5x and 3% per day, click *Sign my mandate and deposit 1,000 USDC*. Your Phoenix account now belongs to the Tilt program, not to your wallet.
3. **The chart**: live SOL candles (the demo network follows the real market). On the price axis: the price at which **your mandate locks the day**, your liquidation, and every other Phoenix trader's liquidation stacked where it happens.
4. **Before you click**: Long, 3x. Before signing you see the expected fill on the real order book, the funding rate, Tilt's 1 bp fee, **the program's own verdict** and **your liquidation price after the order**.
5. Send it: accepted. Try 20x: **refused by the program**, and the refusal is recorded on-chain.
6. Use the demo price buttons to drop SOL. Once the day's loss passes 3%, any new risk is refused, the 20x revenge trade included. Closing still works.
7. *Bypass Tilt*: send the order straight to Phoenix with your wallet, as a tilted trader would from a terminal. **Refused too.**

## Early feedback

> To be filled with real answers only. Nothing here is invented.

| Who (perps trader, where) | Tried the demo? | Would they sign a mandate? | In their words |
|---|---|---|---|
| _pending_ | | | |
| _pending_ | | | |
| _pending_ | | | |

**Usage of the public demo**, counted by the demo server and kept apart from our own test runs (scripts and headless browsers): `GET https://tilt-umber.vercel.app/api/usage`. Counting started on 3 December 2026.

| | Demo wallets | Mandates signed |
|---|---|---|
| Visitors | _to fill from `/api/usage` at submission_ | |

## How it answers the judging question

"Could this be a real product that people will actually use?"

| What judges look for | Where | Evidence |
|---|---|---|
| A real user and a real problem | top of this page, [Early feedback](#early-feedback) | the Stanford/Columbia study (96% of liquidated volume, $1.11B lost); traders' answers and real usage counts |
| An end-to-end demo that works | [Try it](#try-it-judge-path), live link | the 19-step script below passes on the public URL; every refusal links to its transaction |
| A reason to be on Solana | [Why Solana](#why-solana) | the rule binds because a Phoenix account can be owned by a program that reads the real margin in the same transaction |
| Quality of execution | [How it works](#how-it-works), [Status](#status-honest) | 82 Rust tests, 63 client tests, 27 service tests; real Phoenix mainnet programs in tests and in the demo |

## Why Solana

A risk limit in an app is a setting: the trader can switch it off, or trade somewhere else with the same account. Tilt's limit binds for two reasons, both specific to Phoenix on Solana:

- a Phoenix trader account can be **owned by a program** instead of a wallet, so the only way to trade it is through Tilt's rules;
- Phoenix exposes the **real margin and equity** to other programs **inside the same transaction**, so the rule is checked against the truth at the moment of the trade, not against a cached number.

And because positions are on-chain, the liquidation map is exact: every trader account is read, not estimated.

## How it works

| Feature | Phoenix primitive | Code |
|---|---|---|
| Trader account owned by a program (no admin key) | Phoenix trader account owned by Tilt's `guard` PDA | `programs/tilt/src/processor.rs` (`init_mandate`) |
| Mandate checked before and after each order, in the same transaction | CPI `PlaceMarketOrder`, then **Hawkeye** `ViewMargin` and per-asset views | `processor.rs` (`place_market_order`), `rules.rs` |
| Refusal is Tilt's, not Phoenix's margin (a 20x is refused even if Phoenix would allow it) | pre-check on the order's own size and mark | `rules.rs` (`precheck`) |
| Daily loss lock that deposits cannot game | Hawkeye equity, net flows tracked by the program | `rules.rs`, `state.rs` |
| Withdraw only to the owner's wallet | Phoenix `Withdraw` to the guard's token account, then a token transfer to the owner, both signed by the PDA | `processor.rs` (`withdraw`) |
| "Before you click": quote, funding, verdict, post-trade liquidation | Hawkeye `ViewOrderQuote`, `ViewFunding`, `ViewLiquidationPrice` + simulation of the real Tilt transaction | `packages/tilt-client/src/preview.ts` |
| Exact liquidation map, drawn on the price chart | every Phoenix trader account (`getProgramAccounts`) + Hawkeye per trader | `packages/tilt-client/src/liqmap.ts`, `app/src/components/PriceChart.tsx` |
| "Mandate locks the day" price line | the program's daily-loss rule solved for price | `packages/tilt-client/src/views.ts` (`lockPriceUsd`) |
| Stop-loss placed with the order, in the same transaction: the most prudent of 1.5 × the 15-min volatility, beyond a cluster of other traders' liquidations (price often sweeps them, then turns), and the mandate's limit; the screen says which | Hawkeye `ViewMarginForAsset` (mark, position) in the program; candles and the liquidation map in the app | `programs/tilt/src/stops.rs`, `packages/tilt-client/src/stoplevel.ts`, `app/src/components/Ticket.tsx` |
| Trailing stop that only tightens, enforced on-chain; anyone can trigger it, and a trigger can only close (reduce-only, at most 3 % worse than the mark) | CPI `PlaceMarketOrder` signed by the guard PDA | `processor.rs` (`set_stop`, `crank_stop`), keeper in `services/demonet/src/stopkeeper.ts` |
| Drag the stop on the chart, within the allowed range (between the price and the mandate's limit); released, it is sent on-chain | `set_stop` | `app/src/components/PriceChart.tsx` (`StopHandle`) |
| Size from the risk: the stop comes from the market, the size makes a stop-out cost what you chose (capped by what is left of today's loss limit and by the mandate's leverage) | Hawkeye equity, the mandate's limits | `packages/tilt-client/src/sizing.ts`, `app/src/components/Ticket.tsx` |
| Take-profit in R (1.5R, 2R, 3R) or at any price, on all or half of the position, fired once; the stop keeps protecting the rest. Dragged on the chart or moved in Positions like the stop | `crank_stop` closes the share, reduce-only, at most 1 % worse than the mark | `programs/tilt/src/stops.rs` (`Crank::TakeProfit`) |
| Trailing from +1R: the stop stays put until the price has moved one stop distance, then jumps to breakeven and follows | on-chain activation price and breakeven in the stop entry | `stops.rs` (`activate_ticks`, `breakeven_ticks`) |
| **Limit orders kept by Tilt**, not on the book: when the price reaches the limit, anyone triggers them and the program checks the mandate **at that moment** (day lock, cooling-off, leverage), fills with the stop chosen at entry (held at the mandate's limit if needed), or cancels and records the refusal | CPI `PlaceMarketOrder` (IOC bounded by the limit) signed by the guard; a resting Phoenix order would fill later without Tilt looking | `programs/tilt/src/orders.rs`, `processor.rs` (`set_order`, `crank_order`) |
| **Cooling-off** chosen in the mandate: after N losing closes within 30 min (by hand, by a stop or a take-profit), the program refuses new risk for 15 min or 1 h; closing stays allowed. Softening it waits for the loosening delay | realized PnL read from Hawkeye before and after each reduction | `rules.rs` (`record_close`, `cooling_off`) |
| Trade record read on-chain: realized PnL, win rate, average win and loss, stops and take-profits hit, and the orders Tilt refused, by reason | the logs of every transaction that touched the mandate | `packages/tilt-client/src/stats.ts` |
| Your own wallet (Phantom, Backpack, Solflare) or the demo key | Wallet Standard `solana:signTransaction`, no extra dependency; the wallet only signs | `packages/tilt-client/src/walletstd.ts` |
| Partial close (25 / 50 %), close, close all in one transaction; pro mode with keyboard shortcuts | reduce-only market orders | `app/src/useTilt.ts` |
| Revenue: 1 bp builder fee | **Phoenix Flight** `ProxyInstruction`, optional route checked by the program | `programs/tilt/src/cpi.rs` (`flight_market_order`) |

```
 wallet ──signs──▶ Tilt program (Pinocchio) ──CPI──▶ Phoenix Eternal ──▶ order book
                     │   │                    └─(optional) Flight proxy: 1 bp builder fee
                     │   └─ reads Hawkeye (margin, equity, liquidation) in the same tx
                     └─ Mandate account: limits, pending loosening, day start equity, net flows
 browser app (React, on Vercel) ─ simulates the exact tx + Hawkeye views before you click
 demo network: solana-test-validator with the real Phoenix mainnet programs + an ops service
               (oracle following the real market, maker ladder, 18 ordinary traders, Flight builder, faucet, usage count)
```

The whole judge path is also a script: `API_URL=https://tilt-umber.vercel.app/api node services/demonet/scripts/e2e.ts` (30 checks).

## Status (honest)

- **Works, tested:** everything in the judge path, on a local validator running the **real Phoenix mainnet programs** (Eternal, Hawkeye, Ember, Flight), and on the public demo network.
- **Tests:** 82 Rust tests (rules, stops and orders unit tests; invariant, stop, take-profit, cooling-off, limit-order and Flight tests in LiteSVM with Phoenix's own test harness; 1 contract fixture), 63 TypeScript client tests (byte-for-byte contract with the Rust side, stop level, sizing, stats, wallet adapter), 27 service tests, and the end-to-end script (30 checks).
- **Stops are Tilt's, not Phoenix's.** Phoenix has a stop-loss instruction, but its trigger instruction has no published builder and its test fixture uses a dedicated executor key; we could not make it fire on the demo network. Tilt keeps the stop in its own account and lets anyone trigger it. On the demo network a keeper in the ops service does it; on mainnet anyone could run one (no keeper is deployed).
- **Not on mainnet.** The program is not deployed to mainnet and has not been audited. On mainnet a Flight builder must be onboarded by Phoenix, and the treasury key would be a real one (on the demo network the builder key is public and deterministic).
- **Demo network specifics:** a Tilt "day" lasts 10 minutes (build feature `demo-clock`); the oracle follows the real market every 10 s (Hyperliquid's public mid prices, the venue of the study above), and the demo buttons shift it by a bounded factor (0.5x to 1.5x); if the feed is unreachable, prices freeze. Funding is 0. The demo network restarts from scratch if its validator restarts; the usage count is kept across restarts.
- **Limit orders fill "at the limit, fees included":** the order is an IOC whose quote budget is bounded by the limit, so on a thin book it can fill a lot short (seen in tests: 24 of 25 lots). It never pays more than the limit.
- **Real wallets:** discovery and signing are tested against a fake Wallet Standard wallet; Phantom **refuses** to sign on this custom network: it simulates every transaction on mainnet, where the demo accounts do not exist, and blocks it as "This dApp could be malicious" (checked by hand on 3 Dec). The demo key is the supported path; Backpack or Solflare pointed at a custom RPC are to verify.
- **Known Phoenix constraint:** right after a deposit, Phoenix blocks collateral transfers for ~150 slots, and so Flight's fee transfer. The client then sends the order directly to Phoenix, without the fee, instead of failing (`routeOrder`).
- **Fees:** the study above finds fees are retail's largest cost. Tilt's fee is 1 bp, and the mandate targets liquidation losses and revenge trading, not fees.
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
- `services/demonet`: the demo network operator, usage count and the end-to-end script.
- `app`: the React app (`app/scripts/vercel-output.sh` builds the prebuilt Vercel output).
- `fixtures/tilt-contract.json`: the Rust ↔ TypeScript contract, generated by the Rust tests.

Program id: `TiX6EPBiwmSssTqAB3LmdfSuhsEyo25qjcXFSFAVyEy` (demo network).

## Prior work and open-source components (declared)

- **Phoenix Rise SDK** (Ellipsis Labs, MIT): Rust crates `phoenix-rise*` 0.14.0, npm `@ellipsis-labs/rise` 0.11.1, the LiteSVM test harness and the localnet fixture used to seed the demo network.
- **TradingView Lightweight Charts** (Apache-2.0) for the price chart; candles and live prices from Hyperliquid's public info API.
- **Rise example programs** (MIT): `example-program` (CPI and params pattern) was the starting point for `cpi.rs`; `close-position-and-withdraw` gave the Flight account order. Both are rewritten for Pinocchio.
- **Preparation spikes** (2026-12-02, before the build): PDA-owned trader account and demo network. They were ported into this repo at the first milestone.
- Everything else was written during the hackathon.

## License

MIT, see `LICENSE`.
