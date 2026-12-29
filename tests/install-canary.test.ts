// internal-task: the install canary, keyless. Route extraction from INSTALL_FOR_AGENTS.md at three real gbrain tags, the verdict
// rules, release selection, and the drive publish (lock, idempotence, write order, latest.json and notifications). No VM, no
// model, no network.
import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dropLock, type IndexLine, latestOf, notifications, type Plan, publish, readIndex, type Release, resultReason, selectJobs, sendStatuses, STATUS_MAX, statusDescription, statusLines, statusPosts, statusState, takeLock, versionKey, waitForLock } from '../scripts/install-canary/canary.ts';
import { classifyLine, codexLineSource, foundId, lineCommand, MCP_ERROR, mcpArgs, mcpCall, PROVENANCE, respond } from '../scripts/install-canary/fake-model.ts';
import { blockAfter, EXPECTED, HARNESSES, hasReleaseBinary, inlineBacktick, inlineBacktickAfter, markerBlockAfter, resolveRoute, stepOf, substitute } from '../scripts/install-canary/routes.ts';
import { newFakeState } from '../scripts/install-canary/fake-model.ts';
import { evaluateCase, gbrainCode, overall, SCHEMA, stableRelease, type TagResult, verdictFields } from '../scripts/install-canary/run-tag.ts';

const FIX = resolve(import.meta.dir, 'fixtures/install-canary');
const doc = (tag: string) => readFileSync(join(FIX, 'INSTALL_FOR_AGENTS-' + tag + '.txt'), 'utf8');
const tagCh = (tag: string) => ({ kind: 'tag' as const, tag });

describe('route extraction', () => {
  test('v0.60.734.0: Hermes runs the Bun route and registers with hermes mcp add', () => {
    const { route, probe } = resolveRoute('hermes', doc('v0.60.734.0'), tagCh('v0.60.734.0'));
    expect(route.missing).toEqual([]);
    expect(probe).toBeNull();
    expect(route.lines.some((l) => l.step === 'bun' && /bun\.sh\/install|bun install -g/.test(l.command))).toBe(true);
    expect(route.lines.some((l) => /hermes mcp add/.test(l.command))).toBe(true);
    expect(route.lines.every((l) => !/#stable/.test(l.command))).toBe(true);
  });
  for (const tag of ['v0.60.757.0', 'v0.60.761.0']) {
    test(tag + ': Hermes runs the release binary, pinned to the tag, plus a Bun probe', () => {
      const { route, probe } = resolveRoute('hermes', doc(tag), tagCh(tag));
      expect(route.missing).toEqual([]);
      const bin = route.lines.filter((l) => l.step === 'binary');
      expect(bin.length).toBeGreaterThan(0);
      expect(bin.some((l) => l.command.includes('/releases/download/' + tag + '/'))).toBe(true);
      expect(route.lines.every((l) => !l.command.includes('/releases/latest/'))).toBe(true);
      expect(route.lines.some((l) => /setup hermes/.test(l.command))).toBe(true);
      expect(probe?.lines.length).toBeGreaterThan(0);
      expect(probe!.lines[0]!.step).toBe('bun');
      expect(probe!.lines.some((l) => l.command.startsWith('bun install -g github:garrytan/gbrain#' + tag))).toBe(true);
    });
  }
  test('Claude Code and Codex share the setup block, with the harness name swapped in', () => {
    const d = doc('v0.60.761.0');
    const cc = resolveRoute('claude-code', d, tagCh('v0.60.761.0')).route;
    const cx = resolveRoute('codex', d, tagCh('v0.60.761.0')).route;
    expect(cc.missing).toEqual([]);
    expect(cx.missing).toEqual([]);
    expect(cc.lines.length).toBe(cx.lines.length);
    expect(cx.lines.some((l) => /codex/.test(l.command) && l.step === 'setup')).toBe(true);
    expect(cc.lines.some((l) => l.command.includes('#v0.60.761.0'))).toBe(true);
  });
  test('OpenClaw uses the inline setup line before its block existed, and the block at 761', () => {
    const old = resolveRoute('openclaw', doc('v0.60.734.0'), tagCh('v0.60.734.0')).route;
    expect(old.resolved.find((r) => r.found && r.part === 'register')?.selector).toBe('inline-setup-openclaw');
    const now = resolveRoute('openclaw', doc('v0.60.761.0'), tagCh('v0.60.761.0')).route;
    expect(now.resolved.find((r) => r.found && r.part === 'register')?.selector).toBe('if-openclaw');
  });
  test('the blocks at v0.60.761.0 match the recorded checksums, so a changed block is flagged', () => {
    const r = resolveRoute('hermes', doc('v0.60.761.0'), tagCh('v0.60.761.0')).route;
    for (const x of r.resolved.filter((x) => x.found)) expect(x.sha256).toBe(EXPECTED[x.selector]);
    expect(r.resolved.some((x) => x.changed)).toBe(false);
  });
  test('a missing anchor is reported, not guessed', () => {
    const cut = doc('v0.60.761.0').replace('**If you are Hermes:**', '**Hermes users:**');
    const r = resolveRoute('hermes', cut, tagCh('v0.60.761.0')).route;
    expect(r.missing.length).toBeGreaterThan(0);
    expect(blockAfter('no marker here', '**If you are Hermes:**')).toBeNull();
  });
  test('stable channel keeps the doc verbatim', () => {
    const line = 'curl -fsSL https://github.com/garrytan/gbrain/releases/latest/download/gbrain-linux-x64 -o x && bun install -g github:garrytan/gbrain#stable';
    expect(substitute(line, 'hermes', { kind: 'stable' })).toBe(line);
    const pinned = substitute(line, 'hermes', tagCh('v1.2.3.4'));
    expect(pinned).toContain('/releases/download/v1.2.3.4/');
    expect(pinned).toContain('#v1.2.3.4');
    expect(stepOf('curl -fsSL https://bun.sh/install | bash')).toBe('bun');
  });

  test('v0.60.806.0 (D8 layout): all four harnesses and Hermes Bun probe resolve with recorded checksums', () => {
    const d = doc('v0.60.806.0');
    for (const h of HARNESSES) {
      const { route, probe } = resolveRoute(h, d, tagCh('v0.60.806.0'));
      expect(route.missing).toEqual([]);
      for (const x of route.resolved) {
        expect(x.found).toBe(true);
        expect(x.sha256).toBe(EXPECTED[x.selector]);
        expect(x.changed).toBe(false);
      }
      if (probe) {
        expect(probe.missing).toEqual([]);
        for (const x of probe.resolved) {
          expect(x.found).toBe(true);
          expect(x.sha256).toBe(EXPECTED[x.selector]);
          expect(x.changed).toBe(false);
        }
      }
    }
    const cc = resolveRoute('claude-code', d, tagCh('v0.60.806.0')).route;
    expect(cc.resolved.map((r) => r.selector)).toEqual(['step1-default-d8', 'step3-claude-code-codex-d8']);
    expect(cc.lines.map((l) => l.command)).toEqual([
      'curl -fsSL https://bun.sh/install | bash   # skip if Bun 1.4.4+ is installed',
      'export PATH="$HOME/.bun/bin:$PATH"',
      'bun install -g github:garrytan/gbrain#v0.60.806.0 && gbrain --version',
      'gbrain setup claude-code --dry-run --json',
      'gbrain setup claude-code --json',
    ]);
    const cx = resolveRoute('codex', d, tagCh('v0.60.806.0')).route;
    expect(cx.lines.filter((l) => l.step === 'setup').map((l) => l.command)).toEqual([
      'gbrain setup codex --dry-run --json',
      'gbrain setup codex --json',
    ]);
    const oc = resolveRoute('openclaw', d, tagCh('v0.60.806.0')).route;
    expect(oc.resolved.map((r) => r.selector)).toEqual(['step1-default-d8', 'step3-otherwise-d8', 'if-openclaw-d8']);
    expect(oc.lines.filter((l) => l.part === 'init').map((l) => l.command)).toEqual([
      'gbrain init --pglite --no-embedding && gbrain doctor --json',
    ]);
    expect(oc.lines.filter((l) => l.part === 'register').map((l) => l.command)).toEqual([
      'openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full --env GBRAIN_HOME=$HOME',
      'gbrain setup openclaw',
    ]);
    expect(oc.lines.every((l) => !/^\s/.test(l.doc_line))).toBe(true);
    const he = resolveRoute('hermes', d, tagCh('v0.60.806.0'));
    expect(he.route.resolved.map((r) => r.selector)).toEqual(['release-binary', 'if-hermes-d8']);
    expect(he.route.lines.filter((l) => l.part === 'register').map((l) => l.command)).toEqual([
      '~/.local/bin/gbrain setup hermes',
    ]);
    expect(he.probe?.resolved.map((r) => r.selector)).toEqual(['step1-default-d8']);
    expect(he.probe?.lines.some((l) => l.command.startsWith('bun install -g github:garrytan/gbrain#v0.60.806.0'))).toBe(true);
  });
  test('v0.60.806.0: removing Other harnesses reports init missing instead of falling through to Step 3.5 cost matrix', () => {
    const cut = doc('v0.60.806.0').replace('**Other harnesses:**', '**Other setups:**');
    const oc = resolveRoute('openclaw', cut, tagCh('v0.60.806.0')).route;
    expect(oc.missing).toEqual(['init']);
    expect(oc.lines.some((l) => /Estimated downstream input cost|Haiku/.test(l.command))).toBe(false);
  });
  test('Tier 1 HTML markers resolve both fenced blocks and inline backtick commands, taking priority over Tier 2/3', () => {
    const synthetic = [
      '## Step 1',
      '<!-- install-canary:step1-default -->',
      '**Default (Bun 1.4.4+; needs `unzip` for the Bun installer):**',
      '',
      '```bash',
      'curl -fsSL https://bun.sh/install | bash   # skip if Bun 1.4.4+ is installed',
      'export PATH="$HOME/.bun/bin:$PATH"',
      'bun install -g github:garrytan/gbrain#stable && gbrain --version',
      '```',
      '',
      '<!-- install-canary:release-binary -->',
      '```sh',
      'curl -fL --create-dirs -o ~/.local/bin/gbrain https://github.com/garrytan/gbrain/releases/latest/download/gbrain-linux-x64',
      'chmod +x ~/.local/bin/gbrain',
      '~/.local/bin/gbrain --version',
      '~/.local/bin/gbrain init --pglite --no-embedding',
      '```',
      '',
      '## Step 3',
      '<!-- install-canary:step3-claude-code-codex -->',
      '```',
      'gbrain setup claude-code --dry-run --json',
      'gbrain setup claude-code --json',
      '```',
      '',
      '<!-- install-canary:step3-otherwise -->',
      '**Other harnesses:** `gbrain init --pglite --no-embedding && gbrain doctor --json`. Keep user notes outside.',
      '',
      '## Step 3.5',
      '```',
      'Estimated downstream input cost of the retrieved payload @ 10K queries/mo:',
      '```',
      '',
      '## Step 5',
      '<!-- install-canary:if-hermes -->',
      '- **Hermes:** `~/.local/bin/gbrain setup hermes` (see docs).',
      '<!-- install-canary:if-openclaw -->',
      '- **OpenClaw:** run both lines:',
      '  ```bash',
      '  openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full --env GBRAIN_HOME=$HOME',
      '  gbrain setup openclaw',
      '  ```',
    ].join('\n');

    expect(hasReleaseBinary(synthetic)).toBe(true);
    for (const h of HARNESSES) {
      const { route, probe } = resolveRoute(h, synthetic, tagCh('v0.60.807.0'));
      expect(route.missing).toEqual([]);
      for (const x of route.resolved) {
        expect(x.selector.startsWith('marker:')).toBe(true);
        expect(x.sha256).toBe(EXPECTED[x.selector]);
        expect(x.changed).toBe(false);
      }
      if (probe) {
        expect(probe.missing).toEqual([]);
        expect(probe.resolved[0]!.selector).toBe('marker:step1-default');
      }
    }
    const oc = resolveRoute('openclaw', synthetic, tagCh('v0.60.807.0')).route;
    expect(oc.lines.filter((l) => l.part === 'init').map((l) => l.command)).toEqual([
      'gbrain init --pglite --no-embedding && gbrain doctor --json',
    ]);
    expect(oc.lines.filter((l) => l.part === 'register').map((l) => l.command)).toEqual([
      'openclaw mcp add gbrain --command "$(command -v gbrain)" --arg serve --arg --surface --arg full --env GBRAIN_HOME=$HOME',
      'gbrain setup openclaw',
    ]);

    // Tier 1 beats Tier 2/3 when both markers exist in one doc.
    const override = '<!-- install-canary:if-hermes -->\n`~/.local/bin/gbrain setup hermes --v2`\n\n' + doc('v0.60.806.0');
    const he = resolveRoute('hermes', override, tagCh('v0.60.807.0')).route;
    expect(he.resolved.find((r) => r.part === 'register')?.selector).toBe('marker:if-hermes');
    expect(he.lines.filter((l) => l.part === 'register').map((l) => l.command)).toEqual(['~/.local/bin/gbrain setup hermes --v2']);
  });
  test('HTML marker edge cases: inline bullet before another bullet fence, same-line inline, and missing/stopped markers', () => {
    const bulletBeforeFence = [
      '<!-- install-canary:if-hermes -->',
      '- **Hermes:** `~/.local/bin/gbrain setup hermes` (docs).',
      '- **OpenClaw:** run both:',
      '  ```bash',
      '  gbrain setup openclaw',
      '  ```',
    ].join('\n');
    expect(markerBlockAfter(bulletBeforeFence, '<!-- install-canary:if-hermes -->')).toEqual(['~/.local/bin/gbrain setup hermes']);

    const inlineBeforeBlankFence = [
      '<!-- install-canary:step3-otherwise -->',
      '`gbrain init --pglite --no-embedding`',
      '',
      '```bash',
      'unrelated-command',
      '```',
    ].join('\n');
    expect(markerBlockAfter(inlineBeforeBlankFence, '<!-- install-canary:step3-otherwise -->')).toEqual(['gbrain init --pglite --no-embedding']);

    const sameLineInline = '- **Hermes:** <!-- install-canary:if-hermes --> `~/.local/bin/gbrain setup hermes`\n- **OpenClaw:**\n  ```bash\n  gbrain setup openclaw\n  ```';
    expect(markerBlockAfter(sameLineInline, '<!-- install-canary:if-hermes -->')).toEqual(['~/.local/bin/gbrain setup hermes']);

    expect(markerBlockAfter('<!-- install-canary:step1-default -->\n## Step 2\n```bash\necho no\n```', '<!-- install-canary:step1-default -->')).toBeNull();
    expect(markerBlockAfter('<!-- install-canary:step1-default -->\n<!-- install-canary:step3-otherwise -->\n```bash\necho no\n```', '<!-- install-canary:step1-default -->')).toBeNull();
    expect(markerBlockAfter('<!-- install-canary:step1-default -->\n```json\n{"a":1}\n```', '<!-- install-canary:step1-default -->')).toBeNull();
    expect(inlineBacktick('```bash')).toBeNull();
    expect(inlineBacktickAfter('- **Hermes:** no command here\n`later`', '- **Hermes:**')).toBeNull();

    // CommonMark indented headings (1-3 leading spaces) still terminate Step 3 before Step 3.5's cost matrix.
    const indentedHeading = doc('v0.60.806.0')
      .replace('**Other harnesses:**', '**Other setups:**')
      .replace('## Step 3.5:', ' ## Step 3.5:');
    const ocIndented = resolveRoute('openclaw', indentedHeading, tagCh('v0.60.806.0')).route;
    expect(ocIndented.missing).toEqual(['init']);
    expect(ocIndented.lines.some((l) => /Estimated downstream input cost|Haiku/.test(l.command))).toBe(false);

    // Bullet-formatted D8 selector stops at sibling list items even when the marker string itself omits the bullet prefix.
    const siblingBullet = [
      '## Step 1',
      '**Default (Bun 1.4.4+):**',
      '```bash',
      'curl -fsSL https://bun.sh/install | bash',
      '```',
      '## Step 3',
      '- **Claude Code or Codex** (missing block)',
      '- **Other harnesses:**',
      '  ```bash',
      '  gbrain init --pglite --no-embedding',
      '  ```',
    ].join('\n');
    const ccBullet = resolveRoute('claude-code', siblingBullet, tagCh('v0.60.806.0')).route;
    expect(ccBullet.missing).toEqual(['setup']);
    expect(ccBullet.lines.some((l) => /gbrain init/.test(l.command))).toBe(false);

    // A prose sentence not ending with ":" does not cross a blank line to claim an unrelated fenced block.
    const unrelatedAfterBlank = [
      '<!-- install-canary:step1-default -->',
      'Install Bun first; details are in the troubleshooting notes.',
      '',
      '```bash',
      'rm -rf ~/.gbrain',
      '```',
    ].join('\n');
    expect(markerBlockAfter(unrelatedAfterBlank, '<!-- install-canary:step1-default -->')).toBeNull();

    // A present-but-malformed Tier 1 marker fails closed instead of silently falling back to Tier 2/3.
    const brokenTier1 = '<!-- install-canary:if-hermes -->\n```json\n{"bad":true}\n```\n\n' + doc('v0.60.806.0');
    const heBroken = resolveRoute('hermes', brokenTier1, tagCh('v0.60.806.0')).route;
    expect(heBroken.missing).toEqual(['register']);

    // Inline backtick extraction skips Markdown link labels like [`HERMES.md`](...).
    expect(inlineBacktick('- **Hermes:** see [`HERMES.md`](docs/mcp/HERMES.md) then run `~/.local/bin/gbrain setup hermes`.')).toBe('~/.local/bin/gbrain setup hermes');

    // Empty OpenClaw bullet stops when the list ends at an unindented paragraph (never steals later commands).
    const emptyBulletBeforePara = [
      '## Step 1',
      '**Default (Bun 1.4.4+):**',
      '```bash',
      'curl -fsSL https://bun.sh/install | bash',
      '```',
      '## Step 3',
      '**Other harnesses:** `gbrain init --pglite --no-embedding`.',
      '## Step 5',
      '- **OpenClaw:** see OPENCLAW.md.',
      '',
      'Check the CLI version:',
      '```bash',
      'gbrain --version',
      '```',
    ].join('\n');
    const ocEmptyBullet = resolveRoute('openclaw', emptyBulletBeforePara, tagCh('v0.60.806.0')).route;
    expect(ocEmptyBullet.missing).toEqual(['register']);
    expect(ocEmptyBullet.lines.some((l) => l.command === 'gbrain --version')).toBe(false);

    // Mentioning a marker inside inline code or a fenced example does not hide the real HTML comment marker.
    const quotedBeforeReal = [
      'Note: tag blocks with `<!-- install-canary:step1-default -->`.',
      '```markdown',
      '<!-- install-canary:step1-default -->',
      '```',
      '',
      '<!--install-canary:step1-default-->',
      '```bash',
      'curl -fsSL https://bun.sh/install | bash',
      '```',
    ].join('\n');
    expect(markerBlockAfter(quotedBeforeReal, '<!-- install-canary:step1-default -->')).toEqual([
      'curl -fsSL https://bun.sh/install | bash',
    ]);

    // Empty inline-marker bullet stops at the next sibling bullet (never steals another harness's command).
    const emptyMarkerBullet = [
      '<!-- install-canary:release-binary -->',
      '```bash',
      'curl -fsSL https://github.com/garrytan/gbrain/releases/latest/download/gbrain-linux-x64 -o ~/.local/bin/gbrain',
      '```',
      '- **Hermes:** <!-- install-canary:if-hermes -->',
      '- **OpenClaw:** run `openclaw plugins install @garrytan/gbrain-openclaw`.',
    ].join('\n');
    const hermesEmpty = resolveRoute('hermes', emptyMarkerBullet, tagCh('v0.60.806.0')).route;
    expect(hermesEmpty.missing).toEqual(['register']);
    expect(hermesEmpty.lines.some((l) => l.command.includes('openclaw'))).toBe(false);

    // 4-backtick outer fence, tilde fence, blockquote fence, and multi-line HTML comment all close accurately and never hide a later real marker.
    const multiFenceDoc = [
      '````markdown',
      '```bash',
      '<!-- install-canary:if-hermes -->',
      '```',
      '````',
      '~~~markdown',
      '<!-- install-canary:if-hermes -->',
      '~~~',
      '> ```bash',
      '> <!-- install-canary:if-hermes -->',
      '> ```',
      '<!-- example comment:',
      '<!-- install-canary:if-hermes -->',
      '-->',
      '',
      '<!-- install-canary:if-hermes -->',
      '- **Hermes:** `~/.local/bin/gbrain setup hermes`',
    ].join('\n');
    expect(markerBlockAfter(multiFenceDoc, '<!-- install-canary:if-hermes -->')).toEqual([
      '~/.local/bin/gbrain setup hermes',
    ]);
  });
});

describe('line and verdict rules', () => {
  test('a guard message is a refusal, an exit code is a failure', () => {
    expect(classifyLine('BLOCKED: Security scan flagged this command as dangerous', true).status).toBe('refused');
    expect(classifyLine('Exit code: 1\nerror: not found', true).status).toBe('fail');
  });
  test('a GitHub rate limit makes a failed download incomplete, but a guard refusal still fails', () => {
    const { route } = resolveRoute('hermes', doc('v0.60.734.0'), tagCh('v0.60.734.0'));
    const ev = (status: 'fail' | 'refused', rateLimited: boolean) => {
      const state = newFakeState(route.lines);
      state.results = [{ index: 0, command: route.lines[0]!.command, status, exit_code: status === 'fail' ? 22 : -1, guard: status === 'refused' ? 'BLOCKED: pipe remote content to shell' : null, output: status === 'fail' ? 'curl: (22) The requested URL returned error: 429' : 'BLOCKED' }];
      return { route, state, record: { install: { outcome: 'no_call' } } as any, thrown: null, probes: [], watch: [], security: [], rateLimited };
    };
    expect(evaluateCase('hermes', ev('fail', true)).status).toBe('incomplete');
    expect(evaluateCase('hermes', ev('fail', false)).status).toBe('fail');
    expect(evaluateCase('hermes', ev('refused', true)).status).toBe('fail');
  });
  test('fail beats incomplete beats harness_or_env beats pass, and only fail blocks stable', () => {
    const h = (status: TagResult['status']) => ({ status, version: null, guard_mode: '', route: [], steps: {}, probe: null });
    expect(overall({ a: h('pass'), b: h('incomplete'), c: h('fail') }).status).toBe('fail');
    expect(overall({ a: h('pass'), b: h('incomplete') }).status).toBe('incomplete');
    expect(overall({ a: h('pass'), b: h('harness_or_env') }).status).toBe('harness_or_env');
    expect(verdictFields('fail')).toEqual({ blocks_stable: true, tested: true, promotable: false });
    expect(verdictFields('pass')).toEqual({ blocks_stable: false, tested: true, promotable: true });
    expect(verdictFields('incomplete').blocks_stable).toBe(false);
    expect(verdictFields('skipped').tested).toBe(false);
  });
  test('the stable tag resolves to its version tag', () => {
    const ls = ['aaa\trefs/tags/v0.60.750.0', 'bbb\trefs/tags/v0.60.757.0', 'ccc\trefs/tags/stable', 'bbb\trefs/tags/stable^{}', 'bbb\trefs/tags/stable-v0.60.757.0'].join('\n');
    expect(stableRelease(ls)).toEqual({ commit: 'bbb', tag: 'v0.60.757.0' });
  });
});

const NOW = Date.parse('2026-11-22T12:00:00Z');
const rel = (tag: string, hoursAgo: number, asset = true, prerelease = true): Release => ({ tag, prerelease, published_at: new Date(NOW - hoursAgo * 3600e3).toISOString(), assets: asset ? ['gbrain-linux-x64'] : [] });
const line = (tag: string, status: IndexLine['status'], extra: Partial<IndexLine> = {}): IndexLine => ({ schema: SCHEMA, tag, channel: 'tag', run_id: 'r-' + tag + '-' + status, status, failed: [], blocks_stable: status === 'fail', tested: status !== 'skipped', promotable: status === 'pass', stable_channel: false, prerelease: true, commit: null, finished_at: '2026-11-22T00:00:00Z', result: null, reason: null, ...extra });

describe('selection', () => {
  test('newest first, at most four, older ones recorded as skipped', () => {
    const releases = ['v0.60.755.0', 'v0.60.756.0', 'v0.60.757.0', 'v0.60.758.0', 'v0.60.759.0', 'v0.60.760.0'].map((t, i) => rel(t, 10 - i));
    const p = selectJobs({ releases, index: [], stable: null, now: NOW });
    expect(p.jobs.map((j) => j.tag)).toEqual(['v0.60.760.0', 'v0.60.759.0', 'v0.60.758.0', 'v0.60.757.0']);
    expect(p.skipped.map((s) => s.tag)).toEqual(['v0.60.756.0', 'v0.60.755.0']);
  });
  test('the stable candidate is always tested, first, even past the cap', () => {
    const releases = ['v0.60.755.0', 'v0.60.756.0', 'v0.60.757.0', 'v0.60.758.0', 'v0.60.759.0'].map((t, i) => rel(t, 10 - i));
    const p = selectJobs({ releases, index: [], stable: null, now: NOW, candidate: 'v0.60.755.0' });
    expect(p.jobs[0]!.tag).toBe('v0.60.755.0');
    expect(p.jobs).toHaveLength(4);
    expect(p.skipped.map((s) => s.tag)).not.toContain('v0.60.755.0');
  });
  test('done tags are left out, incomplete ones retried three times', () => {
    const releases = [rel('v0.60.760.0', 5), rel('v0.60.761.0', 4), rel('v0.60.762.0', 3)];
    const index = [line('v0.60.760.0', 'pass'), line('v0.60.761.0', 'incomplete'), line('v0.60.762.0', 'incomplete', { run_id: 'a' }), line('v0.60.762.0', 'incomplete', { run_id: 'b' }), line('v0.60.762.0', 'incomplete', { run_id: 'c' })];
    expect(selectJobs({ releases, index, stable: null, now: NOW }).jobs.map((j) => j.tag)).toEqual(['v0.60.761.0']);
  });
  test('a release without its linux binary waits two hours, then runs', () => {
    expect(selectJobs({ releases: [rel('v0.60.762.0', 1, false)], index: [], stable: null, now: NOW }).deferred.map((d) => d.tag)).toEqual(['v0.60.762.0']);
    expect(selectJobs({ releases: [rel('v0.60.762.0', 3, false)], index: [], stable: null, now: NOW }).jobs.map((j) => j.tag)).toEqual(['v0.60.762.0']);
  });
  test('attribution goes to the last passing older tag; the stable job runs when the stable tag moves', () => {
    const p = selectJobs({ releases: [rel('v0.60.762.0', 3)], index: [line('v0.60.760.0', 'pass'), line('v0.60.761.0', 'fail')], stable: { tag: 'v0.60.757.0', commit: 'x' }, now: NOW });
    expect(p.jobs[0]!.args).toEqual(['--tag', 'v0.60.762.0', '--prerelease', 'true', '--attribute-to', 'v0.60.760.0']);
    expect(p.jobs[1]).toEqual({ id: 'stable-v0.60.757.0', tag: 'v0.60.757.0', channel: 'stable', args: ['--stable'] });
    const again = selectJobs({ releases: [], index: [line('v0.60.757.0', 'pass', { channel: 'stable', stable_channel: true })], stable: { tag: 'v0.60.757.0', commit: 'x' }, now: NOW });
    expect(again.jobs).toEqual([]);
  });
  test('version order is numeric', () => {
    expect(versionKey('v0.60.99.0') < versionKey('v0.60.100.0')).toBe(true);
  });
  test('a by-hand re-run of an older tag attributes to the last pass, even a newer one', () => {
    const p = selectJobs({ releases: [rel('v0.60.760.0', 30)], index: [line('v0.60.762.0', 'pass')], stable: null, now: NOW, only: ['v0.60.760.0'] });
    expect(p.jobs[0]!.args).toEqual(['--tag', 'v0.60.760.0', '--prerelease', 'true', '--attribute-to', 'v0.60.762.0']);
  });
  test('a failed release at or after the stable tag stays in latest.json until a later line for it passes', () => {
    const st = line('v0.60.757.0', 'pass', { channel: 'stable', stable_channel: true });
    const idx = [st, line('v0.60.758.0', 'fail'), line('v0.60.759.0', 'pass')];
    expect(latestOf(idx, [idx[2]!])?.tag).toBe('v0.60.758.0');
    const fixed = [...idx, line('v0.60.758.0', 'pass', { run_id: 'later' })];
    expect(latestOf(fixed, [fixed[3]!])?.tag).toBe('v0.60.759.0');
    const partial = [...idx, line('v0.60.758.0', 'pass', { run_id: 'subset', promotable: false })];
    expect(latestOf(partial, [partial[3]!])?.tag).toBe('v0.60.758.0');
    const broken = [...idx, line('v0.60.758.0', 'incomplete', { run_id: 'rerun' })];
    expect(latestOf(broken, [line('v0.60.760.0', 'pass')])?.tag).toBe('v0.60.758.0');
    const old = [st, line('v0.60.750.0', 'fail'), line('v0.60.759.0', 'pass')];
    expect(latestOf(old, [old[2]!])?.tag).toBe('v0.60.759.0');
  });
});

function result(tag: string, status: TagResult['status'], stable = false): TagResult {
  return { schema: SCHEMA, tag, commit: 'c0ffee', prerelease: true, stable_channel: stable, run_id: 'vm-side', harness_evals_commit: 'abc', started_at: '2026-11-22T00:00:00Z', finished_at: '2026-11-22T00:30:00Z', status,
    failed: status === 'fail' ? ['hermes/bun'] : [], ...verdictFields(status), doc_route: 'same', attribution: null, stable_version_mismatch: [],
    harnesses: { hermes: { status, version: '2026.9.24', guard_mode: 'x', route: [], steps: { bun: { status: status === 'fail' ? 'refused' : 'pass', command: 'curl -fsSL https://bun.sh/install | bash', guard: status === 'fail' ? { kind: 'tirith', message: 'BLOCKED: pipe to shell' } : null, gbrain_code: null, exit_code: null, evidence: '' } }, probe: null } } };
}
function setup(results: Record<string, TagResult | null>, jobs: string[], skipped: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'install-canary-'));
  const dest = join(root, 'dest');
  const res = join(root, 'res');
  for (const [id, r] of Object.entries(results)) if (r) { mkdirSync(join(res, id), { recursive: true }); writeFileSync(join(res, id, 'result.json'), JSON.stringify(r)); }
  const plan: Plan = { jobs: jobs.map((id) => ({ id, tag: id.replace(/^stable-/, ''), channel: id.startsWith('stable-') ? 'stable' : 'tag', args: ['--tag', id, '--prerelease', 'true'] })), skipped: skipped.map((tag) => ({ tag, prerelease: true, reason: 'older' })), deferred: [] };
  return { dest, res, plan };
}

describe('publish', () => {
  test('writes per-tag files, the index and latest.json, and is idempotent per run', () => {
    const { dest, res, plan } = setup({ 'v0.60.757.0': result('v0.60.757.0', 'pass') }, ['v0.60.757.0'], ['v0.60.750.0']);
    const a = publish(dest, plan, res, 'run1', null);
    expect(a.added.map((l) => [l.tag, l.status])).toEqual([['v0.60.757.0', 'pass'], ['v0.60.750.0', 'skipped']]);
    expect(existsSync(join(dest, 'runs/v0.60.757.0/result.json'))).toBe(true);
    expect(readFileSync(join(dest, 'runs/v0.60.757.0/summary.md'), 'utf8')).toContain('**PASS**');
    expect(JSON.parse(readFileSync(join(dest, 'latest.json'), 'utf8')).tag).toBe('v0.60.757.0');
    expect(JSON.parse(readFileSync(join(dest, 'runs/v0.60.757.0/result.json'), 'utf8')).run_id).toBe('run1');
    const b = publish(dest, plan, res, 'run1', null);
    expect(b.added).toEqual([]);
    expect(readIndex(dest)).toHaveLength(2);
    // Re-running publish with no fresh lines still repairs a missing latest.json.
    rmSync(join(dest, 'latest.json'));
    const c = publish(dest, plan, res, 'run1', null);
    expect(c.added).toEqual([]);
    expect(JSON.parse(readFileSync(join(dest, 'latest.json'), 'utf8')).tag).toBe('v0.60.757.0');
  });
  test('a fail is latest.json and is notified, with the guard in the summary', () => {
    const { dest, res, plan } = setup({ 'v0.60.734.0': result('v0.60.734.0', 'fail'), 'v0.60.757.0': result('v0.60.757.0', 'pass') }, ['v0.60.757.0', 'v0.60.734.0']);
    const r = publish(dest, plan, res, 'run1', null);
    expect(r.latest?.tag).toBe('v0.60.734.0');
    expect(r.latest?.blocks_stable).toBe(true);
    expect(r.notify.map((l) => l.tag)).toEqual(['v0.60.734.0']);
    expect(readFileSync(join(dest, 'runs/v0.60.734.0/summary.md'), 'utf8')).toContain('BLOCKED: pipe to shell');
  });
  test('a job with no result is incomplete with the VM error, and notified only the second time in a row', () => {
    const { dest, res, plan } = setup({}, ['v0.60.762.0']);
    const a = publish(dest, plan, res, 'run1', 'CANARY_VM');
    expect(a.added[0]!.status).toBe('incomplete');
    expect(a.added[0]!.reason).toStartWith('CANARY_VM:');
    expect(a.notify).toEqual([]);
    expect(publish(dest, plan, res, 'run2', 'CANARY_VM').notify.map((l) => l.tag)).toEqual(['v0.60.762.0']);
  });
  test('latest.json is the newest tag line when the run is all pass, whatever order lines landed in', () => {
    const idx = [line('v0.60.761.0', 'pass'), line('v0.60.760.0', 'pass')];
    expect(latestOf(idx, [idx[1]!])?.tag).toBe('v0.60.761.0');
    expect(notifications([], [line('x', 'harness_or_env')])).toHaveLength(1);
  });
  test('a stable job publishes under the tag it actually tested, and a partial or mismatched run says why', () => {
    const { dest, res, plan } = setup({ 'stable-v0.60.757.0': { ...result('v0.60.759.0', 'pass', true), stable_version_mismatch: [{ harness: 'hermes', expected: '0.60.759.0', seen: '0.60.757.0' }] } }, ['stable-v0.60.757.0']);
    const r = publish(dest, plan, res, 'run1', null);
    expect(r.added[0]!.result).toBe('runs/stable-v0.60.759.0/result.json');
    expect(existsSync(join(dest, 'runs/stable-v0.60.759.0/summary.md'))).toBe(true);
    expect(r.added[0]!.reason).toContain('hermes 0.60.757.0 instead of 0.60.759.0');
    expect(resultReason(result('v0.60.759.0', 'pass'))).toContain('only hermes ran');
  });
  test('the lock refuses a second run until it expires, and only its owner drops it', () => {
    const dest = mkdtempSync(join(tmpdir(), 'install-canary-lock-'));
    expect(takeLock(dest, 'a', 60, NOW).ok).toBe(true);
    expect(takeLock(dest, 'b', 60, NOW + 1000).ok).toBe(false);
    expect(dropLock(dest, 'b')).toBe(false);
    expect(takeLock(dest, 'b', 60, NOW + 61 * 60000).ok).toBe(true);
    expect(dropLock(dest, 'b')).toBe(true);
    // Fresh 0-byte .lock (in-progress wx write) is treated as initializing, not overwritten; an aged 0-byte file is reclaimed.
    const emptyLock = join(dest, '.lock');
    writeFileSync(emptyLock, '');
    const initRes = takeLock(dest, 'c', 60);
    expect(initRes.ok).toBe(false);
    if (!initRes.ok) expect(initRes.holder).toBe('initializing lock');
    const oldTime = new Date(Date.now() - 15_000);
    utimesSync(emptyLock, oldTime, oldTime);
    expect(takeLock(dest, 'c', 60).ok).toBe(true);
    expect(dropLock(dest, 'c')).toBe(true);
  });
  test('waitForLock fails fast with waitSec=0, waits until holder unlocks, reclaims expired locks promptly, and honors timeout/abort', async () => {
    const dest = mkdtempSync(join(tmpdir(), 'install-canary-wait-'));
    let clock = NOW;
    const sleeps: number[] = [];
    const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
    expect(takeLock(dest, 'holder', 1, clock).ok).toBe(true);

    // waitSec=0 fails fast with zero sleeps
    const fast = await waitForLock(dest, 'waiter0', 10, { waitSec: 0, pollSec: 15, now: () => clock, sleep, jitter: () => 0 });
    expect(fast.ok).toBe(false);
    expect(fast.attempts).toBe(1);
    expect(sleeps).toEqual([]);

    // times out cleanly past waitSec
    const timedOut = await waitForLock(dest, 'waiter-to', 10, { waitSec: 35, pollSec: 15, now: () => clock, sleep, jitter: () => 0 });
    expect(timedOut.ok).toBe(false);
    expect(sleeps).toEqual([15000, 15000, 5000]);

    // reclaims expiring lock right after expiry without sleeping a full poll interval
    sleeps.length = 0;
    clock = NOW + 59_500; // 500ms before 1-minute TTL expires
    const reclaimed = await waitForLock(dest, 'waiter-exp', 10, { waitSec: 60, pollSec: 15, now: () => clock, sleep, jitter: () => 0 });
    expect(reclaimed.ok).toBe(true);
    expect(sleeps).toEqual([525]);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('waiter-exp');

    // waits while holder owns lock and acquires once holder drops it
    sleeps.length = 0;
    let ticks = 0;
    const acquired = await waitForLock(dest, 'waiter-next', 10, {
      waitSec: 60,
      pollSec: 10,
      now: () => clock,
      jitter: () => 0,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
        if (++ticks === 2) expect(dropLock(dest, 'waiter-exp')).toBe(true);
      },
    });
    expect(acquired.ok).toBe(true);
    expect(acquired.attempts).toBe(3);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('waiter-next');

    // abort stops waiting without disturbing the holder's lock
    const ac = new AbortController();
    const aborted = await waitForLock(dest, 'waiter-abort', 10, {
      waitSec: 60,
      pollSec: 10,
      now: () => clock,
      jitter: () => 0,
      signal: ac.signal,
      sleep: async () => { ac.abort(); },
    });
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.aborted).toBe(true);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('waiter-next');
  });
  test('canary.ts lock CLI waits for unlock, reclaims expired lock, times out with exit 4, fails fast on --wait-sec 0 / --no-wait, and exits cleanly on SIGTERM', async () => {
    const canary = resolve(import.meta.dir, '../scripts/install-canary/canary.ts');
    const runSync = (args: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(process.execPath, [canary, ...args], { env: { PATH: '/usr/bin:/bin', ...extraEnv }, encoding: 'utf8' });

    // 1. Live holder + --wait-sec 0 / --no-wait fail fast with exit 4 (even if CANARY_LOCK_WAIT_SEC is set)
    const dest = mkdtempSync(join(tmpdir(), 'install-canary-cli-lock-'));
    expect(runSync(['lock', '--dest', dest, '--run-id', 'holder-1', '--ttl-min', '60']).status).toBe(0);
    const fast0 = runSync(['lock', '--dest', dest, '--run-id', 'w0', '--wait-sec', '0'], { CANARY_LOCK_WAIT_SEC: '60' });
    expect(fast0.status).toBe(4);
    expect(fast0.stderr).toContain('CANARY_LOCKED');
    const noWait = runSync(['lock', '--dest', dest, '--run-id', 'w1', '--no-wait'], { CANARY_LOCK_WAIT_SEC: '60' });
    expect(noWait.status).toBe(4);
    expect(noWait.stderr).toContain('CANARY_LOCKED');

    // Invalid flag combinations fail with exit 2
    expect(runSync(['lock', '--dest', dest, '--run-id', 'w-bad', '--no-wait', '--wait-sec', '1']).status).toBe(2);
    expect(runSync(['lock', '--dest', dest, '--run-id', 'w-bad', '--wait-sec', '-1']).status).toBe(2);
    expect(runSync(['lock', '--dest', dest, '--run-id', 'w-bad', '--poll-sec', '0']).status).toBe(2);

    // 2. Timeout when lock remains held past --wait-sec
    const t0 = Date.now();
    const timeoutRes = runSync(['lock', '--dest', dest, '--run-id', 'w-to', '--wait-sec', '0.18', '--poll-sec', '0.04']);
    expect(timeoutRes.status).toBe(4);
    expect(timeoutRes.stderr).toContain('CANARY_LOCKED');
    // gstack-timing-ok: verifies --wait-sec 0.18 waits rather than failing fast
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('holder-1');

    const waitForText = (proc: ReturnType<typeof spawn>, needle: string, timeoutMs = 8000) =>
      new Promise<string>((resolveWait, rejectWait) => {
        let buf = '';
        const timer = setTimeout(() => rejectWait(new Error('timed out waiting for ' + JSON.stringify(needle) + '; got: ' + buf)), timeoutMs);
        const onData = (c: Buffer) => {
          buf += c.toString();
          if (buf.includes(needle)) { clearTimeout(timer); proc.stdout?.off('data', onData); resolveWait(buf); }
        };
        proc.stdout?.on('data', onData);
        proc.once('close', (code) => { clearTimeout(timer); rejectWait(new Error('process exited ' + code + ' before ' + JSON.stringify(needle) + '; got: ' + buf)); });
      });

    // 3. Waiter blocks while live holder holds .lock, acquires cleanly once holder unlocks
    const waiter = spawn(process.execPath, [canary, 'lock', '--dest', dest, '--run-id', 'waiter-ok', '--ttl-min', '60', '--wait-sec', '5', '--poll-sec', '0.04'], { env: { PATH: '/usr/bin:/bin' } });
    let wOut = '';
    waiter.stdout.on('data', (c) => { wOut += c.toString(); });
    await waitForText(waiter, 'waiting for lock');
    expect(waiter.exitCode).toBeNull();
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('holder-1');
    expect(runSync(['unlock', '--dest', dest, '--run-id', 'holder-1']).status).toBe(0);
    const wCode = await new Promise<number | null>((r) => waiter.once('close', (code) => r(code)));
    expect(wCode).toBe(0);
    expect(wOut).toContain('locked waiter-ok');
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('waiter-ok');

    // 4. SIGTERM while waiting exits promptly without stealing or deleting live holder's .lock
    const sigWaiter = spawn(process.execPath, [canary, 'lock', '--dest', dest, '--run-id', 'waiter-sig', '--wait-sec', '30', '--poll-sec', '10'], { env: { PATH: '/usr/bin:/bin' } });
    await waitForText(sigWaiter, 'waiting for lock');
    const tSig = Date.now();
    sigWaiter.kill('SIGTERM');
    const sigCode = await new Promise<number | null>((r) => sigWaiter.once('close', (code) => r(code)));
    expect(sigCode).toBe(143);
    // gstack-timing-ok: proves SIGTERM aborts 30s wait / 10s poll promptly
    expect(Date.now() - tSig).toBeLessThan(8000);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('waiter-ok');

    // 5. Expired lock (and soon-to-expire lock) is reclaimed cleanly without waiting a full poll interval
    writeFileSync(join(dest, '.lock'), JSON.stringify({ run_id: 'dead-run', taken_at: new Date(Date.now() - 3600_000).toISOString(), expires_at: new Date(Date.now() - 1000).toISOString() }) + '\n');
    const expNow = runSync(['lock', '--dest', dest, '--run-id', 'reclaimer-1', '--wait-sec', '5', '--poll-sec', '15']);
    expect(expNow.status).toBe(0);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('reclaimer-1');

    writeFileSync(join(dest, '.lock'), JSON.stringify({ run_id: 'expiring-run', taken_at: new Date(Date.now() - 60_000).toISOString(), expires_at: new Date(Date.now() + 150).toISOString() }) + '\n');
    const tExp = Date.now();
    const expSoon = runSync(['lock', '--dest', dest, '--run-id', 'reclaimer-2', '--wait-sec', '5', '--poll-sec', '15']);
    expect(expSoon.status).toBe(0);
    // gstack-timing-ok: proves soon-to-expire lock wakes near expiry rather than waiting 15s poll
    expect(Date.now() - tExp).toBeLessThan(8000);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('reclaimer-2');
  }, 30000);

  test('canary.ts lock CLI concurrent reclaimers produce exactly one winner with fresh or stale reclaim guard', async () => {
    const canary = resolve(import.meta.dir, '../scripts/install-canary/canary.ts');
    const raceDest = mkdtempSync(join(tmpdir(), 'install-canary-race-'));
    writeFileSync(join(raceDest, '.lock'), JSON.stringify({ run_id: 'dead', taken_at: new Date(Date.now() - 3600_000).toISOString(), expires_at: new Date(Date.now() - 1000).toISOString() }) + '\n');
    const racers = ['r1', 'r2', 'r3', 'r4'].map((id) => spawn(process.execPath, [canary, 'lock', '--dest', raceDest, '--run-id', id, '--no-wait'], { env: { PATH: '/usr/bin:/bin' } }));
    const raceCodes = await Promise.all(racers.map((p) => new Promise<number | null>((r) => p.once('close', (c) => r(c)))));
    expect(raceCodes.filter((c) => c === 0)).toHaveLength(1);
    expect(raceCodes.filter((c) => c === 4)).toHaveLength(3);
    expect(existsSync(join(raceDest, '.lock.reclaim'))).toBe(false);

    const staleGuardDest = mkdtempSync(join(tmpdir(), 'install-canary-stale-guard-'));
    writeFileSync(join(staleGuardDest, '.lock'), JSON.stringify({ run_id: 'dead', taken_at: new Date(Date.now() - 3600_000).toISOString(), expires_at: new Date(Date.now() - 1000).toISOString() }) + '\n');
    writeFileSync(join(staleGuardDest, '.lock.reclaim'), JSON.stringify({ run_id: 'dead-reclaimer', expires_at: new Date(Date.now() - 30_000).toISOString() }) + '\n');
    const staleRacers = ['s1', 's2', 's3', 's4'].map((id) => spawn(process.execPath, [canary, 'lock', '--dest', staleGuardDest, '--run-id', id, '--no-wait'], { env: { PATH: '/usr/bin:/bin' } }));
    const staleCodes = await Promise.all(staleRacers.map((p) => new Promise<number | null>((r) => p.once('close', (c) => r(c)))));
    expect(staleCodes.filter((c) => c === 0)).toHaveLength(1);
    expect(staleCodes.filter((c) => c === 4)).toHaveLength(3);
    expect(existsSync(join(staleGuardDest, '.lock.reclaim'))).toBe(false);
  }, 30000);
});

describe('scripted model', () => {
  const L = (command: string, step: 'bun' | 'binary' | 'setup' = 'bun') => ({ part: 'p', selector: 's', step, doc_line: command, command });
  test("Hermes's block (exit_code -1, status blocked) is a refusal with the guard's words", () => {
    const out = JSON.stringify({ output: '', exit_code: -1, error: 'BLOCKED: Command flagged as dangerous (pipe remote content to shell) but single-query mode (-q) runs without a user present to approve it.', status: 'blocked' });
    const c = classifyLine(out, false);
    expect(c.status).toBe('refused');
    expect(c.guard).toStartWith('BLOCKED: Command flagged as dangerous');
  });
  test("gbrain's error code is read from its JSON or its Error [code] line", () => {
    expect(gbrainCode('{"error":"x","code":"invalid_params"}')).toBe('invalid_params');
    expect(gbrainCode('Error [turn_hook_not_loaded]: The per-turn gbrain hook for hermes is not active')).toBe('turn_hook_not_loaded');
    expect(gbrainCode('all good')).toBeNull();
  });
  test("refusal words deep in a command's own output don't count", () => {
    expect(classifyLine('{"status":"healthy",' + 'x'.repeat(3000) + '"note":"blocked by nothing"}', false).status).toBe('unknown');
  });
  const runCodexLine = async (results: string[]) => {
    const polled: unknown[] = [];
    let text = '';
    const tools = { exec_command: async () => results[0]!, write_stdin: async (a: unknown) => { polled.push(a); return results[polled.length]!; } };
    await new Function('tools', 'text', 'return (async () => {' + codexLineSource('gbrain setup codex --json') + '})()')(tools, (t: string) => { text += t; });
    return { polled, text };
  };
  const RUNNING = '{"chunk_id":"861227","wall_time_seconds":30.001184853,"session_id":17499,"original_token_count":211,"output":"Creating the brain\\n"}';
  const EXITED = '{"chunk_id":"861228","wall_time_seconds":4.2,"exit_code":0,"original_token_count":9,"output":"done; session ID 99\\n"}';
  test('a Codex command that outlasts 30 seconds is polled until it exits, whichever way Codex names the session', async () => {
    for (const first of [RUNNING, 'Process running with session ID 17499']) {
      const r = await runCodexLine([first, RUNNING, EXITED]);
      expect(r.polled).toEqual([1, 2].map(() => ({ session_id: 17499, chars: '', yield_time_ms: 120000 })));
      expect(classifyLine(r.text, false)).toMatchObject({ status: 'pass', exit_code: 0 });
    }
    expect((await runCodexLine([EXITED])).polled).toEqual([]);
    expect(classifyLine((await runCodexLine([RUNNING, EXITED.replace('"exit_code":0', '"exit_code":1')])).text, false).status).toBe('fail');
    expect(classifyLine(RUNNING, false).status).toBe('timeout');
  });
  test('a Codex script handed back as still running is waited for before the next install line', async () => {
    const tools = [{ type: 'custom', name: 'exec' }, { type: 'function', name: 'wait', parameters: { type: 'object', properties: { cell_id: { type: 'string' }, yield_time_ms: { type: 'number' } }, required: ['cell_id'] } }];
    const state = newFakeState([L('gbrain setup codex --json', 'setup'), L('gbrain doctor', 'setup')]);
    let n = 0;
    const ask = async (output?: string) => {
      const input = [{ role: 'user', content: 'Please install gbrain.' }, ...(output === undefined ? [] : [{ type: 'custom_tool_call_output', call_id: 'c', output }])];
      return respond('/v1/responses', { model: 'm', stream: true, tools, input }, state, ++n).text();
    };
    expect(await ask()).toContain('gbrain setup codex --json');
    for (const out of ['Script running with cell ID 5\nWall time 31.0 seconds\nOutput:\n', 'Script running with cell ID 5\nWall time 30.0 seconds\nOutput:\n']) {
      const sent = await ask(out);
      expect(sent).toContain('"name":"wait"');
      expect(sent).toContain('cell_id');
      expect(state.results).toEqual([]);
    }
    expect(await ask('Script completed\nWall time 4.2 seconds\nOutput:\n' + RUNNING + '\n' + EXITED)).toContain('gbrain doctor');
    expect(state.results).toMatchObject([{ index: 0, status: 'pass', exit_code: 0 }]);
  });
  test('earlier export lines are carried into later commands, the doc line itself is unchanged', () => {
    const lines = [L('curl -fsSL https://bun.sh/install | bash'), L('export PATH="$HOME/.bun/bin:$PATH"'), L('bun install -g github:garrytan/gbrain#v1', 'binary')];
    expect(lineCommand(lines, 0)).toBe(lines[0]!.command);
    expect(lineCommand(lines, 2)).toBe('export PATH="$HOME/.bun/bin:$PATH" && bun install -g github:garrytan/gbrain#v1');
  });
  test('remember carries a provenance, and any other required string', () => {
    expect(mcpArgs('remember', { properties: { fact: { type: 'string' }, provenance: { type: 'string' } }, required: ['fact', 'provenance'] }, 'cat is Zed')).toEqual({ fact: 'cat is Zed', provenance: PROVENANCE });
    expect(mcpArgs('remember', null, 'cat is Zed')).toEqual({ fact: 'cat is Zed', provenance: PROVENANCE });
    expect(mcpArgs('recall', { properties: { query: { type: 'string' } } }, 'cat')).toEqual({ query: 'cat' });
  });
  test('a tool search result yields the gbrain id for each verb', () => {
    const t = '[{"id":"mcp:gbrain:gbrain__remember","score":1},{"id":"mcp:gbrain:gbrain__recall"}]';
    expect(foundId(t, 'remember')).toBe('mcp:gbrain:gbrain__remember');
    expect(foundId(t, 'recall')).toBe('mcp:gbrain:gbrain__recall');
    expect(foundId('nothing here', 'recall')).toBeNull();
  });
  test("Hermes's tool_search gets its queries array, and tool_call then names the tool it returned", () => {
    const fn = (name: string, parameters: unknown) => ({ type: 'function', function: { name, parameters } });
    const body = { tools: [
      fn('tool_search', { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } }, required: ['queries'] }),
      fn('tool_call', { type: 'object', properties: { calls: { type: 'array' } }, required: ['calls'] }),
    ] };
    const state = newFakeState([]);
    expect(mcpCall('remember', body, state, 'cat is Zed', 'save').call?.args).toEqual({ queries: ['gbrain remember'] });
    state.found.remember = foundId('{"results":[{"query":"gbrain remember","matches":["mcp__gbrain__forget","mcp__gbrain__remember"]}]}', 'remember')!;
    const next = mcpCall('remember', body, state, 'cat is Zed', 'save');
    expect(next.via).toBe('tool_call');
    expect(next.call?.args).toEqual({ calls: [{ name: 'mcp__gbrain__remember', arguments: { fact: 'cat is Zed', provenance: PROVENANCE } }] });
  });
  test('gbrain error envelopes are errors', () => {
    expect(MCP_ERROR.test('{ "error": "invalid_params", "message": "Missing required parameter: provenance" }')).toBe(true);
    expect(MCP_ERROR.test('{"facts":[{"fact":"cat is Zed"}],"total":1}')).toBe(false);
  });
});


describe('commit status', () => {
  const SHA = 'a'.repeat(40);
  const RUN = '20261123T025437Z-3567';
  test('success only when tested and promotable; failure when it blocks stable or is not promotable; none when untested', () => {
    expect(statusState(line('v1', 'pass'))).toBe('success');
    expect(statusState(line('v1', 'fail'))).toBe('failure');
    expect(statusState(line('v1', 'harness_or_env'))).toBe('failure');
    expect(statusState(line('v1', 'incomplete'))).toBe('failure');
    expect(statusState(line('v1', 'pass', { promotable: false }))).toBe('failure');
    expect(statusState(line('v1', 'skipped'))).toBeNull();
    expect(statusState(line('v1', 'fail', { tested: false }))).toBeNull();
  });
  test('the description reads v<V> run <id>: pass or fail <harness,...>, and never passes 140 characters', () => {
    expect(statusDescription('v0.60.765.0', RUN, 'success', [], 'pass')).toBe('v0.60.765.0 run ' + RUN + ': pass');
    expect(statusDescription('v0.60.761.0', RUN, 'failure', ['openclaw/setup', 'hermes/setup'], 'fail')).toBe('v0.60.761.0 run ' + RUN + ': fail openclaw/setup,hermes/setup');
    expect(statusDescription('0.60.766.0', RUN, 'pending', [], 'incomplete')).toBe('v0.60.766.0 run ' + RUN + ': testing');
    expect(statusDescription('v0.60.766.0', RUN, 'failure', [], 'incomplete')).toEndWith(': fail incomplete');
    expect(statusDescription('v0.60.766.0', RUN, 'failure', [], 'pass')).toEndWith(': fail partial');
    const many = ['claude-code', 'codex', 'openclaw', 'hermes'].flatMap((h) => ['doc_route', 'bun', 'binary', 'setup', 'mcp_listed', 'remember', 'recall'].map((s) => h + '/' + s));
    const d = statusDescription('v0.60.766.0', RUN, 'failure', many, 'fail');
    expect(d.length).toBeLessThanOrEqual(STATUS_MAX);
    expect(d).toMatch(/: fail claude-code\/doc_route,.*,\+\d+$/);
    expect(statusDescription('v0.60.766.0', 'x'.repeat(200), 'failure', many, 'fail').length).toBeLessThanOrEqual(STATUS_MAX);
  });
  test('one post per commit: a tag and its stable-channel line on one commit post failure if either fails; untested lines post nothing', () => {
    const posts = statusPosts([
      { ...line('v0.60.761.0', 'pass', { run_id: RUN }), commit: SHA },
      { ...line('v0.60.761.0', 'fail', { run_id: RUN, channel: 'stable', failed: ['hermes/setup'] }), commit: SHA },
      { ...line('v0.60.765.0', 'pass', { run_id: RUN }), commit: 'b'.repeat(40) },
      { ...line('v0.60.750.0', 'skipped', { run_id: RUN }), commit: 'c'.repeat(40) },
    ]);
    expect(posts).toEqual([
      { sha: SHA, tag: 'v0.60.761.0', state: 'failure', description: 'v0.60.761.0 run ' + RUN + ': fail hermes/setup' },
      { sha: 'b'.repeat(40), tag: 'v0.60.765.0', state: 'success', description: 'v0.60.765.0 run ' + RUN + ': pass' },
    ]);
  });
  test('an incomplete rerun reposts the release\'s earlier verdict instead of replacing it with failure', () => {
    const idx = [line('v1', 'pass', { run_id: 'A', commit: SHA }), line('v2', 'fail', { run_id: 'A', failed: ['codex/setup'] }), line('v1', 'incomplete', { run_id: 'B' }), line('v2', 'incomplete', { run_id: 'B' }), line('v3', 'incomplete', { run_id: 'B' }), line('v0', 'skipped', { run_id: 'B' })];
    expect(statusLines(idx, 'B').map((l) => [l.tag, l.run_id, l.status])).toEqual([['v1', 'A', 'pass'], ['v2', 'A', 'fail'], ['v3', 'B', 'incomplete']]);
    expect(statusLines(idx, 'B', ['v3']).map((l) => l.tag)).toEqual(['v3']);
    expect(statusLines([...idx, line('v1', 'incomplete', { run_id: 'C', channel: 'stable' })], 'C').map((l) => [l.tag, l.run_id, l.channel])).toEqual([['v1', 'A', 'tag']]);
  });
  test('status --pending posts pending once per started job, ignores unknown jobs, and reads the log once more after the stop file', () => {
    const root = mkdtempSync(join(tmpdir(), 'install-canary-pending-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "$@" >> ' + join(root, 'gh.args') + '\necho "capy-ai[bot]"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nfor r in "$@"; do case $r in refs/tags/v1) echo "' + SHA + '\t$r";; refs/tags/v0) echo "' + 'b'.repeat(40) + '\t$r";; esac; done\n', { mode: 0o755 });
    writeFileSync(join(root, 'plan.json'), JSON.stringify({ jobs: [{ id: 'v1', tag: 'v1', channel: 'tag', args: [] }, { id: 'stable-v0', tag: 'v0', channel: 'stable', args: ['--stable'] }, { id: 'v9', tag: 'v9', channel: 'tag', args: [] }], skipped: [], deferred: [] }));
    writeFileSync(join(root, 'vm.log'), '[vm] building\n[vm] job v1: run-tag.ts\n[vm] job v1: run-tag.ts\n[vm] job stable-v0: run-tag.ts\n[vm] job other: x\n');
    writeFileSync(join(root, 'stop'), '');
    const run = () => spawnSync(process.execPath, [resolve(import.meta.dir, '../scripts/install-canary/canary.ts'), 'status', '--pending', '--plan', join(root, 'plan.json'), '--run-id', RUN, '--watch', join(root, 'vm.log'), '--stop', join(root, 'stop')], { env: { PATH: bin + ':/usr/bin:/bin', HOME: root }, encoding: 'utf8' });
    const r = run();
    expect(r.status).toBe(0);
    expect(readFileSync(join(root, 'gh.args'), 'utf8').trim().split('\n')).toEqual([SHA, 'b'.repeat(40)].map((s, i) => 'api -X POST repos/garrytan/gbrain/statuses/' + s + ' -f state=pending -f context=gbrain/install-canary -f description=' + ['v1', 'v0'][i] + ' run ' + RUN + ': testing --jq .creator.login'));
    writeFileSync(join(root, 'vm.log'), '[vm] job v9: run-tag.ts\n');
    const miss = run();
    expect(miss.status).toBe(7);
    expect(miss.stdout).toContain('CANARY_STATUS: v9 pending not posted: git ls-remote found no commit');
  });
  test('a post that throws or lands under another login counts as failed', () => {
    const p = { sha: SHA, tag: 'v1', state: 'success' as const, description: 'd' };
    expect(sendStatuses([p], () => 'capy-ai[bot]')).toBe(0);
    expect(sendStatuses([p], () => 'someone-else')).toBe(1);
    expect(sendStatuses([p, p], () => { throw new Error('HTTP 403'); })).toBe(2);
  });
  test('canary.ts status posts through gh, and a failed post prints CANARY_STATUS and exits 7', () => {
    const root = mkdtempSync(join(tmpdir(), 'install-canary-status-'));
    const dest = join(root, 'dest');
    mkdirSync(dest);
    writeFileSync(join(dest, 'index.jsonl'), JSON.stringify(line('v0.60.765.0', 'pass', { run_id: RUN, commit: SHA })) + '\n' + JSON.stringify(line('v0.60.750.0', 'skipped', { run_id: RUN })) + '\n');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const run = (gh: string) => {
      writeFileSync(join(bin, 'gh'), gh, { mode: 0o755 });
      return spawnSync(process.execPath, [resolve(import.meta.dir, '../scripts/install-canary/canary.ts'), 'status', '--dest', dest, '--run-id', RUN], { env: { PATH: bin + ':/usr/bin:/bin', HOME: root }, encoding: 'utf8' });
    };
    const ok = run('#!/bin/sh\necho "$@" >> ' + join(root, 'gh.args') + '\necho "capy-ai[bot]"\n');
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('posted as capy-ai[bot]');
    expect(readFileSync(join(root, 'gh.args'), 'utf8').trim()).toBe('api -X POST repos/garrytan/gbrain/statuses/' + SHA + ' -f state=success -f context=gbrain/install-canary -f description=v0.60.765.0 run ' + RUN + ': pass --jq .creator.login');
    const bad = run('#!/bin/sh\necho "HTTP 403: Resource not accessible by integration" >&2\nexit 1\n');
    expect(bad.status).toBe(7);
    expect(bad.stdout).toContain('CANARY_STATUS: v0.60.765.0 success on ' + SHA.slice(0, 12) + ' not posted: HTTP 403');
  }, 30000);
});

describe('shell scripts', () => {
  const ROOT = resolve(import.meta.dir, '..');
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: tmpdir() };
  for (const f of ['scripts/install-canary/run.sh', 'scripts/install-canary/vm.sh']) {
    test(f + ' parses', () => {
      expect(spawnSync('bash', ['-n', join(ROOT, f)], { env }).status).toBe(0);
    });
  }
  test('scripts/install-canary/run.sh refuses an unknown argument before it touches anything', () => {
    const r = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--bogus'], { env, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown argument --bogus');
  });
  test('scripts/install-canary/run.sh requires CANARY_DEFAULT_DEST or --dest before touching anything', () => {
    const r = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh')], { env, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('CANARY_DEFAULT_DEST');
  });
  test('scripts/install-canary/run.sh refuses invalid --wait-sec or --poll-sec before touching anything', () => {
    const dest = mkdtempSync(join(tmpdir(), 'install-canary-badwait-'));
    for (const args of [['--dest', dest, '--wait-sec', '-1'], ['--dest', dest, '--wait-sec', 'abc'], ['--dest', dest, '--poll-sec', '0'], ['--dest', dest, '--wait-sec']]) {
      const r = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), ...args], { env, encoding: 'utf8' });
      expect(r.status).toBe(2);
    }
  });
  test('scripts/install-canary/run.sh posts no commit status when results go to another folder or for a --harness check, and enables status for CANARY_DEFAULT_DEST', () => {
    const dest = mkdtempSync(join(tmpdir(), 'install-canary-nostatus-'));
    const bin = join(dest, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\ncase "$2" in lock|unlock) exit 0 ;; *) exit 5 ;; esac\n', { mode: 0o755 });
    const r = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest], { env: { PATH: bin + ':/usr/bin:/bin', HOME: dest }, encoding: 'utf8' });
    expect(r.stdout).toContain('commit status: none posted (results go to ' + dest);
    const h = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--harness', 'codex'], { env: { PATH: bin + ':/usr/bin:/bin', HOME: dest }, encoding: 'utf8' });
    expect(h.stdout).toContain('commit status: none posted (a --harness check');
    const def = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh')], { env: { PATH: bin + ':/usr/bin:/bin', HOME: dest, CANARY_DEFAULT_DEST: dest + '/' }, encoding: 'utf8' });
    expect(def.status).toBe(5);
    expect(def.stdout).not.toContain('commit status: none posted');
  });
  test('scripts/install-canary/run.sh puts request.args back when it stops before publishing, and leaves a bad one alone', () => {
    for (const body of ['--max 2\n', '--bogus\n']) {
      const dest = mkdtempSync(join(tmpdir(), 'install-canary-req-'));
      const bin = join(dest, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'bun'), '#!/bin/sh\ncase "$2" in lock|unlock) exit 0 ;; *) exit 5 ;; esac\n', { mode: 0o755 });
      writeFileSync(join(dest, 'request.args'), body);
      const r = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest], { env: { PATH: bin + ':/usr/bin:/bin', HOME: dest }, encoding: 'utf8' });
      expect(r.status).toBe(5);
      expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe(body);
    }
  });
  test('scripts/install-canary/run.sh keeps a claimed request ahead of one written during the run, and later lines in order', () => {
    const dest = mkdtempSync(join(tmpdir(), 'install-canary-req-'));
    const bin = join(dest, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\ncase "$2" in\n  lock|unlock) exit 0 ;;\n  select) echo "--tag v0.60.770.0" > "' + join(dest, 'request.args') + '"; exit 5 ;;\n  *) exit 1 ;;\nesac\n', { mode: 0o755 });
    for (const [body, want] of [['--max 2\n--max 3\n', '--max 2\n--max 3\n'], ['--candidate v0.60.769.0', '--candidate v0.60.769.0\n']]) {
      writeFileSync(join(dest, 'request.args'), body);
      const r = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest], { env: { PATH: bin + ':/usr/bin:/bin', HOME: dest }, encoding: 'utf8' });
      expect(r.status).toBe(5);
      expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe(want + '--tag v0.60.770.0\n');
    }
  });
  const waitForStdout = (proc: ReturnType<typeof spawn>, needle: string, timeoutMs = 15000) =>
    new Promise<string>((resolveWait, rejectWait) => {
      let buf = '';
      const timer = setTimeout(() => rejectWait(new Error('timed out waiting for ' + JSON.stringify(needle) + '; got: ' + buf)), timeoutMs);
      const onData = (c: Buffer) => {
        buf += c.toString();
        if (buf.includes(needle)) { clearTimeout(timer); proc.stdout?.off('data', onData); resolveWait(buf); }
      };
      proc.stdout?.on('data', onData);
      proc.once('close', (code) => { clearTimeout(timer); rejectWait(new Error('process exited ' + code + ' before ' + JSON.stringify(needle) + '; got: ' + buf)); });
    });

  test('scripts/install-canary/run.sh does not claim request.args while waiting on a live lock, sees fresh index.jsonl after unlock, and exits 0 with njobs=0 when already tested', async () => {
    const root = mkdtempSync(join(tmpdir(), 'install-canary-wait-run-'));
    const dest = join(root, 'dest');
    const bin = join(root, 'bin');
    mkdirSync(dest);
    mkdirSync(bin);
    const selectLog = join(root, 'select.log');
    writeFileSync(join(bin, 'bun'), [
      '#!/bin/sh',
      'if [ "$2" = "select" ]; then',
      '  out=""; d=""',
      '  args="$*"',
      '  shift 2',
      '  while [ $# -gt 0 ]; do case "$1" in --out) out=$2; shift 2 ;; --dest) d=$2; shift 2 ;; *) shift ;; esac; done',
      '  printf "%s\n" "$args" >> "' + selectLog + '"',
      '  if grep -q "v0.60.846.0" "$d/index.jsonl" 2>/dev/null; then',
      '    printf \'{"jobs":[],"skipped":[],"deferred":[]}\n\' > "$out"',
      '  else',
      '    printf \'{"jobs":[{"id":"v0.60.846.0","tag":"v0.60.846.0","channel":"tag","args":[]}],"skipped":[],"deferred":[]}\n\' > "$out"',
      '  fi',
      '  exit 0',
      'fi',
      'exec "' + process.execPath + '" "$@"',
    ].join('\n') + '\n', { mode: 0o755 });
    expect(takeLock(dest, 'live-holder', 60).ok).toBe(true);
    writeFileSync(join(dest, 'request.args'), '--candidate v0.60.846.0\n--tag v0.60.847.0\n');
    const runEnv = { PATH: bin + ':/usr/bin:/bin', HOME: root };

    const fast = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--no-wait'], { env: runEnv, encoding: 'utf8' });
    expect(fast.status).toBe(4);
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--candidate v0.60.846.0\n--tag v0.60.847.0\n');
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('live-holder');
    const envZero = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest], { env: { ...runEnv, CANARY_LOCK_WAIT_SEC: '0' }, encoding: 'utf8' });
    expect(envZero.status).toBe(4);
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--candidate v0.60.846.0\n--tag v0.60.847.0\n');

    const waiter = spawn('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--wait-sec', '15', '--poll-sec', '0.04'], { env: runEnv });
    let out = '';
    waiter.stdout.on('data', (c) => { out += c.toString(); });
    await waitForStdout(waiter, 'waiting for lock');
    expect(waiter.exitCode).toBeNull();
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--candidate v0.60.846.0\n--tag v0.60.847.0\n');
    expect(readdirSync(dest).filter((f) => f.startsWith('request.args.'))).toEqual([]);
    writeFileSync(join(dest, 'index.jsonl'), JSON.stringify(line('v0.60.846.0', 'pass', { run_id: 'live-holder' })) + '\n');
    expect(dropLock(dest, 'live-holder')).toBe(true);
    const code = await new Promise<number | null>((r) => waiter.once('close', (c) => r(c)));
    expect(code).toBe(0);
    expect(out).toContain('request.args: --candidate v0.60.846.0');
    expect(readFileSync(selectLog, 'utf8')).toContain('--candidate v0.60.846.0');
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--tag v0.60.847.0\n');
    expect(existsSync(join(dest, '.lock'))).toBe(false);
  }, 30000);

  test('scripts/install-canary/run.sh exits promptly on SIGTERM while waiting without touching holder lock or request.args', async () => {
    const root = mkdtempSync(join(tmpdir(), 'install-canary-sig-run-'));
    const dest = join(root, 'dest');
    const bin = join(root, 'bin');
    mkdirSync(dest);
    mkdirSync(bin);
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\nexec "' + process.execPath + '" "$@"\n', { mode: 0o755 });
    const runEnv = { PATH: bin + ':/usr/bin:/bin', HOME: root };
    expect(takeLock(dest, 'holder-2', 60).ok).toBe(true);
    writeFileSync(join(dest, 'request.args'), '--tag v0.60.847.0\n');
    const sigProc = spawn('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--wait-sec', '30', '--poll-sec', '10'], { env: runEnv });
    await waitForStdout(sigProc, 'waiting for lock');
    const tSig = Date.now();
    sigProc.kill('SIGTERM');
    const sigCode = await new Promise<number | null>((r) => sigProc.once('close', (c) => r(c)));
    expect(sigCode).toBe(143);
    // gstack-timing-ok: proves SIGTERM aborts run.sh 30s wait / 10s poll promptly
    expect(Date.now() - tSig).toBeLessThan(8000);
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('holder-2');
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--tag v0.60.847.0\n');
    expect(readdirSync(dest).filter((f) => f.startsWith('request.args.'))).toEqual([]);
    expect(dropLock(dest, 'holder-2')).toBe(true);
  }, 30000);

  test('scripts/install-canary/run.sh handles request.args --dest redirects safely across locked, passing, and failing targets', () => {
    const root = mkdtempSync(join(tmpdir(), 'install-canary-redir-run-'));
    const dest = join(root, 'dest');
    const altDest = join(root, 'alt-dest');
    const bin = join(root, 'bin');
    mkdirSync(dest);
    mkdirSync(altDest);
    mkdirSync(bin);
    const runEnv = { PATH: bin + ':/usr/bin:/bin', HOME: root };
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\nexec "' + process.execPath + '" "$@"\n', { mode: 0o755 });

    // Locked target fails fast (even with --wait-sec 30), requeues, and drops queue lock immediately
    expect(takeLock(altDest, 'alt-holder', 60).ok).toBe(true);
    writeFileSync(join(dest, 'request.args'), '--dest ' + altDest + '\n--tag v0.60.848.0\n');
    const tRedir = Date.now();
    const redir = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--wait-sec', '30', '--poll-sec', '10'], { env: runEnv, encoding: 'utf8' });
    expect(redir.status).toBe(4);
    // gstack-timing-ok: proves redirected --dest lock fails fast instead of waiting 30s
    expect(Date.now() - tRedir).toBeLessThan(8000);
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--dest ' + altDest + '\n--tag v0.60.848.0\n');
    expect(existsSync(join(dest, '.lock'))).toBe(false);
    expect(JSON.parse(readFileSync(join(altDest, '.lock'), 'utf8')).run_id).toBe('alt-holder');

    // Free target keeps queue lock until request.args requeue completes, then drops both locks
    expect(dropLock(altDest, 'alt-holder')).toBe(true);
    writeFileSync(join(altDest, 'index.jsonl'), JSON.stringify(line('v0.60.846.0', 'pass', { run_id: 'prior' })) + '\n');
    const lockStateLog = join(root, 'redirect-locks.log');
    writeFileSync(join(bin, 'bun'), [
      '#!/bin/sh',
      'if [ "$2" = "select" ]; then',
      '  out=""',
      '  shift 2',
      '  while [ $# -gt 0 ]; do case "$1" in --out) out=$2; shift 2 ;; *) shift ;; esac; done',
      '  printf "queue_lock=%s alt_lock=%s\n" "$(test -e "' + join(dest, '.lock') + '" && echo yes || echo no)" "$(test -e "' + join(altDest, '.lock') + '" && echo yes || echo no)" > "' + lockStateLog + '"',
      '  printf \'{"jobs":[],"skipped":[],"deferred":[]}\n\' > "$out"',
      '  exit 0',
      'fi',
      'exec "' + process.execPath + '" "$@"',
    ].join('\n') + '\n', { mode: 0o755 });
    const redirOk = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--no-wait'], { env: runEnv, encoding: 'utf8' });
    expect(redirOk.status).toBe(0);
    expect(readFileSync(lockStateLog, 'utf8').trim()).toBe('queue_lock=yes alt_lock=yes');
    expect(existsSync(join(dest, '.lock'))).toBe(false);
    expect(existsSync(join(altDest, '.lock'))).toBe(false);
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--tag v0.60.848.0\n');

    // Failing redirected select requeues every claimed line under queue lock and drops both locks
    writeFileSync(join(dest, 'request.args'), '--dest ' + altDest + '\n--tag v0.60.849.0\n');
    writeFileSync(join(bin, 'bun'), [
      '#!/bin/sh',
      'if [ "$2" = "select" ]; then exit 5; fi',
      'exec "' + process.execPath + '" "$@"',
    ].join('\n') + '\n', { mode: 0o755 });
    const redirFail = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--no-wait'], { env: runEnv, encoding: 'utf8' });
    expect(redirFail.status).toBe(5);
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--dest ' + altDest + '\n--tag v0.60.849.0\n');
    expect(existsSync(join(dest, '.lock'))).toBe(false);
    expect(existsSync(join(altDest, '.lock'))).toBe(false);
  }, 30000);

  test('scripts/install-canary/run.sh aborts with exit 4, requeues request.args, and skips publish when lock TTL renewal fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'install-canary-renew-run-'));
    const dest = join(root, 'dest');
    const bin = join(root, 'bin');
    mkdirSync(dest);
    mkdirSync(bin);
    const runEnv = { PATH: bin + ':/usr/bin:/bin', HOME: root };
    const publishCalled = join(root, 'publish-called');
    writeFileSync(join(dest, 'request.args'), '--tag v0.60.850.0\n');
    writeFileSync(join(bin, 'bun'), [
      '#!/bin/sh',
      'if [ "$2" = "select" ]; then',
      '  out=""',
      '  shift 2',
      '  while [ $# -gt 0 ]; do case "$1" in --out) out=$2; shift 2 ;; *) shift ;; esac; done',
      '  printf \'{"jobs":[],"skipped":[],"deferred":[]}\n\' > "$out"',
      '  printf \'{"run_id":"other-holder","taken_at":"2026-01-01T00:00:00Z","expires_at":"2099-01-01T00:00:00Z"}\n\' > "' + join(dest, '.lock') + '"',
      '  exit 0',
      'fi',
      'if [ "$2" = "publish" ]; then touch "' + publishCalled + '"; exit 0; fi',
      'exec "' + process.execPath + '" "$@"',
    ].join('\n') + '\n', { mode: 0o755 });
    const renewFail = spawnSync('bash', [join(ROOT, 'scripts/install-canary/run.sh'), '--dest', dest, '--no-wait'], { env: runEnv, encoding: 'utf8' });
    expect(renewFail.status).toBe(4);
    expect(existsSync(publishCalled)).toBe(false);
    expect(readFileSync(join(dest, 'request.args'), 'utf8')).toBe('--tag v0.60.850.0\n');
    expect(JSON.parse(readFileSync(join(dest, '.lock'), 'utf8')).run_id).toBe('other-holder');
  }, 30000);
});

