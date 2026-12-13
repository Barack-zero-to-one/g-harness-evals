import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const raw = readFileSync('spec/openapi.json', 'utf8');
const parsed = JSON.parse(raw);
const digest = createHash('sha256').update(raw, 'utf8').digest('hex');
writeFileSync('dist/openapi-bundle.json', JSON.stringify({ version: parsed.info.version, source_file: 'spec/openapi.json', source_sha256: digest }, null, 2) + '\n');
