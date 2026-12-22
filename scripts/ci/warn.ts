/**
 * Warnings for problems that can be fixed after a merge: page wording, length and layout, a stale generated list, version
 * text. The check still runs and still says what is wrong, as a GitHub warning annotation and a job summary line, and the
 * job passes. Anything about a published number, private text, money, lost data, a test of behaviour or a build is not a
 * warning and never goes through this file.
 *
 * To make every one of these checks fail again, change CHECKS_BLOCK below to `true`; scripts/check-links.py reads the same
 * line. HE_CHECKS_BLOCK=1 (or 0) does the same for one run.
 */
import { appendFileSync } from 'node:fs';

const CHECKS_BLOCK = false;

export const checksBlock = (): boolean => (process.env.HE_CHECKS_BLOCK ? process.env.HE_CHECKS_BLOCK === '1' : CHECKS_BLOCK);

const data = (s: string) => s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const property = (s: string) => data(s).replaceAll(':', '%3A').replaceAll(',', '%2C');

export function warn(file: string, title: string, message: string): void {
  console.log(`::warning file=${property(file)},title=${property(title)}::${data(message)}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- Warning, not blocking: ${title} (\`${file}\`): ${message.split('\n')[0]}\n`);
}

/** Runs one assertion about a page's wording or layout. When it fails it warns and returns, unless the checks block. */
export function advisory(file: string, title: string, assertion: () => void): void {
  try {
    assertion();
  } catch (e) {
    if (checksBlock()) throw e;
    const text = Bun.stripANSI((e as Error).message).trim();
    warn(file, title, text.length > 600 ? text.slice(0, 600) + '...' : text);
  }
}
