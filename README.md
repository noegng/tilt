# Tilt · A limit that follows one Phoenix account

An adult Phoenix user wants a decision made while calm to hold during a stressful session. With Tilt, the owner chooses limits in advance and assigns one account to a Solana program. Switching interfaces preserves the rule on that account. Other accounts remain independent.

[Inspect the three recorded decisions](https://tilt-umber.vercel.app/?view=receipts) · [Watch the 24-second walkthrough](app/public/tilt-walkthrough.mp4) · [Open the fake-funds simulator](https://tilt-umber.vercel.app/)

## What the judge can verify

| Same account, signed limit 5× | Outcome |
|---|---|
| An order within the mandate | Phoenix filled it. Tilt measured 0.3× leverage. |
| A second order projected at 7.8× | Tilt refused it with code 6001. |
| A request signed by the wallet and sent directly to Phoenix | Phoenix rejected the request because the wallet lacked authority on this account. |

All three receipts come from one local SOL-PERP integration run with the Phoenix binaries in LiteSVM. The read-only view works after the front loads, independently of the validator. The video records that view. In the live simulator the transaction journal shows each new result. When you open a transaction from the journal, Solana Explorer asks you to confirm the demo RPC before displaying the transaction. [Receipt generator](programs/tilt/tests/contract_fixtures.rs) · [Generated logs and account address](fixtures/tilt-contract.json)

During the hackathon we built the mandate and its atomic checks, the client, the simulator and the demo operator. Phoenix Rise supplied the protocol, reference examples and test harness. The prior-work declaration below lists the preparation spikes.

The daily loss threshold uses equity at the time of each order. New exposure can become eligible again if equity recovers within the same day. A separate, optional cooling-off timer enforces a timed pause after qualifying realized losses. The mandate permits risk reductions and withdrawal requests. Actual fills and withdrawal availability depend on Phoenix.

## Evidence of need

In a study of ten Hyperliquid contracts, manual traders accounted for 96% of liquidated volume. The paper attributes losses to execution costs, forced exits and fees. It provides context for the problem. Whether adults will repeatedly choose a binding Phoenix mandate remains an open product question. [AFT study](https://drops.dagstuhl.de/storage/00lipics/lipics-vol395-aft2026/LIPIcs.AFT.2026.36/LIPIcs.AFT.2026.36.pdf)

**What has been measured:** the [demo counter](https://tilt-umber.vercel.app/api/usage) counts wallets prepared and mandates observed, grouped by browser or automated user agent. Internal browser trials can appear in the browser total. Independent participant feedback and repeat use have yet to be verified.

## Why Solana

A risk limit in an app is a setting: the trader can switch it off, or trade somewhere else with the same account. Tilt's limit binds for two reasons, both specific to Phoenix on Solana:

- a Phoenix trader account can be **owned by a program** instead of a wallet, so the only way to trade it is through Tilt's rules;
- Phoenix exposes the **real margin and equity** to other programs **inside the same transaction**, so the rule is checked against the truth at the moment of the trade, not against a cached number.

The chart displays liquidation levels returned by Hawkeye for the accounts successfully read in a scan.

<details>
<summary>Implementation by feature and Phoenix primitive</summary>


| Feature | Phoenix primitive | Code |
|---|---|---|
| Trader account controlled by the guard PDA | Phoenix trader account owned by Tilt's `guard` PDA | `programs/tilt/src/processor.rs` (`init_mandate`) |
| Mandate checked before and after each order, in the same transaction | CPI `PlaceMarketOrder`, then **Hawkeye** `ViewMargin` and per-asset views | `processor.rs` (`place_market_order`), `rules.rs` |
| Refusal is Tilt's, not Phoenix's margin (a 20x is refused even if Phoenix would allow it) | pre-check on the order's own size and mark | `rules.rs` (`precheck`) |
| Daily loss threshold relative to starting equity plus net flows | Hawkeye equity, net flows tracked by the program | `rules.rs`, `state.rs` |
| Withdraw only to the owner's wallet | Phoenix `Withdraw` to the guard's token account, then a token transfer to the owner, both signed by the PDA | `processor.rs` (`withdraw`) |
| "Before you click": quote, funding, verdict, post-trade liquidation | Hawkeye `ViewOrderQuote`, `ViewFunding`, `ViewLiquidationPrice` + simulation of the real Tilt transaction | `packages/tilt-client/src/preview.ts` |
| Reported liquidation levels, drawn on the price chart | every Phoenix trader account (`getProgramAccounts`) + Hawkeye per trader | `packages/tilt-client/src/liqmap.ts`, `app/src/components/PriceChart.tsx` |
| Daily loss threshold price line | the program's daily-loss rule solved for price | `packages/tilt-client/src/views.ts` (`lockPriceUsd`) |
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

</details>

The operator can verify the live simulator with `API_URL=https://tilt-umber.vercel.app/api node services/demonet/scripts/e2e.ts` (30 checks).

## Verification and limits

- **December 5, previous public build.** The team recorded 29/30 E2E checks on the first attempt while a keeper action was pending, then 30/30 on retry. Later interface changes require a fresh public check.
- **December 5, local build.** 83 Rust tests passed using the cached Phoenix binaries, plus 70 client tests and 33 operator tests. Three automated passes opened the production receipts page in local WebKit at 1280, 390 and 1280 CSS pixels. Each pass inspected all three decisions. These were internal checks. Independent adoption and retention remain unmeasured.
- **Stops are Tilt's, not Phoenix's.** Phoenix has a stop-loss instruction, but its trigger instruction has no published builder and its test fixture uses a dedicated executor key; we could not make it fire on the demo network. Tilt keeps the stop in its own account and lets anyone trigger it. On the demo network a keeper in the ops service does it; on mainnet anyone could run one (no keeper is deployed).
- **Not on mainnet.** The program is not deployed to mainnet and has not been audited. On mainnet a Flight builder must be onboarded by Phoenix, and the treasury key would be a real one (on the demo network the builder key is public and deterministic).
- **Demo network specifics:** a Tilt "day" lasts 10 minutes (build feature `demo-clock`); the oracle follows the real market every 10 s (Hyperliquid's public mid prices, the venue of the study above), and the demo buttons shift it by a bounded factor (0.5x to 1.5x); if the feed is unreachable, prices freeze. Funding is 0. The demo network restarts from scratch if its validator restarts; the usage count is kept across restarts.
- **Limit orders fill "at the limit, fees included":** the order is an IOC whose quote budget is bounded by the limit, so on a thin book it can fill a lot short (seen in tests: 24 of 25 lots). It never pays more than the limit.
- **Real wallets:** discovery and signing are tested against a fake Wallet Standard wallet; Phantom **refuses** to sign on this custom network: it simulates every transaction on mainnet, where the demo accounts do not exist, and blocks it as "This dApp could be malicious" (checked by hand on 3 Dec). The demo key is the supported path; Backpack or Solflare pointed at a custom RPC are to verify.
- **Known Phoenix constraint:** right after a deposit, Phoenix blocks collateral transfers for ~150 slots, and so Flight's fee transfer. Tilt then uses its guarded Phoenix route without the Flight fee (`routeOrder`).
- **Fees:** the study above finds fees are retail's largest cost. Tilt's fee is 1 bp, and the mandate targets liquidation losses and revenge trading, not fees.
- **Liquidation map on mainnet:** it needs an RPC that allows `getProgramAccounts` on Phoenix (to verify).

## Run it locally

Requires the Solana CLI (`solana-test-validator`, `cargo build-sbf`) and Node (tested with 24).

```bash
npm install
cd programs/tilt && cargo build-sbf && cargo build-sbf --features demo-clock --sbf-out-dir target/deploy-demo && cargo test && cd ../..
services/demonet/scripts/local-validator.sh /tmp/tilt-ledger      # validator with Phoenix + Tilt
(cd services/demonet && node src/main.ts)                         # ops service on :8787 (seeds everything)
(cd app && TILT_DEV_TARGET=http://127.0.0.1:8787 npx vite)         # app on :5173
(cd services/demonet && node scripts/e2e.ts)                       # the judge path, scripted
```

The local validator resumes an existing ledger by default. To try new program binaries without losing an existing demo, launch with a new ledger directory. Passing `--reset` after the directory explicitly discards that ledger’s state.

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
