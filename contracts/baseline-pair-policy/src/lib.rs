//! # Baseline pair policy (Wallet A — the state of the art we benchmark against)
//!
//! Installed next to OZ's spending limit on Wallet A's `CallContract(token)`
//! rule. It allows `transfer(from = this account, to, amount)` only when `to`
//! is a liquidity pool registered in the configured Soroswap factory:
//! `factory.get_pair(to.token_0(), to.token_1()) == to`.
//!
//! This is deliberately generous: it stops "send funds to this address"
//! (benchmark A4), exactly like the recipient allow-lists shipped by existing
//! Stellar agent wallets. It cannot see *price*: an attacker's pool for a junk
//! or lookalike token is a perfectly valid factory pair (A1, A3).
#![no_std]

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, Address, Env, Symbol,
    Executable, TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum BaselineError {
    NotTransfer = 301,
    NotFactoryPair = 302,
    NoSigner = 303,
    NotInstalled = 304,
    WrongFrom = 305,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BaselineParams {
    pub factory: Address,
}

#[contracttype]
enum DataKey {
    Params(Address, u32),
}

#[allow(dead_code)]
#[contractclient(name = "PairClient")]
pub trait Pair {
    fn token_0(e: Env) -> Address;
    fn token_1(e: Env) -> Address;
}

#[allow(dead_code)]
#[contractclient(name = "FactoryClient")]
pub trait Factory {
    fn get_pair(e: Env, token_a: Address, token_b: Address) -> Address;
}

fn is_factory_pair(e: &Env, factory: &Address, to: &Address) -> bool {
    // Calling into an account (G...) address traps the host, so check first.
    if !matches!(to.executable(), Some(Executable::Wasm(_))) {
        return false;
    }
    let pair = PairClient::new(e, to);
    let (Ok(Ok(t0)), Ok(Ok(t1))) = (pair.try_token_0(), pair.try_token_1()) else {
        return false; // not a contract, or not a pair
    };
    matches!(FactoryClient::new(e, factory).try_get_pair(&t0, &t1), Ok(Ok(p)) if &p == to)
}

#[contract]
pub struct BaselinePairPolicy;

#[contractimpl]
impl Policy for BaselinePairPolicy {
    type AccountParams = BaselineParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        if authenticated_signers.is_empty() {
            panic_with_error!(e, BaselineError::NoSigner);
        }
        let p: BaselineParams = e
            .storage()
            .persistent()
            .get(&DataKey::Params(smart_account.clone(), context_rule.id))
            .unwrap_or_else(|| panic_with_error!(e, BaselineError::NotInstalled));
        let Context::Contract(ContractContext { fn_name, args, .. }) = context else {
            panic_with_error!(e, BaselineError::NotTransfer)
        };
        if fn_name != Symbol::new(e, "transfer") || args.len() != 3 {
            panic_with_error!(e, BaselineError::NotTransfer);
        }
        let from = Address::try_from_val(e, &args.get_unchecked(0))
            .unwrap_or_else(|_| panic_with_error!(e, BaselineError::NotTransfer));
        let to = Address::try_from_val(e, &args.get_unchecked(1))
            .unwrap_or_else(|_| panic_with_error!(e, BaselineError::NotTransfer));
        if from != smart_account {
            panic_with_error!(e, BaselineError::WrongFrom);
        }
        if !is_factory_pair(e, &p.factory, &to) {
            panic_with_error!(e, BaselineError::NotFactoryPair);
        }
    }

    fn install(e: &Env, params: BaselineParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Params(smart_account, context_rule.id);
        e.storage().persistent().set(&key, &params);
        let max = e.storage().max_ttl();
        e.storage().persistent().extend_ttl(&key, max, max);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        e.storage().persistent().remove(&DataKey::Params(smart_account, context_rule.id));
    }
}
