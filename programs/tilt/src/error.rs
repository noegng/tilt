//! Custom error codes: a frozen contract with the front end (see SPEC §2).

use pinocchio::program_error::ProgramError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum TiltError {
    LeverageAboveMandate = 6001,
    DailyLossLocked = 6002,
    MarketNotAllowed = 6003,
    InvalidLimits = 6004,
    HawkeyeDecode = 6005,
    WrongWithdrawDestination = 6006,
    InvalidMandate = 6007,
    InvalidOrderbook = 6008,
}

impl From<TiltError> for ProgramError {
    fn from(e: TiltError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
