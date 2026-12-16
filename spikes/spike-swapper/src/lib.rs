//! D0-c: pull `amount_in` from `account` via a SEP-41 allowance (this contract
//! is the direct invoker, so it is the authorized spender), push it into a
//! Soroswap V2 pair, call `swap`, and measure the received amount by balance
//! delta.
#![no_std]
use soroban_sdk::{contract, contractclient, contractimpl, token, Address, Env};

#[contractclient(name = "PairClient")]
pub trait SoroswapPair {
    fn swap(e: Env, amount_0_out: i128, amount_1_out: i128, to: Address);
    fn get_reserves(e: Env) -> (i128, i128);
    fn token_0(e: Env) -> Address;
}

/// Soroswap v1.0 `get_amount_out`: fee = ceil(3 * in / 1000).
pub fn amount_out(amount_in: i128, reserve_in: i128, reserve_out: i128) -> i128 {
    let fee = (amount_in * 3 + 999) / 1000;
    let net = amount_in - fee;
    net * reserve_out / (reserve_in + net)
}

#[contract]
pub struct SpikeSwapper;

#[contractimpl]
impl SpikeSwapper {
    pub fn swap(
        e: Env,
        account: Address,
        pair: Address,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
        min_out: i128,
    ) -> i128 {
        account.require_auth();
        let p = PairClient::new(&e, &pair);
        let (r0, r1) = p.get_reserves();
        let in_is_0 = p.token_0() == token_in;
        let (rin, rout) = if in_is_0 { (r0, r1) } else { (r1, r0) };
        let out = amount_out(amount_in, rin, rout);

        token::TokenClient::new(&e, &token_in).transfer_from(
            &e.current_contract_address(),
            &account,
            &pair,
            &amount_in,
        );
        let tout = token::TokenClient::new(&e, &token_out);
        let before = tout.balance(&account);
        if in_is_0 {
            p.swap(&0, &out, &account);
        } else {
            p.swap(&out, &0, &account);
        }
        let received = tout.balance(&account) - before;
        assert!(received >= min_out, "slippage");
        received
    }
}
