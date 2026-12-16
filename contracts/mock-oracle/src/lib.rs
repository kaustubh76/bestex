//! # Mock oracle (NOT for production)
//!
//! One contract that answers the three oracle interfaces the Bestex policy
//! reads, with admin-settable prices and timestamps. Used by unit tests and by
//! the A5 "oracle fault" drill on testnet (a dedicated wallet whose policy
//! points at this mock, so we can make a source stale or divergent on demand).
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, String, Symbol, I256, U256,
};

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MockAsset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum MockError {
    NoData = 50,
}

#[contracttype]
enum Key {
    Admin,
    Decimals,
    Sep40(MockAsset),
    RedStone(String),
    Chainlink(BytesN<32>),
}

const CL_STORED_DECIMALS: u32 = 14;

#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn __constructor(e: Env, admin: Address, decimals: u32) {
        e.storage().instance().set(&Key::Admin, &admin);
        e.storage().instance().set(&Key::Decimals, &decimals);
    }

    fn admin(e: &Env) {
        let a: Address = e.storage().instance().get(&Key::Admin).unwrap();
        a.require_auth();
    }

    // ---- SEP-40 ----
    pub fn decimals(e: Env) -> u32 {
        e.storage().instance().get(&Key::Decimals).unwrap()
    }

    pub fn set_price(e: Env, asset: MockAsset, price: i128, timestamp: u64) {
        Self::admin(&e);
        e.storage().persistent().set(&Key::Sep40(asset), &PriceData { price, timestamp });
    }

    pub fn lastprice(e: Env, asset: MockAsset) -> Option<PriceData> {
        e.storage().persistent().get(&Key::Sep40(asset))
    }

    // ---- RedStone adapter ----
    pub fn set_redstone(e: Env, feed: String, price: u128, timestamp_ms: u64) {
        Self::admin(&e);
        let d = RedStonePriceData {
            package_timestamp: timestamp_ms,
            price: U256::from_u128(&e, price),
            write_timestamp: timestamp_ms,
        };
        e.storage().persistent().set(&Key::RedStone(feed), &d);
    }

    pub fn read_price_data_for_feed(e: Env, feed_id: String) -> Result<RedStonePriceData, MockError> {
        e.storage().persistent().get(&Key::RedStone(feed_id)).ok_or(MockError::NoData)
    }

    // ---- Chainlink proxy ----
    /// `answer` at 14 decimals; `latest_round` rescales to the requested decimals.
    pub fn set_chainlink(e: Env, data_id: BytesN<32>, answer: i128, timestamp: u64) {
        Self::admin(&e);
        e.storage().persistent().set(&Key::Chainlink(data_id), &(answer, timestamp));
    }

    pub fn latest_round(e: Env, data_id: BytesN<32>, decimals: u32) -> Result<Round, MockError> {
        let (answer, timestamp): (i128, u64) =
            e.storage().persistent().get(&Key::Chainlink(data_id)).ok_or(MockError::NoData)?;
        let scaled = if decimals >= CL_STORED_DECIMALS {
            answer * 10i128.pow(decimals - CL_STORED_DECIMALS)
        } else {
            answer / 10i128.pow(CL_STORED_DECIMALS - decimals)
        };
        Ok(Round { answer: I256::from_i128(&e, scaled), round_id: timestamp, timestamp })
    }
}
