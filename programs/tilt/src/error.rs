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
    /// A long's stop must be below the price, a short's above.
    StopWrongSide = 6009,
    /// Further from the price than the level at which the mandate locks the day.
    StopBeyondMandate = 6010,
    NoPosition = 6011,
    InvalidStops = 6012,
    /// Too many losing closes in a short time: new risk waits (closing is allowed).
    CoolingOff = 6013,
    /// A long's take-profit must be above the price, a short's below.
    TakeProfitWrongSide = 6014,
    InvalidOrders = 6015,
}

impl From<TiltError> for ProgramError {
    fn from(e: TiltError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
