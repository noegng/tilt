//! Writes `repo/fixtures/tilt-contract.json`: the frozen contract the TypeScript
//! client must reproduce byte for byte (instructions, mandate account, logs).
mod common;

use base64::Engine as _;
use common::*;
use phoenix_rise::ix::constants::compute_discriminant;
use phoenix_rise::ix::types::{OrderFlags, Side};
use solana_instruction::Instruction;
use std::fmt::Write as _;
use tilt::tags;

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn ix_json(name: &str, ix: &Instruction) -> String {
    let mut accounts = String::new();
    for (i, a) in ix.accounts.iter().enumerate() {
        if i > 0 {
            accounts.push(',');
        }
        write!(
            accounts,
            r#"{{"pubkey":"{}","isSigner":{},"isWritable":{}}}"#,
            a.pubkey, a.is_signer, a.is_writable
        )
        .unwrap();
    }
    format!(
        r#"{{"name":"{name}","programId":"{}","accounts":[{accounts}],"dataBase64":"{}"}}"#,
        ix.program_id,
        b64(&ix.data)
    )
}

#[test]
fn write_contract_fixtures() {
    let mut c = context();
    set_time(&mut c, 1_800_000_000);
    let (btc, sol) = (asset_id(&c, "BTC"), asset_id(&c, "SOL"));
    let l = limits(500, 300, DAY, &[sol, btc]);
    let t = onboard(&mut c, "taker1", l, 100);
    let ixs = order_ix(&c, &t, t.owner, "SOL", Side::Bid, 20, 160.0, OrderFlags::None);
    let ok = send(&mut c, ixs)
    .unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    let ok_line = tilt_line(&ok.logs, "OK").to_string();
    let ixs = order_ix(&c, &t, t.owner, "SOL", Side::Bid, 500, 160.0, OrderFlags::None);
    let (_, refused_logs) = send(&mut c, ixs).expect_err("refused");
    let refused_line = tilt_line(&refused_logs, "REFUSED").to_string();
    // A trailing stop on the SOL long, then a crank above it.
    let stop_ix = set_stop_ix(&c, &t, t.owner, "SOL", price_ticks(&c, "SOL", 149.5), 150);
    let stop_ok = send(&mut c, vec![stop_ix.clone()]).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    let stop_line = tilt_line(&stop_ok.logs, "STOP|event=set").to_string();
    let crank_ixs = crank_stop_ix(&c, &t, c.actor_pubkey("taker0"), "SOL");
    let crank_ok = send(&mut c, crank_ixs.clone()).unwrap_or_else(|(e, l)| panic!("{e}\n{}", l.join("\n")));
    let crank_line = tilt_line(&crank_ok.logs, "STOP|event=").to_string();
    let stops_data = c.account_data(&stops_of(&t.owner));
    let st = stops(&c, &t);
    let e0 = st.entries.iter().find(|e| e.active == 1).copied().expect("active stop");

    let examples = [
        ix_json("init_mandate", &init_mandate_ix(&t, t.owner, l)),
        ix_json("update_limits", &update_limits_ix(&t, t.owner, limits(1_000, 200, DAY, &[sol]))),
        ix_json("deposit", &deposit_ix(&c, &t, t.owner, 25 * USDC)),
        ix_json("withdraw", &withdraw_ix(&c, &t, t.owner, 10 * USDC, t.owner_token)),
        ix_json(
            "place_market_order_bid",
            &order_ix(&c, &t, t.owner, "SOL", Side::Bid, 20, 160.0, OrderFlags::None)[1],
        ),
        ix_json(
            "place_market_order_ask_reduce_only",
            &order_ix(&c, &t, t.owner, "SOL", Side::Ask, 20, 140.0, OrderFlags::ReduceOnly)[1],
        ),
        ix_json("place_market_order_bid_via_flight", &{
            let b = c.actor("splineTrader");
            let authority = phoenix_rise_litesvm_test::parse_pubkey(&b.pubkey).unwrap();
            let mut ix = order_ix(&c, &t, t.owner, "SOL", Side::Bid, 20, 160.0, OrderFlags::None)[1].clone();
            ix.accounts.extend([
                solana_instruction::AccountMeta::new_readonly(phoenix_rise::ix::flight::FLIGHT_PROGRAM_ID, false),
                solana_instruction::AccountMeta::new_readonly(authority, false),
                solana_instruction::AccountMeta::new(phoenix_rise_litesvm_test::parse_pubkey(&b.trader_account).unwrap(), false),
                solana_instruction::AccountMeta::new_readonly(phoenix_rise::ix::flight::get_flight_global_state_address().unwrap(), false),
                solana_instruction::AccountMeta::new_readonly(phoenix_rise::ix::flight::get_flight_builder_state_address(&authority).unwrap(), false),
            ]);
            ix
        }),
        ix_json("set_stop", &stop_ix),
        ix_json("crank_stop", &crank_ixs[1]),
    ]
    .join(",\n    ");
    let builder = c.actor("splineTrader");

    let m = mandate(&c, &t);
    let data = c.account_data(&t.mandate);
    let tag = |s: &str| b64(&compute_discriminant(s));
    let json = format!(
        r#"{{
  "programId": "{program}",
  "seeds": {{ "guard": "tilt", "mandate": "mandate", "stops": "stops", "phoenixTrader": "trader", "traderSchema": [0, 0] }},
  "daySecs": {day},
  "discriminantsBase64": {{
    "init_mandate": "{t1}", "deposit": "{t2}", "place_market_order": "{t3}",
    "withdraw": "{t4}", "update_limits": "{t5}", "set_stop": "{t6}", "crank_stop": "{t7}"
  }},
  "errors": {{
    "6001": "LeverageAboveMandate", "6002": "DailyLossLocked", "6003": "MarketNotAllowed",
    "6004": "InvalidLimits", "6005": "HawkeyeDecode", "6006": "WrongWithdrawDestination",
    "6007": "InvalidMandate", "6008": "InvalidOrderbook", "6009": "StopWrongSide",
    "6010": "StopBeyondMandate", "6011": "NoPosition", "6012": "InvalidStops"
  }},
  "assetIds": {{ "BTC": {btc}, "ETH": {eth}, "SOL": {sol} }},
  "owner": "{owner}",
  "derived": {{ "guard": "{guard}", "mandate": "{mandate}", "stops": "{stopsk}", "traderAccount": "{trader}", "guardToken": "{gtok}" }},
  "stopsAccount": {{
    "serializedLen": {sslen}, "accountLen": {salen}, "dataBase64": "{sdata}",
    "decoded": {{ "bump": {sbump}, "entry": {{ "assetId": {ea}, "active": {eact}, "long": {elong}, "triggerTicks": {etrig}, "trailBps": {etrail}, "peakTicks": {epeak}, "reason": {ereason} }} }}
  }},
  "mandateAccount": {{
    "serializedLen": {slen}, "accountLen": {alen}, "dataBase64": "{mdata}",
    "decoded": {{
      "guardBump": {gb}, "mandateBump": {mb}, "activeMaxLeverageX100": {lev}, "activeMaxDailyLossBps": {loss},
      "activeLoosenDelaySecs": {delay}, "activeMarkets": [{am}], "tracked": [{tr}],
      "pendingEffectiveAt": {pea}, "dayIndex": {di}, "dayStartEquity": {dse}, "dayNetFlows": {dnf}, "createdAt": {ca}
    }}
  }},
  "flightBuilder": {{ "authority": "{bauth}", "traderAccount": "{btrader}" }},
  "logs": {{ "ok": {ok}, "refused": {refused}, "stopSet": {stopset}, "stopCrank": {stopcrank} }},
  "instructions": [
    {examples}
  ]
}}
"#,
        program = program_id(),
        bauth = builder.pubkey,
        btrader = builder.trader_account,
        day = tilt::rules::DAY_SECS,
        t1 = tag(tags::INIT_MANDATE),
        t2 = tag(tags::DEPOSIT),
        t3 = tag(tags::PLACE_MARKET_ORDER),
        t4 = tag(tags::WITHDRAW),
        t5 = tag(tags::UPDATE_LIMITS),
        t6 = tag(tags::SET_STOP),
        t7 = tag(tags::CRANK_STOP),
        stopsk = stops_of(&t.owner),
        sslen = tilt::stops::Stops::SERIALIZED_LEN,
        salen = tilt::stops::Stops::ACCOUNT_LEN,
        sdata = b64(&stops_data),
        sbump = st.bump,
        ea = e0.asset_id,
        eact = e0.active,
        elong = e0.long,
        etrig = e0.trigger_ticks,
        etrail = e0.trail_bps,
        epeak = e0.peak_ticks,
        ereason = e0.reason,
        stopset = serde_like(&stop_line),
        stopcrank = serde_like(&crank_line),
        eth = asset_id(&c, "ETH"),
        owner = t.owner,
        guard = t.guard,
        mandate = t.mandate,
        trader = t.trader_account,
        gtok = t.guard_token,
        slen = tilt::state::Mandate::SERIALIZED_LEN,
        alen = tilt::state::Mandate::ACCOUNT_LEN,
        mdata = b64(&data),
        gb = m.guard_bump,
        mb = m.mandate_bump,
        lev = m.active.max_leverage_x100,
        loss = m.active.max_daily_loss_bps,
        delay = m.active.loosen_delay_secs,
        am = m.active.market_ids().iter().map(|x| x.to_string()).collect::<Vec<_>>().join(","),
        tr = m.tracked_ids().iter().map(|x| x.to_string()).collect::<Vec<_>>().join(","),
        pea = m.pending_effective_at,
        di = m.day_index,
        dse = m.day_start_equity,
        dnf = m.day_net_flows,
        ca = m.created_at,
        ok = serde_like(&ok_line),
        refused = serde_like(&refused_line),
    );
    let out = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/tilt-contract.json");
    std::fs::write(&out, json).unwrap();
    eprintln!("wrote {}", out.display());
}

fn serde_like(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}
