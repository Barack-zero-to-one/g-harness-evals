// The lasting copy of the discovery state. SQLite's lock holds between processes on one machine only, and a synced drive settles two
// machines' writes to one file by keeping one of them, so the live database stays on local disk and the drive gets whole-file snapshots:
// one file per machine for ordinary runs, one for the nightly job. A snapshot is replaced in one rename, never written in place.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './contract.ts';
import { assertPrivateTarget, mountedProjectDrive, writePrivateAtomic } from './enqueue.ts';
import { DiscoveryStore } from './store.ts';

const digestOf = (file: string): string | null => (existsSync(file) ? sha256(readFileSync(file)) : null);

/** Where this machine's runs keep their lasting copy, or null with no project drive. The name is random and stays with the local state. */
export function machineSnapshot(dir: string, home = homedir()): string | null {
  const drive = mountedProjectDrive(home);
  if (!drive) return null;
  const idFile = join(dir, 'machine-id');
  if (!existsSync(idFile)) writePrivateAtomic(idFile, randomBytes(8).toString('hex'));
  const id = readFileSync(idFile, 'utf8').trim();
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('the machine-id file in the discovery state directory is damaged');
  return join(drive, 'discovery', 'machines', `${id}.sqlite`);
}

/** Save the committed state. It runs under the write lock, so an older copy never replaces a newer one from this machine. */
export function publishSnapshot(store: DiscoveryStore, file: string): void {
  store.exclusive(() => writePrivateAtomic(file, store.db.serialize()));
}

export interface WorkingCopy { store: DiscoveryStore; publish: () => void; close: () => void }

/** A local working copy of a snapshot, for a job that may run on a different machine each time. publish refuses when the snapshot changed since it was read. */
export function openSnapshot(target: string): WorkingCopy {
  const file = assertPrivateTarget(target, 'file'), dir = mkdtempSync(join(tmpdir(), 'he-discovery-work-'));
  let store: DiscoveryStore | null = null;
  const close = () => { store?.close(); rmSync(dir, { recursive: true, force: true }); };
  try {
    const local = join(dir, 'discovery.sqlite');
    if (existsSync(file)) copyFileSync(file, local);
    const read = digestOf(local);
    store = new DiscoveryStore(dir);
    if ((store.db.query('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') throw new Error('the discovery snapshot is damaged; it was left as it is');
    const opened = store;
    return { store: opened, close, publish: () => {
      if (digestOf(file) !== read) throw new Error('the discovery snapshot changed while this job ran; nothing was overwritten, and the next run starts from the newer one');
      publishSnapshot(opened, file);
    } };
  } catch (err) { close(); throw err; }
}
