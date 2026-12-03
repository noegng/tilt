//! Instruction arguments (Borsh). `MarketOrderCpiParams` is taken from the
//! Rise example program (Ellipsis Labs, MIT).

use borsh::{BorshDeserialize, BorshSerialize};
use phoenix_rise::ix::types::{OrderFlags, SelfTradeBehavior, Side};

use crate::state::Limits;

#[derive(Debug, Clone, BorshDeserialize, BorshSerialize)]
pub struct MarketOrderCpiParams {
    pub side: Side,
    pub price_in_ticks: Option<u64>,
    pub num_base_lots: u64,
    pub num_quote_lots: Option<u64>,
    pub min_base_lots_to_fill: u64,
    pub min_quote_lots_to_fill: u64,
    pub self_trade_behavior: SelfTradeBehavior,
    pub match_limit: Option<u64>,
    pub client_order_id: u128,
    pub last_valid_slot: Option<u64>,
    pub order_flags: OrderFlags,
    pub cancel_existing: bool,
    pub global_trader_index_count: u8,
    pub active_trader_buffer_count: u8,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct InitMandateArgs {
    pub limits: Limits,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct FlowArgs {
    /// Phoenix collateral atoms (= quote lots).
    pub amount: u64,
    pub global_trader_index_count: u8,
    pub active_trader_buffer_count: u8,
}

#[derive(Debug, Clone, BorshDeserialize, BorshSerialize)]
pub struct PlaceOrderArgs {
    pub order: MarketOrderCpiParams,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct UpdateLimitsArgs {
    pub limits: Limits,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct SetStopArgs {
    /// Phoenix price ticks; 0 = remove the stop on this market.
    pub trigger_ticks: u64,
    /// 0 = fixed; otherwise trailing distance from the best price, in bps.
    pub trail_bps: u16,
    /// Why this level (see `stops::reason`), for display only.
    pub reason: u8,
    /// Take-profit price (0 = none) and the share of the position it closes (bps).
    pub tp_ticks: u64,
    pub tp_bps: u16,
    /// Trailing starts once the price reaches `activate_ticks` (0 = from the start); the
    /// stop then moves to `breakeven_ticks` (0 = no move).
    pub activate_ticks: u64,
    pub breakeven_ticks: u64,
    pub global_trader_index_count: u8,
    pub active_trader_buffer_count: u8,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct CrankStopArgs {
    pub global_trader_index_count: u8,
    pub active_trader_buffer_count: u8,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct SetOrderArgs {
    /// 1 = cancel the order at `index`; 0 = place a new one in a free slot.
    pub cancel: u8,
    pub index: u8,
    pub bid: u8,
    pub lots: u64,
    pub limit_ticks: u64,
    pub stop_ticks: u64,
    pub trail_bps: u16,
    pub tp_ticks: u64,
    pub tp_bps: u16,
    pub trail_after_r: u8,
    pub reason: u8,
}

#[derive(Debug, Clone, Copy, BorshDeserialize, BorshSerialize)]
pub struct CrankOrderArgs {
    pub index: u8,
    pub global_trader_index_count: u8,
    pub active_trader_buffer_count: u8,
}

/// Anchor-style instruction tags: sha256("global:<name>")[..8].
pub mod tags {
    pub const INIT_MANDATE: &str = "global:init_mandate";
    pub const DEPOSIT: &str = "global:deposit";
    pub const PLACE_MARKET_ORDER: &str = "global:place_market_order";
    pub const WITHDRAW: &str = "global:withdraw";
    pub const UPDATE_LIMITS: &str = "global:update_limits";
    pub const SET_STOP: &str = "global:set_stop";
    pub const CRANK_STOP: &str = "global:crank_stop";
    pub const SET_ORDER: &str = "global:set_order";
    pub const CRANK_ORDER: &str = "global:crank_order";
}
