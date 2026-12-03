//! Pure mandate rules (no Solana calls): unit-tested natively.

use crate::error::TiltError;
use crate::state::{Limits, MAX_COOLDOWN_LOSSES, MAX_MARKETS, Mandate};

#[cfg(feature = "demo-clock")]
pub const DAY_SECS: i64 = 600;
#[cfg(not(feature = "demo-clock"))]
pub const DAY_SECS: i64 = 86_400;

#[cfg(feature = "demo-clock")]
pub const MIN_LOOSEN_DELAY_SECS: u32 = 60;
#[cfg(not(feature = "demo-clock"))]
pub const MIN_LOOSEN_DELAY_SECS: u32 = 3_600;

pub const MAX_LOOSEN_DELAY_SECS: u32 = 30 * 86_400;
pub const MIN_LEVERAGE_X100: u16 = 100;
pub const MAX_LEVERAGE_X100: u16 = 5_000;
pub const MIN_DAILY_LOSS_BPS: u16 = 50;
pub const MAX_DAILY_LOSS_BPS: u16 = 5_000;
pub const MIN_COOLDOWN_SECS: u32 = 60;
pub const MAX_COOLDOWN_SECS: u32 = 86_400;

pub fn validate_limits(l: &Limits) -> Result<(), TiltError> {
    let lev_ok = (MIN_LEVERAGE_X100..=MAX_LEVERAGE_X100).contains(&l.max_leverage_x100);
    let loss_ok = (MIN_DAILY_LOSS_BPS..=MAX_DAILY_LOSS_BPS).contains(&l.max_daily_loss_bps);
    let delay_ok = (MIN_LOOSEN_DELAY_SECS..=MAX_LOOSEN_DELAY_SECS).contains(&l.loosen_delay_secs);
    let count = l.market_count as usize;
    let count_ok = (1..=MAX_MARKETS).contains(&count);
    if !(lev_ok && loss_ok && delay_ok && count_ok) {
        return Err(TiltError::InvalidLimits);
    }
    let ids = l.market_ids();
    for (i, a) in ids.iter().enumerate() {
        if ids[i + 1..].contains(a) {
            return Err(TiltError::InvalidLimits);
        }
    }
    if l.markets[count..].iter().any(|&m| m != 0) {
        return Err(TiltError::InvalidLimits);
    }
    let secs = MIN_COOLDOWN_SECS..=MAX_COOLDOWN_SECS;
    let cooldown_ok = if l.cooldown_losses == 0 {
        l.cooldown_window_secs == 0 && l.cooldown_secs == 0
    } else {
        l.cooldown_losses as usize <= MAX_COOLDOWN_LOSSES
            && secs.contains(&l.cooldown_window_secs)
            && secs.contains(&l.cooldown_secs)
    };
    if !cooldown_ok {
        return Err(TiltError::InvalidLimits);
    }
    Ok(())
}

/// The cooling-off rule of `new` is at least as strict as `cur`'s: on where it was off,
/// or fewer losses needed, over a window at least as long, for a pause at least as long.
fn cooldown_tighter_or_equal(new: &Limits, cur: &Limits) -> bool {
    if new.cooldown_losses == 0 {
        return cur.cooldown_losses == 0;
    }
    cur.cooldown_losses == 0
        || (new.cooldown_losses <= cur.cooldown_losses
            && new.cooldown_window_secs >= cur.cooldown_window_secs
            && new.cooldown_secs >= cur.cooldown_secs)
}

/// A position was reduced with this realized PnL (quote lots). A loss is remembered; once
/// `cooldown_losses` of them fall within the window, new risk is refused for `cooldown_secs`.
/// Returns the end of the cooling-off it started, if any.
pub fn record_close(m: &mut Mandate, now: i64, realized: i64) -> Option<i64> {
    let l = m.active;
    if realized >= 0 || l.cooldown_losses == 0 {
        return None;
    }
    m.loss_times.rotate_right(1);
    // 0 marks an empty slot; a close at time 0 (only in tests) is stored as 1.
    m.loss_times[0] = now.max(1);
    let recent = m
        .loss_times
        .iter()
        .filter(|&&t| t != 0 && now - t <= l.cooldown_window_secs as i64)
        .count();
    if recent >= l.cooldown_losses as usize {
        m.cooldown_until = now + l.cooldown_secs as i64;
        m.loss_times = [0; MAX_COOLDOWN_LOSSES];
        return Some(m.cooldown_until);
    }
    None
}

/// End of the current cooling-off, if new risk is refused now.
pub fn cooling_off(m: &Mandate, now: i64) -> Option<i64> {
    (now < m.cooldown_until).then_some(m.cooldown_until)
}

/// Realized PnL of closing `closed_lots` out of `lots_before`, pro rata of the unrealized PnL.
pub fn realized_share(unrealized_before: i64, lots_before: u64, closed_lots: u64) -> i64 {
    if lots_before == 0 {
        return 0;
    }
    (unrealized_before as i128 * closed_lots.min(lots_before) as i128 / lots_before as i128) as i64
}

pub fn day_index(now: i64) -> i64 {
    now.div_euclid(DAY_SECS)
}

/// Promote the pending limits once their delay has elapsed.
pub fn apply_pending(m: &mut Mandate, now: i64) {
    if m.pending_effective_at != 0 && now >= m.pending_effective_at {
        m.active = m.pending;
        m.pending = Limits::default();
        m.pending_effective_at = 0;
    }
}

/// Add every market of `l` to the append-only tracked set.
pub fn track_markets(m: &mut Mandate, l: &Limits) -> Result<(), TiltError> {
    for &id in l.market_ids() {
        if !m.tracked_ids().contains(&id) {
            let n = m.tracked_count as usize;
            if n >= MAX_MARKETS {
                return Err(TiltError::InvalidLimits);
            }
            m.tracked[n] = id;
            m.tracked_count += 1;
        }
    }
    Ok(())
}

/// Ulysses contract: tightening applies now, loosening waits. Any update
/// replaces whatever was pending. The delay used is the stricter (longer) of
/// the current and requested delays.
pub fn update_limits(m: &mut Mandate, new: &Limits, now: i64) -> Result<(), TiltError> {
    validate_limits(new)?;
    apply_pending(m, now);
    let cur = m.active;

    let mut immediate = cur;
    if new.max_leverage_x100 <= cur.max_leverage_x100 {
        immediate.max_leverage_x100 = new.max_leverage_x100;
    }
    if new.max_daily_loss_bps <= cur.max_daily_loss_bps {
        immediate.max_daily_loss_bps = new.max_daily_loss_bps;
    }
    if new.loosen_delay_secs >= cur.loosen_delay_secs {
        immediate.loosen_delay_secs = new.loosen_delay_secs;
    }
    if cooldown_tighter_or_equal(new, &cur) {
        immediate.cooldown_losses = new.cooldown_losses;
        immediate.cooldown_window_secs = new.cooldown_window_secs;
        immediate.cooldown_secs = new.cooldown_secs;
    }
    // Markets: the intersection applies now; additions wait.
    let mut kept = [0u32; MAX_MARKETS];
    let mut k = 0;
    for &id in cur.market_ids() {
        if new.allows(id) {
            kept[k] = id;
            k += 1;
        }
    }
    if k == 0 {
        // A mandate always keeps at least one market: keep the current set
        // until the requested one takes effect.
        immediate.markets = cur.markets;
        immediate.market_count = cur.market_count;
    } else {
        immediate.markets = kept;
        immediate.market_count = k as u8;
    }

    track_markets(m, new)?;
    m.active = immediate;
    if normalize(&immediate) == normalize(new) {
        m.pending = Limits::default();
        m.pending_effective_at = 0;
    } else {
        m.pending = *new;
        m.pending_effective_at = now + immediate.loosen_delay_secs as i64;
    }
    Ok(())
}

/// Market order compares as a set.
fn normalize(l: &Limits) -> Limits {
    let mut out = *l;
    let n = l.market_count as usize;
    out.markets[..n].sort_unstable();
    out
}

/// Margin snapshot read from Hawkeye (quote lots).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub equity: i64,
    pub initial_margin: u64,
    /// Sum of |position value| over tracked markets.
    pub notional: u64,
}

/// Start a new trading day at the first order of the day.
pub fn roll_day(m: &mut Mandate, now: i64, equity_pre: i64) {
    let today = day_index(now);
    if m.day_index != today {
        m.day_index = today;
        m.day_start_equity = equity_pre;
        m.day_net_flows = 0;
    }
}

/// Deposits and withdrawals are neither gains nor losses.
pub fn record_flow(m: &mut Mandate, now: i64, delta: i64) {
    if m.day_index == day_index(now) {
        m.day_net_flows = m.day_net_flows.saturating_add(delta);
    }
}

/// Loss of the day in bps of (starting equity + net flows); 10 000 if that base is not positive.
pub fn loss_bps(m: &Mandate, equity: i64) -> u64 {
    let base = m.day_start_equity as i128 + m.day_net_flows as i128;
    if base <= 0 {
        return 10_000;
    }
    let loss = base - equity as i128;
    if loss <= 0 {
        return 0;
    }
    (loss * 10_000 / base) as u64
}

/// Leverage x100 (u64::MAX when equity is not positive and there is exposure).
pub fn leverage_x100(s: &Snapshot) -> u64 {
    if s.notional == 0 {
        return 0;
    }
    if s.equity <= 0 {
        return u64::MAX;
    }
    (s.notional as u128 * 100 / s.equity as u128).min(u64::MAX as u128) as u64
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Allowed. `reduced` = the order did not add risk (always allowed).
    Allowed { lev_x100: u64, loss_bps: u64, reduced: bool },
    DailyLoss { loss_bps: u64, limit_bps: u64, reopen_at: i64 },
    Leverage { lev_x100: u64, limit_x100: u64 },
    /// Too many losing closes in a short time: new risk waits until `until`.
    CoolingOff { until: i64 },
}

pub fn evaluate(m: &Mandate, pre: &Snapshot, post: &Snapshot, now: i64) -> Verdict {
    let loss = loss_bps(m, post.equity);
    let lev = leverage_x100(post);
    if post.initial_margin <= pre.initial_margin && post.notional <= pre.notional {
        return Verdict::Allowed { lev_x100: lev, loss_bps: loss, reduced: true };
    }
    if let Some(until) = cooling_off(m, now) {
        return Verdict::CoolingOff { until };
    }
    let limit_loss = m.active.max_daily_loss_bps as u64;
    if loss >= limit_loss {
        return Verdict::DailyLoss {
            loss_bps: loss,
            limit_bps: limit_loss,
            reopen_at: (m.day_index + 1) * DAY_SECS,
        };
    }
    let limit_lev = m.active.max_leverage_x100 as u64;
    let over = post.equity <= 0
        || post.notional as u128 * 100 > limit_lev as u128 * post.equity as u128;
    if over {
        return Verdict::Leverage { lev_x100: lev, limit_x100: limit_lev };
    }
    Verdict::Allowed { lev_x100: lev, loss_bps: loss, reduced: false }
}

/// What an order would do to its market's position, known before calling Phoenix.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Intent {
    /// Signed base lots held in the order's market before the order.
    pub base_lots_pre: i64,
    /// Signed base lots of the order (+ bid, - ask).
    pub order_lots: i64,
    /// Quote lots per base lot at the mark price (mark ticks x tick size).
    pub mark_per_lot: u64,
    /// |position value| of that market before the order, as counted in `pre.notional`.
    pub value_pre: u64,
}

/// Before calling Phoenix, refuse what is already certain to break the mandate if the
/// order fills completely: new risk while the day is locked, or leverage over the limit.
/// Orders that do not grow the position go to the post-trade check (closing is always allowed).
/// Never stricter than `evaluate` for a full fill: same rules, pre-trade equity (higher).
pub fn precheck(m: &Mandate, pre: &Snapshot, i: &Intent, now: i64) -> Option<Verdict> {
    let after = i.base_lots_pre.saturating_add(i.order_lots);
    if after.unsigned_abs() <= i.base_lots_pre.unsigned_abs() {
        return None;
    }
    if let Some(until) = cooling_off(m, now) {
        return Some(Verdict::CoolingOff { until });
    }
    let loss = loss_bps(m, pre.equity);
    let limit_loss = m.active.max_daily_loss_bps as u64;
    if loss >= limit_loss {
        return Some(Verdict::DailyLoss {
            loss_bps: loss,
            limit_bps: limit_loss,
            reopen_at: (m.day_index + 1) * DAY_SECS,
        });
    }
    let value_after = (after.unsigned_abs() as u128 * i.mark_per_lot as u128).min(u64::MAX as u128) as u64;
    let est = Snapshot {
        equity: pre.equity,
        initial_margin: pre.initial_margin,
        notional: pre.notional.saturating_sub(i.value_pre).saturating_add(value_after),
    };
    let limit_lev = m.active.max_leverage_x100 as u64;
    let over = est.equity <= 0 || est.notional as u128 * 100 > limit_lev as u128 * est.equity as u128;
    if over {
        return Some(Verdict::Leverage { lev_x100: leverage_x100(&est), limit_x100: limit_lev });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const SOL: u32 = 2;
    const BTC: u32 = 0;

    fn limits(lev: u16, loss: u16, delay: u32, markets: &[u32]) -> Limits {
        let mut l = Limits {
            max_leverage_x100: lev,
            max_daily_loss_bps: loss,
            loosen_delay_secs: delay,
            market_count: markets.len() as u8,
            markets: [0; MAX_MARKETS],
            ..Default::default()
        };
        l.markets[..markets.len()].copy_from_slice(markets);
        l
    }

    fn mandate(l: Limits) -> Mandate {
        let mut m = Mandate { active: l, day_index: -1, ..Default::default() };
        track_markets(&mut m, &l).unwrap();
        m
    }

    const DAY: u32 = 86_400;

    #[test]
    fn bounds_are_enforced_at_the_edges() {
        assert!(validate_limits(&limits(500, 300, DAY, &[SOL])).is_ok());
        assert!(validate_limits(&limits(MIN_LEVERAGE_X100, 300, DAY, &[SOL])).is_ok());
        assert!(validate_limits(&limits(MIN_LEVERAGE_X100 - 1, 300, DAY, &[SOL])).is_err());
        assert!(validate_limits(&limits(MAX_LEVERAGE_X100, 300, DAY, &[SOL])).is_ok());
        assert!(validate_limits(&limits(MAX_LEVERAGE_X100 + 1, 300, DAY, &[SOL])).is_err());
        assert!(validate_limits(&limits(500, MIN_DAILY_LOSS_BPS - 1, DAY, &[SOL])).is_err());
        assert!(validate_limits(&limits(500, MAX_DAILY_LOSS_BPS + 1, DAY, &[SOL])).is_err());
        assert!(validate_limits(&limits(500, 300, MIN_LOOSEN_DELAY_SECS - 1, &[SOL])).is_err());
        assert!(validate_limits(&limits(500, 300, MIN_LOOSEN_DELAY_SECS, &[SOL])).is_ok());
        assert!(validate_limits(&limits(500, 300, MAX_LOOSEN_DELAY_SECS + 1, &[SOL])).is_err());
        assert!(validate_limits(&limits(500, 300, DAY, &[])).is_err());
        assert!(validate_limits(&limits(500, 300, DAY, &[SOL, SOL])).is_err());
        let mut junk = limits(500, 300, DAY, &[SOL]);
        junk.markets[3] = 7;
        assert!(validate_limits(&junk).is_err());
    }

    #[test]
    fn tightening_is_immediate_and_clears_pending() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL, BTC]));
        update_limits(&mut m, &limits(300, 200, DAY, &[SOL]), 1_000).unwrap();
        assert_eq!(m.active, limits(300, 200, DAY, &[SOL]));
        assert_eq!(m.pending_effective_at, 0);
        // BTC stays tracked: an open BTC position is still counted.
        assert!(m.tracked_ids().contains(&BTC));
    }

    #[test]
    fn loosening_waits_for_the_active_delay() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        update_limits(&mut m, &limits(500, 1_000, DAY, &[SOL]), 1_000).unwrap();
        assert_eq!(m.active.max_daily_loss_bps, 300, "loosening must not apply now");
        assert_eq!(m.pending_effective_at, 1_000 + DAY as i64);
        apply_pending(&mut m, 1_000 + DAY as i64 - 1);
        assert_eq!(m.active.max_daily_loss_bps, 300);
        apply_pending(&mut m, 1_000 + DAY as i64);
        assert_eq!(m.active.max_daily_loss_bps, 1_000);
        assert_eq!(m.pending_effective_at, 0);
    }

    #[test]
    fn shortening_the_delay_is_itself_delayed() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        update_limits(&mut m, &limits(500, 300, 3_600, &[SOL]), 0).unwrap();
        assert_eq!(m.active.loosen_delay_secs, DAY);
        assert_eq!(m.pending_effective_at, DAY as i64);
    }

    #[test]
    fn mixed_update_tightens_now_and_loosens_later() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        // Loss tighter (200), leverage looser (1000), BTC added.
        update_limits(&mut m, &limits(1_000, 200, DAY, &[SOL, BTC]), 50).unwrap();
        assert_eq!(m.active, limits(500, 200, DAY, &[SOL]));
        assert_eq!(m.pending, limits(1_000, 200, DAY, &[SOL, BTC]));
        assert_eq!(m.pending_effective_at, 50 + DAY as i64);
    }

    #[test]
    fn a_new_update_cancels_the_pending_one() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        update_limits(&mut m, &limits(500, 1_000, DAY, &[SOL]), 0).unwrap();
        assert_ne!(m.pending_effective_at, 0);
        update_limits(&mut m, &limits(500, 200, DAY, &[SOL]), 10).unwrap();
        assert_eq!(m.active.max_daily_loss_bps, 200);
        assert_eq!(m.pending_effective_at, 0, "the loosening was cancelled");
    }

    #[test]
    fn longer_delay_applies_to_simultaneous_loosening() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        update_limits(&mut m, &limits(500, 1_000, 2 * DAY, &[SOL]), 0).unwrap();
        assert_eq!(m.active.loosen_delay_secs, 2 * DAY);
        assert_eq!(m.pending_effective_at, 2 * DAY as i64);
    }

    #[test]
    fn tracked_set_is_bounded() {
        let mut m = mandate(limits(500, 300, DAY, &[0, 1, 2, 3]));
        assert!(update_limits(&mut m, &limits(500, 300, DAY, &[4]), 0).is_err());
    }

    #[test]
    fn day_starts_at_first_order_and_ignores_earlier_flows() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        let now = 10 * DAY_SECS + 5;
        record_flow(&mut m, now, 1_000); // before the first order: ignored
        assert_eq!(m.day_net_flows, 0);
        roll_day(&mut m, now, 10_000);
        assert_eq!((m.day_index, m.day_start_equity), (10, 10_000));
        record_flow(&mut m, now + 1, 500);
        record_flow(&mut m, now + 2, -200);
        assert_eq!(m.day_net_flows, 300);
        roll_day(&mut m, now + 3, 1);
        assert_eq!(m.day_start_equity, 10_000, "same day: no reset");
        roll_day(&mut m, 11 * DAY_SECS, 9_000);
        assert_eq!((m.day_index, m.day_start_equity, m.day_net_flows), (11, 9_000, 0));
    }

    #[test]
    fn flows_are_not_losses() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        roll_day(&mut m, 0, 10_000);
        record_flow(&mut m, 1, -4_000); // withdraw 40 %
        assert_eq!(loss_bps(&m, 6_000), 0);
        assert_eq!(loss_bps(&m, 5_820), 300);
    }

    fn day_started(equity: i64) -> Mandate {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        roll_day(&mut m, 0, equity);
        m
    }

    #[test]
    fn within_mandate_is_allowed() {
        let m = day_started(10_000);
        let pre = Snapshot { equity: 10_000, initial_margin: 0, notional: 0 };
        let post = Snapshot { equity: 9_990, initial_margin: 1_500, notional: 30_000 };
        assert_eq!(
            evaluate(&m, &pre, &post, 0),
            Verdict::Allowed { lev_x100: 300, loss_bps: 10, reduced: false }
        );
    }

    #[test]
    fn leverage_above_mandate_is_refused() {
        let m = day_started(10_000);
        let pre = Snapshot { equity: 10_000, initial_margin: 0, notional: 0 };
        let post = Snapshot { equity: 9_990, initial_margin: 9_000, notional: 199_800 };
        assert_eq!(
            evaluate(&m, &pre, &post, 0),
            Verdict::Leverage { lev_x100: 2_000, limit_x100: 500 }
        );
    }

    #[test]
    fn daily_loss_locks_new_risk_until_next_day() {
        let m = day_started(10_000);
        let pre = Snapshot { equity: 9_690, initial_margin: 0, notional: 0 };
        let post = Snapshot { equity: 9_689, initial_margin: 100, notional: 2_000 };
        assert_eq!(
            evaluate(&m, &pre, &post, 0),
            Verdict::DailyLoss { loss_bps: 311, limit_bps: 300, reopen_at: DAY_SECS }
        );
    }

    #[test]
    fn reducing_risk_is_always_allowed() {
        let m = day_started(10_000);
        // Deep in loss and above leverage, the order only reduces exposure.
        let pre = Snapshot { equity: 1_000, initial_margin: 5_000, notional: 100_000 };
        let post = Snapshot { equity: 900, initial_margin: 2_000, notional: 40_000 };
        assert!(matches!(evaluate(&m, &pre, &post, 0), Verdict::Allowed { reduced: true, .. }));
        // Negative equity: closing still allowed.
        let pre = Snapshot { equity: -50, initial_margin: 5_000, notional: 100_000 };
        let post = Snapshot { equity: -60, initial_margin: 0, notional: 0 };
        assert!(matches!(evaluate(&m, &pre, &post, 0), Verdict::Allowed { reduced: true, .. }));
    }

    #[test]
    fn flipping_a_position_is_new_risk() {
        let m = day_started(10_000);
        let pre = Snapshot { equity: 10_000, initial_margin: 1_000, notional: 20_000 };
        let post = Snapshot { equity: 9_990, initial_margin: 5_000, notional: 40_000 };
        assert!(matches!(evaluate(&m, &pre, &post, 0), Verdict::Allowed { reduced: false, .. }));
        let post_big = Snapshot { equity: 9_990, initial_margin: 9_000, notional: 60_000 };
        let lev = evaluate(&m, &pre, &post_big, 0);
        assert!(matches!(lev, Verdict::Leverage { .. }));
    }

    #[test]
    fn non_positive_equity_refuses_new_risk() {
        let m = day_started(10_000);
        let pre = Snapshot { equity: 0, initial_margin: 0, notional: 0 };
        let post = Snapshot { equity: -1, initial_margin: 10, notional: 100 };
        assert!(matches!(evaluate(&m, &pre, &post, 0), Verdict::DailyLoss { .. }));
    }

    #[test]
    fn precheck_refuses_a_flat_order_over_the_leverage_limit() {
        let m = day_started(1_000);
        let pre = Snapshot { equity: 1_000, initial_margin: 0, notional: 0 };
        let i = Intent { base_lots_pre: 0, order_lots: 60, mark_per_lot: 100, value_pre: 0 };
        assert_eq!(precheck(&m, &pre, &i, 0), Some(Verdict::Leverage { lev_x100: 600, limit_x100: 500 }));
        let ok = Intent { order_lots: 50, ..i };
        assert_eq!(precheck(&m, &pre, &ok, 0), None, "exactly 5x is allowed");
    }

    #[test]
    fn precheck_counts_the_existing_position_once() {
        let m = day_started(1_000);
        let pre = Snapshot { equity: 1_000, initial_margin: 0, notional: 3_000 };
        let i = Intent { base_lots_pre: 30, order_lots: 30, mark_per_lot: 100, value_pre: 3_000 };
        assert_eq!(precheck(&m, &pre, &i, 0), Some(Verdict::Leverage { lev_x100: 600, limit_x100: 500 }));
    }

    #[test]
    fn precheck_refuses_new_risk_when_the_day_is_locked() {
        let m = day_started(1_000);
        let pre = Snapshot { equity: 960, initial_margin: 0, notional: 1_000 };
        let i = Intent { base_lots_pre: 10, order_lots: 1, mark_per_lot: 100, value_pre: 1_000 };
        assert_eq!(precheck(&m, &pre, &i, 0), Some(Verdict::DailyLoss { loss_bps: 400, limit_bps: 300, reopen_at: DAY_SECS }));
    }

    #[test]
    fn precheck_leaves_reducing_orders_to_the_post_trade_check() {
        let m = day_started(1_000);
        let locked = Snapshot { equity: 900, initial_margin: 0, notional: 5_000 };
        for order_lots in [-10, -50, -100] {
            let i = Intent { base_lots_pre: 50, order_lots, mark_per_lot: 100, value_pre: 5_000 };
            assert_eq!(precheck(&m, &locked, &i, 0), None, "{order_lots}");
        }
        // Flipping to a bigger short is new risk.
        let flip = Intent { base_lots_pre: 50, order_lots: -101, mark_per_lot: 100, value_pre: 5_000 };
        assert!(matches!(precheck(&m, &locked, &flip, 0), Some(Verdict::DailyLoss { .. })));
    }

    fn with_cooldown(losses: u8, window: u32, pause: u32) -> Mandate {
        let mut l = limits(500, 300, DAY, &[SOL]);
        l.cooldown_losses = losses;
        l.cooldown_window_secs = window;
        l.cooldown_secs = pause;
        mandate(l)
    }

    #[test]
    fn cooldown_bounds() {
        let ok = |n: u8, w: u32, p: u32| {
            let mut l = limits(500, 300, DAY, &[SOL]);
            (l.cooldown_losses, l.cooldown_window_secs, l.cooldown_secs) = (n, w, p);
            validate_limits(&l).is_ok()
        };
        assert!(ok(0, 0, 0), "off");
        assert!(ok(2, 1_800, 900));
        assert!(!ok(0, 1_800, 900), "off must not carry a window");
        assert!(!ok(4, 1_800, 900), "at most 3 losses remembered");
        assert!(!ok(2, MIN_COOLDOWN_SECS - 1, 900));
        assert!(!ok(2, 1_800, MAX_COOLDOWN_SECS + 1));
    }

    #[test]
    fn two_losing_closes_in_the_window_start_a_cooling_off() {
        let mut m = with_cooldown(2, 1_800, 900);
        assert_eq!(record_close(&mut m, 1_000, 5), None, "a win is not counted");
        assert_eq!(record_close(&mut m, 1_000, -1), None);
        assert_eq!(cooling_off(&m, 1_001), None);
        assert_eq!(record_close(&mut m, 2_000, -1), Some(2_900));
        assert_eq!(cooling_off(&m, 2_899), Some(2_900));
        assert_eq!(cooling_off(&m, 2_900), None);
    }

    #[test]
    fn losses_outside_the_window_do_not_add_up() {
        let mut m = with_cooldown(2, 1_800, 900);
        record_close(&mut m, 1_000, -1);
        assert_eq!(record_close(&mut m, 2_801, -1), None, "1 801 s apart");
        assert_eq!(record_close(&mut m, 2_900, -1), Some(3_800));
    }

    #[test]
    fn cooling_off_refuses_new_risk_but_never_a_close() {
        let mut m = with_cooldown(1, 600, 300);
        record_close(&mut m, 100, -1);
        let pre = Snapshot { equity: 10_000, initial_margin: 0, notional: 0 };
        let grow = Intent { base_lots_pre: 0, order_lots: 1, mark_per_lot: 1, value_pre: 0 };
        assert_eq!(precheck(&m, &pre, &grow, 200), Some(Verdict::CoolingOff { until: 400 }));
        let shrink = Intent { base_lots_pre: 5, order_lots: -2, mark_per_lot: 1, value_pre: 5 };
        assert_eq!(precheck(&m, &pre, &shrink, 200), None);
        let post_more = Snapshot { equity: 10_000, initial_margin: 10, notional: 10 };
        assert_eq!(evaluate(&m, &pre, &post_more, 200), Verdict::CoolingOff { until: 400 });
        assert!(matches!(evaluate(&m, &pre, &pre, 200), Verdict::Allowed { reduced: true, .. }));
        roll_day(&mut m, 400, 10_000); // a trading day with no loss yet
        assert!(matches!(evaluate(&m, &pre, &post_more, 400), Verdict::Allowed { reduced: false, .. }));
    }

    #[test]
    fn switching_cooling_off_on_or_stricter_is_immediate_off_or_softer_waits() {
        let mut m = mandate(limits(500, 300, DAY, &[SOL]));
        let mut on = limits(500, 300, DAY, &[SOL]);
        (on.cooldown_losses, on.cooldown_window_secs, on.cooldown_secs) = (2, 1_800, 900);
        update_limits(&mut m, &on, 0).unwrap();
        assert_eq!(m.active.cooldown_losses, 2, "on: immediate");
        assert_eq!(m.pending_effective_at, 0);
        let mut softer = on;
        softer.cooldown_secs = 300;
        update_limits(&mut m, &softer, 10).unwrap();
        assert_eq!(m.active.cooldown_secs, 900, "shorter pause waits");
        assert_eq!(m.pending_effective_at, 10 + DAY as i64);
        update_limits(&mut m, &limits(500, 300, DAY, &[SOL]), 20).unwrap();
        assert_eq!(m.active.cooldown_losses, 2, "off waits");
    }

    #[test]
    fn realized_share_is_pro_rata() {
        assert_eq!(realized_share(-100, 10, 5), -50);
        assert_eq!(realized_share(-100, 10, 20), -100);
        assert_eq!(realized_share(30, 0, 1), 0);
    }

    #[test]
    fn a_loss_at_time_zero_still_counts() {
        let mut m = with_cooldown(1, 1_800, 900);
        assert_eq!(record_close(&mut m, 0, -1), Some(900));
    }

}
