//! Tilt against the real Phoenix mainnet programs (LiteSVM + Rise fixture).
//! One test per invariant of SPEC §7. Prices: BTC starts near $100,000.
mod common;

use common::*;
use phoenix_rise::ix::types::{OrderFlags, Side};
use phoenix_rise::ix::constants::{EMBER_PROGRAM_ID, PHOENIX_PROGRAM_ID};
use phoenix_rise::ix::market_order::{MarketOrderParams, create_place_market_order_ix};
use phoenix_rise_litesvm_test::{parse_pubkey, parse_pubkeys};
use solana_compute_budget_interface::ComputeBudgetInstruction;

const HUGO: &str = "taker1";
const INTRUDER: &str = "taker0";

fn btc_mandate(c: &phoenix_rise_litesvm_test::SdkLocalnetContext) -> tilt::state::Limits {
    limits(500, 300, DAY, &[asset_id(c, "BTC")])
}

fn buy(c: &mut phoenix_rise_litesvm_test::SdkLocalnetContext, t: &Trader, lots: u64) -> Result<Sent, (String, Vec<String>)> {
    let ixs = order_ix(c, t, t.owner, "BTC", Side::Bid, lots, 101_000.0, OrderFlags::None);
    send(c, ixs)
}

#[test]
fn within_mandate_order_fills_and_reports_leverage() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    let ok = buy(&mut c, &t, 25).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    let line = tilt_line(&ok.logs, "OK");
    eprintln!("{line}\ncompute units: {}", ok.cu);
    let lev = field(line, "lev_x100");
    assert!((200..=300).contains(&lev), "25 lots ≈ $250 on $100 ≈ 2.5x, got {lev}");
    assert_eq!(field(line, "reduced"), 0);
    let m = mandate(&c, &t);
    assert!(m.day_start_equity > 99 * USDC as i64, "day starts at the first order's equity");
    assert!(ok.cu < 800_000, "CU budget: {}", ok.cu);
}

#[test]
fn i3_leverage_above_mandate_is_refused_and_rolled_back() {
    let mut c = context();
    // Loose daily loss so only the leverage rule can trigger (crossing the
    // fixture spread costs ~0.5 % of notional immediately).
    let l = limits(500, 2_000, DAY, &[asset_id(&c, "BTC")]);
    let t = onboard(&mut c, HUGO, l, 100);
    let trader_before = c.account_data(&t.trader_account);
    let mandate_before = c.account_data(&t.mandate);
    let (err, logs) = buy(&mut c, &t, 75).expect_err("7.5x on a 5x mandate");
    assert_eq!(custom_code(&err), Some(6001), "{err}");
    let line = tilt_line(&logs, "REFUSED");
    assert!(field(line, "lev_x100") > 500);
    assert_eq!(c.account_data(&t.trader_account), trader_before, "trader account untouched");
    assert_eq!(c.account_data(&t.mandate), mandate_before, "mandate untouched");
}

#[test]
fn i3_i4_daily_loss_locks_new_risk_but_never_closing_then_reopens_next_day() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    buy(&mut c, &t, 25).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    c.move_market_price_usd("BTC", 97_000.0);

    // Revenge trade: refused, with the reopening time.
    let (err, logs) = buy(&mut c, &t, 25).expect_err("loss of the day above 3 %");
    assert_eq!(custom_code(&err), Some(6002), "{err}\n{}", logs.join("\n"));
    let line = tilt_line(&logs, "REFUSED");
    assert!(field(line, "loss_bps") >= 300, "{line}");
    let reopen = field(line, "reopen");
    let m = mandate(&c, &t);
    assert_eq!(reopen, (m.day_index + 1) * tilt::rules::DAY_SECS);

    // Closing is always allowed, even locked.
    let close = order_ix(&c, &t, t.owner, "BTC", Side::Ask, 25, 90_000.0, OrderFlags::ReduceOnly);
    let ok = send(&mut c, close).unwrap_or_else(|(e, l)| panic!("close: {e}\n{}", l.join("\n")));
    assert_eq!(field(tilt_line(&ok.logs, "OK"), "reduced"), 1);
    // Still locked after closing.
    let (err, _) = buy(&mut c, &t, 5).expect_err("still locked");
    assert_eq!(custom_code(&err), Some(6002));

    // Next day: a new day starts at the first order.
    set_time(&mut c, reopen);
    c.move_market_price_usd("BTC", 97_000.0);
    let ok = buy(&mut c, &t, 5).unwrap_or_else(|(e, l)| panic!("next day: {e}\n{}", l.join("\n")));
    assert_eq!(field(tilt_line(&ok.logs, "OK"), "reduced"), 0);
    assert_eq!(mandate(&c, &t).day_index, m.day_index + 1);
}

#[test]
fn daily_threshold_rechecks_equity_after_a_same_day_recovery() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    buy(&mut c, &t, 25).expect("initial position");
    let day = mandate(&c, &t).day_index;
    c.move_market_price_usd("BTC", 97_000.0);
    let (err, _) = buy(&mut c, &t, 1).expect_err("threshold reached");
    assert_eq!(custom_code(&err), Some(6002));
    c.move_market_price_usd("BTC", 100_000.0);
    buy(&mut c, &t, 1).expect("equity has recovered inside the same day");
    assert_eq!(mandate(&c, &t).day_index, day);
}

#[test]
fn i3_leverage_refusal_is_tilts_even_beyond_phoenix_margin() {
    // 5x mandate, 100 USDC: a 30x BTC order would also fail Phoenix's own margin
    // check. Tilt refuses it first, with its own reason, before calling Phoenix.
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    let (err, logs) = buy(&mut c, &t, 300).expect_err("30x");
    assert_eq!(custom_code(&err), Some(6001), "{err}\n{}", logs.join("\n"));
    let line = tilt_line(&logs, "REFUSED");
    assert!(field(line, "lev_x100") >= 2_900, "{line}");
    assert!(!logs.iter().any(|l| l.contains("MarginInsufficient")), "Phoenix was asked to trade:\n{}", logs.join("\n"));
}

#[test]
fn i4_locked_day_refuses_new_risk_before_calling_phoenix() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    buy(&mut c, &t, 25).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    c.move_market_price_usd("BTC", 97_000.0);
    // The revenge 30x: refused for the day's loss, not for Phoenix's margin.
    let (err, logs) = buy(&mut c, &t, 300).expect_err("revenge 30x");
    assert_eq!(custom_code(&err), Some(6002), "{err}\n{}", logs.join("\n"));
    assert!(!logs.iter().any(|l| l.contains("MarginInsufficient")), "Phoenix was asked to trade:\n{}", logs.join("\n"));
}

#[test]
fn i4_locked_day_still_lets_an_unflagged_reducing_order_through() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    buy(&mut c, &t, 25).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    c.move_market_price_usd("BTC", 97_000.0);
    let sell = order_ix(&c, &t, t.owner, "BTC", Side::Ask, 10, 90_000.0, OrderFlags::None);
    let ok = send(&mut c, sell).unwrap_or_else(|(e, l)| panic!("partial close: {e}\n{}", l.join("\n")));
    assert_eq!(field(tilt_line(&ok.logs, "OK"), "reduced"), 1);
}

#[test]
fn i3_i4_market_outside_mandate_refused_but_reduce_only_allowed() {
    let mut c = context();
    let (btc, sol) = (asset_id(&c, "BTC"), asset_id(&c, "SOL"));
    let t = onboard(&mut c, HUGO, limits(500, 300, DAY, &[btc, sol]), 100);
    let sol_buy = order_ix(&c, &t, t.owner, "SOL", Side::Bid, 20, 160.0, OrderFlags::None);
    send(&mut c, sol_buy).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    // Tighten: SOL removed now (BTC kept).
    send_ok(&mut c, vec![update_limits_ix(&t, t.owner, limits(500, 300, DAY, &[btc]))], "remove SOL");
    assert!(!mandate(&c, &t).active.allows(sol));
    let again = order_ix(&c, &t, t.owner, "SOL", Side::Bid, 5, 160.0, OrderFlags::None);
    let (err, _) = send(&mut c, again).expect_err("SOL no longer allowed");
    assert_eq!(custom_code(&err), Some(6003));
    let close = order_ix(&c, &t, t.owner, "SOL", Side::Ask, 20, 100.0, OrderFlags::ReduceOnly);
    let ok = send(&mut c, close).unwrap_or_else(|(e, l)| panic!("close SOL: {e}\n{}", l.join("\n")));
    assert_eq!(field(tilt_line(&ok.logs, "OK"), "reduced"), 1);
}

#[test]
fn i1_i8_nobody_but_the_owner_can_act() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    let intruder = c.actor_pubkey(INTRUDER);
    let intruder_token = parse_pubkey(&c.actor(INTRUDER).phoenix_token_account).unwrap();

    let cases: Vec<(&str, Vec<solana_instruction::Instruction>)> = vec![
        ("order", order_ix(&c, &t, intruder, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None)),
        ("deposit", vec![deposit_ix(&c, &t, intruder, USDC)]),
        ("withdraw", vec![withdraw_ix(&c, &t, intruder, USDC, intruder_token)]),
        ("update", vec![update_limits_ix(&t, intruder, limits(5_000, 5_000, 3_600, &[l.markets[0]]))]),
    ];
    for (label, ixs) in cases {
        let (err, _) = send_err(&mut c, ixs, label);
        assert_eq!(custom_code(&err), Some(6007), "{label}: {err}");
    }
    // Re-initialising someone else's mandate address is impossible.
    let (err, _) = send_err(&mut c, vec![init_mandate_ix(&t, intruder, l)], "init");
    assert!(err.contains("InvalidSeeds"), "{err}");

    // An intruder with their own mandate cannot borrow Hugo's guard.
    let own = onboard(&mut c, INTRUDER, l, 10);
    let mut stolen = own;
    stolen.guard = t.guard;
    stolen.trader_account = t.trader_account;
    let ixs = order_ix(&c, &stolen, intruder, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None);
    let (err, _) = send_err(&mut c, ixs, "borrowed guard");
    assert!(err.contains("InvalidSeeds"), "{err}");
    // Nor point Tilt at another Phoenix account.
    let mut other = t;
    other.trader_account = c.actor_trader(INTRUDER);
    let ixs = order_ix(&c, &other, t.owner, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None);
    let (err, _) = send_err(&mut c, ixs, "other trader account");
    assert!(err.contains("InvalidSeeds"), "{err}");
}

#[test]
fn i2_the_owner_cannot_bypass_tilt_by_calling_phoenix() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    let market = c.market("BTC");
    let qd = c.fixture_mint("fakeUsdc").decimals;
    let ticks = market.price_usd_to_ticks(101_000.0, qd) + 1;
    let p = MarketOrderParams::builder()
        .trader(t.owner)
        .trader_account(t.trader_account)
        .perp_asset_map(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap())
        .orderbook(parse_pubkey(&market.orderbook).unwrap())
        .spline_collection(parse_pubkey(&market.spline).unwrap())
        .global_trader_index(parse_pubkeys(&c.fixture.addresses.global_trader_index))
        .active_trader_buffer(parse_pubkeys(&c.fixture.addresses.active_trader_buffer))
        .side(Side::Bid)
        .num_base_lots(200)
        .num_quote_lots(ticks * market.tick_size_in_quote_lots_per_base_lot * 200)
        .build()
        .unwrap();
    let direct = create_place_market_order_ix(p).unwrap();
    assert_eq!(direct.program_id, *PHOENIX_PROGRAM_ID);
    let (err, logs) = send_err(
        &mut c,
        vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000), direct.into()],
        "direct Phoenix",
    );
    assert!(err.contains("IncorrectAuthority"), "unexpected refusal: {err}");
    let displayed_log = include_str!("../../../fixtures/phoenix-authority.txt").trim_end();
    assert!(logs.iter().any(|entry| entry == displayed_log), "displayed Phoenix receipt differs from execution");
    eprintln!("direct Phoenix refused: {err}\n{}", logs.iter().rev().take(3).cloned().collect::<Vec<_>>().join("\n"));
}

#[test]
fn i5_withdrawals_only_go_to_the_owner() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    let intruder_token = parse_pubkey(&c.actor(INTRUDER).phoenix_token_account).unwrap();
    let ix = withdraw_ix(&c, &t, t.owner, 10 * USDC, intruder_token);
    let (err, _) = send_err(&mut c, vec![ix], "steal");
    assert_eq!(custom_code(&err), Some(6006), "{err}");

    after_deposit_cooldown(&mut c);
    let before = token_amount(&c, &t.owner_token);
    let ix = withdraw_ix(&c, &t, t.owner, 10 * USDC, t.owner_token);
    let ok = send_ok(&mut c, vec![ix], "withdraw");
    eprintln!("{}", tilt_line(&ok.logs, "WITHDRAW"));
    assert_eq!(token_amount(&c, &t.owner_token), before + 10 * USDC);
    assert_eq!(token_amount(&c, &t.guard_token), 0);
}

#[test]
fn i6_loosening_waits_tightening_is_immediate() {
    let mut c = context();
    let btc = asset_id(&c, "BTC");
    let t = onboard(&mut c, HUGO, limits(500, 300, DAY, &[btc]), 100);
    let t0 = now(&c);
    send_ok(&mut c, vec![update_limits_ix(&t, t.owner, limits(500, 1_000, DAY, &[btc]))], "loosen");
    let m = mandate(&c, &t);
    assert_eq!(m.active.max_daily_loss_bps, 300);
    assert_eq!(m.pending_effective_at, t0 + DAY as i64);

    // Tightening now cancels the pending loosening.
    send_ok(&mut c, vec![update_limits_ix(&t, t.owner, limits(500, 200, DAY, &[btc]))], "tighten");
    let m = mandate(&c, &t);
    assert_eq!((m.active.max_daily_loss_bps, m.pending_effective_at), (200, 0));

    // Loosen again; it only applies once the delay has elapsed.
    send_ok(&mut c, vec![update_limits_ix(&t, t.owner, limits(800, 200, DAY, &[btc]))], "loosen leverage");
    set_time(&mut c, t0 + DAY as i64 - 10);
    c.move_market_price_usd("BTC", 100_000.0);
    buy(&mut c, &t, 25).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    assert_eq!(mandate(&c, &t).active.max_leverage_x100, 500, "too early");
    set_time(&mut c, t0 + DAY as i64 + 1);
    c.move_market_price_usd("BTC", 100_000.0);
    buy(&mut c, &t, 1).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    assert_eq!(mandate(&c, &t).active.max_leverage_x100, 800, "applied after the delay");
}

#[test]
fn i7_deposits_and_withdrawals_are_not_gains_or_losses() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    buy(&mut c, &t, 5).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    deposit(&mut c, HUGO, &t, 50 * USDC);
    assert_eq!(mandate(&c, &t).day_net_flows, 50 * USDC as i64);
    after_deposit_cooldown(&mut c);
    // With an open position Phoenix needs a fresh mark price (keeper's job on the demo net).
    c.move_market_price_usd("BTC", 100_000.0);
    let ix = withdraw_ix(&c, &t, t.owner, 20 * USDC, t.owner_token);
    send_ok(&mut c, vec![ix], "withdraw");
    assert_eq!(mandate(&c, &t).day_net_flows, 30 * USDC as i64);
    let ok = buy(&mut c, &t, 5).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    assert!(field(tilt_line(&ok.logs, "OK"), "loss_bps") < 100, "flows are not losses");
}

#[test]
fn fake_hawkeye_or_phoenix_programs_are_refused() {
    let mut c = context();
    let l = btc_mandate(&c);
    let t = onboard(&mut c, HUGO, l, 100);
    for slot in [0usize, 1] {
        let mut ixs = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None);
        ixs[1].accounts[slot].pubkey = EMBER_PROGRAM_ID;
        let (err, _) = send_err(&mut c, ixs, "fake program");
        assert!(err.contains("IncorrectProgramId"), "slot {slot}: {err}");
    }
}

#[test]
fn i9_limits_out_of_bounds_are_refused() {
    let mut c = context();
    let btc = asset_id(&c, "BTC");
    let t = trader(&c, HUGO);
    let (err, _) = send_err(&mut c, vec![init_mandate_ix(&t, t.owner, limits(5_001, 300, DAY, &[btc]))], "lev");
    assert_eq!(custom_code(&err), Some(6004));
    let (err, _) = send_err(&mut c, vec![init_mandate_ix(&t, t.owner, limits(500, 300, 60, &[btc]))], "delay");
    assert_eq!(custom_code(&err), Some(6004));
    send_ok(&mut c, vec![init_mandate_ix(&t, t.owner, limits(500, 300, DAY, &[btc]))], "valid");
    let (err, _) = send_err(&mut c, vec![init_mandate_ix(&t, t.owner, limits(500, 300, DAY, &[btc]))], "twice");
    assert!(err.contains("AccountAlreadyInitialized"), "{err}");
}
