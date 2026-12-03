//! Limit orders kept by Tilt, executed when the price reaches them.
//!
//! A resting Phoenix order would fill later without Tilt looking: on a locked day, or past
//! the leverage limit. Here the order waits in Tilt's account; anyone may crank it once the
//! price reaches the limit, and it then runs through the same checks as a market order,
//! at that moment, as an immediate-or-cancel order no worse than the limit. If the mandate
//! refuses it then, the order is cancelled and the refusal recorded.
//! The stop (and take-profit) chosen with the order is placed at the fill.

use borsh::{BorshDeserialize, BorshSerialize};

use crate::stops::{self, StopEntry};

pub const ORDERS_SEED: &[u8] = b"orders";
/// sha256("account:Orders")[..8]
pub const ORDERS_DISCRIMINATOR: [u8; 8] = [3, 215, 50, 3, 146, 247, 45, 36];
pub const ORDERS_VERSION: u8 = 1;
pub const MAX_ORDERS: usize = 4;

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OrderEntry {
    pub active: u8,
    pub asset_id: u32,
    /// 1 = buy (long), 0 = sell (short).
    pub bid: u8,
    pub lots: u64,
    pub limit_ticks: u64,
    /// Stop placed at the fill (0 = none), with its trailing distance.
    pub stop_ticks: u64,
    pub trail_bps: u16,
    /// Take-profit placed at the fill (0 = none) and the share it closes.
    pub tp_ticks: u64,
    pub tp_bps: u16,
    /// 1 = the stop trails only after the price moved one stop distance (1R), from breakeven.
    pub trail_after_r: u8,
    pub reason: u8,
    pub created_at: i64,
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Orders {
    pub discriminator: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub owner: [u8; 32],
    pub entries: [OrderEntry; MAX_ORDERS],
}

impl Orders {
    /// 8 + 1 + 1 + 32 + 4 × 52
    pub const SERIALIZED_LEN: usize = 250;
    pub const ACCOUNT_LEN: usize = 256;

    pub fn decode(data: &[u8]) -> Option<Self> {
        let mut slice = data;
        let o = Self::deserialize(&mut slice).ok()?;
        (o.discriminator == ORDERS_DISCRIMINATOR && o.version == ORDERS_VERSION).then_some(o)
    }

    pub fn encode_into(&self, data: &mut [u8]) -> Option<()> {
        let mut out = data.get_mut(..Self::SERIALIZED_LEN)?;
        self.serialize(&mut out).ok()
    }

    pub fn free_slot(&self) -> Option<usize> {
        self.entries.iter().position(|e| e.active == 0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OrderRefusal {
    Invalid,
    /// The stop must be on the losing side of the limit price.
    StopWrongSide,
    /// The take-profit must be on the winning side of the limit price.
    TakeProfitWrongSide,
}

/// Checks at placement (the mandate itself is checked at execution).
pub fn validate(e: &OrderEntry) -> Result<(), OrderRefusal> {
    let long = e.bid == 1;
    if e.lots == 0 || e.limit_ticks == 0 || e.bid > 1 || e.trail_bps > stops::MAX_TRAIL_BPS {
        return Err(OrderRefusal::Invalid);
    }
    if e.stop_ticks != 0 && ((long && e.stop_ticks >= e.limit_ticks) || (!long && e.stop_ticks <= e.limit_ticks)) {
        return Err(OrderRefusal::StopWrongSide);
    }
    if e.tp_ticks != 0 {
        if (long && e.tp_ticks <= e.limit_ticks) || (!long && e.tp_ticks >= e.limit_ticks) {
            return Err(OrderRefusal::TakeProfitWrongSide);
        }
        if e.tp_bps == 0 || e.tp_bps > 10_000 || e.stop_ticks == 0 {
            return Err(OrderRefusal::Invalid);
        }
    }
    if e.trail_after_r == 1 && (e.trail_bps == 0 || e.stop_ticks == 0) {
        return Err(OrderRefusal::Invalid);
    }
    Ok(())
}

/// The price reached the limit: a buy at or under it, a sell at or above it.
pub fn triggered(e: &OrderEntry, mark: u64) -> bool {
    e.active == 1 && if e.bid == 1 { mark <= e.limit_ticks } else { mark >= e.limit_ticks }
}

/// The stop entry written at the fill. `cap` is the mandate's level for the position after
/// the fill: a stop past it is held at it (a stop is never looser than the mandate).
/// A take-profit the price already passed is dropped.
pub fn stop_at_fill(e: &OrderEntry, asset_id: u32, mark: u64, cap: Option<u64>) -> Option<StopEntry> {
    if e.stop_ticks == 0 {
        return None;
    }
    let long = e.bid == 1;
    let trigger = match cap {
        Some(c) if long => e.stop_ticks.max(c),
        Some(c) => e.stop_ticks.min(c),
        None => e.stop_ticks,
    };
    let tp_ok = e.tp_ticks != 0 && if long { e.tp_ticks > mark } else { e.tp_ticks < mark };
    let (activate, breakeven) = if e.trail_after_r == 1 {
        let r = mark.abs_diff(trigger);
        if long { (mark.saturating_add(r), mark) } else { (mark.saturating_sub(r), mark) }
    } else {
        (0, 0)
    };
    // Breakeven must sit between the stop and the activation price; if the price is already
    // through the stop, trail from the start.
    let sane = if long { trigger < mark } else { trigger > mark };
    Some(StopEntry {
        asset_id,
        active: 1,
        long: long as u8,
        trigger_ticks: trigger,
        trail_bps: e.trail_bps,
        peak_ticks: mark,
        reason: e.reason,
        tp_ticks: if tp_ok { e.tp_ticks } else { 0 },
        tp_bps: if tp_ok { e.tp_bps } else { 0 },
        activate_ticks: if sane { activate } else { 0 },
        breakeven_ticks: if sane { breakeven } else { 0 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buy(limit: u64, stop: u64) -> OrderEntry {
        OrderEntry { active: 1, asset_id: 2, bid: 1, lots: 10, limit_ticks: limit, stop_ticks: stop, ..Default::default() }
    }

    #[test]
    fn discriminator_and_len() {
        assert_eq!(ORDERS_DISCRIMINATOR, phoenix_rise::ix::constants::compute_discriminant("account:Orders"));
        assert_eq!(borsh::to_vec(&Orders::default()).unwrap().len(), Orders::SERIALIZED_LEN);
        assert!(Orders::SERIALIZED_LEN <= Orders::ACCOUNT_LEN);
    }

    #[test]
    fn a_buy_triggers_at_or_under_its_limit_a_sell_at_or_above() {
        let b = buy(100_000, 98_000);
        assert!(!triggered(&b, 100_001));
        assert!(triggered(&b, 100_000));
        assert!(triggered(&b, 99_000));
        let s = OrderEntry { bid: 0, ..buy(100_000, 0) };
        assert!(!triggered(&s, 99_999));
        assert!(triggered(&s, 100_000));
        assert!(!triggered(&OrderEntry { active: 0, ..b }, 99_000));
    }

    #[test]
    fn placement_checks() {
        assert_eq!(validate(&buy(100_000, 98_000)), Ok(()));
        assert_eq!(validate(&buy(100_000, 100_000)), Err(OrderRefusal::StopWrongSide));
        assert_eq!(validate(&OrderEntry { tp_ticks: 99_000, tp_bps: 5_000, ..buy(100_000, 98_000) }), Err(OrderRefusal::TakeProfitWrongSide));
        assert_eq!(validate(&OrderEntry { tp_ticks: 104_000, tp_bps: 5_000, ..buy(100_000, 0) }), Err(OrderRefusal::Invalid), "a take-profit needs a stop");
        assert_eq!(validate(&OrderEntry { lots: 0, ..buy(100_000, 98_000) }), Err(OrderRefusal::Invalid));
        assert_eq!(validate(&OrderEntry { trail_after_r: 1, ..buy(100_000, 98_000) }), Err(OrderRefusal::Invalid), "1R activation needs a trail");
        let sell = OrderEntry { bid: 0, stop_ticks: 102_000, tp_ticks: 96_000, tp_bps: 10_000, ..buy(100_000, 0) };
        assert_eq!(validate(&sell), Ok(()));
    }

    #[test]
    fn the_stop_at_the_fill_is_held_at_the_mandate_and_trails_after_one_r() {
        let o = OrderEntry { trail_bps: 100, trail_after_r: 1, tp_ticks: 104_000, tp_bps: 5_000, ..buy(100_000, 97_000) };
        let s = stop_at_fill(&o, 2, 100_000, Some(98_000)).unwrap();
        assert_eq!(s.trigger_ticks, 98_000, "held at the mandate's level");
        assert_eq!((s.activate_ticks, s.breakeven_ticks), (102_000, 100_000));
        assert_eq!((s.tp_ticks, s.tp_bps), (104_000, 5_000));
        let loose_cap = stop_at_fill(&o, 2, 100_000, Some(90_000)).unwrap();
        assert_eq!(loose_cap.trigger_ticks, 97_000);
        // Price already past the take-profit at the fill: dropped.
        assert_eq!(stop_at_fill(&o, 2, 105_000, None).unwrap().tp_ticks, 0);
        assert!(stop_at_fill(&buy(100_000, 0), 2, 100_000, None).is_none());
    }
}
