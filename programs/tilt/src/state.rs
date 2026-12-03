//! On-chain state: the mandate a trader signs "cold" and the limits it holds.
//!
//! Layout is Borsh with fixed-size fields only, so every `Mandate` serializes to
//! exactly `Mandate::SERIALIZED_LEN` bytes. The account is allocated with
//! `Mandate::ACCOUNT_LEN` bytes (spare room for later versions).

use borsh::{BorshDeserialize, BorshSerialize};

pub const MAX_MARKETS: usize = 4;

/// First 8 bytes of every mandate account: sha256("account:Mandate")[..8].
pub const MANDATE_DISCRIMINATOR: [u8; 8] = [113, 216, 98, 159, 185, 63, 55, 18];

pub const MANDATE_VERSION: u8 = 2;
/// Losing closes remembered for the cooling-off rule.
pub const MAX_COOLDOWN_LOSSES: usize = 3;

/// Risk limits. Markets are Phoenix asset ids (read from the orderbook header
/// on-chain, never trusted from the caller).
#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Limits {
    /// 500 = 5x. Leverage = sum of |position value| / equity.
    pub max_leverage_x100: u16,
    /// 300 = 3 % of the day's starting equity.
    pub max_daily_loss_bps: u16,
    /// Delay before a looser limit takes effect.
    pub loosen_delay_secs: u32,
    pub market_count: u8,
    pub markets: [u32; MAX_MARKETS],
    /// Cooling-off: after this many losing closes (0 = off) within `cooldown_window_secs`,
    /// new risk is refused for `cooldown_secs`. Closing is always allowed.
    pub cooldown_losses: u8,
    pub cooldown_window_secs: u32,
    pub cooldown_secs: u32,
}

impl Limits {
    pub fn market_ids(&self) -> &[u32] {
        &self.markets[..(self.market_count as usize).min(MAX_MARKETS)]
    }

    pub fn allows(&self, asset_id: u32) -> bool {
        self.market_ids().contains(&asset_id)
    }
}

#[derive(BorshSerialize, BorshDeserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Mandate {
    pub discriminator: [u8; 8],
    pub version: u8,
    pub guard_bump: u8,
    pub mandate_bump: u8,
    pub owner: [u8; 32],
    pub active: Limits,
    pub pending: Limits,
    /// 0 = nothing pending.
    pub pending_effective_at: i64,
    /// Every asset ever allowed (append-only): leverage is summed over these,
    /// so removing a market from the mandate can never hide an open position.
    pub tracked_count: u8,
    pub tracked: [u32; MAX_MARKETS],
    /// floor(now / DAY_SECS) of the current trading day; -1 before the first order.
    pub day_index: i64,
    /// Equity (collateral + unrealized PnL, quote lots) at the first order of the day.
    pub day_start_equity: i64,
    /// Deposits minus withdrawals since the first order of the day.
    pub day_net_flows: i64,
    pub created_at: i64,
    /// Times of the latest losing closes (0 = empty), newest first.
    pub loss_times: [i64; MAX_COOLDOWN_LOSSES],
    /// New risk refused until then (0 = no cooling-off).
    pub cooldown_until: i64,
}

impl Mandate {
    /// 8 + 3 + 32 + 34 + 34 + 8 + 1 + 16 + 8 + 8 + 8 + 8 + 24 + 8
    pub const SERIALIZED_LEN: usize = 200;
    pub const ACCOUNT_LEN: usize = 256;

    pub fn tracked_ids(&self) -> &[u32] {
        &self.tracked[..(self.tracked_count as usize).min(MAX_MARKETS)]
    }

    pub fn decode(data: &[u8]) -> Option<Self> {
        let mut slice = data;
        let m = Self::deserialize(&mut slice).ok()?;
        if m.discriminator != MANDATE_DISCRIMINATOR || m.version != MANDATE_VERSION {
            return None;
        }
        Some(m)
    }

    pub fn encode_into(&self, data: &mut [u8]) -> Option<()> {
        let mut out = data.get_mut(..Self::SERIALIZED_LEN)?;
        self.serialize(&mut out).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discriminator_is_sha256_of_account_name() {
        let digest = phoenix_rise::ix::constants::compute_discriminant("account:Mandate");
        assert_eq!(MANDATE_DISCRIMINATOR, digest);
    }

    #[test]
    fn serialized_len_is_fixed() {
        let m = Mandate::default();
        assert_eq!(borsh::to_vec(&m).unwrap().len(), Mandate::SERIALIZED_LEN);
        assert!(Mandate::SERIALIZED_LEN <= Mandate::ACCOUNT_LEN);
    }

    #[test]
    fn decode_rejects_wrong_discriminator() {
        let mut buf = vec![0u8; Mandate::ACCOUNT_LEN];
        let m = Mandate { discriminator: [1; 8], version: MANDATE_VERSION, ..Default::default() };
        m.encode_into(&mut buf).unwrap();
        assert!(Mandate::decode(&buf).is_none());
        let ok = Mandate { discriminator: MANDATE_DISCRIMINATOR, version: MANDATE_VERSION, ..m };
        ok.encode_into(&mut buf).unwrap();
        assert_eq!(Mandate::decode(&buf), Some(ok));
    }
}
