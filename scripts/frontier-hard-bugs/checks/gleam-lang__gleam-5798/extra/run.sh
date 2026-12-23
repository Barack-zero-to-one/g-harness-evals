#!/bin/bash
# All 5 tests must run and pass; the count guards against a run that stops early.
cd /gleam || exit 1
mkdir -p language-server/src/tests/action
cp /tests/extra/q475_extract.rs language-server/src/tests/action/q475_extract.rs
grep -q '^mod q475_extract;' language-server/src/tests/action.rs || echo 'mod q475_extract;' >> language-server/src/tests/action.rs
out=$(cargo test -p gleam-language-server q475_ -- --test-threads=1 --color=never 2>&1)
rc=$?
grep -E "^test |test result|^error|panicked" <<<"$out" | head -40
[ $rc -eq 0 ] && grep -q 'test result: ok. 5 passed' <<<"$out"
