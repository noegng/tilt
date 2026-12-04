//! The instructions. Only `owner` ever authorizes anything: no admin key. The one
//! exception, `crank_stop`, can be sent by anyone and can only reduce risk.

use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{Seed, Signer};
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::{create_program_address, find_program_address};
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::clock::Clock;
use pinocchio::{ProgramResult, msg};

use phoenix_rise::ix;
use phoenix_rise::ix::hawkeye::ViewAssetReturn;
use phoenix_rise::ix::types::{OrderFlags, Side};

use crate::cpi::{
    HawkeyeAccounts, PhoenixCommon, check_program_id, create_pda_account, dynamic_tail, orderbook_info, phoenix_deposit, phoenix_id, phoenix_market_order, phoenix_withdraw, snapshot, token_account_owner_amount, token_transfer, view_asset, dynamic_tail_with_optional, FlightAccounts, FLIGHT_ACCOUNT_COUNT, flight_market_order,
};
use crate::error::TiltError;
use crate::orders::{self, ORDERS_DISCRIMINATOR, ORDERS_SEED, ORDERS_VERSION, OrderEntry, OrderRefusal, Orders};
use crate::params::{
    CrankOrderArgs, CrankStopArgs, FlowArgs, InitMandateArgs, MarketOrderCpiParams, PlaceOrderArgs, SetOrderArgs, SetStopArgs,
    UpdateLimitsArgs,
};
use crate::stops::{self, Crank, STOPS_DISCRIMINATOR, STOPS_SEED, STOPS_VERSION, StopRefusal, Stops};
use crate::rules::{self, Verdict};
use crate::state::{MANDATE_DISCRIMINATOR, MANDATE_VERSION, Mandate};

pub const GUARD_SEED: &[u8] = b"tilt";
pub const MANDATE_SEED: &[u8] = b"mandate";
pub const PHOENIX_TRADER_SEED: &[u8] = b"trader";
/// Phoenix trader PDA schema [pda_index, subaccount_index]: Tilt only uses (0, 0).
pub const TRADER_SCHEMA: [u8; 2] = [0, 0];

fn now() -> Result<i64, ProgramError> {
    Ok(Clock::get()?.unix_timestamp)
}

/// Verified mandate context: owner signed, mandate/guard/trader account are the owner's.
struct Loaded {
    mandate: Mandate,
}

fn load(
    owner: &AccountInfo,
    mandate_acc: &AccountInfo,
    guard: Option<&AccountInfo>,
    trader_account: Option<&AccountInfo>,
) -> Result<Loaded, ProgramError> {
    if !owner.is_signer() {
        msg!("tilt: owner must sign");
        return Err(ProgramError::MissingRequiredSignature);
    }
    load_unsigned(owner, mandate_acc, guard, trader_account)
}

/// Same checks as `load`, without requiring the owner's signature (for `crank_stop`).
fn load_unsigned(
    owner: &AccountInfo,
    mandate_acc: &AccountInfo,
    guard: Option<&AccountInfo>,
    trader_account: Option<&AccountInfo>,
) -> Result<Loaded, ProgramError> {
    if !mandate_acc.is_owned_by(&crate::ID) || !mandate_acc.is_writable() {
        return Err(TiltError::InvalidMandate.into());
    }
    let m = {
        let data = mandate_acc.try_borrow_data()?;
        Mandate::decode(&data).ok_or(TiltError::InvalidMandate)?
    };
    if &m.owner != owner.key() {
        msg!("tilt: mandate belongs to someone else");
        return Err(TiltError::InvalidMandate.into());
    }
    let expected_mandate =
        create_program_address(&[MANDATE_SEED, owner.key(), &[m.mandate_bump]], &crate::ID)?;
    if &expected_mandate != mandate_acc.key() {
        return Err(ProgramError::InvalidSeeds);
    }
    if let Some(guard) = guard {
        let expected_guard =
            create_program_address(&[GUARD_SEED, owner.key(), &[m.guard_bump]], &crate::ID)?;
        if &expected_guard != guard.key() {
            msg!("tilt: guard is not PDA(tilt, owner)");
            return Err(ProgramError::InvalidSeeds);
        }
        if let Some(trader) = trader_account {
            let (expected_trader, _) = find_program_address(
                &[PHOENIX_TRADER_SEED, guard.key(), &TRADER_SCHEMA],
                &phoenix_id(),
            );
            if &expected_trader != trader.key() {
                msg!("tilt: trader account is not the guard's Phoenix account (0, 0)");
                return Err(ProgramError::InvalidSeeds);
            }
        }
    }
    Ok(Loaded { mandate: m })
}

fn save(mandate_acc: &AccountInfo, m: &Mandate) -> ProgramResult {
    let mut data = mandate_acc.try_borrow_mut_data()?;
    m.encode_into(&mut data).ok_or(ProgramError::AccountDataTooSmall)?;
    Ok(())
}

// ---------------- init_mandate ----------------
/// Accounts: owner (signer, writable, pays rent), mandate (writable), system_program.
pub fn init_mandate(accounts: &[AccountInfo], args: &InitMandateArgs) -> ProgramResult {
    let [owner, mandate_acc, system_program] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if system_program.key() != &crate::cpi::SYSTEM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    rules::validate_limits(&args.limits)?;
    let (mandate_key, mandate_bump) = find_program_address(&[MANDATE_SEED, owner.key()], &crate::ID);
    if &mandate_key != mandate_acc.key() {
        return Err(ProgramError::InvalidSeeds);
    }
    if mandate_acc.is_owned_by(&crate::ID) {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let (_, guard_bump) = find_program_address(&[GUARD_SEED, owner.key()], &crate::ID);

    let bump = [mandate_bump];
    let seeds = [Seed::from(MANDATE_SEED), Seed::from(owner.key().as_ref()), Seed::from(&bump)];
    create_pda_account(owner, mandate_acc, Mandate::ACCOUNT_LEN, &crate::ID, &[Signer::from(&seeds)])?;

    let mut m = Mandate {
        discriminator: MANDATE_DISCRIMINATOR,
        version: MANDATE_VERSION,
        guard_bump,
        mandate_bump,
        owner: *owner.key(),
        active: args.limits,
        day_index: -1,
        created_at: now()?,
        ..Default::default()
    };
    rules::track_markets(&mut m, &args.limits)?;
    save(mandate_acc, &m)?;
    let l = &args.limits;
    msg!(&format!(
        "TILT|v1|INIT|limit_lev_x100={}|limit_loss_bps={}|delay_secs={}|day_secs={}",
        l.max_leverage_x100,
        l.max_daily_loss_bps,
        l.loosen_delay_secs,
        rules::DAY_SECS
    ));
    Ok(())
}

// ---------------- deposit ----------------
/// Accounts: phoenix, log_authority, global_config (w), owner (s), mandate (w), guard,
/// owner_token (w), guard_token (w), trader_account (w), global_vault (w), token_program,
/// [global_trader_index..], [active_trader_buffer..]
pub fn deposit(accounts: &[AccountInfo], args: &FlowArgs) -> ProgramResult {
    const FIXED: usize = 11;
    let (gti, atb) = dynamic_tail(
        accounts,
        FIXED,
        args.global_trader_index_count,
        args.active_trader_buffer_count,
    )?;
    let [phoenix, log_authority, global_config, owner, mandate_acc, guard, owner_token, guard_token, trader_account, global_vault, token_program] =
        &accounts[..FIXED]
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_program_id(phoenix, &ix::PHOENIX_PROGRAM_ID, "Phoenix")?;
    check_program_id(token_program, &ix::constants::SPL_TOKEN_PROGRAM_ID, "SPL Token")?;
    let Loaded { mut mandate } = load(owner, mandate_acc, Some(guard), Some(trader_account))?;
    let (guard_token_owner, _) = token_account_owner_amount(guard_token)?;
    if &guard_token_owner != guard.key() {
        return Err(ProgramError::InvalidAccountData);
    }

    token_transfer(token_program, owner_token, guard_token, owner, args.amount, &[])?;
    let bump = [mandate.guard_bump];
    let seeds = [Seed::from(GUARD_SEED), Seed::from(owner.key().as_ref()), Seed::from(&bump)];
    let common = PhoenixCommon { phoenix, log_authority, global_config, guard, trader_account, gti, atb };
    phoenix_deposit(&common, guard_token, global_vault, token_program, args.amount, &[Signer::from(&seeds)])?;

    rules::record_flow(&mut mandate, now()?, args.amount.min(i64::MAX as u64) as i64);
    save(mandate_acc, &mandate)?;
    msg!(&format!("TILT|v1|DEPOSIT|amount={}", args.amount));
    Ok(())
}

// ---------------- withdraw ----------------
/// Accounts: phoenix, log_authority, global_config (w), owner (s), mandate (w), guard,
/// trader_account (w), perp_asset_map (w), global_vault (w), guard_token (w), owner_token (w),
/// token_program, withdraw_queue (w), [global_trader_index..], [active_trader_buffer..]
pub fn withdraw(accounts: &[AccountInfo], args: &FlowArgs) -> ProgramResult {
    const FIXED: usize = 13;
    let (gti, atb) = dynamic_tail(
        accounts,
        FIXED,
        args.global_trader_index_count,
        args.active_trader_buffer_count,
    )?;
    let [phoenix, log_authority, global_config, owner, mandate_acc, guard, trader_account, perp_asset_map, global_vault, guard_token, owner_token, token_program, withdraw_queue] =
        &accounts[..FIXED]
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_program_id(phoenix, &ix::PHOENIX_PROGRAM_ID, "Phoenix")?;
    check_program_id(token_program, &ix::constants::SPL_TOKEN_PROGRAM_ID, "SPL Token")?;
    let Loaded { mut mandate } = load(owner, mandate_acc, Some(guard), Some(trader_account))?;
    // Funds may only ever leave to a token account owned by the mandate owner.
    let (dest_owner, _) = token_account_owner_amount(owner_token)?;
    if &dest_owner != owner.key() {
        msg!("TILT|v1|REFUSED|code=6006|reason=destination_not_owner");
        return Err(TiltError::WrongWithdrawDestination.into());
    }
    let (guard_token_owner, _) = token_account_owner_amount(guard_token)?;
    if &guard_token_owner != guard.key() {
        return Err(ProgramError::InvalidAccountData);
    }

    let bump = [mandate.guard_bump];
    let seeds = [Seed::from(GUARD_SEED), Seed::from(owner.key().as_ref()), Seed::from(&bump)];
    let signer = [Signer::from(&seeds)];
    let common = PhoenixCommon { phoenix, log_authority, global_config, guard, trader_account, gti, atb };
    phoenix_withdraw(
        &common,
        perp_asset_map,
        global_vault,
        guard_token,
        token_program,
        withdraw_queue,
        args.amount,
        &signer,
    )?;
    // Sweep everything the guard holds to the owner (normally exactly `amount`).
    let (_, balance) = token_account_owner_amount(guard_token)?;
    if balance > 0 {
        token_transfer(token_program, guard_token, owner_token, guard, balance, &signer)?;
    }
    rules::record_flow(&mut mandate, now()?, -(balance.min(i64::MAX as u64) as i64));
    save(mandate_acc, &mandate)?;
    msg!(&format!("TILT|v1|WITHDRAW|amount={}|sent={}", args.amount, balance));
    Ok(())
}

// ---------------- update_limits ----------------
/// Accounts: owner (s), mandate (w).
pub fn update_limits(accounts: &[AccountInfo], args: &UpdateLimitsArgs) -> ProgramResult {
    let [owner, mandate_acc] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let Loaded { mut mandate } = load(owner, mandate_acc, None, None)?;
    let t = now()?;
    rules::update_limits(&mut mandate, &args.limits, t)?;
    save(mandate_acc, &mandate)?;
    let a = &mandate.active;
    let p = &mandate.pending;
    msg!(&format!(
        "TILT|v1|LIMITS|active_lev_x100={}|active_loss_bps={}|active_delay_secs={}|pending_lev_x100={}|pending_loss_bps={}|pending_delay_secs={}|pending_at={}",
        a.max_leverage_x100,
        a.max_daily_loss_bps,
        a.loosen_delay_secs,
        p.max_leverage_x100,
        p.max_daily_loss_bps,
        p.loosen_delay_secs,
        mandate.pending_effective_at
    ));
    Ok(())
}

// ---------------- place_market_order ----------------
/// Accounts: phoenix, hawkeye, log_authority, global_config (w), owner (s), mandate (w), guard,
/// trader_account (w), perp_asset_map (w), orderbook (w), spline_collection (w),
/// [global_trader_index..], [active_trader_buffer..]
pub fn place_market_order(accounts: &[AccountInfo], args: &PlaceOrderArgs) -> ProgramResult {
    const FIXED: usize = 11;
    let o = &args.order;
    let (gti, atb, flight) = dynamic_tail_with_optional(
        accounts,
        FIXED,
        o.global_trader_index_count,
        o.active_trader_buffer_count,
        FLIGHT_ACCOUNT_COUNT,
    )?;
    let flight = flight.map(FlightAccounts::from).transpose()?;
    let [phoenix, hawkeye, log_authority, global_config, owner, mandate_acc, guard, trader_account, perp_asset_map, orderbook, spline] =
        &accounts[..FIXED]
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_program_id(phoenix, &ix::PHOENIX_PROGRAM_ID, "Phoenix")?;
    check_program_id(hawkeye, &ix::HAWKEYE_PROGRAM_ID, "Hawkeye")?;
    let Loaded { mut mandate } = load(owner, mandate_acc, Some(guard), Some(trader_account))?;
    let t = now()?;
    rules::apply_pending(&mut mandate, t);

    // 1. Market: only checked for orders that could add risk.
    let reduce_only = matches!(o.order_flags, OrderFlags::ReduceOnly);
    let (asset_id, tick_size) = orderbook_info(orderbook)?;
    if !reduce_only && !mandate.active.allows(asset_id) {
        msg!(&format!("TILT|v1|REFUSED|code=6003|asset_id={asset_id}"));
        msg!("TILT REFUSED: market not in mandate");
        return Err(TiltError::MarketNotAllowed.into());
    }

    // 2-4. Mandate checks around the Phoenix order, in this transaction.
    let h = HawkeyeAccounts { hawkeye, phoenix, global_config, gti, atb, perp_asset_map, trader_account };
    let common = PhoenixCommon { phoenix, log_authority, global_config, guard, trader_account, gti, atb };
    let ctx = OrderCtx { h: &h, common: &common, perp_asset_map, orderbook, spline };
    match run_order(&ctx, flight.as_ref(), &mut mandate, owner, asset_id, tick_size, o, t)? {
        RunOutcome::PreRefused(v) => refuse(v),
        RunOutcome::Done { lev_x100, loss_bps, reduced, realized, cooldown, post, .. } => {
            save(mandate_acc, &mandate)?;
            msg!(&format!(
                "TILT|v1|OK|lev_x100={}|loss_bps={}|limit_lev_x100={}|limit_loss_bps={}|equity={}|notional={}|reduced={}|asset_id={asset_id}|realized={realized}|cooldown_until={cooldown}",
                lev_x100.min(9_999_999),
                loss_bps,
                mandate.active.max_leverage_x100,
                mandate.active.max_daily_loss_bps,
                post.equity,
                post.notional,
                reduced as u8
            ));
            Ok(())
        }
    }
}

struct OrderCtx<'a, 'b> {
    h: &'b HawkeyeAccounts<'a>,
    common: &'b PhoenixCommon<'a>,
    perp_asset_map: &'a AccountInfo,
    orderbook: &'a AccountInfo,
    spline: &'a AccountInfo,
}

enum RunOutcome {
    /// Refused before calling Phoenix: nothing happened.
    PreRefused(Verdict),
    Done { lev_x100: u64, loss_bps: u64, reduced: bool, realized: i64, cooldown: i64, post: rules::Snapshot, before: ViewAssetReturn },
}

/// The mandate around one order: margin before (day roll), the certain refusals before
/// Phoenix, the order signed by the guard, margin after and the verdict. A refusal after
/// the order aborts the whole transaction (`Err`).
#[allow(clippy::too_many_arguments)]
fn run_order(
    c: &OrderCtx,
    flight: Option<&FlightAccounts>,
    mandate: &mut Mandate,
    owner: &AccountInfo,
    asset_id: u32,
    tick_size: u64,
    o: &MarketOrderCpiParams,
    t: i64,
) -> Result<RunOutcome, ProgramError> {
    let reduce_only = matches!(o.order_flags, OrderFlags::ReduceOnly);
    let tracked = mandate.tracked;
    let tracked_ids = &tracked[..mandate.tracked_count as usize];
    let pre = snapshot(c.h, tracked_ids)?;
    rules::roll_day(mandate, t, pre.equity);

    // Before Phoenix: refuse what is already certain if the order fills completely
    // (new risk on a locked day or while cooling off, or leverage over the limit), so
    // the refusal carries Tilt's reason even when Phoenix's own margin check would also reject it.
    let a = view_asset(c.h, asset_id)?;
    if !reduce_only {
        let lots = o.num_base_lots.min(i64::MAX as u64) as i64;
        let intent = rules::Intent {
            base_lots_pre: a.base_lots,
            order_lots: if matches!(o.side, Side::Bid) { lots } else { -lots },
            mark_per_lot: a.mark_price_ticks.saturating_mul(tick_size),
            value_pre: if tracked_ids.contains(&asset_id) { a.position_value_quote_lots.unsigned_abs() } else { 0 },
        };
        if let Some(v) = rules::precheck(mandate, &pre, &intent, t) {
            return Ok(RunOutcome::PreRefused(v));
        }
    }

    // The order, signed by the guard PDA.
    let bump = [mandate.guard_bump];
    let seeds = [Seed::from(GUARD_SEED), Seed::from(owner.key().as_ref()), Seed::from(&bump)];
    match flight {
        // With Flight: same order, builder fee recorded by Flight (Tilt's revenue).
        Some(f) => flight_market_order(c.common, c.perp_asset_map, c.orderbook, c.spline, o, f, &[Signer::from(&seeds)])?,
        None => phoenix_market_order(c.common, c.perp_asset_map, c.orderbook, c.spline, o, &[Signer::from(&seeds)])?,
    }

    // Margin after the order, in the same transaction: the verdict.
    let post = snapshot(c.h, tracked_ids)?;
    match rules::evaluate(mandate, &pre, &post, t) {
        Verdict::Allowed { lev_x100, loss_bps, reduced } => {
            // A reduced position realized part of its PnL: losses feed the cooling-off rule.
            let (realized, cooldown) = record_reduction(c.h, mandate, asset_id, &a, t)?;
            Ok(RunOutcome::Done { lev_x100, loss_bps, reduced, realized, cooldown, post, before: a })
        }
        refused => {
            refuse(refused)?;
            Err(TiltError::InvalidMandate.into())
        }
    }
}

/// After an order or a stop: how much of the position in `asset_id` was closed, its share
/// of the unrealized PnL (realized now), recorded for the cooling-off rule.
/// Returns (realized quote lots, end of a cooling-off it started or 0).
fn record_reduction(
    h: &HawkeyeAccounts,
    mandate: &mut crate::state::Mandate,
    asset_id: u32,
    before: &ViewAssetReturn,
    now: i64,
) -> Result<(i64, i64), ProgramError> {
    if before.base_lots == 0 {
        return Ok((0, 0));
    }
    let after = view_asset(h, asset_id)?;
    let flipped = after.base_lots != 0 && (after.base_lots > 0) != (before.base_lots > 0);
    let lots_before = before.base_lots.unsigned_abs();
    let closed = if flipped { lots_before } else { lots_before.saturating_sub(after.base_lots.unsigned_abs()) };
    if closed == 0 {
        return Ok((0, 0));
    }
    let realized = rules::realized_share(before.unrealized_pnl_quote_lots, lots_before, closed);
    let cooldown = rules::record_close(mandate, now, realized).unwrap_or(0);
    Ok((realized, cooldown))
}

/// Log a refusal (machine line + human line) and return its error code.
fn refuse(v: Verdict) -> ProgramResult {
    match log_refusal(v) {
        Some(e) => Err(e.into()),
        None => Ok(()),
    }
}

/// The refusal's log lines; its error, if it is one.
fn log_refusal(v: Verdict) -> Option<TiltError> {
    match v {
        Verdict::DailyLoss { loss_bps, limit_bps, reopen_at } => {
            msg!(&format!(
                "TILT|v1|REFUSED|code=6002|loss_bps={loss_bps}|limit_bps={limit_bps}|reopen={reopen_at}"
            ));
            msg!(&format!(
                "TILT REFUSED: daily loss {loss_bps} bps >= {limit_bps} bps, next period starts at {reopen_at}"
            ));
            Some(TiltError::DailyLossLocked)
        }
        Verdict::Leverage { lev_x100, limit_x100 } => {
            msg!(&format!(
                "TILT|v1|REFUSED|code=6001|lev_x100={}|limit_lev_x100={limit_x100}",
                lev_x100.min(9_999_999)
            ));
            msg!(&format!(
                "TILT REFUSED: leverage x100 {} > {limit_x100}",
                lev_x100.min(9_999_999)
            ));
            Some(TiltError::LeverageAboveMandate)
        }
        Verdict::CoolingOff { until } => {
            msg!(&format!("TILT|v1|REFUSED|code=6013|until={until}"));
            msg!(&format!("TILT REFUSED: cooling off after losing trades until {until}"));
            Some(TiltError::CoolingOff)
        }
        Verdict::Allowed { .. } => None,
    }
}

// ---------------- stops ----------------

fn stop_refused(r: StopRefusal, asset_id: u32, trigger: u64) -> ProgramResult {
    match r {
        StopRefusal::WrongSide => {
            msg!(&format!("TILT|v1|REFUSED|code=6009|asset_id={asset_id}|trigger={trigger}"));
            msg!("TILT REFUSED: a long's stop must be below the price, a short's above");
            Err(TiltError::StopWrongSide.into())
        }
        StopRefusal::BeyondMandate { cap_ticks } => {
            msg!(&format!("TILT|v1|REFUSED|code=6010|asset_id={asset_id}|trigger={trigger}|cap={cap_ticks}"));
            msg!("TILT REFUSED: stop looser than the mandate's daily loss");
            Err(TiltError::StopBeyondMandate.into())
        }
        StopRefusal::NoPosition => {
            msg!(&format!("TILT|v1|REFUSED|code=6011|asset_id={asset_id}"));
            Err(TiltError::NoPosition.into())
        }
        StopRefusal::BadTrail => Err(TiltError::InvalidStops.into()),
    }
}

/// The stops PDA of `owner`, created on first use (owner pays rent).
fn load_or_create_stops(owner: &AccountInfo, stops_acc: &AccountInfo, create: bool) -> Result<Stops, ProgramError> {
    let (key, bump) = find_program_address(&[STOPS_SEED, owner.key()], &crate::ID);
    if &key != stops_acc.key() || !stops_acc.is_writable() {
        return Err(TiltError::InvalidStops.into());
    }
    if stops_acc.is_owned_by(&crate::ID) {
        let s = Stops::decode(&stops_acc.try_borrow_data()?).ok_or(TiltError::InvalidStops)?;
        if &s.owner != owner.key() {
            return Err(TiltError::InvalidStops.into());
        }
        return Ok(s);
    }
    if !create {
        return Err(TiltError::InvalidStops.into());
    }
    let b = [bump];
    let seeds = [Seed::from(STOPS_SEED), Seed::from(owner.key().as_ref()), Seed::from(&b)];
    create_pda_account(owner, stops_acc, Stops::ACCOUNT_LEN, &crate::ID, &[Signer::from(&seeds)])?;
    Ok(Stops { discriminator: STOPS_DISCRIMINATOR, version: STOPS_VERSION, bump, owner: *owner.key(), ..Default::default() })
}

fn save_stops(stops_acc: &AccountInfo, s: &Stops) -> ProgramResult {
    let mut data = stops_acc.try_borrow_mut_data()?;
    s.encode_into(&mut data).ok_or(ProgramError::AccountDataTooSmall)?;
    Ok(())
}

// ---------------- set_stop ----------------
/// Accounts: phoenix, hawkeye, global_config, owner (s, w: pays rent), mandate (w), guard,
/// trader_account, perp_asset_map, orderbook, stops (w), system_program,
/// [global_trader_index..], [active_trader_buffer..]
pub fn set_stop(accounts: &[AccountInfo], args: &SetStopArgs) -> ProgramResult {
    const FIXED: usize = 11;
    let (gti, atb) = dynamic_tail(accounts, FIXED, args.global_trader_index_count, args.active_trader_buffer_count)?;
    let [phoenix, hawkeye, global_config, owner, mandate_acc, guard, trader_account, perp_asset_map, orderbook, stops_acc, system_program] =
        &accounts[..FIXED]
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    check_program_id(phoenix, &ix::PHOENIX_PROGRAM_ID, "Phoenix")?;
    check_program_id(hawkeye, &ix::HAWKEYE_PROGRAM_ID, "Hawkeye")?;
    if system_program.key() != &crate::cpi::SYSTEM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let Loaded { mut mandate } = load(owner, mandate_acc, Some(guard), Some(trader_account))?;
    let t = now()?;
    rules::apply_pending(&mut mandate, t);
    let (asset_id, tick_size) = orderbook_info(orderbook)?;
    let mut s = load_or_create_stops(owner, stops_acc, true)?;

    if args.trigger_ticks == 0 {
        if let Some(e) = s.find(asset_id) {
            e.active = 0;
        }
        save_stops(stops_acc, &s)?;
        msg!(&format!("TILT|v1|STOP|event=removed|asset_id={asset_id}"));
        return Ok(());
    }

    let h = HawkeyeAccounts { hawkeye, phoenix, global_config, gti, atb, perp_asset_map, trader_account };
    let a = view_asset(&h, asset_id)?;
    if a.base_lots == 0 {
        return stop_refused(StopRefusal::NoPosition, asset_id, args.trigger_ticks);
    }
    let long = a.base_lots > 0;
    let mark = a.mark_price_ticks;
    let tracked = mandate.tracked;
    let pre = snapshot(&h, &tracked[..mandate.tracked_count as usize])?;
    let cap = stops::mandate_cap_ticks(&mandate, t, pre.equity, a.base_lots, mark, tick_size);
    if let Err(r) = stops::validate(long, args.trigger_ticks, mark, cap, args.trail_bps) {
        return stop_refused(r, asset_id, args.trigger_ticks);
    }
    let extras = stops::Extras {
        tp_ticks: args.tp_ticks,
        tp_bps: args.tp_bps,
        activate_ticks: args.activate_ticks,
        breakeven_ticks: args.breakeven_ticks,
    };
    match stops::validate_extras(long, mark, args.trigger_ticks, args.trail_bps, &extras) {
        Ok(()) => {}
        Err(stops::ExtrasRefusal::TakeProfitWrongSide) => {
            msg!(&format!("TILT|v1|REFUSED|code=6014|asset_id={asset_id}|tp={}", args.tp_ticks));
            msg!("TILT REFUSED: a long's take-profit must be above the price, a short's below");
            return Err(TiltError::TakeProfitWrongSide.into());
        }
        Err(stops::ExtrasRefusal::Invalid) => return Err(TiltError::InvalidStops.into()),
    }
    let e = s.slot(asset_id).ok_or(TiltError::InvalidStops)?;
    *e = stops::StopEntry {
        asset_id,
        active: 1,
        long: long as u8,
        trigger_ticks: args.trigger_ticks,
        trail_bps: args.trail_bps,
        peak_ticks: mark,
        reason: args.reason,
        tp_ticks: args.tp_ticks,
        tp_bps: args.tp_bps,
        activate_ticks: args.activate_ticks,
        breakeven_ticks: args.breakeven_ticks,
    };
    save_stops(stops_acc, &s)?;
    msg!(&format!(
        "TILT|v1|STOP|event=set|asset_id={asset_id}|trigger={}|trail_bps={}|mark={mark}|cap={}|reason={}|tp={}|tp_bps={}|activate={}|breakeven={}",
        args.trigger_ticks,
        args.trail_bps,
        cap.unwrap_or(0),
        args.reason,
        args.tp_ticks,
        args.tp_bps,
        args.activate_ticks,
        args.breakeven_ticks
    ));
    Ok(())
}

// ---------------- crank_stop ----------------
/// Anyone can send it. Accounts: phoenix, hawkeye, log_authority, global_config (w),
/// cranker (s), owner, mandate (w), guard, trader_account (w), perp_asset_map (w),
/// orderbook (w), spline_collection (w), stops (w), [global_trader_index..], [active_trader_buffer..]
pub fn crank_stop(accounts: &[AccountInfo], args: &CrankStopArgs) -> ProgramResult {
    const FIXED: usize = 13;
    let (gti, atb) = dynamic_tail(accounts, FIXED, args.global_trader_index_count, args.active_trader_buffer_count)?;
    let [phoenix, hawkeye, log_authority, global_config, cranker, owner, mandate_acc, guard, trader_account, perp_asset_map, orderbook, spline, stops_acc] =
        &accounts[..FIXED]
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !cranker.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_program_id(phoenix, &ix::PHOENIX_PROGRAM_ID, "Phoenix")?;
    check_program_id(hawkeye, &ix::HAWKEYE_PROGRAM_ID, "Hawkeye")?;
    let Loaded { mut mandate } = load_unsigned(owner, mandate_acc, Some(guard), Some(trader_account))?;
    let t = now()?;
    rules::apply_pending(&mut mandate, t);
    let mut s = load_or_create_stops(owner, stops_acc, false)?;
    let (asset_id, tick_size) = orderbook_info(orderbook)?;
    let h = HawkeyeAccounts { hawkeye, phoenix, global_config, gti, atb, perp_asset_map, trader_account };
    let a = view_asset(&h, asset_id)?;
    let Some(e) = s.find(asset_id) else {
        msg!(&format!("TILT|v1|STOP|event=none|asset_id={asset_id}"));
        return Ok(());
    };
    let mark = a.mark_price_ticks;
    match stops::crank(e, a.base_lots, mark) {
        Crank::Cleared => {
            save_stops(stops_acc, &s)?;
            msg!(&format!("TILT|v1|STOP|event=cleared|asset_id={asset_id}"));
            Ok(())
        }
        Crank::Kept { trigger_ticks, moved } => {
            save_stops(stops_acc, &s)?;
            msg!(&format!(
                "TILT|v1|STOP|event={}|asset_id={asset_id}|trigger={trigger_ticks}|mark={mark}",
                if moved { "trail" } else { "kept" }
            ));
            Ok(())
        }
        Crank::Hit { trigger_ticks } => {
            // Close the whole position, reduce-only, at most 3 % worse than the mark.
            let lots = a.base_lots.unsigned_abs();
            let ctx = CloseCtx { phoenix, log_authority, global_config, guard, trader_account, perp_asset_map, orderbook, spline, gti, atb, owner, h: &h };
            let left = close_part(&ctx, &mandate, &a, lots, 300, tick_size, args.global_trader_index_count, args.active_trader_buffer_count)?;
            let (realized, cooldown) = record_reduction(&h, &mut mandate, asset_id, &a, t)?;
            if let Some(e) = s.find(asset_id) {
                if left == 0 {
                    e.active = 0;
                }
            }
            save_stops(stops_acc, &s)?;
            save(mandate_acc, &mandate)?;
            msg!(&format!(
                "TILT|v1|STOP|event=hit|asset_id={asset_id}|trigger={trigger_ticks}|mark={mark}|closed_lots={}|left_lots={left}|realized={realized}|cooldown_until={cooldown}",
                lots - left
            ));
            Ok(())
        }
        Crank::TakeProfit { tp_ticks, close_bps } => {
            // Close the chosen share, reduce-only, at most 1 % worse than the mark.
            let all = a.base_lots.unsigned_abs();
            let lots = ((all as u128 * close_bps as u128 / 10_000) as u64).clamp(1, all);
            let ctx = CloseCtx { phoenix, log_authority, global_config, guard, trader_account, perp_asset_map, orderbook, spline, gti, atb, owner, h: &h };
            let left = close_part(&ctx, &mandate, &a, lots, 100, tick_size, args.global_trader_index_count, args.active_trader_buffer_count)?;
            let (realized, cooldown) = record_reduction(&h, &mut mandate, asset_id, &a, t)?;
            if left == 0 {
                if let Some(e) = s.find(asset_id) {
                    e.active = 0;
                }
            }
            save_stops(stops_acc, &s)?;
            save(mandate_acc, &mandate)?;
            msg!(&format!(
                "TILT|v1|STOP|event=tp|asset_id={asset_id}|tp={tp_ticks}|mark={mark}|closed_lots={}|left_lots={left}|realized={realized}|cooldown_until={cooldown}",
                all - left
            ));
            Ok(())
        }
    }
}

/// Accounts needed to close part of a position on behalf of the owner.
struct CloseCtx<'a, 'b> {
    phoenix: &'a AccountInfo,
    log_authority: &'a AccountInfo,
    global_config: &'a AccountInfo,
    guard: &'a AccountInfo,
    trader_account: &'a AccountInfo,
    perp_asset_map: &'a AccountInfo,
    orderbook: &'a AccountInfo,
    spline: &'a AccountInfo,
    gti: &'a [AccountInfo],
    atb: &'a [AccountInfo],
    owner: &'a AccountInfo,
    h: &'b HawkeyeAccounts<'a>,
}

/// Reduce-only IOC for `lots` of the position, at most `worst_bps` worse than the mark,
/// signed by the guard. Checks it never added risk; returns the lots left.
#[allow(clippy::too_many_arguments)]
fn close_part(
    c: &CloseCtx,
    mandate: &Mandate,
    a: &ViewAssetReturn,
    lots: u64,
    worst_bps: u64,
    tick_size: u64,
    gti_count: u8,
    atb_count: u8,
) -> Result<u64, ProgramError> {
    let mark = a.mark_price_ticks;
    let long = a.base_lots > 0;
    let before = a.base_lots.unsigned_abs();
    let (side, price_in_ticks, num_quote_lots) = if long {
        (Side::Ask, Some((mark.saturating_mul(10_000 - worst_bps) / 10_000).max(1)), None)
    } else {
        let limit = mark.saturating_mul(10_000 + worst_bps) / 10_000;
        (Side::Bid, None, Some((limit + 1).saturating_mul(tick_size).saturating_mul(lots)))
    };
    let order = MarketOrderCpiParams {
        side,
        price_in_ticks,
        num_base_lots: lots,
        num_quote_lots,
        min_base_lots_to_fill: 0,
        min_quote_lots_to_fill: 0,
        self_trade_behavior: ix::types::SelfTradeBehavior::CancelProvide,
        match_limit: None,
        client_order_id: 0x5709,
        last_valid_slot: None,
        order_flags: OrderFlags::ReduceOnly,
        cancel_existing: false,
        global_trader_index_count: gti_count,
        active_trader_buffer_count: atb_count,
    };
    let bump = [mandate.guard_bump];
    let seeds = [Seed::from(GUARD_SEED), Seed::from(c.owner.key().as_ref()), Seed::from(&bump)];
    let common = PhoenixCommon {
        phoenix: c.phoenix,
        log_authority: c.log_authority,
        global_config: c.global_config,
        guard: c.guard,
        trader_account: c.trader_account,
        gti: c.gti,
        atb: c.atb,
    };
    phoenix_market_order(&common, c.perp_asset_map, c.orderbook, c.spline, &order, &[Signer::from(&seeds)])?;
    let after = view_asset(c.h, a.asset_id)?;
    // Never more risk than before (reduce-only already guarantees it; checked anyway).
    if after.base_lots.unsigned_abs() > before || (after.base_lots != 0 && (after.base_lots > 0) != long) {
        return Err(TiltError::InvalidStops.into());
    }
    Ok(after.base_lots.unsigned_abs())
}

// ---------------- limit orders ----------------

fn load_or_create_orders(owner: &AccountInfo, orders_acc: &AccountInfo, create: bool) -> Result<Orders, ProgramError> {
    let (key, bump) = find_program_address(&[ORDERS_SEED, owner.key()], &crate::ID);
    if &key != orders_acc.key() || !orders_acc.is_writable() {
        return Err(TiltError::InvalidOrders.into());
    }
    if orders_acc.is_owned_by(&crate::ID) {
        let o = Orders::decode(&orders_acc.try_borrow_data()?).ok_or(TiltError::InvalidOrders)?;
        if &o.owner != owner.key() {
            return Err(TiltError::InvalidOrders.into());
        }
        return Ok(o);
    }
    if !create {
        return Err(TiltError::InvalidOrders.into());
    }
    let b = [bump];
    let seeds = [Seed::from(ORDERS_SEED), Seed::from(owner.key().as_ref()), Seed::from(&b)];
    create_pda_account(owner, orders_acc, Orders::ACCOUNT_LEN, &crate::ID, &[Signer::from(&seeds)])?;
    Ok(Orders { discriminator: ORDERS_DISCRIMINATOR, version: ORDERS_VERSION, bump, owner: *owner.key(), ..Default::default() })
}

fn save_orders(orders_acc: &AccountInfo, o: &Orders) -> ProgramResult {
    let mut data = orders_acc.try_borrow_mut_data()?;
    o.encode_into(&mut data).ok_or(ProgramError::AccountDataTooSmall)?;
    Ok(())
}

// ---------------- set_order ----------------
/// Place or cancel a limit order. Accounts: owner (s, w: pays rent), mandate, orderbook,
/// orders (w), stops (w), system_program.
pub fn set_order(accounts: &[AccountInfo], args: &SetOrderArgs) -> ProgramResult {
    let [owner, mandate_acc, orderbook, orders_acc, stops_acc, system_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if system_program.key() != &crate::cpi::SYSTEM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let Loaded { mut mandate } = load(owner, mandate_acc, None, None)?;
    let t = now()?;
    rules::apply_pending(&mut mandate, t);
    let mut book = load_or_create_orders(owner, orders_acc, true)?;
    // The stop placed at the fill needs the stops account; the owner pays for it now.
    let stops = load_or_create_stops(owner, stops_acc, true)?;
    save_stops(stops_acc, &stops)?;

    if args.cancel == 1 {
        let i = args.index as usize;
        let e = book.entries.get_mut(i).ok_or(TiltError::InvalidOrders)?;
        e.active = 0;
        save_orders(orders_acc, &book)?;
        msg!(&format!("TILT|v1|ORDER|event=cancelled|index={i}"));
        return Ok(());
    }
    let (asset_id, _) = orderbook_info(orderbook)?;
    if !mandate.active.allows(asset_id) {
        msg!(&format!("TILT|v1|REFUSED|code=6003|asset_id={asset_id}"));
        msg!("TILT REFUSED: market not in mandate");
        return Err(TiltError::MarketNotAllowed.into());
    }
    let e = OrderEntry {
        active: 1,
        asset_id,
        bid: args.bid,
        lots: args.lots,
        limit_ticks: args.limit_ticks,
        stop_ticks: args.stop_ticks,
        trail_bps: args.trail_bps,
        tp_ticks: args.tp_ticks,
        tp_bps: args.tp_bps,
        trail_after_r: args.trail_after_r,
        reason: args.reason,
        created_at: t,
    };
    match orders::validate(&e) {
        Ok(()) => {}
        Err(OrderRefusal::StopWrongSide) => {
            msg!(&format!("TILT|v1|REFUSED|code=6009|asset_id={asset_id}|trigger={}", e.stop_ticks));
            return Err(TiltError::StopWrongSide.into());
        }
        Err(OrderRefusal::TakeProfitWrongSide) => {
            msg!(&format!("TILT|v1|REFUSED|code=6014|asset_id={asset_id}|tp={}", e.tp_ticks));
            return Err(TiltError::TakeProfitWrongSide.into());
        }
        Err(OrderRefusal::Invalid) => return Err(TiltError::InvalidOrders.into()),
    }
    let i = book.free_slot().ok_or(TiltError::InvalidOrders)?;
    book.entries[i] = e;
    save_orders(orders_acc, &book)?;
    msg!(&format!(
        "TILT|v1|ORDER|event=placed|index={i}|asset_id={asset_id}|bid={}|lots={}|limit={}|stop={}|tp={}",
        e.bid, e.lots, e.limit_ticks, e.stop_ticks, e.tp_ticks
    ));
    Ok(())
}

// ---------------- crank_order ----------------
/// Anyone can send it once the price reached the limit. The order then goes through the
/// mandate exactly like a market order, now; refused before Phoenix, it is cancelled.
/// Accounts: phoenix, hawkeye, log_authority, global_config (w), cranker (s), owner,
/// mandate (w), guard, trader_account (w), perp_asset_map (w), orderbook (w),
/// spline_collection (w), orders (w), stops (w), [global_trader_index..], [active_trader_buffer..]
pub fn crank_order(accounts: &[AccountInfo], args: &CrankOrderArgs) -> ProgramResult {
    const FIXED: usize = 14;
    let (gti, atb) = dynamic_tail(accounts, FIXED, args.global_trader_index_count, args.active_trader_buffer_count)?;
    let [phoenix, hawkeye, log_authority, global_config, cranker, owner, mandate_acc, guard, trader_account, perp_asset_map, orderbook, spline, orders_acc, stops_acc] =
        &accounts[..FIXED]
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !cranker.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_program_id(phoenix, &ix::PHOENIX_PROGRAM_ID, "Phoenix")?;
    check_program_id(hawkeye, &ix::HAWKEYE_PROGRAM_ID, "Hawkeye")?;
    let Loaded { mut mandate } = load_unsigned(owner, mandate_acc, Some(guard), Some(trader_account))?;
    let t = now()?;
    rules::apply_pending(&mut mandate, t);
    let mut book = load_or_create_orders(owner, orders_acc, false)?;
    let i = args.index as usize;
    let e = *book.entries.get(i).ok_or(TiltError::InvalidOrders)?;
    let (asset_id, tick_size) = orderbook_info(orderbook)?;
    if e.active == 0 || e.asset_id != asset_id {
        msg!(&format!("TILT|v1|ORDER|event=none|index={i}"));
        return Ok(());
    }
    let h = HawkeyeAccounts { hawkeye, phoenix, global_config, gti, atb, perp_asset_map, trader_account };
    let mark = view_asset(&h, asset_id)?.mark_price_ticks;
    if !orders::triggered(&e, mark) {
        msg!(&format!("TILT|v1|ORDER|event=waiting|index={i}|limit={}|mark={mark}", e.limit_ticks));
        return Ok(());
    }
    if !mandate.active.allows(asset_id) {
        book.entries[i].active = 0;
        save_orders(orders_acc, &book)?;
        msg!(&format!("TILT|v1|ORDER|event=refused|index={i}|asset_id={asset_id}"));
        msg!(&format!("TILT|v1|REFUSED|code=6003|asset_id={asset_id}"));
        return Ok(());
    }
    // Immediate-or-cancel, no worse than the limit.
    let (side, price_in_ticks, num_quote_lots) = if e.bid == 1 {
        (Side::Bid, None, Some((e.limit_ticks + 1).saturating_mul(tick_size).saturating_mul(e.lots)))
    } else {
        (Side::Ask, Some(e.limit_ticks.max(1)), None)
    };
    let o = MarketOrderCpiParams {
        side,
        price_in_ticks,
        num_base_lots: e.lots,
        num_quote_lots,
        min_base_lots_to_fill: 0,
        min_quote_lots_to_fill: 0,
        self_trade_behavior: ix::types::SelfTradeBehavior::CancelProvide,
        match_limit: None,
        client_order_id: 0x11a1,
        last_valid_slot: None,
        order_flags: OrderFlags::None,
        cancel_existing: false,
        global_trader_index_count: args.global_trader_index_count,
        active_trader_buffer_count: args.active_trader_buffer_count,
    };
    let common = PhoenixCommon { phoenix, log_authority, global_config, guard, trader_account, gti, atb };
    let ctx = OrderCtx { h: &h, common: &common, perp_asset_map, orderbook, spline };
    book.entries[i].active = 0;
    match run_order(&ctx, None, &mut mandate, owner, asset_id, tick_size, &o, t)? {
        RunOutcome::PreRefused(v) => {
            // The mandate says no now: the order is cancelled, the refusal recorded.
            save(mandate_acc, &mandate)?;
            save_orders(orders_acc, &book)?;
            msg!(&format!("TILT|v1|ORDER|event=refused|index={i}|asset_id={asset_id}"));
            log_refusal(v);
            Ok(())
        }
        RunOutcome::Done { lev_x100, loss_bps, realized, cooldown, before, .. } => {
            let after = view_asset(&h, asset_id)?;
            let filled = after.base_lots.saturating_sub(before.base_lots).unsigned_abs();
            // The stop chosen with the order protects the position from the fill.
            let mut stop_ticks = 0;
            if after.base_lots != 0 && (after.base_lots > 0) == (e.bid == 1) {
                let tracked = mandate.tracked;
                let post = snapshot(&h, &tracked[..mandate.tracked_count as usize])?;
                let cap = stops::mandate_cap_ticks(&mandate, t, post.equity, after.base_lots, after.mark_price_ticks, tick_size);
                if let Some(entry) = orders::stop_at_fill(&e, asset_id, after.mark_price_ticks, cap) {
                    let mut s = load_or_create_stops(owner, stops_acc, false)?;
                    let slot = s.slot(asset_id).ok_or(TiltError::InvalidStops)?;
                    *slot = entry;
                    stop_ticks = entry.trigger_ticks;
                    save_stops(stops_acc, &s)?;
                }
            }
            save(mandate_acc, &mandate)?;
            save_orders(orders_acc, &book)?;
            msg!(&format!(
                "TILT|v1|ORDER|event=filled|index={i}|asset_id={asset_id}|filled_lots={filled}|mark={mark}|stop={stop_ticks}|lev_x100={}|loss_bps={loss_bps}|realized={realized}|cooldown_until={cooldown}",
                lev_x100.min(9_999_999)
            ));
            Ok(())
        }
    }
}
