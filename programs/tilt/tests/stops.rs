//! Stops against the real Phoenix programs: placed with the order, never looser than
//! the mandate, cranked by anyone, trailing only towards the price.
mod common;

use common::*;
use phoenix_rise::ix::types::{OrderFlags, Side};
use phoenix_rise_litesvm_test::SdkLocalnetContext;

fn run_ok(c: &mut SdkLocalnetContext, f: impl FnOnce(&SdkLocalnetContext) -> Vec<solana_instruction::Instruction>, label: &str) -> Sent {
    let ixs = f(c);
    send_ok(c, ixs, label)
}

fn run_err(c: &mut SdkLocalnetContext, f: impl FnOnce(&SdkLocalnetContext) -> Vec<solana_instruction::Instruction>, label: &str) -> (String, Vec<String>) {
    let ixs = f(c);
    send_err(c, ixs, label)
}

const HUGO: &str = "taker1";
const STRANGER: &str = "taker0";

fn long_btc(c: &mut SdkLocalnetContext, loss_bps: u16) -> Trader {
    let l = limits(500, loss_bps, DAY, &[asset_id(c, "BTC")]);
    let t = onboard(c, HUGO, l, 100);
    run_ok(c, |c| order_ix(c, &t, t.owner, "BTC", Side::Bid, 25, 101_000.0, OrderFlags::None), "long");
    t
}

#[test]
fn stop_is_placed_in_the_same_transaction_as_the_order() {
    let mut c = context();
    let l = limits(500, 2_000, DAY, &[asset_id(&c, "BTC")]);
    let t = onboard(&mut c, HUGO, l, 100);
    let mut ixs = order_ix(&c, &t, t.owner, "BTC", Side::Bid, 25, 101_000.0, OrderFlags::None);
    ixs.push(set_stop_ix(&c, &t, t.owner, "BTC", price_ticks(&c, "BTC", 98_000.0), 150));
    let ok = send_ok(&mut c, ixs, "order + stop");
    let line = tilt_line(&ok.logs, "STOP|event=set");
    assert_eq!(field(line, "trail_bps"), 150);
    let s = stops(&c, &t);
    let e = s.entries.iter().find(|e| e.active == 1).expect("an active stop");
    assert_eq!(e.long, 1);
    assert_eq!(e.trigger_ticks, price_ticks(&c, "BTC", 98_000.0));
}

#[test]
fn stop_looser_than_the_mandate_is_refused() {
    let mut c = context();
    // 3 %/day on $100 with ~$250 of BTC: the day locks about 1 % below the price.
    let t = long_btc(&mut c, 300);
    let (err, logs) = run_err(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", price_ticks(&c, "BTC", 95_000.0), 0)], "loose stop");
    assert_eq!(custom_code(&err), Some(6010), "{err}\n{}", logs.join("\n"));
    let cap = field(tilt_line(&logs, "REFUSED"), "cap") as u64;
    assert!(cap > price_ticks(&c, "BTC", 95_000.0), "cap {cap}");
    // At the cap itself: accepted.
    run_ok(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", cap, 0)], "stop at the cap");
}

#[test]
fn stop_on_the_wrong_side_or_without_position_is_refused() {
    let mut c = context();
    let t = long_btc(&mut c, 2_000);
    let (err, _) = run_err(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", price_ticks(&c, "BTC", 105_000.0), 0)], "stop above a long");
    assert_eq!(custom_code(&err), Some(6009), "{err}");
    let (err, _) = run_err(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "ETH", price_ticks(&c, "ETH", 1.0), 0)], "no ETH position");
    assert_eq!(custom_code(&err), Some(6011), "{err}");
}

#[test]
fn only_the_owner_sets_a_stop() {
    let mut c = context();
    let t = long_btc(&mut c, 2_000);
    let stranger = c.actor_pubkey(STRANGER);
    let (err, _) = run_err(&mut c, |c| vec![set_stop_ix(&c, &t, stranger, "BTC", price_ticks(&c, "BTC", 99_000.0), 0)], "stranger sets a stop");
    assert!(err.contains("MissingRequiredSignature") || custom_code(&err) == Some(6007), "{err}");
}

#[test]
fn anyone_can_crank_but_nothing_happens_above_the_stop() {
    let mut c = context();
    let t = long_btc(&mut c, 2_000);
    run_ok(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", price_ticks(&c, "BTC", 98_000.0), 0)], "stop");
    let trader_before = c.account_data(&t.trader_account);
    let stranger = c.actor_pubkey(STRANGER);
    let ok = run_ok(&mut c, |c| crank_stop_ix(&c, &t, stranger, "BTC"), "crank above the stop");
    tilt_line(&ok.logs, "STOP|event=kept");
    assert_eq!(c.account_data(&t.trader_account), trader_before, "position untouched");
}

#[test]
fn a_stranger_cranks_the_stop_and_the_position_is_closed() {
    let mut c = context();
    let t = long_btc(&mut c, 2_000);
    run_ok(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", price_ticks(&c, "BTC", 98_500.0), 0)], "stop");
    c.move_market_price_usd("BTC", 98_000.0);
    let stranger = c.actor_pubkey(STRANGER);
    let ok = run_ok(&mut c, |c| crank_stop_ix(&c, &t, stranger, "BTC"), "crank through the stop");
    let line = tilt_line(&ok.logs, "STOP|event=hit");
    assert_eq!(field(line, "left_lots"), 0, "{line}");
    assert_eq!(field(line, "closed_lots"), 25, "{line}");
    assert!(stops(&c, &t).entries.iter().all(|e| e.active == 0), "stop cleared once closed");
    // The account is flat: a later crank has nothing to do.
    let again = run_ok(&mut c, |c| crank_stop_ix(&c, &t, stranger, "BTC"), "crank again");
    tilt_line(&again.logs, "STOP|event=none");
}

#[test]
fn trailing_stop_moves_up_with_the_price_then_closes_on_the_way_down() {
    let mut c = context();
    let t = long_btc(&mut c, 2_000);
    let first = price_ticks(&c, "BTC", 98_000.0);
    run_ok(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", first, 100)], "trailing stop 1 %");
    let stranger = c.actor_pubkey(STRANGER);

    c.move_market_price_usd("BTC", 104_000.0);
    let up = run_ok(&mut c, |c| crank_stop_ix(&c, &t, stranger, "BTC"), "crank up");
    let trail = tilt_line(&up.logs, "STOP|event=trail");
    let moved = field(trail, "trigger") as u64;
    assert!(moved > price_ticks(&c, "BTC", 102_500.0), "follows 1 % under the best price: {trail}");

    // Back down a little (still above the stop): the stop does not move back.
    c.move_market_price_usd("BTC", 103_500.0);
    let kept = run_ok(&mut c, |c| crank_stop_ix(&c, &t, stranger, "BTC"), "crank down a little");
    assert_eq!(field(tilt_line(&kept.logs, "STOP|event=kept"), "trigger") as u64, moved);

    c.move_market_price_usd("BTC", 102_000.0);
    let hit = run_ok(&mut c, |c| crank_stop_ix(&c, &t, stranger, "BTC"), "crank through the trailed stop");
    assert_eq!(field(tilt_line(&hit.logs, "STOP|event=hit"), "left_lots"), 0);
}

#[test]
fn on_a_locked_day_a_stop_is_still_accepted() {
    let mut c = context();
    let t = long_btc(&mut c, 300);
    c.move_market_price_usd("BTC", 97_000.0);
    // Day already past its limit: any stop below the price only reduces risk.
    run_ok(&mut c, |c| vec![set_stop_ix(&c, &t, t.owner, "BTC", price_ticks(&c, "BTC", 90_000.0), 0)], "stop on a locked day");
}
