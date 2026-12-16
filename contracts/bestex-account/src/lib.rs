//! # Bestex Account
//!
//! A thin wrapper over the OpenZeppelin `stellar-accounts` v0.8 smart account.
//! All rule logic, signature checking and policy dispatch is OZ code; this
//! contract only adds a constructor that installs a list of context rules in
//! one step.
//!
//! The Twin-Wallet benchmark deploys this *same wasm* twice. The only thing
//! that differs between the caps+allowlist wallet (A) and the Bestex wallet (B)
//! is the `rules` argument, which is what makes the comparison fair.
//!
//! Policy `install` hooks run during construction with this account as the
//! direct invoker, so stateful policies (e.g. OZ spending limit) that call
//! `smart_account.require_auth()` are authorized without a signature.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, Address, BytesN, Env, Map, String, Symbol, Val, Vec,
};
// `AuthDigestPreimage`, `ContextRule`, `BytesN` and `Symbol` are used by the
// default methods that `#[contractimpl(contracttrait)]` expands below.
#[allow(unused_imports)]
use stellar_accounts::smart_account::{
    self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, ExecutionEntryPoint,
    Signer, SmartAccount, SmartAccountError,
};

/// One context rule to install at construction.
#[contracttype]
#[derive(Clone, Debug)]
pub struct RuleSpec {
    pub context_type: ContextRuleType,
    pub name: String,
    pub signers: Vec<Signer>,
    pub policies: Map<Address, Val>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum AccountSetupError {
    /// `rules` was empty.
    NoRules = 100,
    /// `rules[0]` must be a `Default` rule with at least one signer and no
    /// policies (the owner rule). Without it the account could be locked
    /// forever, since every admin function requires the account's own auth.
    FirstRuleNotOwner = 101,
}

#[contract]
pub struct BestexAccount;

#[contractimpl]
impl BestexAccount {
    pub fn __constructor(e: &Env, rules: Vec<RuleSpec>) {
        let Some(owner) = rules.first() else {
            panic_with_error!(e, AccountSetupError::NoRules)
        };
        if owner.context_type != ContextRuleType::Default
            || owner.signers.is_empty()
            || !owner.policies.is_empty()
        {
            panic_with_error!(e, AccountSetupError::FirstRuleNotOwner);
        }
        for rule in rules.iter() {
            smart_account::add_context_rule(
                e,
                &rule.context_type,
                &rule.name,
                None,
                &rule.signers,
                &rule.policies,
            );
        }
    }
}

#[contractimpl]
impl CustomAccountInterface for BestexAccount {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for BestexAccount {}

#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for BestexAccount {}
