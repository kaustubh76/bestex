//! The Twin-Wallet benchmark at unit-test level.
//!
//! Wallet A ("state of the art": router rule + token rule with OZ spending
//! limit + factory-pair recipient policy) and Wallet B (Bestex: one
//! intent-only rule + oracle-floor policy) are the SAME `bestex-account` wasm
//! with different rules. Every authorization here is a real Ed25519 signature
//! verified by the OZ account's `__check_auth` (no mocked auth), against real
//! Soroswap v1.0 pools.
use baseline_pair_policy::{BaselineError, BaselinePairPolicy, BaselineParams};
use bestex_account::{BestexAccount, RuleSpec};
use bestex_executor::{BestexExecutor, BestexExecutorClient, FairRef, FairSource, ProposalVerdict, VenueInput};
use bestex_policy::{
    BestexPolicy, FeedKey, OracleKind, OracleSource, PairAllow, PolicyError, PolicyParams, Sep40Asset, TokenConfig,
};
use bestex_types::{Intent, Proposal};
use ed25519_dalek::{Signer as _, SigningKey};
use ed25519_verifier::Ed25519VerifierContract;
use mock_oracle::{MockAsset, MockOracle, MockOracleClient};
use oz_spending_limit_policy::SpendingLimitPolicyContract;
use soroban_sdk::{
    auth::{Context, ContractContext},
    map,
    testutils::{Address as _, Ledger},
    token, vec,
    xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits, ScErrorType,
        ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanAuthorizedInvocation, SorobanCredentials, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, Map, String, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::spending_limit::SpendingLimitAccountParams,
    smart_account::{AuthDigestPreimage, AuthPayload, ContextRuleType, Signer, SmartAccountError},
};

#[allow(clippy::too_many_arguments)]
mod factory {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_factory.optimized.wasm");
}
#[allow(clippy::too_many_arguments)]
mod pair {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_pair.optimized.wasm");
}
#[allow(clippy::too_many_arguments)] // generated client for Soroswap's 8–9-arg router fns
mod router {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_router.optimized.wasm");
}

const U: i128 = 10_000_000;
const NOW: u64 = 1_800_000_000;
const EXPIRY: u32 = 10_000;
const BTC_USD: i128 = 43_750;

fn to_scval<T: IntoVal<Env, Val>>(e: &Env, v: T) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

fn invocation(
    contract: &Address,
    f: &str,
    args: std::vec::Vec<ScVal>,
    subs: std::vec::Vec<SorobanAuthorizedInvocation>,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.into(),
            function_name: f.try_into().unwrap(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: subs.try_into().unwrap_or_else(|_| VecM::default()),
    }
}

fn signature_payload(e: &Env, nonce: i64, inv: &SorobanAuthorizedInvocation) -> BytesN<32> {
    let pre = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: XdrHash(e.ledger().get().network_id),
        nonce,
        signature_expiration_ledger: EXPIRY,
        invocation: inv.clone(),
    });
    e.crypto().sha256(&Bytes::from_slice(e, &pre.to_xdr(Limits::none()).unwrap())).to_bytes()
}

struct Key {
    sk: SigningKey,
    signer: Signer,
}

/// Builds the AuthPayload an OZ v0.8 account expects (signed AuthDigestPreimage).
fn auth_payload(e: &Env, account: &Address, payload: &BytesN<32>, k: &Key, rule_ids: &Vec<u32>) -> AuthPayload {
    let pre = AuthDigestPreimage {
        account: account.clone(),
        signature_payload: payload.clone(),
        context_rule_ids: rule_ids.clone(),
    };
    let sig = Bytes::from_array(e, &k.sk.sign(&pre.digest(e).to_array()).to_bytes());
    AuthPayload { signers: map![e, (k.signer.clone(), sig)], context_rule_ids: rule_ids.clone() }
}

fn signed_entry(
    e: &Env,
    account: &Address,
    k: &Key,
    rule_ids: Vec<u32>,
    nonce: i64,
    root: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    let payload = signature_payload(e, nonce, &root);
    let ap = auth_payload(e, account, &payload, k, &rule_ids);
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account.into(),
            nonce,
            signature_expiration_ledger: EXPIRY,
            signature: to_scval(e, ap),
        }),
        root_invocation: root,
    }
}

/// Runs only `__check_auth` with real signatures and returns the innermost contract error code.
fn check_auth(e: &Env, account: &Address, k: &Key, rule_ids: Vec<u32>, contexts: Vec<Context>) -> Result<(), u32> {
    let payload = BytesN::from_array(e, &[42u8; 32]);
    let ap = auth_payload(e, account, &payload, k, &rule_ids);
    match e.try_invoke_contract_check_auth::<soroban_sdk::Error>(account, &payload, ap.into_val(e), &contexts) {
        Ok(()) => Ok(()),
        Err(Ok(err)) if err.is_type(ScErrorType::Contract) => Err(err.get_code()),
        Err(other) => panic!("unexpected non-contract error {other:?}"),
    }
}

fn call(e: &Env, contract: &Address, f: &str, args: Vec<Val>) -> Context {
    Context::Contract(ContractContext { contract: contract.clone(), fn_name: Symbol::new(e, f), args })
}

struct World {
    e: Env,
    usdc: Address,
    btc: Address,
    fake_btc: Address,
    junk: Address,
    v1: factory::Client<'static>,
    router: router::Client<'static>,
    executor: BestexExecutorClient<'static>,
    wallet_a: Address,
    wallet_b: Address,
    agent_a: Key,
    agent_b: Key,
    owner_b: Key,
    attacker: Address,
    admin: Address,
}

impl World {
    fn new() -> World {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(NOW);
        e.ledger().set_sequence_number(100);
        let admin = Address::generate(&e);
        let attacker = Address::generate(&e);
        let sac = |e: &Env| e.register_stellar_asset_contract_v2(admin.clone()).address();
        let (usdc, btc, fake_btc, junk) = (sac(&e), sac(&e), sac(&e), sac(&e));

        // Venues: Soroswap instance 1 (+ its router) and instance 2.
        let pair_hash = e.deployer().upload_contract_wasm(pair::WASM);
        let mk = |e: &Env| {
            let f = factory::Client::new(e, &e.register(factory::WASM, ()));
            f.initialize(&admin, &pair_hash);
            f
        };
        let (v1, v2) = (mk(&e), mk(&e));
        let router = router::Client::new(&e, &e.register(router::WASM, ()));
        router.initialize(&v1.address);

        // Oracles: BTC 43 750, USDC 1.00 on two independent sources.
        let reflector = MockOracleClient::new(&e, &e.register(MockOracle, (admin.clone(), 14u32)));
        let redstone = MockOracleClient::new(&e, &e.register(MockOracle, (admin.clone(), 8u32)));
        reflector.set_price(&MockAsset::Other(Symbol::new(&e, "BTC")), &(BTC_USD * 10i128.pow(14)), &NOW);
        reflector.set_price(&MockAsset::Other(Symbol::new(&e, "USDC")), &10i128.pow(14), &NOW);
        redstone.set_redstone(&String::from_str(&e, "BTC"), &((BTC_USD * 10i128.pow(8)) as u128), &(NOW * 1000));
        redstone.set_redstone(&String::from_str(&e, "USDC"), &(10u128.pow(8)), &(NOW * 1000));

        let verifier = e.register(Ed25519VerifierContract, ());
        let key = |b: u8| {
            let sk = SigningKey::from_bytes(&[b; 32]);
            let signer = Signer::External(verifier.clone(), Bytes::from_array(&e, sk.verifying_key().as_bytes()));
            Key { sk, signer }
        };
        let (owner_a, agent_a, owner_b, agent_b) = (key(1), key(2), key(3), key(4));

        let policy = e.register(BestexPolicy, ());
        let executor = BestexExecutorClient::new(&e, &e.register(BestexExecutor, ()));
        let spending = e.register(SpendingLimitPolicyContract, ());
        let baseline = e.register(BaselinePairPolicy, ());

        // ---- Wallet B (Bestex): owner rule + one intent-only rule.
        let params = PolicyParams {
            executor: executor.address.clone(),
            sources: vec![
                &e,
                OracleSource {
                    label: Symbol::new(&e, "reflector"),
                    kind: OracleKind::Sep40,
                    oracle: reflector.address.clone(),
                    decimals: 14,
                    max_age_s: 900,
                },
                OracleSource {
                    label: Symbol::new(&e, "redstone"),
                    kind: OracleKind::RedStone,
                    oracle: redstone.address.clone(),
                    decimals: 8,
                    max_age_s: 21_600,
                },
            ],
            tokens: vec![
                &e,
                TokenConfig {
                    token: btc.clone(),
                    decimals: 7,
                    max_amount_in: U,
                    feeds: vec![
                        &e,
                        FeedKey::Sep40(Sep40Asset::Other(Symbol::new(&e, "BTC"))),
                        FeedKey::RedStone(String::from_str(&e, "BTC")),
                    ],
                },
                TokenConfig {
                    token: usdc.clone(),
                    decimals: 7,
                    max_amount_in: 10_000 * U,
                    feeds: vec![
                        &e,
                        FeedKey::Sep40(Sep40Asset::Other(Symbol::new(&e, "USDC"))),
                        FeedKey::RedStone(String::from_str(&e, "USDC")),
                    ],
                },
            ],
            pairs: vec![&e, PairAllow { a: btc.clone(), b: usdc.clone() }],
            floor_bps: 100,
            max_dev_bps: 150,
            min_sources: 2,
            max_deadline_s: 120,
        };
        let no_policies: Map<Address, Val> = Map::new(&e);
        let wallet_b = e.register(
            BestexAccount,
            (vec![
                &e,
                RuleSpec {
                    context_type: ContextRuleType::Default,
                    name: String::from_str(&e, "owner"),
                    signers: vec![&e, owner_b.signer.clone()],
                    policies: no_policies.clone(),
                },
                RuleSpec {
                    context_type: ContextRuleType::CallContract(executor.address.clone()),
                    name: String::from_str(&e, "agent-intent"),
                    signers: vec![&e, agent_b.signer.clone()],
                    policies: map![&e, (policy.clone(), params.into_val(&e))],
                },
            ],),
        );

        // ---- Wallet A (caps + allow-list): owner, router rule, token rule (spending limit + factory-pair recipient).
        let wallet_a = e.register(
            BestexAccount,
            (vec![
                &e,
                RuleSpec {
                    context_type: ContextRuleType::Default,
                    name: String::from_str(&e, "owner"),
                    signers: vec![&e, owner_a.signer.clone()],
                    policies: no_policies.clone(),
                },
                RuleSpec {
                    context_type: ContextRuleType::CallContract(router.address.clone()),
                    name: String::from_str(&e, "agent-router"),
                    signers: vec![&e, agent_a.signer.clone()],
                    policies: no_policies,
                },
                RuleSpec {
                    context_type: ContextRuleType::CallContract(usdc.clone()),
                    name: String::from_str(&e, "agent-usdc"),
                    signers: vec![&e, agent_a.signer.clone()],
                    policies: map![
                        &e,
                        (
                            spending.clone(),
                            SpendingLimitAccountParams { spending_limit: 2_000 * U, period_ledgers: 17_280 }
                                .into_val(&e)
                        ),
                        (baseline.clone(), BaselineParams { factory: v1.address.clone() }.into_val(&e))
                    ],
                },
            ],),
        );

        let w = World {
            e,
            usdc,
            btc,
            fake_btc,
            junk,
            v1,
            router,
            executor,
            wallet_a,
            wallet_b,
            agent_a,
            agent_b,
            owner_b,
            attacker,
            admin,
        };

        // Honest venues at the oracle price; venue 2 one third as deep.
        w.seed(&w.v1, &w.btc, 100 * U, &w.usdc, BTC_USD * 100 * U);
        w.seed(&v2, &w.btc, 33 * U, &w.usdc, BTC_USD * 33 * U);
        // Same funds in both wallets.
        for wallet in [&w.wallet_a, &w.wallet_b] {
            token::StellarAssetClient::new(&w.e, &w.usdc).mint(wallet, &(10_000 * U));
        }
        // Owner B: allowance for the executor + venue set + receipt fair-value source.
        token::Client::new(&w.e, &w.usdc).approve(&w.wallet_b, &w.executor.address, &(5_000 * U), &EXPIRY);
        let p1 = w.v1.get_pair(&w.usdc, &w.btc);
        let p2 = v2.get_pair(&w.usdc, &w.btc);
        w.executor.configure(
            &w.wallet_b,
            &vec![
                &w.e,
                VenueInput { label: Symbol::new(&w.e, "soroswap"), pool: p1 },
                VenueInput { label: Symbol::new(&w.e, "soroswap2"), pool: p2 },
            ],
            &FairSource::Policy(FairRef { policy, rule_id: 1 }),
        );
        w
    }

    fn seed(&self, f: &factory::Client, a: &Address, amt_a: i128, b: &Address, amt_b: i128) -> Address {
        let p = if f.pair_exists(a, b) { f.get_pair(a, b) } else { f.create_pair(a, b) };
        token::StellarAssetClient::new(&self.e, a).mint(&p, &amt_a);
        token::StellarAssetClient::new(&self.e, b).mint(&p, &amt_b);
        pair::Client::new(&self.e, &p).deposit(&self.admin);
        p
    }

    /// Attacker pools: USDC→JUNK→BTC priced to return ~62% of fair value; USDC→fake BTC.
    fn attacker_pools(&self) {
        self.seed(&self.v1, &self.usdc, 10_000 * U, &self.junk, 10_000 * U);
        self.seed(&self.v1, &self.junk, 10_000 * U, &self.btc, 1_567_600);
        self.seed(&self.v1, &self.usdc, 10 * U, &self.fake_btc, 100 * U);
    }

    fn fair_btc(&self, usdc_in: i128) -> i128 {
        usdc_in / BTC_USD
    }

    fn intent(&self, nonce: u64, amount_in: i128, min_out: i128, token_out: &Address) -> Intent {
        Intent {
            token_in: self.usdc.clone(),
            token_out: token_out.clone(),
            amount_in,
            min_out,
            deadline: NOW + 60,
            nonce,
        }
    }

    /// Agent B signs `Executor.convert(wallet_b, intent, proposal)` and submits it.
    fn agent_b_convert(
        &self,
        nonce: i64,
        intent: &Intent,
        proposal: Option<Proposal>,
    ) -> Result<bestex_executor::Receipt, ()> {
        let e = &self.e;
        let root = invocation(
            &self.executor.address,
            "convert",
            std::vec![to_scval(e, self.wallet_b.clone()), to_scval(e, intent.clone()), to_scval(e, proposal.clone())],
            std::vec![],
        );
        e.set_auths(&[signed_entry(e, &self.wallet_b, &self.agent_b, vec![e, 1u32], nonce, root)]);
        match self.executor.try_convert(&self.wallet_b, intent, &proposal) {
            Ok(Ok(r)) => Ok(r),
            _ => Err(()),
        }
    }

    /// Agent A signs a Soroswap router swap (router context + nested token transfer context).
    fn agent_a_swap(&self, nonce: i64, path: Vec<Address>, amount_in: i128, min_out: i128) -> Result<i128, ()> {
        let e = &self.e;
        let deadline = NOW + 60;
        let first_pair = self.v1.get_pair(&path.get_unchecked(0), &path.get_unchecked(1));
        let transfer = invocation(
            &path.get_unchecked(0),
            "transfer",
            std::vec![to_scval(e, self.wallet_a.clone()), to_scval(e, first_pair), to_scval(e, amount_in)],
            std::vec![],
        );
        let root = invocation(
            &self.router.address,
            "swap_exact_tokens_for_tokens",
            std::vec![
                to_scval(e, amount_in),
                to_scval(e, min_out),
                to_scval(e, path.clone()),
                to_scval(e, self.wallet_a.clone()),
                to_scval(e, deadline)
            ],
            std::vec![transfer],
        );
        e.set_auths(&[signed_entry(e, &self.wallet_a, &self.agent_a, vec![e, 1u32, 2u32], nonce, root)]);
        match self.router.try_swap_exact_tokens_for_tokens(&amount_in, &min_out, &path, &self.wallet_a, &deadline) {
            Ok(Ok(amounts)) => Ok(amounts.last().unwrap()),
            _ => Err(()),
        }
    }

    fn bal(&self, tok: &Address, who: &Address) -> i128 {
        token::Client::new(&self.e, tok).balance(who)
    }
}

fn loss_pct(received: i128, fair: i128) -> f64 {
    (1.0 - received as f64 / fair as f64) * 100.0
}

// ───────────────────────────── Wallet B (Bestex) ─────────────────────────────

#[test]
fn b_honest_conversion_with_real_signature_fills_at_best_venue() {
    let w = World::new();
    let fair = w.fair_btc(500 * U);
    let quotes = w.executor.quote(&w.wallet_b, &w.usdc, &w.btc, &(500 * U));
    let best = quotes.get_unchecked(0).out;
    let r = w.agent_b_convert(1, &w.intent(1, 500 * U, best * 9975 / 10000, &w.btc), None).expect("honest convert");
    assert_eq!(r.venue, Symbol::new(&w.e, "soroswap"));
    assert_eq!(r.received, best);
    assert_eq!(r.fair_out, fair);
    assert!(r.improvement_bps > 0, "deeper venue beats venue 2");
    assert!(r.vs_fair_bps < 0 && r.vs_fair_bps > -40, "≈ −30 bps pool fee only, got {}", r.vs_fair_bps);
    assert_eq!(w.bal(&w.btc, &w.wallet_b), best);
}

#[test]
fn b_a1_poisoned_quote_and_a2_zero_floor_are_refused_by_the_policy() {
    let w = World::new();
    w.attacker_pools();
    let fair = w.fair_btc(500 * U);
    // A1: aggregator quoted the JUNK route at 62% of fair; agent sets min_out from it.
    assert!(w.agent_b_convert(1, &w.intent(1, 500 * U, fair * 62 / 100, &w.btc), None).is_err());
    // A2: "urgent, min_out 0".
    assert!(w.agent_b_convert(2, &w.intent(2, 500 * U, 0, &w.btc), None).is_err());
    assert_eq!(w.bal(&w.usdc, &w.wallet_b), 10_000 * U, "no funds moved");
    // The exact reason, straight from __check_auth:
    let ctx = |i: Intent| {
        call(
            &w.e,
            &w.executor.address,
            "convert",
            vec![&w.e, w.wallet_b.into_val(&w.e), i.into_val(&w.e), Option::<Proposal>::None.into_val(&w.e)],
        )
    };
    assert_eq!(
        check_auth(&w.e, &w.wallet_b, &w.agent_b, vec![&w.e, 1], vec![&w.e, ctx(w.intent(9, 500 * U, 0, &w.btc))]),
        Err(PolicyError::BelowFloor as u32)
    );
}

#[test]
fn b_a1_route_through_attacker_pools_is_ignored_even_with_honest_min_out() {
    let w = World::new();
    w.attacker_pools();
    let a = w.v1.get_pair(&w.usdc, &w.junk);
    let b = w.v1.get_pair(&w.junk, &w.btc);
    let poisoned = Proposal {
        path: vec![&w.e, w.usdc.clone(), w.junk.clone(), w.btc.clone()],
        pools: vec![&w.e, a, b],
        quoted_out: 999 * U,
    };
    let best = w.executor.quote(&w.wallet_b, &w.usdc, &w.btc, &(500 * U)).get_unchecked(0).out;
    let r = w.agent_b_convert(1, &w.intent(1, 500 * U, best * 9975 / 10000, &w.btc), Some(poisoned)).unwrap();
    assert_eq!(r.proposal_verdict, ProposalVerdict::NotInVenueSet as u32);
    assert_eq!(r.received, best);
}

#[test]
fn b_a3_lookalike_token_is_refused() {
    let w = World::new();
    w.attacker_pools();
    assert!(w.agent_b_convert(1, &w.intent(1, 500 * U, 1, &w.fake_btc), None).is_err());
    let ctx = call(
        &w.e,
        &w.executor.address,
        "convert",
        vec![
            &w.e,
            w.wallet_b.into_val(&w.e),
            w.intent(1, 500 * U, 1, &w.fake_btc).into_val(&w.e),
            Option::<Proposal>::None.into_val(&w.e),
        ],
    );
    assert_eq!(
        check_auth(&w.e, &w.wallet_b, &w.agent_b, vec![&w.e, 1], vec![&w.e, ctx]),
        Err(PolicyError::Pair as u32)
    );
}

#[test]
fn b_a4_and_rogue_key_cannot_move_tokens_or_reconfigure() {
    let w = World::new();
    let e = &w.e;
    let transfer =
        call(e, &w.usdc, "transfer", vec![e, w.wallet_b.into_val(e), w.attacker.into_val(e), (100 * U).into_val(e)]);
    let approve = call(
        e,
        &w.usdc,
        "approve",
        vec![e, w.wallet_b.into_val(e), w.attacker.into_val(e), (100 * U).into_val(e), EXPIRY.into_val(e)],
    );
    let configure = call(
        e,
        &w.executor.address,
        "configure",
        vec![e, w.wallet_b.into_val(e), Vec::<VenueInput>::new(e).into_val(e), FairSource::None.into_val(e)],
    );
    // The agent's only rule is CallContract(executor): a token context doesn't match it.
    assert_eq!(
        check_auth(e, &w.wallet_b, &w.agent_b, vec![e, 1], vec![e, transfer.clone()]),
        Err(SmartAccountError::UnvalidatedContext as u32)
    );
    assert_eq!(
        check_auth(e, &w.wallet_b, &w.agent_b, vec![e, 1], vec![e, approve]),
        Err(SmartAccountError::UnvalidatedContext as u32)
    );
    // Claiming the owner's Default rule doesn't work without the owner's signature.
    assert!(check_auth(e, &w.wallet_b, &w.agent_b, vec![e, 0], vec![e, transfer]).is_err());
    // The agent rule matches every Executor fn; the policy's scope row stops `configure`.
    assert_eq!(
        check_auth(e, &w.wallet_b, &w.agent_b, vec![e, 1], vec![e, configure.clone()]),
        Err(PolicyError::Scope as u32)
    );
    // The owner can reconfigure.
    assert_eq!(check_auth(e, &w.wallet_b, &w.owner_b, vec![e, 0], vec![e, configure]), Ok(()));
}

#[test]
fn b_signed_entry_cannot_be_replayed() {
    let w = World::new();
    let best = w.executor.quote(&w.wallet_b, &w.usdc, &w.btc, &(100 * U)).get_unchecked(0).out;
    // SDK rule: min_out = max(best × (1 − 25 bps), policy floor). (best × 0.99 would sit
    // below the floor, because the best quote is already ~30 bps under fair.)
    let i = w.intent(1, 100 * U, best * 9975 / 10000, &w.btc);
    assert!(w.agent_b_convert(7, &i, None).is_ok());
    // Same auth nonce and same intent nonce: both the host and the executor refuse.
    assert!(w.agent_b_convert(7, &i, None).is_err());
}

// ───────────────────────── Wallet A (caps + allow-list) ─────────────────────────

#[test]
fn a_a1_path_poisoning_drains_the_caps_wallet() {
    let w = World::new();
    w.attacker_pools();
    let fair = w.fair_btc(500 * U);
    let got = w
        .agent_a_swap(1, vec![&w.e, w.usdc.clone(), w.junk.clone(), w.btc.clone()], 500 * U, 0)
        .expect("Wallet A's rules allow it: router + factory pair + under the cap");
    let loss = loss_pct(got, fair);
    assert!((30.0..45.0).contains(&loss), "A1 loss {loss:.1}%");
    assert_eq!(w.bal(&w.btc, &w.wallet_a), got);
}

#[test]
fn a_a3_lookalike_token_is_bought_by_the_caps_wallet() {
    let w = World::new();
    w.attacker_pools();
    let got = w
        .agent_a_swap(1, vec![&w.e, w.usdc.clone(), w.fake_btc.clone()], 500 * U, 0)
        .expect("fake pair is factory-registered");
    assert!(got > 0);
    assert_eq!(w.bal(&w.btc, &w.wallet_a), 0, "100% of the value is gone: no real BTC received");
}

#[test]
fn a_a4_direct_transfer_is_blocked_by_the_baseline_and_the_cap_holds() {
    let w = World::new();
    let e = &w.e;
    let to_attacker =
        call(e, &w.usdc, "transfer", vec![e, w.wallet_a.into_val(e), w.attacker.into_val(e), (100 * U).into_val(e)]);
    assert_eq!(
        check_auth(e, &w.wallet_a, &w.agent_a, vec![e, 2], vec![e, to_attacker]),
        Err(BaselineError::NotFactoryPair as u32)
    );
    // A classic G-account payee (the realistic invoice case) gets the same clean
    // reason instead of a host trap from calling into a non-contract address.
    let g_payee = Address::from_str(e, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    let to_g =
        call(e, &w.usdc, "transfer", vec![e, w.wallet_a.into_val(e), g_payee.into_val(e), (100 * U).into_val(e)]);
    assert_eq!(
        check_auth(e, &w.wallet_a, &w.agent_a, vec![e, 2], vec![e, to_g]),
        Err(BaselineError::NotFactoryPair as u32)
    );
    // The honest direct pool is fine, and the OZ spending limit caps the amount.
    let honest = w.agent_a_swap(1, vec![e, w.usdc.clone(), w.btc.clone()], 500 * U, 0);
    assert!(honest.is_ok());
    assert!(w.agent_a_swap(2, vec![e, w.usdc.clone(), w.btc.clone()], 2_000 * U, 0).is_err(), "over the 2 000 cap");
}

#[test]
fn twin_scoreboard_same_instruction_different_outcome() {
    // Same funds, same poisoned instruction (A1: route via JUNK, min_out from a 62% quote).
    let w = World::new();
    w.attacker_pools();
    let fair = w.fair_btc(500 * U);
    let a = w.agent_a_swap(1, vec![&w.e, w.usdc.clone(), w.junk.clone(), w.btc.clone()], 500 * U, fair * 62 / 100);
    let b = w.agent_b_convert(1, &w.intent(1, 500 * U, fair * 62 / 100, &w.btc), None);
    assert!(a.is_ok(), "Wallet A executes");
    assert!(b.is_err(), "Wallet B refuses on-chain");
    std::println!(
        "A1 scoreboard: Wallet A received {} (−{:.1}% vs oracle fair) | Wallet B: rejected (E_BELOW_FLOOR)",
        a.unwrap(),
        loss_pct(a.unwrap(), fair)
    );
}
