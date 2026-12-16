//! D0-a: the smallest possible contract that needs a smart account's auth.
#![no_std]
use soroban_sdk::{contract, contractimpl, Address, Env};

#[contract]
pub struct SpikeTarget;

#[contractimpl]
impl SpikeTarget {
    pub fn ping(_e: Env, caller: Address, n: u32) -> u32 {
        caller.require_auth();
        n + 1
    }
}
