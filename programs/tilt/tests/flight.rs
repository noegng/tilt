//! Tilt's revenue: orders routed through Phoenix Flight carry a builder fee.
//! Flight is optional (5 accounts after the dynamic tail): without them the order
//! goes straight to Phoenix, so closing never depends on Flight.
mod common;

use common::*;
use phoenix_rise::ix::flight::{FLIGHT_PROGRAM_ID, get_flight_builder_state_address, get_flight_global_state_address};
use phoenix_rise::ix::types::{OrderFlags, Side};
use phoenix_rise_litesvm_test::{FixtureActor, SdkLocalnetContext, parse_pubkey};
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

const HUGO: &str = "taker1";
const BUILDER: &str = "splineTrader";
const FEE_BPS: u64 = 1;

fn flight_metas(b: &FixtureActor, program: Pubkey) -> Vec<AccountMeta> {
    let authority = parse_pubkey(&b.pubkey).unwrap();
    vec![
        AccountMeta::new_readonly(program, false),
        AccountMeta::new_readonly(authority, false),
        AccountMeta::new(parse_pubkey(&b.trader_account).unwrap(), false),
        AccountMeta::new_readonly(get_flight_global_state_address().unwrap(), false),
        AccountMeta::new_readonly(get_flight_builder_state_address(&authority).unwrap(), false),
    ]
}

fn via_flight(mut ixs: Vec<Instruction>, b: &FixtureActor, program: Pubkey) -> Vec<Instruction> {
    let i = ixs.iter().position(|ix| ix.program_id == program_id()).unwrap();
    ixs[i].accounts.extend(flight_metas(b, program));
    ixs
}

fn builder_collateral(c: &mut SdkLocalnetContext, b: &FixtureActor) -> i64 {
    let ta = parse_pubkey(&b.trader_account).unwrap();
    hawkeye_collateral(c, ta)
}

fn setup() -> (SdkLocalnetContext, Trader, FixtureActor) {
    let mut c = context();
    let b = c.setup_flight_builder(BUILDER, 10, FEE_BPS);
    let l = limits(500, 300, DAY, &[asset_id(&c, "BTC")]);
    let t = onboard(&mut c, HUGO, l, 10_000);
    // Flight takes its fee as a collateral transfer, which Phoenix blocks for
    // ~150 slots after a deposit (see the test below).
    after_deposit_cooldown(&mut c);
    for (sym, px) in [("BTC", 100_000.0), ("ETH", 3_500.0), ("SOL", 150.0)] {
        c.move_market_price_usd(sym, px); // fresh oracles after the warp
    }
    (c, t, b)
}

#[test]
fn right_after_a_deposit_flight_is_blocked_by_phoenix_but_the_direct_path_works() {
    let mut c = context();
    let b = c.setup_flight_builder(BUILDER, 10, FEE_BPS);
    let l = limits(500, 300, DAY, &[asset_id(&c, "BTC")]);
    let t = onboard(&mut c, HUGO, l, 10_000);
    let ixs = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 25, 101_000.0, OrderFlags::None);
    let (_, logs) = send(&mut c, via_flight(ixs.clone(), &b, FLIGHT_PROGRAM_ID)).expect_err("cooldown");
    assert!(logs.iter().any(|l| l.contains("WithdrawDepositCooldownActive")), "{}", logs.join("\n"));
    send(&mut c, ixs).unwrap_or_else(|(e, l)| panic!("direct: {e}\n{}", l.join("\n")));
}

#[test]
fn flight_builder_fee_is_paid_on_orders_through_tilt() {
    let (mut c, t, b) = setup();
    let before = builder_collateral(&mut c, &b);
    let ixs = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 2_500, 101_000.0, OrderFlags::None);
    let ok = send(&mut c, via_flight(ixs, &b, FLIGHT_PROGRAM_ID)).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    assert!(ok.logs.iter().any(|l| l.contains("Phoenix Flight")), "{}", ok.logs.join("\n"));
    let line = tilt_line(&ok.logs, "OK");
    let notional = field(line, "notional");
    let fee = builder_collateral(&mut c, &b) - before;
    let expected = notional * FEE_BPS as i64 / 10_000;
    assert!(expected > 0, "{line}");
    assert!((fee - expected).abs() * 20 <= expected, "builder got {fee}, expected ≈ {expected} (1 bp of {notional})");
}

#[test]
fn a_fake_flight_program_is_refused_before_anything_is_signed() {
    let (mut c, t, b) = setup();
    let ixs = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 25, 101_000.0, OrderFlags::None);
    let (err, logs) = send(&mut c, via_flight(ixs, &b, Pubkey::new_from_array([7; 32]))).expect_err("fake Flight");
    assert!(err.contains("IncorrectProgramId"), "{err}\n{}", logs.join("\n"));
    assert!(!logs.iter().any(|l| l.contains("Place Market Order")), "{}", logs.join("\n"));
}

#[test]
fn through_flight_the_mandate_still_refuses_and_closing_still_works() {
    let (mut c, t, b) = setup();
    let buy = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 2_500, 101_000.0, OrderFlags::None);
    send(&mut c, via_flight(buy, &b, FLIGHT_PROGRAM_ID)).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    let too_much = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 60_000, 101_000.0, OrderFlags::None);
    let (err, logs) = send(&mut c, via_flight(too_much, &b, FLIGHT_PROGRAM_ID)).expect_err("over 5x");
    assert_eq!(custom_code(&err), Some(6001), "{err}\n{}", logs.join("\n"));
    let close = order_ix(&c, &t, t.owner, "BTC", Side::Ask, 2_500, 90_000.0, OrderFlags::ReduceOnly);
    let ok = send(&mut c, via_flight(close, &b, FLIGHT_PROGRAM_ID)).unwrap_or_else(|(e, l)| panic!("close: {e}\n{}", l.join("\n")));
    assert_eq!(field(tilt_line(&ok.logs, "OK"), "reduced"), 1);
}
