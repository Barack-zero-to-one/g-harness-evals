#!/bin/bash
cp /tests/extra/q475_autoincr_alter.sqltest /turso/testing/sqltests/tests/q475_autoincr_alter.sqltest
cd /turso/testing/sqltests && cargo run --bin test-runner -- run tests/q475_autoincr_alter.sqltest --backend rust -j 1 2>&1
