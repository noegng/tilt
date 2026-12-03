//! Tilt: you set your limits cold, the program enforces them hot.
//!
//! A PDA of this program owns the trader's Phoenix account, so every order goes
//! through Tilt, which re-reads the real margin from Hawkeye in the same
//! transaction and aborts the whole transaction if it breaks the mandate.

mod cpi;
pub mod error;
pub mod orders;
pub mod params;
mod processor;
pub mod rules;
pub mod state;
pub mod stops;

use borsh::BorshDeserialize;
use phoenix_rise::ix::constants::compute_discriminant;
use pinocchio::account_info::AccountInfo;
use pinocchio::program_error::ProgramError;
use pinocchio::pubkey::Pubkey;
use pinocchio::{ProgramResult, entrypoint, msg};

pub use params::{
    CrankOrderArgs, CrankStopArgs, FlowArgs, SetOrderArgs, InitMandateArgs, SetStopArgs, MarketOrderCpiParams, PlaceOrderArgs, UpdateLimitsArgs, tags,
};
pub use processor::{GUARD_SEED, MANDATE_SEED};

pinocchio_pubkey::declare_id!("TiX6EPBiwmSssTqAB3LmdfSuhsEyo25qjcXFSFAVyEy");

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    if program_id != &ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if instruction_data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (tag, data) = instruction_data.split_at(8);
    if tag == compute_discriminant(tags::PLACE_MARKET_ORDER) {
        processor::place_market_order(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::DEPOSIT) {
        processor::deposit(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::WITHDRAW) {
        processor::withdraw(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::UPDATE_LIMITS) {
        processor::update_limits(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::INIT_MANDATE) {
        processor::init_mandate(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::SET_STOP) {
        processor::set_stop(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::CRANK_STOP) {
        processor::crank_stop(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::SET_ORDER) {
        processor::set_order(accounts, &parse(data)?)
    } else if tag == compute_discriminant(tags::CRANK_ORDER) {
        processor::crank_order(accounts, &parse(data)?)
    } else {
        msg!("tilt: unknown instruction");
        Err(ProgramError::InvalidInstructionData)
    }
}

fn parse<T: BorshDeserialize>(data: &[u8]) -> Result<T, ProgramError> {
    T::try_from_slice(data).map_err(|_| {
        msg!("tilt: invalid instruction data");
        ProgramError::InvalidInstructionData
    })
}
