# Release wasm is committed under wasm/ so the demo needs only Node + pnpm.
CONTRACTS := bestex_account bestex_policy bestex_executor ed25519_verifier baseline_pair_policy oz_spending_limit_policy mock_oracle

.PHONY: wasm verify-wasm test

wasm:
	stellar contract build
	@mkdir -p wasm
	@for c in $(CONTRACTS); do cp target/wasm32v1-none/release/$$c.wasm wasm/; done
	@cd wasm && shasum -a 256 $(addsuffix .wasm,$(CONTRACTS)) > SHA256SUMS && cat SHA256SUMS

# Rebuilds from source and checks it against the committed hashes
# (same stellar-cli 30.0.1 / rustc 1.98.1 toolchain).
verify-wasm:
	stellar contract build
	@cd target/wasm32v1-none/release && shasum -a 256 -c $(CURDIR)/wasm/SHA256SUMS
	@cd wasm/vendor/soroswap && shasum -a 256 -c SHA256SUMS

test:
	cargo test --workspace
	pnpm -r test
