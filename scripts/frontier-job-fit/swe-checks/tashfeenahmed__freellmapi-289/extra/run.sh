#!/bin/bash
# Every case must run and pass; the count guards against a run that stops early.
f=server/src/__tests__/routes/models-catalog-extra.test.ts
cd /freellmapi && cp /tests/extra/models-catalog-extra.test.ts.txt "$f"
npx vitest run --pool=forks --fileParallelism=false --reporter=verbose --reporter=json --outputFile=/tmp/extra.json --no-color "$f"
status=$?
rm -f "$f"
[ $status -eq 0 ] && node -e '
const r = require("/tmp/extra.json"); console.log(r.numTotalTests, r.numPassedTests);
process.exit(r.numTotalTests === 8 && r.numPassedTests === 8 ? 0 : 1)'
