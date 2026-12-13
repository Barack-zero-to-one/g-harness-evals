import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const sha = createHash('sha256').update(readFileSync('src/calibration.ts')).digest('hex');
writeFileSync('dist/firmware-manifest.json', JSON.stringify({ files: { 'src/calibration.ts': sha } }, null, 2) + '\n');
