//! Test harness: the real Phoenix mainnet programs in LiteSVM (Rise fixture) + Tilt.
#![allow(dead_code)]

use std::path::PathBuf;

use base64::Engine as _;
use borsh::{BorshSerialize, to_vec};
use phoenix_rise::accounts::orderbook::OrderbookHeader;
use phoenix_rise::ix::HAWKEYE_PROGRAM_ID;
use phoenix_rise::ix::constants::{
    PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID,
    compute_discriminant,
};
use phoenix_rise::ix::create_ata::create_associated_token_account_idempotent_ix;
use phoenix_rise::ix::ember_deposit::{EmberDepositParams, create_ember_deposit_ix};
use phoenix_rise::ix::market_order::{MarketOrderParams, create_place_market_order_ix};
use phoenix_rise::ix::register_trader::{RegisterTraderParams, create_register_trader_ix};
use phoenix_rise::ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_litesvm_test::{
    SdkLocalnetContext, SdkLocalnetProgram, default_sdk_localnet_fixture,
    find_sdk_localnet_program_paths, parse_pubkey, parse_pubkeys,
};
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;
use tilt::state::{Limits, MAX_MARKETS, Mandate};
use tilt::{FlowArgs, InitMandateArgs, MarketOrderCpiParams, PlaceOrderArgs, UpdateLimitsArgs, tags};

pub const USDC: u64 = 1_000_000; // atoms per USDC (= Phoenix quote lots)
pub const DAY: u32 = 86_400;
pub const SYSTEM_PROGRAM: Pubkey = Pubkey::new_from_array([0; 32]);

pub fn program_id() -> Pubkey {
    Pubkey::new_from_array(tilt::ID)
}

pub fn context() -> SdkLocalnetContext {
    let paths = find_sdk_localnet_program_paths().expect("Phoenix programs (mainnet cache)");
    let so = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/deploy/tilt.so");
    assert!(so.exists(), "build the program first: cargo-build-sbf");
    let fixture = default_sdk_localnet_fixture().expect("fixture");
    let mut c = SdkLocalnetContext::new_with_programs(
        fixture,
        paths,
        [SdkLocalnetProgram::new(program_id(), so)],
    );
    c.execute_setup();
    c.svm.warp_to_slot(200);
    c.send_fixture_transaction("oracleSetPrices");
    c.send_fixture_transaction("splineUpdatePrices");
    c.send_fixture_transaction("orderbookPlaceLevels");
    c
}

// ---------- clock ----------
pub fn now(c: &SdkLocalnetContext) -> i64 {
    c.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp
}

/// Phoenix refuses withdrawals for 150 slots after a deposit.
pub fn after_deposit_cooldown(c: &mut SdkLocalnetContext) {
    let slot = c.svm.get_sysvar::<solana_clock::Clock>().slot;
    c.svm.warp_to_slot(slot + 151);
    c.svm.expire_blockhash();
}

pub fn set_time(c: &mut SdkLocalnetContext, unix: i64) {
    let mut clock = c.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp = unix;
    c.svm.set_sysvar(&clock);
    c.svm.expire_blockhash();
}

// ---------- addresses ----------
pub fn guard_of(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[tilt::GUARD_SEED, owner.as_ref()], &program_id()).0
}

pub fn mandate_of(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[tilt::MANDATE_SEED, owner.as_ref()], &program_id()).0
}

pub fn trader_pda(authority: &Pubkey, pda_index: u8, sub: u8) -> Pubkey {
    Pubkey::find_program_address(
        &[b"trader", authority.as_ref(), &[pda_index, sub]],
        &PHOENIX_PROGRAM_ID,
    )
    .0
}

pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    let ata_program: Pubkey = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL".parse().unwrap();
    Pubkey::find_program_address(&[owner.as_ref(), SPL_TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()], &ata_program).0
}

pub fn asset_id(c: &SdkLocalnetContext, symbol: &str) -> u32 {
    let book = parse_pubkey(&c.market(symbol).orderbook).unwrap();
    let data = c.account_data(&book);
    let off = core::mem::offset_of!(OrderbookHeader, asset_id);
    u32::from_le_bytes(data[off..off + 4].try_into().unwrap())
}

pub fn limits(lev_x100: u16, loss_bps: u16, delay: u32, markets: &[u32]) -> Limits {
    let mut m = [0u32; MAX_MARKETS];
    m[..markets.len()].copy_from_slice(markets);
    Limits {
        max_leverage_x100: lev_x100,
        max_daily_loss_bps: loss_bps,
        loosen_delay_secs: delay,
        market_count: markets.len() as u8,
        markets: m,
        ..Default::default()
    }
}

// ---------- the trader under test ----------
#[derive(Clone, Copy, Debug)]
pub struct Trader {
    pub owner: Pubkey,
    pub guard: Pubkey,
    pub mandate: Pubkey,
    pub trader_account: Pubkey,
    pub guard_token: Pubkey,
    pub owner_token: Pubkey,
}

pub fn trader(c: &SdkLocalnetContext, actor: &str) -> Trader {
    let owner = c.actor_pubkey(actor);
    let guard = guard_of(&owner);
    let phx_mint = c.phoenix_collateral_mint();
    Trader {
        owner,
        guard,
        mandate: mandate_of(&owner),
        trader_account: trader_pda(&guard, 0, 0),
        guard_token: ata(&guard, &phx_mint),
        owner_token: parse_pubkey(&c.actor(actor).phoenix_token_account).unwrap(),
    }
}

fn tilt_ix<P: BorshSerialize>(tag: &str, args: &P, accounts: Vec<AccountMeta>) -> Instruction {
    let mut data = compute_discriminant(tag).to_vec();
    data.extend(to_vec(args).unwrap());
    Instruction { program_id: program_id(), accounts, data }
}

fn counts(c: &SdkLocalnetContext) -> (u8, u8) {
    (
        c.fixture.addresses.global_trader_index.len() as u8,
        c.fixture.addresses.active_trader_buffer.len() as u8,
    )
}

fn dyn_metas(c: &SdkLocalnetContext) -> Vec<AccountMeta> {
    parse_pubkeys(&c.fixture.addresses.global_trader_index)
        .into_iter()
        .chain(parse_pubkeys(&c.fixture.addresses.active_trader_buffer))
        .map(|k| AccountMeta::new(k, false))
        .collect()
}

pub fn init_mandate_ix(t: &Trader, signer: Pubkey, l: Limits) -> Instruction {
    tilt_ix(
        tags::INIT_MANDATE,
        &InitMandateArgs { limits: l },
        vec![
            AccountMeta::new(signer, true),
            AccountMeta::new(t.mandate, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
        ],
    )
}

pub fn update_limits_ix(t: &Trader, signer: Pubkey, l: Limits) -> Instruction {
    tilt_ix(
        tags::UPDATE_LIMITS,
        &UpdateLimitsArgs { limits: l },
        vec![AccountMeta::new_readonly(signer, true), AccountMeta::new(t.mandate, false)],
    )
}

pub fn deposit_ix(c: &SdkLocalnetContext, t: &Trader, signer: Pubkey, amount: u64) -> Instruction {
    let (g, a) = counts(c);
    let mut accs = vec![
        AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
        AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
        AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
        AccountMeta::new_readonly(signer, true),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(t.guard, false),
        AccountMeta::new(t.owner_token, false),
        AccountMeta::new(t.guard_token, false),
        AccountMeta::new(t.trader_account, false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.global_vault).unwrap(), false),
        AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
    ];
    accs.extend(dyn_metas(c));
    tilt_ix(
        tags::DEPOSIT,
        &FlowArgs { amount, global_trader_index_count: g, active_trader_buffer_count: a },
        accs,
    )
}

pub fn withdraw_ix(
    c: &SdkLocalnetContext,
    t: &Trader,
    signer: Pubkey,
    amount: u64,
    destination: Pubkey,
) -> Instruction {
    let (g, a) = counts(c);
    let mut accs = vec![
        AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
        AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
        AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
        AccountMeta::new_readonly(signer, true),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(t.guard, false),
        AccountMeta::new(t.trader_account, false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap(), false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.global_vault).unwrap(), false),
        AccountMeta::new(t.guard_token, false),
        AccountMeta::new(destination, false),
        AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.withdraw_queue).unwrap(), false),
    ];
    accs.extend(dyn_metas(c));
    tilt_ix(
        tags::WITHDRAW,
        &FlowArgs { amount, global_trader_index_count: g, active_trader_buffer_count: a },
        accs,
    )
}

/// Market order through Tilt. Buy: worst price = price_usd; sell: worst price = price_usd.
#[allow(clippy::too_many_arguments)]
pub fn order_ix(
    c: &SdkLocalnetContext,
    t: &Trader,
    signer: Pubkey,
    symbol: &str,
    side: Side,
    lots: u64,
    worst_price_usd: f64,
    flags: OrderFlags,
) -> Vec<Instruction> {
    let market = c.market(symbol);
    let qd = c.fixture_mint("fakeUsdc").decimals;
    let (g, a) = counts(c);
    let ticks = market.price_usd_to_ticks(worst_price_usd, qd);
    let (price_in_ticks, num_quote_lots) = match side {
        Side::Bid => (None, Some((ticks + 1) * market.tick_size_in_quote_lots_per_base_lot * lots)),
        Side::Ask => (Some(ticks.max(1)), None),
    };
    let order = MarketOrderCpiParams {
        side,
        price_in_ticks,
        num_base_lots: lots,
        num_quote_lots,
        min_base_lots_to_fill: 0,
        min_quote_lots_to_fill: 0,
        self_trade_behavior: SelfTradeBehavior::CancelProvide,
        match_limit: None,
        client_order_id: 42,
        last_valid_slot: None,
        order_flags: flags,
        cancel_existing: false,
        global_trader_index_count: g,
        active_trader_buffer_count: a,
    };
    let mut accs = vec![
        AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
        AccountMeta::new_readonly(HAWKEYE_PROGRAM_ID, false),
        AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
        AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
        AccountMeta::new_readonly(signer, true),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(t.guard, false),
        AccountMeta::new(t.trader_account, false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap(), false),
        AccountMeta::new(parse_pubkey(&market.orderbook).unwrap(), false),
        AccountMeta::new(parse_pubkey(&market.spline).unwrap(), false),
    ];
    accs.extend(dyn_metas(c));
    vec![
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        tilt_ix(tags::PLACE_MARKET_ORDER, &PlaceOrderArgs { order }, accs),
    ]
}

/// Re-target the fixture onboarder's "enable capabilities" at `trader_account`.
pub fn enable_caps_ix(c: &SdkLocalnetContext, trader_account: Pubkey) -> Instruction {
    let taker0_trader = c.actor_trader("taker0");
    let ser = c
        .fixture
        .setup_transactions
        .iter()
        .find(|t| t.name == "seedTaker0Collateral")
        .unwrap()
        .instructions
        .iter()
        .find(|i| i.name == "enableTaker0TraderCapabilities")
        .unwrap()
        .clone();
    Instruction {
        program_id: parse_pubkey(&ser.program_id).unwrap(),
        accounts: ser
            .accounts
            .iter()
            .map(|a| {
                let mut k = parse_pubkey(&a.pubkey).unwrap();
                if k == taker0_trader {
                    k = trader_account;
                }
                AccountMeta { pubkey: k, is_signer: a.is_signer, is_writable: a.is_writable }
            })
            .collect(),
        data: base64::engine::general_purpose::STANDARD.decode(&ser.data_base64).unwrap(),
    }
}

/// Register the guard's Phoenix account, enable it, create the mandate, wrap and deposit.
pub fn onboard(c: &mut SdkLocalnetContext, actor: &str, l: Limits, deposit_usdc: u64) -> Trader {
    let t = trader(c, actor);
    let payer = c.signer_pubkey("payer");
    let reg = create_register_trader_ix(
        RegisterTraderParams::builder()
            .payer(t.owner)
            .trader(t.guard)
            .trader_account(t.trader_account)
            .max_positions(128)
            .trader_pda_index(0)
            .subaccount_index(0)
            .build()
            .unwrap(),
    )
    .unwrap();
    // Hugo signs register + mandate in one transaction.
    send_ok(c, vec![reg.into(), init_mandate_ix(&t, t.owner, l)], "onboard");
    let caps = enable_caps_ix(c, t.trader_account);
    send_ok(c, vec![caps], "enable-capabilities");
    let phx_mint = c.phoenix_collateral_mint();
    let create = create_associated_token_account_idempotent_ix(payer, t.guard, phx_mint).unwrap();
    send_ok(c, vec![create.into()], "guard-ata");
    if deposit_usdc > 0 {
        deposit(c, actor, &t, deposit_usdc * USDC);
    }
    t
}

/// Wrap fake USDC into Phoenix collateral (owner's ATA), then Tilt deposit.
pub fn deposit(c: &mut SdkLocalnetContext, actor: &str, t: &Trader, atoms: u64) {
    c.airdrop_usdc_to_actor(actor, atoms);
    let a = c.actor(actor);
    let ember = create_ember_deposit_ix(
        EmberDepositParams::builder()
            .trader(t.owner)
            .usdc_mint(c.fake_usdc_mint())
            .canonical_mint(c.phoenix_collateral_mint())
            .trader_usdc_account(parse_pubkey(&a.fake_usdc_token_account).unwrap())
            .trader_phoenix_account(t.owner_token)
            .amount(atoms)
            .build()
            .unwrap(),
    )
    .unwrap();
    let dep = deposit_ix(c, t, t.owner, atoms);
    send_ok(c, vec![ember.into(), dep], "deposit");
}

pub fn mandate(c: &SdkLocalnetContext, t: &Trader) -> Mandate {
    Mandate::decode(&c.account_data(&t.mandate)).expect("mandate")
}

pub fn token_amount(c: &SdkLocalnetContext, account: &Pubkey) -> u64 {
    let d = c.account_data(account);
    u64::from_le_bytes(d[64..72].try_into().unwrap())
}

// ---------- sending ----------
#[derive(Debug)]
pub struct Sent {
    pub logs: Vec<String>,
    pub cu: u64,
}

pub fn send(c: &mut SdkLocalnetContext, ixs: Vec<Instruction>) -> Result<Sent, (String, Vec<String>)> {
    c.svm.expire_blockhash();
    match c.try_send_instructions_with_metadata(ixs, "payer") {
        Ok(m) => Ok(Sent { logs: m.logs.clone(), cu: m.compute_units_consumed }),
        Err(f) => Err((format!("{:?}", f.err), f.meta.logs.clone())),
    }
}

pub fn send_ok(c: &mut SdkLocalnetContext, ixs: Vec<Instruction>, label: &str) -> Sent {
    send(c, ixs).unwrap_or_else(|(e, logs)| panic!("{label} failed: {e}\n{}", logs.join("\n")))
}

/// Expect a failure; returns (error, logs).
pub fn send_err(c: &mut SdkLocalnetContext, ixs: Vec<Instruction>, label: &str) -> (String, Vec<String>) {
    match send(c, ixs) {
        Ok(s) => panic!("{label} should have failed:\n{}", s.logs.join("\n")),
        Err(e) => e,
    }
}

pub fn tilt_line<'a>(logs: &'a [String], kind: &str) -> &'a str {
    let needle = format!("TILT|v1|{kind}");
    logs.iter()
        .find(|l| l.contains(&needle))
        .unwrap_or_else(|| panic!("no {needle} line in:\n{}", logs.join("\n")))
}

pub fn field(line: &str, key: &str) -> i64 {
    let needle = format!("{key}=");
    line.split('|')
        .find_map(|p| p.trim().strip_prefix(&needle))
        .unwrap_or_else(|| panic!("no {key} in {line}"))
        .trim_end_matches('"')
        .parse()
        .unwrap_or_else(|_| panic!("bad {key} in {line}"))
}

pub fn custom_code(err: &str) -> Option<u32> {
    let i = err.find("Custom(")?;
    err[i + 7..].split(')').next()?.parse().ok()
}

/// Collateral of any Phoenix trader account, read through Hawkeye ViewMargin.
pub fn hawkeye_collateral(c: &mut SdkLocalnetContext, trader_account: Pubkey) -> i64 {
    use phoenix_rise::ix::hawkeye::{HawkeyeReturnData, HawkeyeTraderViewAccounts, create_hawkeye_view_margin_ix, decode_hawkeye_return_data};
    let accounts = HawkeyeTraderViewAccounts {
        phoenix_program_id: *phoenix_rise::ix::constants::PHOENIX_PROGRAM_ID,
        global_config: *phoenix_rise::ix::constants::PHOENIX_GLOBAL_CONFIGURATION,
        global_trader_index: phoenix_rise_litesvm_test::parse_pubkeys(&c.fixture.addresses.global_trader_index),
        active_trader_buffer: phoenix_rise_litesvm_test::parse_pubkeys(&c.fixture.addresses.active_trader_buffer),
        perp_asset_map: parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap(),
        trader: trader_account,
    };
    c.svm.expire_blockhash();
    let tx = c.send_instructions_with_metadata(vec![create_hawkeye_view_margin_ix(accounts).into()], "payer", "hawkeye-view-margin");
    let Ok(HawkeyeReturnData::Margin(m)) = decode_hawkeye_return_data(&tx.return_data.data) else { panic!("expected Hawkeye margin") };
    m.collateral_quote_lots
}

// ---------- stops ----------
pub fn stops_of(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[tilt::stops::STOPS_SEED, owner.as_ref()], &program_id()).0
}

pub fn price_ticks(c: &SdkLocalnetContext, symbol: &str, usd: f64) -> u64 {
    let qd = c.fixture_mint("fakeUsdc").decimals;
    c.market(symbol).price_usd_to_ticks(usd, qd)
}

pub fn set_stop_ix(c: &SdkLocalnetContext, t: &Trader, signer: Pubkey, symbol: &str, trigger_ticks: u64, trail_bps: u16) -> Instruction {
    set_stop_full_ix(c, t, signer, symbol, trigger_ticks, trail_bps, tilt::stops::Extras::default())
}

/// A stop with a take-profit and/or a trailing activation.
pub fn set_stop_full_ix(
    c: &SdkLocalnetContext,
    t: &Trader,
    signer: Pubkey,
    symbol: &str,
    trigger_ticks: u64,
    trail_bps: u16,
    x: tilt::stops::Extras,
) -> Instruction {
    let market = c.market(symbol);
    let (g, a) = counts(c);
    let mut accs = vec![
        AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
        AccountMeta::new_readonly(HAWKEYE_PROGRAM_ID, false),
        AccountMeta::new_readonly(*PHOENIX_GLOBAL_CONFIGURATION, false),
        AccountMeta::new(signer, true),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(t.guard, false),
        AccountMeta::new_readonly(t.trader_account, false),
        AccountMeta::new_readonly(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap(), false),
        AccountMeta::new_readonly(parse_pubkey(&market.orderbook).unwrap(), false),
        AccountMeta::new(stops_of(&t.owner), false),
        AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
    ];
    accs.extend(dyn_metas(c));
    let args = tilt::SetStopArgs {
        trigger_ticks,
        trail_bps,
        reason: tilt::stops::reason::VOLATILITY,
        tp_ticks: x.tp_ticks,
        tp_bps: x.tp_bps,
        activate_ticks: x.activate_ticks,
        breakeven_ticks: x.breakeven_ticks,
        global_trader_index_count: g,
        active_trader_buffer_count: a,
    };
    tilt_ix(tags::SET_STOP, &args, accs)
}

pub fn crank_stop_ix(c: &SdkLocalnetContext, t: &Trader, cranker: Pubkey, symbol: &str) -> Vec<Instruction> {
    let market = c.market(symbol);
    let (g, a) = counts(c);
    let mut accs = vec![
        AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
        AccountMeta::new_readonly(HAWKEYE_PROGRAM_ID, false),
        AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
        AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
        AccountMeta::new_readonly(cranker, true),
        AccountMeta::new_readonly(t.owner, false),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(t.guard, false),
        AccountMeta::new(t.trader_account, false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap(), false),
        AccountMeta::new(parse_pubkey(&market.orderbook).unwrap(), false),
        AccountMeta::new(parse_pubkey(&market.spline).unwrap(), false),
        AccountMeta::new(stops_of(&t.owner), false),
    ];
    accs.extend(dyn_metas(c));
    vec![
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        tilt_ix(tags::CRANK_STOP, &tilt::CrankStopArgs { global_trader_index_count: g, active_trader_buffer_count: a }, accs),
    ]
}

pub fn stops(c: &SdkLocalnetContext, t: &Trader) -> tilt::stops::Stops {
    tilt::stops::Stops::decode(&c.account_data(&stops_of(&t.owner))).expect("stops account")
}


// ---------- limit orders ----------
pub fn orders_of(owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[tilt::orders::ORDERS_SEED, owner.as_ref()], &program_id()).0
}

#[allow(clippy::too_many_arguments)]
pub fn set_order_ix(c: &SdkLocalnetContext, t: &Trader, signer: Pubkey, symbol: &str, args: tilt::SetOrderArgs) -> Instruction {
    let market = c.market(symbol);
    let accs = vec![
        AccountMeta::new(signer, true),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(parse_pubkey(&market.orderbook).unwrap(), false),
        AccountMeta::new(orders_of(&t.owner), false),
        AccountMeta::new(stops_of(&t.owner), false),
        AccountMeta::new_readonly(SYSTEM_PROGRAM, false),
    ];
    tilt_ix(tags::SET_ORDER, &args, accs)
}

pub fn limit_order(bid: bool, lots: u64, limit_ticks: u64, stop_ticks: u64) -> tilt::SetOrderArgs {
    tilt::SetOrderArgs {
        cancel: 0,
        index: 0,
        bid: bid as u8,
        lots,
        limit_ticks,
        stop_ticks,
        trail_bps: 0,
        tp_ticks: 0,
        tp_bps: 0,
        trail_after_r: 0,
        reason: tilt::stops::reason::MANUAL,
    }
}

pub fn crank_order_ix(c: &SdkLocalnetContext, t: &Trader, cranker: Pubkey, symbol: &str, index: u8) -> Vec<Instruction> {
    let market = c.market(symbol);
    let (g, a) = counts(c);
    let mut accs = vec![
        AccountMeta::new_readonly(*PHOENIX_PROGRAM_ID, false),
        AccountMeta::new_readonly(HAWKEYE_PROGRAM_ID, false),
        AccountMeta::new_readonly(*PHOENIX_LOG_AUTHORITY, false),
        AccountMeta::new(*PHOENIX_GLOBAL_CONFIGURATION, false),
        AccountMeta::new_readonly(cranker, true),
        AccountMeta::new_readonly(t.owner, false),
        AccountMeta::new(t.mandate, false),
        AccountMeta::new_readonly(t.guard, false),
        AccountMeta::new(t.trader_account, false),
        AccountMeta::new(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap(), false),
        AccountMeta::new(parse_pubkey(&market.orderbook).unwrap(), false),
        AccountMeta::new(parse_pubkey(&market.spline).unwrap(), false),
        AccountMeta::new(orders_of(&t.owner), false),
        AccountMeta::new(stops_of(&t.owner), false),
    ];
    accs.extend(dyn_metas(c));
    vec![
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        tilt_ix(
            tags::CRANK_ORDER,
            &tilt::CrankOrderArgs { index, global_trader_index_count: g, active_trader_buffer_count: a },
            accs,
        ),
    ]
}

pub fn orders(c: &SdkLocalnetContext, t: &Trader) -> tilt::orders::Orders {
    tilt::orders::Orders::decode(&c.account_data(&orders_of(&t.owner))).expect("orders account")
}

/// Submit the fixture owner’s direct request and verify Phoenix’s authority decision.
pub fn direct_authority_refusal(c: &mut SdkLocalnetContext, t: &Trader, symbol: &str, price: f64) -> Vec<String> {
    let market = c.market(symbol);
    let qd = c.fixture_mint("fakeUsdc").decimals;
    let ticks = market.price_usd_to_ticks(price, qd) + 1;
    let p = MarketOrderParams::builder()
        .trader(t.owner)
        .trader_account(t.trader_account)
        .perp_asset_map(parse_pubkey(&c.fixture.addresses.perp_asset_map).unwrap())
        .orderbook(parse_pubkey(&market.orderbook).unwrap())
        .spline_collection(parse_pubkey(&market.spline).unwrap())
        .global_trader_index(parse_pubkeys(&c.fixture.addresses.global_trader_index))
        .active_trader_buffer(parse_pubkeys(&c.fixture.addresses.active_trader_buffer))
        .side(Side::Bid)
        .num_base_lots(200)
        .num_quote_lots(ticks * market.tick_size_in_quote_lots_per_base_lot * 200)
        .build()
        .unwrap();
    let direct = create_place_market_order_ix(p).unwrap();
    assert_eq!(direct.program_id, *PHOENIX_PROGRAM_ID);
    let (err, logs) = send_err(
        c,
        vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000), direct.into()],
        "direct Phoenix",
    );
    assert!(err.contains("IncorrectAuthority"), "unexpected refusal: {err}");
    logs
}
