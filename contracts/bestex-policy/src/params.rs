//! Install-time parameters (one set per smart account + context rule).
use soroban_sdk::{contracttype, Address, BytesN, Env, String, Symbol, Vec};

use crate::PolicyError;

/// SEP-40 asset identifier (Reflector, RedStone SEP-40 contracts).
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Sep40Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OracleKind {
    /// `lastprice(Asset) -> Option<PriceData{price, timestamp}>` (Reflector et al.).
    Sep40 = 0,
    /// RedStone adapter `read_price_data_for_feed(String)`; ms timestamps.
    RedStone = 1,
    /// Chainlink Data Feeds proxy `latest_round(BytesN<32>, decimals)`.
    Chainlink = 2,
}

/// How a token is identified on one oracle. Never derived from the token's
/// `symbol()`: anyone can issue a token with code "BTC".
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FeedKey {
    Sep40(Sep40Asset),
    RedStone(String),
    Chainlink(BytesN<32>),
}

impl FeedKey {
    pub fn kind(&self) -> OracleKind {
        match self {
            FeedKey::Sep40(_) => OracleKind::Sep40,
            FeedKey::RedStone(_) => OracleKind::RedStone,
            FeedKey::Chainlink(_) => OracleKind::Chainlink,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OracleSource {
    pub label: Symbol,
    pub kind: OracleKind,
    pub oracle: Address,
    /// Price decimals as returned (SEP-40: the oracle's `decimals()`, RedStone: 8).
    /// For Chainlink this is the precision we request from the proxy.
    pub decimals: u32,
    /// A reading older than this is ignored. Set per source: a 5-minute push
    /// feed and a 24-hour-heartbeat deviation feed need different limits.
    pub max_age_s: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenConfig {
    pub token: Address,
    pub decimals: u32,
    /// `feeds[i]` identifies this token on `sources[i]`.
    pub feeds: Vec<FeedKey>,
    /// Per-intent size cap in base units.
    pub max_amount_in: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PairAllow {
    pub a: Address,
    pub b: Address,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PolicyParams {
    /// The only contract this rule may call (and only its `convert`).
    pub executor: Address,
    pub sources: Vec<OracleSource>,
    pub tokens: Vec<TokenConfig>,
    /// Unordered pairs the agent may convert between (by contract address).
    pub pairs: Vec<PairAllow>,
    /// `min_out` must be ≥ fair_out × (1 − floor_bps/10 000).
    pub floor_bps: u32,
    /// Maximum spread between fresh sources' cross rates.
    pub max_dev_bps: u32,
    /// Fresh sources required (fail closed below this).
    pub min_sources: u32,
    /// Furthest allowed deadline from now.
    pub max_deadline_s: u64,
}

pub const MAX_SOURCES: u32 = 3;
pub const MAX_TOKENS: u32 = 8;

impl PolicyParams {
    pub fn validate(&self, e: &Env) -> Result<(), PolicyError> {
        let n = self.sources.len();
        if n == 0 || n > MAX_SOURCES || self.min_sources == 0 || self.min_sources > n {
            return Err(PolicyError::InvalidParams);
        }
        if self.floor_bps >= 10_000 || self.max_dev_bps > 10_000 || self.max_deadline_s == 0 {
            return Err(PolicyError::InvalidParams);
        }
        for s in self.sources.iter() {
            if s.decimals > 38 || s.max_age_s == 0 {
                return Err(PolicyError::InvalidParams);
            }
        }
        if self.tokens.is_empty() || self.tokens.len() > MAX_TOKENS {
            return Err(PolicyError::InvalidParams);
        }
        let mut seen: Vec<Address> = Vec::new(e);
        for t in self.tokens.iter() {
            if seen.contains(&t.token) || t.decimals > 18 || t.max_amount_in <= 0 || t.feeds.len() != n {
                return Err(PolicyError::InvalidParams);
            }
            for (i, f) in t.feeds.iter().enumerate() {
                if f.kind() != self.sources.get_unchecked(i as u32).kind {
                    return Err(PolicyError::InvalidParams);
                }
            }
            seen.push_back(t.token.clone());
        }
        for p in self.pairs.iter() {
            if p.a == p.b || !seen.contains(&p.a) || !seen.contains(&p.b) {
                return Err(PolicyError::InvalidParams);
            }
        }
        Ok(())
    }

    pub fn token(&self, token: &Address) -> Option<TokenConfig> {
        self.tokens.iter().find(|t| &t.token == token)
    }

    pub fn pair_allowed(&self, x: &Address, y: &Address) -> bool {
        self.pairs.iter().any(|p| (&p.a == x && &p.b == y) || (&p.a == y && &p.b == x))
    }
}
