#!/bin/bash
# All 5 tests must run and pass; the count guards against a run that stops early.
cd /fallow || exit 1
cp /tests/extra/q475_vercel_config.rs crates/core/tests/integration_test/q475_vercel_config.rs
grep -q 'mod q475_vercel_config;' crates/core/tests/integration_test.rs || printf '#[path = "integration_test/q475_vercel_config.rs"]\nmod q475_vercel_config;\n' >> crates/core/tests/integration_test.rs
out=$(RUST_TEST_THREADS=1 cargo test -p fallow-core --test integration_test q475_vercel_config -- --color=never 2>&1)
rc=$?
grep -E "^test |test result|^error|panicked" <<<"$out" | head -40
[ $rc -eq 0 ] && grep -q 'test result: ok. 5 passed' <<<"$out"
