//! Oracle adapters. Every read uses the `try_` client so that one broken or
//! missing source counts as "not fresh" instead of reverting the whole
//! authorization — that is what makes an m-of-n quorum meaningful.
use soroban_sdk::{contractclient, contracttype, BytesN, Env, String, I256, U256};

use crate::params::{FeedKey, OracleSource, Sep40Asset};
use bestex_types::{rescale, PRICE_DECIMALS};

#[contracttype]
#[derive(Clone, Debug)]
pub struct Sep40PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[allow(dead_code)] // only the generated client is used
#[contractclient(name = "Sep40Client")]
pub trait Sep40Oracle {
    fn lastprice(e: Env, asset: Sep40Asset) -> Option<Sep40PriceData>;
}

/// RedStone adapter `PriceData` (field names must match the on-chain spec).
#[contracttype]
#[derive(Clone, Debug)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

#[allow(dead_code)] // only the generated client is used
#[contractclient(name = "RedStoneClient")]
pub trait RedStoneAdapter {
    fn read_price_data_for_feed(e: Env, feed_id: String) -> Result<RedStonePriceData, soroban_sdk::Error>;
}

/// Chainlink Data Feeds proxy `Round`.
#[contracttype]
#[derive(Clone, Debug)]
pub struct ChainlinkRound {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[allow(dead_code)] // only the generated client is used
#[contractclient(name = "ChainlinkClient")]
pub trait ChainlinkProxy {
    fn latest_round(e: Env, data_id: BytesN<32>, decimals: u32) -> Result<ChainlinkRound, soroban_sdk::Error>;
}

/// A USD price normalised to 14 decimals, with its observation time (seconds).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reading {
    pub price: i128,
    pub ts: u64,
}

pub fn read(e: &Env, src: &OracleSource, key: &FeedKey) -> Option<Reading> {
    let (raw, ts) = match key {
        FeedKey::Sep40(asset) => match Sep40Client::new(e, &src.oracle).try_lastprice(asset) {
            Ok(Ok(Some(p))) => (p.price, p.timestamp),
            _ => return None,
        },
        FeedKey::RedStone(feed) => match RedStoneClient::new(e, &src.oracle).try_read_price_data_for_feed(feed) {
            Ok(Ok(p)) => (i128::try_from(p.price.to_u128()?).ok()?, p.package_timestamp / 1000),
            _ => return None,
        },
        FeedKey::Chainlink(id) => {
            match ChainlinkClient::new(e, &src.oracle).try_latest_round(id, &src.decimals) {
                Ok(Ok(r)) => (r.answer.to_i128()?, r.timestamp),
                _ => return None,
            }
        }
    };
    if raw <= 0 {
        return None;
    }
    let price = rescale(raw, src.decimals, PRICE_DECIMALS)?;
    (price > 0).then_some(Reading { price, ts })
}
