//! Cross-program calls: Phoenix (via Rise CPI helpers), Hawkeye views, SPL Token, System.

use phoenix_rise::accounts::PhoenixAccount;
use phoenix_rise::accounts::orderbook::OrderbookHeader;
use phoenix_rise::ix;
use phoenix_rise::ix::HawkeyeInstruction;
use phoenix_rise::ix::hawkeye::{
    HawkeyeReturnData, ViewAssetReturn, ViewMarginReturn, decode_hawkeye_return_data,
};
use pinocchio::account_info::AccountInfo;
use pinocchio::cpi::{get_return_data, invoke_signed, slice_invoke};
use pinocchio::instruction::{AccountMeta, Instruction, Signer};
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;
use pinocchio::sysvars::Sysvar;
use pinocchio::sysvars::rent::Rent;
use pinocchio::{ProgramResult, msg};
use solana_pubkey::Pubkey as SolanaPubkey;

use crate::error::TiltError;
use crate::rules::Snapshot;

pub(crate) const MAX_CPI_ACCOUNTS: usize = 16;
pub(crate) const SYSTEM_PROGRAM_ID: Pubkey = [0u8; 32];

pub(crate) fn phoenix_id() -> Pubkey {
    ix::PHOENIX_PROGRAM_ID.to_bytes()
}

pub(crate) fn token_program_id() -> Pubkey {
    ix::constants::SPL_TOKEN_PROGRAM_ID.to_bytes()
}

pub(crate) fn check_program_id(
    account: &AccountInfo,
    expected: &SolanaPubkey,
    label: &'static str,
) -> ProgramResult {
    if account.key() != &expected.to_bytes() {
        msg!(&format!("tilt: {label} program id mismatch"));
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

/// Splits `[fixed.., gti.., atb..]`, requiring the exact account count.
pub(crate) fn dynamic_tail(
    accounts: &[AccountInfo],
    fixed: usize,
    gti: u8,
    atb: u8,
) -> Result<(&[AccountInfo], &[AccountInfo]), ProgramError> {
    let gti_end = fixed + gti as usize;
    let end = gti_end + atb as usize;
    if gti == 0 || atb == 0 || accounts.len() != end {
        msg!("tilt: invalid account count");
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    Ok((&accounts[fixed..gti_end], &accounts[gti_end..end]))
}

/// Like `dynamic_tail`, plus an optional block of exactly `optional` accounts at the end.
pub(crate) fn dynamic_tail_with_optional(
    accounts: &[AccountInfo],
    fixed: usize,
    gti: u8,
    atb: u8,
    optional: usize,
) -> Result<(&[AccountInfo], &[AccountInfo], Option<&[AccountInfo]>), ProgramError> {
    let gti_end = fixed + gti as usize;
    let end = gti_end + atb as usize;
    if gti == 0 || atb == 0 || (accounts.len() != end && accounts.len() != end + optional) {
        msg!("tilt: invalid account count");
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let extra = (accounts.len() == end + optional).then(|| &accounts[end..]);
    Ok((&accounts[fixed..gti_end], &accounts[gti_end..end], extra))
}

// ---------- Phoenix (Rise CPI helpers, signed by the guard PDA) ----------

pub(crate) struct PhoenixCommon<'a> {
    pub phoenix: &'a AccountInfo,
    pub log_authority: &'a AccountInfo,
    pub global_config: &'a AccountInfo,
    pub guard: &'a AccountInfo,
    pub trader_account: &'a AccountInfo,
    pub gti: &'a [AccountInfo],
    pub atb: &'a [AccountInfo],
}

#[inline(never)]
pub(crate) fn phoenix_deposit(
    c: &PhoenixCommon,
    guard_token: &AccountInfo,
    global_vault: &AccountInfo,
    token_program: &AccountInfo,
    amount: u64,
    signer: &[Signer],
) -> ProgramResult {
    let dep = ix::cpi::phoenix::PhoenixDeposit {
        phoenix_program: c.phoenix,
        log_authority: c.log_authority,
        global_config: c.global_config,
        trader: c.guard,
        trader_token_account: guard_token,
        trader_account: c.trader_account,
        global_vault,
        token_program,
        global_trader_index: c.gti,
        active_trader_buffer: c.atb,
        permission_account: None,
    };
    let mut scratch = ix::cpi::CpiScratch::<
        { MAX_CPI_ACCOUNTS },
        { ix::cpi::phoenix::PhoenixDeposit::DATA_LEN },
    >::new(c.phoenix);
    dep.invoke_signed(ix::cpi::phoenix::PhoenixDepositArgs { amount }, signer, &mut scratch)
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn phoenix_withdraw(
    c: &PhoenixCommon,
    perp_asset_map: &AccountInfo,
    global_vault: &AccountInfo,
    guard_token: &AccountInfo,
    token_program: &AccountInfo,
    withdraw_queue: &AccountInfo,
    amount: u64,
    signer: &[Signer],
) -> ProgramResult {
    let w = ix::cpi::phoenix::PhoenixWithdraw {
        phoenix_program: c.phoenix,
        log_authority: c.log_authority,
        global_config: c.global_config,
        trader: c.guard,
        trader_account: c.trader_account,
        perp_asset_map,
        global_vault,
        trader_token_account: guard_token,
        token_program,
        global_trader_index: c.gti,
        active_trader_buffer: c.atb,
        withdraw_queue,
    };
    let mut scratch = ix::cpi::CpiScratch::<
        { MAX_CPI_ACCOUNTS },
        { ix::cpi::phoenix::PhoenixWithdraw::DATA_LEN },
    >::new(c.phoenix);
    w.invoke_signed(ix::cpi::phoenix::PhoenixWithdrawArgs { amount }, signer, &mut scratch)
}

#[inline(never)]
pub(crate) fn phoenix_market_order(
    c: &PhoenixCommon,
    perp_asset_map: &AccountInfo,
    orderbook: &AccountInfo,
    spline: &AccountInfo,
    o: &crate::params::MarketOrderCpiParams,
    signer: &[Signer],
) -> ProgramResult {
    let order = ix::cpi::phoenix::PlaceMarketOrder {
        phoenix_program: c.phoenix,
        log_authority: c.log_authority,
        global_config: c.global_config,
        trader: c.guard,
        trader_account: c.trader_account,
        perp_asset_map,
        global_trader_index: c.gti,
        active_trader_buffer: c.atb,
        orderbook,
        spline_collection: spline,
    };
    let mut scratch = ix::cpi::CpiScratch::<
        { MAX_CPI_ACCOUNTS },
        { ix::cpi::phoenix::PlaceMarketOrder::MAX_DATA_LEN },
    >::new(c.phoenix);
    order.invoke_signed(
        ix::cpi::phoenix::PlaceMarketOrderArgs {
            side: o.side,
            price_in_ticks: o.price_in_ticks,
            num_base_lots: o.num_base_lots,
            num_quote_lots: o.num_quote_lots,
            min_base_lots_to_fill: o.min_base_lots_to_fill,
            min_quote_lots_to_fill: o.min_quote_lots_to_fill,
            self_trade_behavior: o.self_trade_behavior,
            match_limit: o.match_limit,
            client_order_id: o.client_order_id,
            last_valid_slot: o.last_valid_slot,
            order_flags: o.order_flags,
            cancel_existing: o.cancel_existing,
        },
        signer,
        &mut scratch,
    )
}

// ---------- Flight (builder fee), pattern from Rise's close-position-and-withdraw example ----------

pub(crate) const FLIGHT_ACCOUNT_COUNT: usize = 5;

pub(crate) struct FlightAccounts<'a> {
    pub program: &'a AccountInfo,
    pub builder_authority: &'a AccountInfo,
    pub builder_trader_account: &'a AccountInfo,
    pub global_state: &'a AccountInfo,
    pub builder_state: &'a AccountInfo,
}

impl<'a> FlightAccounts<'a> {
    pub fn from(a: &'a [AccountInfo]) -> Result<Self, ProgramError> {
        let [program, builder_authority, builder_trader_account, global_state, builder_state] = a else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        // The guard PDA signs this CPI: it must go to Flight and nowhere else.
        check_program_id(program, &ix::flight::FLIGHT_PROGRAM_ID, "Flight")?;
        let gs = ix::flight::get_flight_global_state_address().map_err(|_| ProgramError::InvalidAccountData)?;
        let bs = ix::flight::get_flight_builder_state_address(&SolanaPubkey::new_from_array(*builder_authority.key()))
            .map_err(|_| ProgramError::InvalidAccountData)?;
        if global_state.key() != &gs.to_bytes() || builder_state.key() != &bs.to_bytes() {
            msg!("tilt: Flight state account mismatch");
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Self { program, builder_authority, builder_trader_account, global_state, builder_state })
    }
}

/// The same market order, wrapped in Flight's `proxy_instruction`: Flight records the
/// builder fee and forwards the inner Phoenix order. Signed by the guard PDA.
#[inline(never)]
pub(crate) fn flight_market_order<'a>(
    c: &PhoenixCommon<'a>,
    perp_asset_map: &'a AccountInfo,
    orderbook: &'a AccountInfo,
    spline: &'a AccountInfo,
    o: &crate::params::MarketOrderCpiParams,
    f: &FlightAccounts<'a>,
    signer: &[Signer],
) -> ProgramResult {
    // Data: Flight discriminant + Phoenix PlaceMarketOrder data (discriminant, IOC tag,
    // packet). Tilt's order args are the IOC packet followed by the two account counts.
    let packet = borsh::to_vec(o).map_err(|_| ProgramError::InvalidInstructionData)?;
    let mut data: Vec<u8> = Vec::with_capacity(17 + packet.len());
    data.extend_from_slice(&ix::FlightInstruction::ProxyInstruction.discriminant());
    data.extend_from_slice(&ix::PhoenixInstruction::PlaceMarketOrder.discriminant());
    data.push(2); // OrderPacket::ImmediateOrCancel
    data.extend_from_slice(&packet[..packet.len() - 2]);

    let n = 6 + 8 + c.gti.len() + c.atb.len();
    let mut infos: Vec<&AccountInfo> = Vec::with_capacity(n);
    let mut metas: Vec<AccountMeta> = Vec::with_capacity(n);
    fn meta(a: &AccountInfo, writable: bool, signer: bool) -> AccountMeta<'_> {
        AccountMeta::new(a.key(), writable, signer)
    }
    let mut push = |m: AccountMeta<'a>| metas.push(m);
    // Flight's own accounts.
    push(meta(f.global_state, false, false));
    push(meta(c.phoenix, false, false));
    push(meta(f.builder_authority, false, false));
    push(meta(f.builder_trader_account, true, false));
    push(meta(f.builder_state, false, false));
    push(meta(c.guard, false, false));
    // The inner Phoenix order, roles as in Rise's PlaceMarketOrder CPI.
    push(meta(c.phoenix, false, false));
    push(meta(c.log_authority, false, false));
    push(meta(c.global_config, true, false));
    push(meta(c.guard, false, true));
    push(meta(c.trader_account, true, false));
    push(meta(perp_asset_map, true, false));
    for a in c.gti.iter().chain(c.atb.iter()) {
        push(meta(a, true, false));
    }
    push(meta(orderbook, true, false));
    push(meta(spline, true, false));
    infos.extend([f.global_state, c.phoenix, f.builder_authority, f.builder_trader_account, f.builder_state, c.guard]);
    infos.extend([c.phoenix, c.log_authority, c.global_config, c.guard, c.trader_account, perp_asset_map]);
    infos.extend(c.gti.iter());
    infos.extend(c.atb.iter());
    infos.extend([orderbook, spline]);
    let instruction = Instruction { program_id: f.program.key(), data: &data, accounts: &metas };
    pinocchio::cpi::slice_invoke_signed(&instruction, &infos, signer)
}

/// Asset id from a Phoenix orderbook header (owner and discriminator checked).
/// Asset id and tick size (quote lots per base lot per tick), read from the
/// Phoenix-owned orderbook header (owner and discriminant checked).
pub(crate) fn orderbook_info(orderbook: &AccountInfo) -> Result<(u32, u64), ProgramError> {
    if !orderbook.is_owned_by(&phoenix_id()) {
        return Err(TiltError::InvalidOrderbook.into());
    }
    let data = orderbook.try_borrow_data()?;
    let id_off = core::mem::offset_of!(OrderbookHeader, asset_id);
    let tick_off = core::mem::offset_of!(OrderbookHeader, tick_size_in_quote_lots_per_base_lot);
    if data.len() < id_off.max(tick_off) + 8 || data[..8] != PhoenixAccount::Orderbook.discriminant() {
        return Err(TiltError::InvalidOrderbook.into());
    }
    let asset_id = u32::from_le_bytes(data[id_off..id_off + 4].try_into().unwrap());
    let tick = u64::from_le_bytes(data[tick_off..tick_off + 8].try_into().unwrap());
    if tick == 0 {
        return Err(TiltError::InvalidOrderbook.into());
    }
    Ok((asset_id, tick))
}

// ---------- Hawkeye views ----------

pub(crate) struct HawkeyeAccounts<'a> {
    pub hawkeye: &'a AccountInfo,
    pub phoenix: &'a AccountInfo,
    pub global_config: &'a AccountInfo,
    pub gti: &'a [AccountInfo],
    pub atb: &'a [AccountInfo],
    pub perp_asset_map: &'a AccountInfo,
    pub trader_account: &'a AccountInfo,
}

#[inline(never)]
fn view_margin(h: &HawkeyeAccounts) -> Result<ViewMarginReturn, ProgramError> {
    let view = ix::cpi::hawkeye::ViewMargin {
        hawkeye_program: h.hawkeye,
        phoenix_program: h.phoenix,
        global_config: h.global_config,
        global_trader_index: h.gti,
        active_trader_buffer: h.atb,
        perp_asset_map: h.perp_asset_map,
        trader: h.trader_account,
    };
    let mut scratch = ix::cpi::CpiScratch::<
        { MAX_CPI_ACCOUNTS },
        { ix::cpi::hawkeye::ViewMargin::DATA_LEN },
    >::new(h.hawkeye);
    view.invoke_and_decode(&mut scratch).map_err(|_| TiltError::HawkeyeDecode.into())
}

/// Hawkeye `ViewMarginForAsset` (no Rise CPI helper: built by hand).
/// Accounts and data mirror `create_hawkeye_view_margin_for_asset_ix`.
#[inline(never)]
pub(crate) fn view_asset(h: &HawkeyeAccounts, asset_id: u32) -> Result<ViewAssetReturn, ProgramError> {
    let mut data = [0u8; 16];
    data[..8].copy_from_slice(&HawkeyeInstruction::ViewMarginForAsset.discriminant());
    data[8..12].copy_from_slice(&asset_id.to_le_bytes());
    let n = 4 + h.gti.len() + h.atb.len();
    let mut infos: Vec<&AccountInfo> = Vec::with_capacity(n);
    infos.push(h.phoenix);
    infos.push(h.global_config);
    infos.extend(h.gti.iter());
    infos.extend(h.atb.iter());
    infos.push(h.perp_asset_map);
    infos.push(h.trader_account);
    let metas: Vec<AccountMeta> = infos.iter().map(|a| AccountMeta::readonly(a.key())).collect();
    let instruction = Instruction { program_id: h.hawkeye.key(), data: &data, accounts: &metas };
    slice_invoke(&instruction, &infos).map_err(|_| ProgramError::from(TiltError::HawkeyeDecode))?;
    let rd = get_return_data().ok_or(TiltError::HawkeyeDecode)?;
    if rd.program_id() != h.hawkeye.key() {
        return Err(TiltError::HawkeyeDecode.into());
    }
    match decode_hawkeye_return_data(rd.as_slice()) {
        Ok(HawkeyeReturnData::Asset(a)) if a.asset_id == asset_id => Ok(a),
        _ => Err(TiltError::HawkeyeDecode.into()),
    }
}

/// Equity, initial margin and sum of |position value| over `assets`.
pub(crate) fn snapshot(h: &HawkeyeAccounts, assets: &[u32]) -> Result<Snapshot, ProgramError> {
    let m = view_margin(h)?;
    let equity = (m.collateral_quote_lots as i128 + m.unrealized_pnl_quote_lots as i128)
        .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    let mut notional: u64 = 0;
    for &id in assets {
        let a = view_asset(h, id)?;
        notional = notional.saturating_add(a.position_value_quote_lots.unsigned_abs());
    }
    Ok(Snapshot { equity, initial_margin: m.initial_margin_quote_lots, notional })
}

// ---------- SPL Token ----------

/// (owner, amount) of an SPL token account owned by the token program.
pub(crate) fn token_account_owner_amount(acc: &AccountInfo) -> Result<(Pubkey, u64), ProgramError> {
    if !acc.is_owned_by(&token_program_id()) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let d = acc.try_borrow_data()?;
    if d.len() < 72 {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut owner = [0u8; 32];
    owner.copy_from_slice(&d[32..64]);
    let mut amt = [0u8; 8];
    amt.copy_from_slice(&d[64..72]);
    Ok((owner, u64::from_le_bytes(amt)))
}

pub(crate) fn token_transfer(
    token_program: &AccountInfo,
    from: &AccountInfo,
    to: &AccountInfo,
    authority: &AccountInfo,
    amount: u64,
    signer: &[Signer],
) -> ProgramResult {
    let mut data = [0u8; 9];
    data[0] = 3; // Transfer
    data[1..].copy_from_slice(&amount.to_le_bytes());
    let metas = [
        AccountMeta::writable(from.key()),
        AccountMeta::writable(to.key()),
        AccountMeta::readonly_signer(authority.key()),
    ];
    let instruction = Instruction { program_id: token_program.key(), data: &data, accounts: &metas };
    invoke_signed::<3>(&instruction, &[from, to, authority], signer)
}

// ---------- System: create the mandate PDA (robust to pre-funded addresses) ----------

pub(crate) fn create_pda_account(
    payer: &AccountInfo,
    new_account: &AccountInfo,
    space: usize,
    owner_program: &Pubkey,
    signer: &[Signer],
) -> ProgramResult {
    let required = Rent::get()?.minimum_balance(space);
    let current = new_account.lamports();
    if current == 0 {
        let mut data = [0u8; 52];
        data[4..12].copy_from_slice(&required.to_le_bytes());
        data[12..20].copy_from_slice(&(space as u64).to_le_bytes());
        data[20..52].copy_from_slice(owner_program);
        let metas = [AccountMeta::writable_signer(payer.key()), AccountMeta::writable_signer(new_account.key())];
        let instruction = Instruction { program_id: &SYSTEM_PROGRAM_ID, data: &data, accounts: &metas };
        return invoke_signed::<2>(&instruction, &[payer, new_account], signer);
    }
    if current < required {
        let mut data = [0u8; 12];
        data[0] = 2; // Transfer
        data[4..12].copy_from_slice(&(required - current).to_le_bytes());
        let metas = [AccountMeta::writable_signer(payer.key()), AccountMeta::writable(new_account.key())];
        let instruction = Instruction { program_id: &SYSTEM_PROGRAM_ID, data: &data, accounts: &metas };
        invoke_signed::<2>(&instruction, &[payer, new_account], &[])?;
    }
    let mut data = [0u8; 12];
    data[0] = 8; // Allocate
    data[4..12].copy_from_slice(&(space as u64).to_le_bytes());
    let metas = [AccountMeta::writable_signer(new_account.key())];
    let instruction = Instruction { program_id: &SYSTEM_PROGRAM_ID, data: &data, accounts: &metas };
    invoke_signed::<1>(&instruction, &[new_account], signer)?;
    let mut data = [0u8; 36];
    data[0] = 1; // Assign
    data[4..36].copy_from_slice(owner_program);
    let instruction = Instruction { program_id: &SYSTEM_PROGRAM_ID, data: &data, accounts: &metas };
    invoke_signed::<1>(&instruction, &[new_account], signer)
}
