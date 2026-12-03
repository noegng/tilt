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
use phoenix_rise::ix::types::{OrderFlags, Side};

use crate::cpi::{
    HawkeyeAccounts, PhoenixCommon, check_program_id, create_pda_account, dynamic_tail, orderbook_info, phoenix_deposit, phoenix_id, phoenix_market_order, phoenix_withdraw, snapshot, token_account_owner_amount, token_transfer, view_asset, dynamic_tail_with_optional, FlightAccounts, FLIGHT_ACCOUNT_COUNT, flight_market_order,
};
use crate::error::TiltError;
use crate::params::{CrankStopArgs, FlowArgs, InitMandateArgs, MarketOrderCpiParams, PlaceOrderArgs, SetStopArgs, UpdateLimitsArgs};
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

    // 2. Margin before the order, day roll.
    let h = HawkeyeAccounts { hawkeye, phoenix, global_config, gti, atb, perp_asset_map, trader_account };
    let tracked = mandate.tracked;
    let tracked_ids = &tracked[..mandate.tracked_count as usize];
    let pre = snapshot(&h, tracked_ids)?;
    rules::roll_day(&mut mandate, t, pre.equity);

    // 2b. Before Phoenix: refuse what is already certain if the order fills completely
    //     (new risk on a locked day, or leverage over the limit), so the refusal carries
    //     Tilt's reason even when Phoenix's own margin check would also reject it.
    if !reduce_only {
        let a = view_asset(&h, asset_id)?;
        let lots = o.num_base_lots.min(i64::MAX as u64) as i64;
        let intent = rules::Intent {
            base_lots_pre: a.base_lots,
            order_lots: if matches!(o.side, Side::Bid) { lots } else { -lots },
            mark_per_lot: a.mark_price_ticks.saturating_mul(tick_size),
            value_pre: if tracked_ids.contains(&asset_id) { a.position_value_quote_lots.unsigned_abs() } else { 0 },
        };
        if let Some(v) = rules::precheck(&mandate, &pre, &intent) {
            return refuse(v);
        }
    }

    // 3. The order, signed by the guard PDA.
    let bump = [mandate.guard_bump];
    let seeds = [Seed::from(GUARD_SEED), Seed::from(owner.key().as_ref()), Seed::from(&bump)];
    let common = PhoenixCommon { phoenix, log_authority, global_config, guard, trader_account, gti, atb };
    match &flight {
        // With Flight: same order, builder fee recorded by Flight (Tilt's revenue).
        Some(f) => flight_market_order(&common, perp_asset_map, orderbook, spline, o, f, &[Signer::from(&seeds)])?,
        None => phoenix_market_order(&common, perp_asset_map, orderbook, spline, o, &[Signer::from(&seeds)])?,
    }

    // 4. Margin after the order, in the same transaction: the verdict.
    let post = snapshot(&h, tracked_ids)?;
    match rules::evaluate(&mandate, &pre, &post) {
        Verdict::Allowed { lev_x100, loss_bps, reduced } => {
            save(mandate_acc, &mandate)?;
            msg!(&format!(
                "TILT|v1|OK|lev_x100={}|loss_bps={}|limit_lev_x100={}|limit_loss_bps={}|equity={}|notional={}|reduced={}",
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
        refused => refuse(refused),
    }
}

/// Log a refusal (machine line + human line) and return its error code.
fn refuse(v: Verdict) -> ProgramResult {
    match v {
        Verdict::DailyLoss { loss_bps, limit_bps, reopen_at } => {
            msg!(&format!(
                "TILT|v1|REFUSED|code=6002|loss_bps={loss_bps}|limit_bps={limit_bps}|reopen={reopen_at}"
            ));
            msg!(&format!(
                "TILT REFUSED: daily loss {loss_bps} bps >= {limit_bps} bps, reopens at {reopen_at}"
            ));
            Err(TiltError::DailyLossLocked.into())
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
            Err(TiltError::LeverageAboveMandate.into())
        }
        Verdict::Allowed { .. } => Ok(()),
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
    let e = s.slot(asset_id).ok_or(TiltError::InvalidStops)?;
    *e = stops::StopEntry {
        asset_id,
        active: 1,
        long: long as u8,
        trigger_ticks: args.trigger_ticks,
        trail_bps: args.trail_bps,
        peak_ticks: mark,
        reason: args.reason,
    };
    save_stops(stops_acc, &s)?;
    msg!(&format!(
        "TILT|v1|STOP|event=set|asset_id={asset_id}|trigger={}|trail_bps={}|mark={mark}|cap={}|reason={}",
        args.trigger_ticks,
        args.trail_bps,
        cap.unwrap_or(0),
        args.reason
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
    let Loaded { mandate } = load_unsigned(owner, mandate_acc, Some(guard), Some(trader_account))?;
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
            let long = a.base_lots > 0;
            let (side, price_in_ticks, num_quote_lots) = if long {
                (Side::Ask, Some((mark.saturating_mul(97) / 100).max(1)), None)
            } else {
                let limit = mark.saturating_mul(103) / 100;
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
                global_trader_index_count: args.global_trader_index_count,
                active_trader_buffer_count: args.active_trader_buffer_count,
            };
            let bump = [mandate.guard_bump];
            let seeds = [Seed::from(GUARD_SEED), Seed::from(owner.key().as_ref()), Seed::from(&bump)];
            let common = PhoenixCommon { phoenix, log_authority, global_config, guard, trader_account, gti, atb };
            phoenix_market_order(&common, perp_asset_map, orderbook, spline, &order, &[Signer::from(&seeds)])?;
            let after = view_asset(&h, asset_id)?;
            // Never more risk than before (reduce-only already guarantees it; checked anyway).
            if after.base_lots.unsigned_abs() > lots || (after.base_lots != 0 && (after.base_lots > 0) != long) {
                return Err(TiltError::InvalidStops.into());
            }
            let left = after.base_lots.unsigned_abs();
            if let Some(e) = s.find(asset_id) {
                if left == 0 {
                    e.active = 0;
                }
            }
            save_stops(stops_acc, &s)?;
            msg!(&format!(
                "TILT|v1|STOP|event=hit|asset_id={asset_id}|trigger={trigger_ticks}|mark={mark}|closed_lots={}|left_lots={left}",
                lots - left
            ));
            Ok(())
        }
    }
}
