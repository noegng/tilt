//! The trader's tools against the real Phoenix programs: take-profit, trailing from 1R,
//! cooling-off after losing trades, and limit orders checked by the mandate when they fill.
mod common;

use common::*;
use phoenix_rise::ix::types::{OrderFlags, Side};
use phoenix_rise_litesvm_test::SdkLocalnetContext;
use tilt::stops::Extras;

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

fn with_cooldown(c: &SdkLocalnetContext, loss_bps: u16, losses: u8) -> tilt::state::Limits {
    let mut l = limits(500, loss_bps, DAY, &[asset_id(c, "BTC")]);
    if losses > 0 {
        (l.cooldown_losses, l.cooldown_window_secs, l.cooldown_secs) = (losses, 1_800, 900);
    }
    l
}

fn long_btc(c: &mut SdkLocalnetContext, l: tilt::state::Limits) -> Trader {
    let t = onboard(c, HUGO, l, 100);
    run_ok(c, |c| order_ix(c, &t, t.owner, "BTC", Side::Bid, 25, 101_000.0, OrderFlags::None), "long");
    t
}

#[test]
fn take_profit_closes_its_share_once_and_the_stop_keeps_the_rest() {
    let mut c = context();
    let l = with_cooldown(&c, 2_000, 0);
    let t = onboard(&mut c, HUGO, l, 100);
    run_ok(&mut c, |c| order_ix(c, &t, t.owner, "BTC", Side::Ask, 24, 99_000.0, OrderFlags::None), "short");
    let x = Extras { tp_ticks: price_ticks(&c, "BTC", 97_000.0), tp_bps: 5_000, ..Default::default() };
    run_ok(&mut c, |c| vec![set_stop_full_ix(c, &t, t.owner, "BTC", price_ticks(c, "BTC", 102_000.0), 0, x)], "stop + tp");
    let stranger = c.actor_pubkey(STRANGER);
    c.move_market_price_usd("BTC", 96_500.0);
    let tp = run_ok(&mut c, |c| crank_stop_ix(c, &t, stranger, "BTC"), "crank at the take-profit");
    let line = tilt_line(&tp.logs, "STOP|event=tp");
    // Half of 24 lots; the buy-back's quote budget includes fees, so it may fill a lot short.
    let closed = field(line, "closed_lots");
    assert!((11..=12).contains(&closed), "{line}");
    assert_eq!(field(line, "left_lots"), 24 - closed, "{line}");
    assert!(field(line, "realized") > 0, "{line}");
    let e = *stops(&c, &t).entries.iter().find(|e| e.active == 1).expect("the stop stays");
    assert_eq!(e.tp_ticks, 0, "a take-profit fires once");
    let again = run_ok(&mut c, |c| crank_stop_ix(c, &t, stranger, "BTC"), "crank again");
    tilt_line(&again.logs, "STOP|event=kept");
}

#[test]
fn trailing_waits_for_one_r_then_starts_from_breakeven() {
    let mut c = context();
    let l = with_cooldown(&c, 2_000, 0);
    let t = long_btc(&mut c, l);
    let x = Extras {
        activate_ticks: price_ticks(&c, "BTC", 102_000.0),
        breakeven_ticks: price_ticks(&c, "BTC", 100_000.0),
        ..Default::default()
    };
    run_ok(&mut c, |c| vec![set_stop_full_ix(c, &t, t.owner, "BTC", price_ticks(c, "BTC", 98_000.0), 100, x)], "stop trailing from 1R");
    let stranger = c.actor_pubkey(STRANGER);
    c.move_market_price_usd("BTC", 101_500.0);
    let before = run_ok(&mut c, |c| crank_stop_ix(c, &t, stranger, "BTC"), "under 1R");
    assert_eq!(field(tilt_line(&before.logs, "STOP|event=kept"), "trigger") as u64, price_ticks(&c, "BTC", 98_000.0));
    c.move_market_price_usd("BTC", 102_500.0);
    let after = run_ok(&mut c, |c| crank_stop_ix(c, &t, stranger, "BTC"), "past 1R");
    let trigger = field(tilt_line(&after.logs, "STOP|event=trail"), "trigger") as u64;
    assert!(trigger >= price_ticks(&c, "BTC", 100_000.0), "at least breakeven: {trigger}");
}

#[test]
fn a_take_profit_on_the_wrong_side_is_refused() {
    let mut c = context();
    let l = with_cooldown(&c, 2_000, 0);
    let t = long_btc(&mut c, l);
    let x = Extras { tp_ticks: price_ticks(&c, "BTC", 97_000.0), tp_bps: 5_000, ..Default::default() };
    let (err, _) = run_err(&mut c, |c| vec![set_stop_full_ix(c, &t, t.owner, "BTC", price_ticks(c, "BTC", 96_000.0), 0, x)], "tp under a long");
    assert_eq!(custom_code(&err), Some(6014), "{err}");
}

#[test]
fn a_losing_close_starts_the_cooling_off_new_risk_waits_closing_does_not() {
    let mut c = context();
    let l = with_cooldown(&c, 2_000, 1);
    let t = long_btc(&mut c, l);
    c.move_market_price_usd("BTC", 99_000.0);
    let close = run_ok(&mut c, |c| order_ix(c, &t, t.owner, "BTC", Side::Ask, 10, 95_000.0, OrderFlags::ReduceOnly), "close part at a loss");
    let ok = tilt_line(&close.logs, "OK");
    assert!(field(ok, "realized") < 0, "{ok}");
    let until = field(ok, "cooldown_until");
    assert!(until > now(&c), "{ok}");
    let (err, logs) = run_err(&mut c, |c| order_ix(c, &t, t.owner, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None), "revenge trade");
    assert_eq!(custom_code(&err), Some(6013), "{err}\n{}", logs.join("\n"));
    assert_eq!(field(tilt_line(&logs, "REFUSED"), "until"), until);
    // Closing the rest is always allowed.
    run_ok(&mut c, |c| order_ix(c, &t, t.owner, "BTC", Side::Ask, 15, 95_000.0, OrderFlags::ReduceOnly), "close the rest");
    // After the pause, trading resumes.
    set_time(&mut c, until + 1);
    run_ok(&mut c, |c| order_ix(c, &t, t.owner, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None), "after the pause");
}

#[test]
fn a_stop_hit_counts_as_a_losing_close() {
    let mut c = context();
    let l = with_cooldown(&c, 2_000, 1);
    let t = long_btc(&mut c, l);
    run_ok(&mut c, |c| vec![set_stop_ix(c, &t, t.owner, "BTC", price_ticks(c, "BTC", 98_500.0), 0)], "stop");
    c.move_market_price_usd("BTC", 98_000.0);
    let stranger = c.actor_pubkey(STRANGER);
    let hit = run_ok(&mut c, |c| crank_stop_ix(c, &t, stranger, "BTC"), "stop hit");
    assert!(field(tilt_line(&hit.logs, "STOP|event=hit"), "cooldown_until") > 0);
    assert!(mandate(&c, &t).cooldown_until > now(&c));
    let (err, _) = run_err(&mut c, |c| order_ix(c, &t, t.owner, "BTC", Side::Bid, 5, 101_000.0, OrderFlags::None), "right after");
    assert_eq!(custom_code(&err), Some(6013), "{err}");
}

#[test]
fn a_limit_buy_waits_then_a_stranger_fills_it_with_its_stop_held_at_the_mandate() {
    let mut c = context();
    let l = with_cooldown(&c, 300, 0);
    let t = onboard(&mut c, HUGO, l, 100);
    let limit = price_ticks(&c, "BTC", 99_500.0);
    let far_stop = price_ticks(&c, "BTC", 90_000.0);
    let placed = run_ok(&mut c, |c| vec![set_order_ix(c, &t, t.owner, "BTC", limit_order(true, 25, limit, far_stop))], "limit buy");
    tilt_line(&placed.logs, "ORDER|event=placed");
    let stranger = c.actor_pubkey(STRANGER);
    let wait = run_ok(&mut c, |c| crank_order_ix(c, &t, stranger, "BTC", 0), "price above the limit");
    tilt_line(&wait.logs, "ORDER|event=waiting");
    c.move_market_price_usd("BTC", 99_400.0);
    let fill = run_ok(&mut c, |c| crank_order_ix(c, &t, stranger, "BTC", 0), "price at the limit");
    let line = tilt_line(&fill.logs, "ORDER|event=filled");
    // Bounded by the limit fees included, so it may fill a lot short.
    assert!((24..=25).contains(&field(line, "filled_lots")), "{line}");
    let stop = field(line, "stop") as u64;
    assert!(stop > far_stop, "held at the mandate's level, not 90k: {line}");
    let e = *stops(&c, &t).entries.iter().find(|e| e.active == 1).expect("stop placed at the fill");
    assert_eq!((e.long, e.trigger_ticks), (1, stop));
    assert!(orders(&c, &t).entries.iter().all(|o| o.active == 0));
}

#[test]
fn a_limit_order_that_fills_on_a_locked_day_is_refused_and_cancelled() {
    let mut c = context();
    let l = with_cooldown(&c, 300, 0);
    let t = long_btc(&mut c, l);
    let limit = price_ticks(&c, "BTC", 97_000.0);
    run_ok(&mut c, |c| vec![set_order_ix(c, &t, t.owner, "BTC", limit_order(true, 10, limit, 0))], "buy the dip");
    c.move_market_price_usd("BTC", 96_900.0);
    let trader_before = c.account_data(&t.trader_account);
    let stranger = c.actor_pubkey(STRANGER);
    let r = run_ok(&mut c, |c| crank_order_ix(c, &t, stranger, "BTC", 0), "the dip, on a locked day");
    tilt_line(&r.logs, "ORDER|event=refused");
    assert_eq!(field(tilt_line(&r.logs, "REFUSED"), "code"), 6002);
    assert_eq!(c.account_data(&t.trader_account), trader_before, "nothing traded");
    assert!(orders(&c, &t).entries.iter().all(|o| o.active == 0), "cancelled");
}

#[test]
fn limit_orders_are_the_owners_on_allowed_markets_and_can_be_cancelled() {
    let mut c = context();
    let l = with_cooldown(&c, 300, 0);
    let t = onboard(&mut c, HUGO, l, 100);
    let (err, _) = run_err(&mut c, |c| vec![set_order_ix(c, &t, t.owner, "ETH", limit_order(true, 1, price_ticks(c, "ETH", 1.0), 0))], "ETH not allowed");
    assert_eq!(custom_code(&err), Some(6003), "{err}");
    let stranger = c.actor_pubkey(STRANGER);
    let (err, _) = run_err(&mut c, |c| vec![set_order_ix(c, &t, stranger, "BTC", limit_order(true, 1, price_ticks(c, "BTC", 99_000.0), 0))], "stranger");
    assert!(err.contains("MissingRequiredSignature") || custom_code(&err) == Some(6007), "{err}");
    let (err, _) = run_err(
        &mut c,
        |c| vec![set_order_ix(c, &t, t.owner, "BTC", limit_order(true, 1, price_ticks(c, "BTC", 99_000.0), price_ticks(c, "BTC", 99_500.0)))],
        "stop above a buy",
    );
    assert_eq!(custom_code(&err), Some(6009), "{err}");
    run_ok(&mut c, |c| vec![set_order_ix(c, &t, t.owner, "BTC", limit_order(true, 1, price_ticks(c, "BTC", 99_000.0), 0))], "place");
    let mut cancel = limit_order(true, 0, 0, 0);
    cancel.cancel = 1;
    let r = run_ok(&mut c, |c| vec![set_order_ix(c, &t, t.owner, "BTC", cancel)], "cancel");
    tilt_line(&r.logs, "ORDER|event=cancelled");
    assert!(orders(&c, &t).entries.iter().all(|o| o.active == 0));
}
