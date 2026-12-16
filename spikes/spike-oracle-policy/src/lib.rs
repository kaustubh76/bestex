//! D0-b: an OZ policy that reads Reflector (SEP-40) and RedStone (adapter)
//! inside `__check_auth` and emits what it saw. Rejects if either is missing.
#![no_std]
use soroban_sdk::{
    auth::Context, contract, contractclient, contractevent, contractimpl, contracttype, Address,
    Env, String, Symbol, Vec, U256,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

#[contracttype]
#[derive(Clone, Debug)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct ReflectorPriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "ReflectorClient")]
pub trait Reflector {
    fn lastprice(e: Env, asset: Asset) -> Option<ReflectorPriceData>;
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct RedStonePriceData {
    pub price: U256,
    pub package_timestamp: u64,
    pub write_timestamp: u64,
}

#[contractclient(name = "RedStoneClient")]
pub trait RedStone {
    fn read_price_data_for_feed(e: Env, feed_id: String) -> RedStonePriceData;
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct SpikeParams {
    pub reflector: Address,
    pub redstone: Address,
}

#[contracttype]
enum Key {
    Params(Address),
}

#[contractevent]
pub struct OracleReading {
    pub reflector_price: i128,
    pub reflector_ts: u64,
    pub redstone_price: U256,
    pub redstone_ts_ms: u64,
    pub now: u64,
}

#[contract]
pub struct SpikeOraclePolicy;

#[contractimpl]
impl Policy for SpikeOraclePolicy {
    type AccountParams = SpikeParams;

    fn enforce(
        e: &Env,
        _context: Context,
        authenticated_signers: Vec<Signer>,
        _context_rule: ContextRule,
        smart_account: Address,
    ) {
        assert!(!authenticated_signers.is_empty(), "no signer");
        let p: SpikeParams = e.storage().persistent().get(&Key::Params(smart_account)).unwrap();
        let r = ReflectorClient::new(e, &p.reflector)
            .lastprice(&Asset::Other(Symbol::new(e, "BTC")))
            .expect("reflector: no BTC price");
        let s = RedStoneClient::new(e, &p.redstone)
            .read_price_data_for_feed(&String::from_str(e, "BTC"));
        OracleReading {
            reflector_price: r.price,
            reflector_ts: r.timestamp,
            redstone_price: s.price,
            redstone_ts_ms: s.package_timestamp,
            now: e.ledger().timestamp(),
        }
        .publish(e);
    }

    fn install(e: &Env, params: SpikeParams, _rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        e.storage().persistent().set(&Key::Params(smart_account), &params);
    }

    fn uninstall(e: &Env, _rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        e.storage().persistent().remove(&Key::Params(smart_account));
    }
}
