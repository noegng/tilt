//! Stops: a stop-loss per market that lives next to the mandate.
//!
//! The owner places it (the app suggests a level from volatility and liquidation
//! clusters), anywhere between the price and the level at which the mandate would
//! lock the day: a stop can be tighter than the mandate, never looser.
//! Anyone may crank it. A crank can only do two things, both of which reduce risk:
//! move a trailing stop towards the price, and close the position once the price
//! reaches the stop. It can never add risk nor move a stop away.

use borsh::{BorshDeserialize, BorshSerialize};

use crate::rules::DAY_SECS;
use crate::state::{MAX_MARKETS, Mandate};

pub const STOPS_SEED: &[u8] = b"stops";
/// sha256("account:Stops")[..8]
pub const STOPS_DISCRIMINATOR: [u8; 8] = [201, 14, 164, 92, 90, 29, 211, 76];
pub const STOPS_VERSION: u8 = 2;
/// A trailing distance above 50 % is a typo, not a strategy.
pub const MAX_TRAIL_BPS: u16 = 5_000;

/// Why the level is where it is (shown by the app; never trusted for anything).
pub mod reason {
    pub const MANUAL: u8 = 0;
    pub const VOLATILITY: u8 = 1;
    pub const LIQUIDATION_CLUSTER: u8 = 2;
    pub const MANDATE: u8 = 3;
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StopEntry {
    pub asset_id: u32,
    pub active: u8,
    /// 1 = protects a long (triggers when the price falls to the stop).
    pub long: u8,
    pub trigger_ticks: u64,
    /// 0 = fixed stop; otherwise the stop follows the best price at this distance.
    pub trail_bps: u16,
    /// Best price seen since the stop was placed (highest for a long, lowest for a short).
    pub peak_ticks: u64,
    pub reason: u8,
    /// Take-profit price (0 = none): reaching it closes `tp_bps` of the position, once.
    pub tp_ticks: u64,
    pub tp_bps: u16,
    /// Trailing waits until the price reaches this level (0 = trails from the start); then
    /// the stop jumps to `breakeven_ticks` (if tighter) and trails from there.
    pub activate_ticks: u64,
    pub breakeven_ticks: u64,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stops {
    pub discriminator: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub owner: [u8; 32],
    pub entries: [StopEntry; MAX_MARKETS],
}

impl Stops {
    /// 8 + 1 + 1 + 32 + 4 × 51
    pub const SERIALIZED_LEN: usize = 246;
    pub const ACCOUNT_LEN: usize = 256;

    pub fn decode(data: &[u8]) -> Option<Self> {
        let mut slice = data;
        let s = Self::deserialize(&mut slice).ok()?;
        (s.discriminator == STOPS_DISCRIMINATOR && s.version == STOPS_VERSION).then_some(s)
    }

    pub fn encode_into(&self, data: &mut [u8]) -> Option<()> {
        let mut out = data.get_mut(..Self::SERIALIZED_LEN)?;
        self.serialize(&mut out).ok()
    }

    /// The entry for `asset_id`, or a free slot for it.
    pub fn slot(&mut self, asset_id: u32) -> Option<&mut StopEntry> {
        let i = self
            .entries
            .iter()
            .position(|e| e.active == 1 && e.asset_id == asset_id)
            .or_else(|| self.entries.iter().position(|e| e.active == 0))?;
        Some(&mut self.entries[i])
    }

    pub fn find(&mut self, asset_id: u32) -> Option<&mut StopEntry> {
        self.entries.iter_mut().find(|e| e.active == 1 && e.asset_id == asset_id)
    }
}

/// Price (ticks) at which this position alone would take today's loss to the mandate's
/// limit, with the program's rule (`rules.rs`): base = day start equity + net flows, or
/// today's equity before the day's first order. None if the day is already at its limit
/// (then any stop only reduces risk, so none is refused for it).
pub fn mandate_cap_ticks(
    m: &Mandate,
    now: i64,
    equity: i64,
    base_lots: i64,
    mark_ticks: u64,
    tick_size: u64,
) -> Option<u64> {
    if base_lots == 0 || tick_size == 0 {
        return None;
    }
    let today = now.div_euclid(DAY_SECS);
    let base = if m.day_index == today { m.day_start_equity.saturating_add(m.day_net_flows) } else { equity };
    if base <= 0 {
        return None;
    }
    let limit = (base as i128) * (m.active.max_daily_loss_bps as i128) / 10_000;
    let loss = (base as i128) - (equity as i128);
    let remaining = limit - loss;
    if remaining <= 0 {
        return None;
    }
    let per_tick = (base_lots.unsigned_abs() as i128) * (tick_size as i128);
    let delta = (remaining / per_tick) as u64;
    Some(if base_lots > 0 { mark_ticks.saturating_sub(delta) } else { mark_ticks.saturating_add(delta) })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopRefusal {
    /// A long's stop must sit below the price, a short's above.
    WrongSide,
    /// Looser than the mandate: further from the price than the lock level.
    BeyondMandate { cap_ticks: u64 },
    NoPosition,
    BadTrail,
}

pub fn validate(long: bool, trigger: u64, mark: u64, cap: Option<u64>, trail_bps: u16) -> Result<(), StopRefusal> {
    if trail_bps > MAX_TRAIL_BPS {
        return Err(StopRefusal::BadTrail);
    }
    if trigger == 0 || (long && trigger >= mark) || (!long && trigger <= mark) {
        return Err(StopRefusal::WrongSide);
    }
    if let Some(cap) = cap {
        if (long && trigger < cap) || (!long && trigger > cap) {
            return Err(StopRefusal::BeyondMandate { cap_ticks: cap });
        }
    }
    Ok(())
}

/// The take-profit and the trailing activation the owner attaches to a stop.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Extras {
    pub tp_ticks: u64,
    pub tp_bps: u16,
    pub activate_ticks: u64,
    pub breakeven_ticks: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExtrasRefusal {
    /// A long's take-profit must be above the price, a short's below.
    TakeProfitWrongSide,
    Invalid,
}

/// Take-profit on the winning side, a share between 1 bp and 100 %; trailing activation
/// beyond the price with a breakeven level between the stop and the activation price.
pub fn validate_extras(long: bool, mark: u64, trigger: u64, trail_bps: u16, x: &Extras) -> Result<(), ExtrasRefusal> {
    if x.tp_ticks != 0 {
        if (long && x.tp_ticks <= mark) || (!long && x.tp_ticks >= mark) {
            return Err(ExtrasRefusal::TakeProfitWrongSide);
        }
        if x.tp_bps == 0 || x.tp_bps > 10_000 {
            return Err(ExtrasRefusal::Invalid);
        }
    } else if x.tp_bps != 0 {
        return Err(ExtrasRefusal::Invalid);
    }
    if x.activate_ticks != 0 {
        let beyond = if long { x.activate_ticks > mark } else { x.activate_ticks < mark };
        let be_ok = x.breakeven_ticks == 0
            || if long {
                x.breakeven_ticks > trigger && x.breakeven_ticks < x.activate_ticks
            } else {
                x.breakeven_ticks < trigger && x.breakeven_ticks > x.activate_ticks
            };
        if trail_bps == 0 || !beyond || !be_ok {
            return Err(ExtrasRefusal::Invalid);
        }
    } else if x.breakeven_ticks != 0 {
        return Err(ExtrasRefusal::Invalid);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Crank {
    /// The position is gone or flipped: the stop is cleared.
    Cleared,
    /// Price at or through the stop: close the position (reduce-only).
    Hit { trigger_ticks: u64 },
    /// Price at or through the take-profit: close `close_bps` of the position, once.
    TakeProfit { tp_ticks: u64, close_bps: u16 },
    /// Nothing to execute; `moved` if a trailing stop came closer.
    Kept { trigger_ticks: u64, moved: bool },
}

/// One crank step. Mutates the entry: trailing only ever moves the stop towards the price.
pub fn crank(e: &mut StopEntry, base_lots: i64, mark: u64) -> Crank {
    let long = e.long == 1;
    if base_lots == 0 || (base_lots > 0) != long {
        e.active = 0;
        return Crank::Cleared;
    }
    let before = e.trigger_ticks;
    if e.trail_bps > 0 && e.activate_ticks != 0 {
        let reached = if long { mark >= e.activate_ticks } else { mark <= e.activate_ticks };
        if reached {
            e.activate_ticks = 0;
            e.peak_ticks = mark;
            if e.breakeven_ticks != 0 {
                e.trigger_ticks =
                    if long { e.trigger_ticks.max(e.breakeven_ticks) } else { e.trigger_ticks.min(e.breakeven_ticks) };
            }
        }
    }
    if e.trail_bps > 0 && e.activate_ticks == 0 {
        let t = e.trail_bps as u128;
        if long {
            e.peak_ticks = e.peak_ticks.max(mark);
            let candidate = ((e.peak_ticks as u128) * (10_000 - t) / 10_000) as u64;
            e.trigger_ticks = e.trigger_ticks.max(candidate);
        } else {
            e.peak_ticks = if e.peak_ticks == 0 { mark } else { e.peak_ticks.min(mark) };
            let candidate = ((e.peak_ticks as u128) * (10_000 + t) / 10_000) as u64;
            e.trigger_ticks = e.trigger_ticks.min(candidate);
        }
    }
    if (long && mark <= e.trigger_ticks) || (!long && mark >= e.trigger_ticks) {
        return Crank::Hit { trigger_ticks: e.trigger_ticks };
    }
    if e.tp_ticks != 0 && ((long && mark >= e.tp_ticks) || (!long && mark <= e.tp_ticks)) {
        let hit = Crank::TakeProfit { tp_ticks: e.tp_ticks, close_bps: e.tp_bps };
        e.tp_ticks = 0;
        e.tp_bps = 0;
        return hit;
    }
    Crank::Kept { trigger_ticks: e.trigger_ticks, moved: e.trigger_ticks != before }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::Limits;

    fn mandate(day_index: i64, start: i64, loss_bps: u16) -> Mandate {
        Mandate {
            active: Limits { max_daily_loss_bps: loss_bps, ..Default::default() },
            day_index,
            day_start_equity: start,
            ..Default::default()
        }
    }
    const NOW: i64 = 10 * DAY_SECS + 5;

    #[test]
    fn discriminator_and_len() {
        assert_eq!(STOPS_DISCRIMINATOR, phoenix_rise::ix::constants::compute_discriminant("account:Stops"));
        assert_eq!(borsh::to_vec(&Stops::default()).unwrap().len(), Stops::SERIALIZED_LEN);
        assert!(Stops::SERIALIZED_LEN <= Stops::ACCOUNT_LEN);
    }

    #[test]
    fn cap_long_and_short() {
        // $1,000 day start (quote lots 1e9), flat; 3 % = 30e6 quote lots of room.
        // 10 base lots, tick size 1_000 quote lots: 30e6 / (10 × 1_000) = 3_000 ticks.
        let m = mandate(10, 1_000_000_000, 300);
        assert_eq!(mandate_cap_ticks(&m, NOW, 1_000_000_000, 10, 100_000, 1_000), Some(97_000));
        assert_eq!(mandate_cap_ticks(&m, NOW, 1_000_000_000, -10, 100_000, 1_000), Some(103_000));
        // Already down 10e6: 20e6 left → 2_000 ticks.
        assert_eq!(mandate_cap_ticks(&m, NOW, 990_000_000, 10, 100_000, 1_000), Some(98_000));
    }

    #[test]
    fn cap_uses_todays_equity_before_the_first_order_and_none_when_locked() {
        let stale = mandate(9, 5_000_000_000, 300);
        assert_eq!(mandate_cap_ticks(&stale, NOW, 1_000_000_000, 10, 100_000, 1_000), Some(97_000));
        let m = mandate(10, 1_000_000_000, 300);
        assert_eq!(mandate_cap_ticks(&m, NOW, 960_000_000, 10, 100_000, 1_000), None);
        assert_eq!(mandate_cap_ticks(&m, NOW, 1_000_000_000, 0, 100_000, 1_000), None);
    }

    #[test]
    fn a_stop_is_on_the_losing_side_and_never_looser_than_the_mandate() {
        assert_eq!(validate(true, 98_000, 100_000, Some(97_000), 0), Ok(()));
        assert_eq!(validate(true, 97_000, 100_000, Some(97_000), 0), Ok(()));
        assert_eq!(validate(true, 96_999, 100_000, Some(97_000), 0), Err(StopRefusal::BeyondMandate { cap_ticks: 97_000 }));
        assert_eq!(validate(true, 100_000, 100_000, Some(97_000), 0), Err(StopRefusal::WrongSide));
        assert_eq!(validate(false, 102_000, 100_000, Some(103_000), 0), Ok(()));
        assert_eq!(validate(false, 103_001, 100_000, Some(103_000), 0), Err(StopRefusal::BeyondMandate { cap_ticks: 103_000 }));
        assert_eq!(validate(false, 99_000, 100_000, Some(103_000), 0), Err(StopRefusal::WrongSide));
        // Locked day: no cap, any stop on the right side reduces risk.
        assert_eq!(validate(true, 50_000, 100_000, None, 0), Ok(()));
        assert_eq!(validate(true, 98_000, 100_000, None, 5_001), Err(StopRefusal::BadTrail));
    }

    fn entry(long: bool, trigger: u64, trail: u16, peak: u64) -> StopEntry {
        StopEntry { asset_id: 1, active: 1, long: long as u8, trigger_ticks: trigger, trail_bps: trail, peak_ticks: peak, ..Default::default() }
    }

    #[test]
    fn fixed_stop_triggers_at_its_level_only() {
        let mut e = entry(true, 98_000, 0, 100_000);
        assert_eq!(crank(&mut e, 10, 99_000), Crank::Kept { trigger_ticks: 98_000, moved: false });
        assert_eq!(crank(&mut e, 10, 98_000), Crank::Hit { trigger_ticks: 98_000 });
        let mut s = entry(false, 102_000, 0, 100_000);
        assert_eq!(crank(&mut s, -10, 101_000), Crank::Kept { trigger_ticks: 102_000, moved: false });
        assert_eq!(crank(&mut s, -10, 102_500), Crank::Hit { trigger_ticks: 102_000 });
    }

    #[test]
    fn trailing_stop_follows_the_best_price_and_never_comes_back() {
        // Long, 2 % trail from 100_000 → 98_000.
        let mut e = entry(true, 98_000, 200, 100_000);
        assert_eq!(crank(&mut e, 10, 105_000), Crank::Kept { trigger_ticks: 102_900, moved: true });
        // Price falls back: the stop stays where it was.
        assert_eq!(crank(&mut e, 10, 104_000), Crank::Kept { trigger_ticks: 102_900, moved: false });
        assert_eq!(crank(&mut e, 10, 102_900), Crank::Hit { trigger_ticks: 102_900 });
        // Short mirrors it.
        let mut s = entry(false, 102_000, 200, 100_000);
        assert_eq!(crank(&mut s, -10, 95_000), Crank::Kept { trigger_ticks: 96_900, moved: true });
        assert_eq!(crank(&mut s, -10, 96_000), Crank::Kept { trigger_ticks: 96_900, moved: false });
        assert_eq!(crank(&mut s, -10, 97_000), Crank::Hit { trigger_ticks: 96_900 });
    }

    #[test]
    fn trailing_never_loosens_a_tighter_manual_stop() {
        // Manual stop at 99_500 with a 2 % trail from peak 100_000 (candidate 98_000): kept at 99_500.
        let mut e = entry(true, 99_500, 200, 100_000);
        assert_eq!(crank(&mut e, 10, 100_000), Crank::Kept { trigger_ticks: 99_500, moved: false });
    }

    #[test]
    fn a_closed_or_flipped_position_clears_the_stop() {
        let mut e = entry(true, 98_000, 0, 100_000);
        assert_eq!(crank(&mut e, 0, 99_000), Crank::Cleared);
        assert_eq!(e.active, 0);
        let mut f = entry(true, 98_000, 0, 100_000);
        assert_eq!(crank(&mut f, -5, 99_000), Crank::Cleared);
    }

    #[test]
    fn slots_reuse_the_market_entry_then_a_free_one() {
        let mut s = Stops::default();
        s.slot(7).unwrap().active = 1;
        s.entries[0].asset_id = 7;
        assert_eq!(s.slot(7).map(|e| e.asset_id), Some(7));
        assert!(s.find(8).is_none());
        for i in 1..MAX_MARKETS {
            let e = s.slot(100 + i as u32).unwrap();
            e.active = 1;
            e.asset_id = 100 + i as u32;
        }
        assert!(s.slot(999).is_none(), "all slots used");
    }

    #[test]
    fn take_profit_fires_once_then_the_stop_keeps_protecting_the_rest() {
        let mut e = StopEntry { tp_ticks: 104_000, tp_bps: 5_000, ..entry(true, 98_000, 0, 100_000) };
        assert_eq!(crank(&mut e, 10, 103_000), Crank::Kept { trigger_ticks: 98_000, moved: false });
        assert_eq!(crank(&mut e, 10, 104_500), Crank::TakeProfit { tp_ticks: 104_000, close_bps: 5_000 });
        assert_eq!(e.tp_ticks, 0);
        assert_eq!(crank(&mut e, 5, 104_500), Crank::Kept { trigger_ticks: 98_000, moved: false });
        let mut s = StopEntry { tp_ticks: 96_000, tp_bps: 10_000, ..entry(false, 102_000, 0, 100_000) };
        assert_eq!(crank(&mut s, -10, 95_000), Crank::TakeProfit { tp_ticks: 96_000, close_bps: 10_000 });
    }

    #[test]
    fn the_stop_wins_over_the_take_profit_in_the_same_crank() {
        // Impossible prices for both at once, but the order of checks is explicit: risk first.
        let mut e = StopEntry { tp_ticks: 90_000, tp_bps: 5_000, ..entry(true, 98_000, 0, 100_000) };
        assert_eq!(crank(&mut e, 10, 97_000), Crank::Hit { trigger_ticks: 98_000 });
    }

    #[test]
    fn trailing_waits_for_one_r_then_moves_to_breakeven_and_trails() {
        // Entry 100_000, stop 98_000 (1R = 2_000): fixed until 102_000, then breakeven, then 1 % trail.
        let mut e = StopEntry { activate_ticks: 102_000, breakeven_ticks: 100_000, ..entry(true, 98_000, 100, 100_000) };
        assert_eq!(crank(&mut e, 10, 101_500), Crank::Kept { trigger_ticks: 98_000, moved: false }, "no trailing before 1R");
        assert_eq!(crank(&mut e, 10, 102_000), Crank::Kept { trigger_ticks: 100_980, moved: true });
        assert_eq!(e.activate_ticks, 0);
        assert_eq!(crank(&mut e, 10, 105_000), Crank::Kept { trigger_ticks: 103_950, moved: true });
        // Short mirrors it.
        let mut s = StopEntry { activate_ticks: 98_000, breakeven_ticks: 100_000, ..entry(false, 102_000, 100, 100_000) };
        assert_eq!(crank(&mut s, -10, 98_500), Crank::Kept { trigger_ticks: 102_000, moved: false });
        assert_eq!(crank(&mut s, -10, 98_000), Crank::Kept { trigger_ticks: 98_980, moved: true });
    }

    #[test]
    fn extras_are_on_the_right_side() {
        let x = |tp: u64, tp_bps: u16, act: u64, be: u64| Extras { tp_ticks: tp, tp_bps, activate_ticks: act, breakeven_ticks: be };
        assert_eq!(validate_extras(true, 100_000, 98_000, 100, &x(104_000, 5_000, 102_000, 100_000)), Ok(()));
        assert_eq!(validate_extras(true, 100_000, 98_000, 0, &x(99_000, 5_000, 0, 0)), Err(ExtrasRefusal::TakeProfitWrongSide));
        assert_eq!(validate_extras(false, 100_000, 102_000, 0, &x(101_000, 5_000, 0, 0)), Err(ExtrasRefusal::TakeProfitWrongSide));
        assert_eq!(validate_extras(true, 100_000, 98_000, 0, &x(104_000, 0, 0, 0)), Err(ExtrasRefusal::Invalid));
        assert_eq!(validate_extras(true, 100_000, 98_000, 0, &x(104_000, 10_001, 0, 0)), Err(ExtrasRefusal::Invalid));
        assert_eq!(validate_extras(true, 100_000, 98_000, 0, &x(0, 0, 102_000, 100_000)), Err(ExtrasRefusal::Invalid), "activation needs a trail");
        assert_eq!(validate_extras(true, 100_000, 98_000, 100, &x(0, 0, 99_000, 0)), Err(ExtrasRefusal::Invalid), "activation beyond the price");
        assert_eq!(validate_extras(true, 100_000, 98_000, 100, &x(0, 0, 102_000, 103_000)), Err(ExtrasRefusal::Invalid), "breakeven before activation");
        assert_eq!(validate_extras(true, 100_000, 98_000, 100, &x(0, 0, 102_000, 97_000)), Err(ExtrasRefusal::Invalid), "breakeven tighter than the stop");
        assert_eq!(validate_extras(false, 100_000, 102_000, 100, &x(96_000, 10_000, 98_000, 100_000)), Ok(()));
    }
}
