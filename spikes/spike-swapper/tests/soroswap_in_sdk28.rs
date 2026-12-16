//! D0-c (test half): real Soroswap v1.0 wasm (built with soroban-sdk 20) runs
//! inside the soroban-sdk 28 test host, so integration tests can use real AMM code.
use soroban_sdk::{testutils::Address as _, token, Address, Env};
use spike_swapper::{amount_out, SpikeSwapper, SpikeSwapperClient};

#[allow(clippy::too_many_arguments)]
mod factory {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_factory.optimized.wasm");
}
#[allow(clippy::too_many_arguments)]
mod pair {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_pair.optimized.wasm");
}

#[test]
fn soroswap_v1_pair_swaps_under_sdk28_host() {
    let e = Env::default();
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let a = e.register_stellar_asset_contract_v2(admin.clone()).address();
    let b = e.register_stellar_asset_contract_v2(admin.clone()).address();

    let pair_hash = e.deployer().upload_contract_wasm(pair::WASM);
    let f = factory::Client::new(&e, &e.register(factory::WASM, ()));
    f.initialize(&admin, &pair_hash);
    let pair_addr = f.create_pair(&a, &b);
    let p = pair::Client::new(&e, &pair_addr);

    // Seed 1,000 A / 2,000 B and mint LP.
    token::StellarAssetClient::new(&e, &a).mint(&pair_addr, &10_000_000_000);
    token::StellarAssetClient::new(&e, &b).mint(&pair_addr, &20_000_000_000);
    p.deposit(&admin);

    // Account pulls via allowance through the swapper.
    let account = Address::generate(&e);
    token::StellarAssetClient::new(&e, &a).mint(&account, &10_0000000);
    let swapper = SpikeSwapperClient::new(&e, &e.register(SpikeSwapper, ()));
    token::Client::new(&e, &a).approve(&account, &swapper.address, &10_0000000, &1000);

    let (r0, r1) = p.get_reserves();
    let (rin, rout) = if p.token_0() == a { (r0, r1) } else { (r1, r0) };
    let quote = amount_out(10_0000000, rin, rout);
    let got = swapper.swap(&account, &pair_addr, &a, &b, &10_0000000, &quote);
    assert_eq!(got, quote);
    assert_eq!(token::Client::new(&e, &b).balance(&account), quote);
}
