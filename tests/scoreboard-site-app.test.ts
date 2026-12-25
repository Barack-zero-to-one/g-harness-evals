// Tests for the browser script of the static site (scripts/scoreboard/site-app.ts, shipped as docs/site/app.js), run
// against a small stand-in for the page.
//
// Value: protects=a reader's choice made while data.json is still loading (a Compare link, the test selector, the
// 95% range box, an opened report list) is what the page shows once the data arrives, a sort column the next test
// lacks falls back to cost with the cheapest first, and a failed data load says so in the comparison and in the
// report list; fails_when=the load handler overwrites the chosen test, drops the requested row, ignores the ticked
// box, leaves an open report list empty, keeps a descending direction on the cost fallback, or fails silently;
// why_new=review of the redesigned page found each of these in a real browser; seam=APP_JS evaluated with stand-in
// window, document and fetch objects on the data buildSiteData returns; no_claim=layout, focus order, or anything a
// real browser draws.
import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { buildSiteData } from '../scripts/scoreboard/build-site.ts';
import { APP_JS } from '../scripts/scoreboard/site-app.ts';

const data = buildSiteData(resolve(import.meta.dir, '..'));

type Listener = (ev: unknown) => void;

class FakeEl {
  id = '';
  value = '';
  innerHTML = '';
  textContent = '';
  hidden = false;
  open = false;
  checked = false;
  clientWidth = 760;
  clientHeight = 440;
  offsetWidth = 120;
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  kids: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  listeners: Record<string, Listener[]> = {};
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  get firstChild(): FakeEl | null { return this.kids[0] ?? null; }
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); }
  getAttribute(k: string): string | null { return k in this.attrs ? this.attrs[k]! : null; }
  appendChild(c: FakeEl) { c.parentNode = this; this.kids.push(c); return c; }
  insertBefore(c: FakeEl) { c.parentNode = this; this.kids.unshift(c); return c; }
  removeChild(c: FakeEl) { this.kids = this.kids.filter((k) => k !== c); return c; }
  addEventListener(type: string, fn: Listener) { (this.listeners[type] ??= []).push(fn); }
  fire(type: string, ev: unknown = {}) { for (const fn of this.listeners[type] ?? []) fn(ev); }
  querySelectorAll(): FakeEl[] { return []; }
  querySelector(): FakeEl | null { return null; }
  contains() { return false; }
  closest() { return null; }
  scrolled = 0;
  focus() {}
  scrollIntoView() { this.scrolled++; }
  getBBox() { return { x: 0, y: 0, width: this.textContent.length * 6, height: 12 }; }
}

function page(opts?: { hash?: string }) {
  const els = new Map<string, FakeEl>();
  const el = (id: string): FakeEl => {
    if (!els.has(id)) { const e = new FakeEl(); e.id = id; e.parentNode = new FakeEl(); els.set(id, e); }
    return els.get(id)!;
  };
  const doc = new FakeEl();
  const win = new FakeEl();
  const location = { hash: opts?.hash ?? '' };
  const replaced: string[] = [];
  const history = { replaceState(_s: unknown, _t: string, url: string) { replaced.push(url); location.hash = url; } };
  const document = Object.assign(doc, {
    getElementById: el,
    documentElement: new FakeEl(),
    body: new FakeEl(),
    activeElement: null,
    createElement: () => new FakeEl(),
    createElementNS: () => new FakeEl(),
  });
  const window = Object.assign(win, { matchMedia: () => ({ matches: true }), console: {}, location, history });
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>((r) => { release = r; });
  const fetch = () => gate.then((ok) => ({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(structuredClone(data)) }));
  const first = data.decisions[0]!.benchmark_id;
  el('bench-select').value = first;
  el('report-outcome').value = 'all';
  new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'setTimeout', 'clearTimeout', 'console', APP_JS)(
    window, document, {}, { getItem: () => null, setItem() {} }, fetch, () => 0, () => {}, { error() {} },
  );
  const settle = async (ok = true) => { release(ok); for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
  const jump = (bench: string, row: string | null) => {
    const a = new FakeEl();
    a.attrs['data-jump'] = bench;
    if (row) a.attrs['data-row'] = row;
    document.fire('click', { target: { closest: (sel: string) => (sel === '[data-jump]' ? a : null) } });
  };
  const setHash = (h: string) => { location.hash = h; window.fire('hashchange'); };
  return { el, settle, jump, setHash, location, replaced, first };
}

const costs = (html: string): number[] => [...html.matchAll(/<td class="num"[^>]*data-label="Cost[^"]*"[^>]*>\s*(?:<[^>]+>)*\$([\d.]+)/g)].map((m) => Number(m[1]));
const selectedRow = (html: string): string | null => /<tr data-id="([^"]+)"[^>]*class="is-selected"/.exec(html)?.[1] ?? null;

describe('site browser script', () => {
  test('with nothing chosen, the first pick and its test open', async () => {
    const p = page();
    await p.settle();
    expect(p.el('bench-select').value).toBe(p.first);
    expect(selectedRow(p.el('rows-body').innerHTML)).toBe(data.decisions[0]!.row_id);
  });

  test('a Compare link clicked before the data arrives opens its test and row afterwards', async () => {
    const d = data.decisions.find((x) => x.benchmark_id !== data.decisions[0]!.benchmark_id)!;
    const p = page();
    p.jump(d.benchmark_id, d.row_id);
    await p.settle();
    expect(p.el('bench-select').value).toBe(d.benchmark_id);
    expect(selectedRow(p.el('rows-body').innerHTML)).toBe(d.row_id);
    expect(p.el('bench-summary').innerHTML).toContain(data.benchmarks.find((b) => b.id === d.benchmark_id)!.plain.question.replace(/&/g, '&amp;').replace(/"/g, '&quot;'));
  });

  test('a test chosen and a 95% range box ticked before the data arrives are both kept', async () => {
    const other = data.benchmarks.find((b) => b.id !== data.decisions[0]!.benchmark_id)!;
    const plain = page();
    await plain.settle();
    const p = page();
    p.el('bench-select').value = other.id;
    p.el('toggle-ci').checked = true;
    await p.settle();
    expect(p.el('bench-select').value).toBe(other.id);
    const ranges = (pg: ReturnType<typeof page>) => { pg.el('bench-select').fire('change', { target: { value: other.id } }); return pg.el('chart').kids.flatMap((g) => [g, ...g.kids]).filter((k) => /ci/.test(k.attrs['class'] ?? '')).length; };
    expect(ranges(p)).toBeGreaterThan(ranges(plain));
  });

  test('a sort column the next test lacks falls back to cost, cheapest first', async () => {
    const withReturn = data.benchmarks.find((b) => b.rows.some((r) => r.secondary_metric))!;
    const without = data.benchmarks.find((b) => !b.rows.some((r) => r.secondary_metric) && b.rows.filter((r) => typeof r.usd_per_solved === 'number').length > 3)!;
    const p = page();
    await p.settle();
    p.el('bench-select').fire('change', { target: { value: withReturn.id } });
    p.el('sort-select').fire('change', { target: { value: 'secondary' } });
    p.el('bench-select').fire('change', { target: { value: without.id } });
    const shown = costs(p.el('rows-body').innerHTML);
    expect(shown.length).toBeGreaterThan(3);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
    expect(p.el('sort-select').value).toBe('cost');
    expect(p.el('sort-select').innerHTML).toContain(', lowest first');
  });

  test('a report list opened before the data arrives fills in afterwards and links reports.json also follow-ups', async () => {
    const p = page();
    p.el('reports').open = true;
    await p.settle();
    expect(p.el('report-count').textContent).toBe(`${data.studies.length} of ${data.studies.length} reports`);
    expect(p.el('report-list').innerHTML).toContain('report-item');
    expect(p.el('report-list').innerHTML).toContain('docs/benchmarks/2026-11-01-installer-cc-codex/report-acl.md');
    expect(p.el('report-list').innerHTML).toContain('Follow-up: report-acl');
    expect(p.el('report-list').innerHTML).toContain('docs/benchmarks/2026-11-01-tool-discipline-start/report-hermes-r2.md');
    expect(p.el('report-list').innerHTML).toContain('Follow-up: report-hermes-r2');

    // Searching by follow-up filename matches its parent study row
    p.el('report-search').value = 'report-acl';
    p.el('report-search').fire('input');
    expect(p.el('report-count').textContent).toBe(`1 of ${data.studies.length} reports`);
    expect(p.el('report-list').innerHTML).toContain('2026-11-01-installer-cc-codex/report-acl.md');
  });

  test('a failed data load says so in the comparison and in the report list', async () => {
    const p = page();
    await p.settle(false);
    expect(p.el('bench-summary').innerHTML).toContain('Could not load the data file');
    expect(p.el('report-list').innerHTML).toContain('Could not load the data file');
    expect(p.el('model-control').style.display).toBe('none');
  });

  test('opening a #compare=<suiteId> deep link selects that test and row and scrolls compare into view', async () => {
    const p1 = page({ hash: '#compare=gemini-neon-scoreboard-2026-12' });
    await p1.settle();
    expect(p1.el('bench-select').value).toBe('gemini-neon-scoreboard-2026-12');
    expect(selectedRow(p1.el('rows-body').innerHTML)).toBe('neon-pi');
    expect(p1.el('compare').scrolled).toBeGreaterThan(0);

    const p2 = page({ hash: '#compare=gemini-neon-scoreboard-2026-12&row=neon-openclaw' });
    await p2.settle();
    expect(p2.el('bench-select').value).toBe('gemini-neon-scoreboard-2026-12');
    expect(selectedRow(p2.el('rows-body').innerHTML)).toBe('neon-openclaw');
    expect(p2.el('detail').innerHTML).toContain('7 of 104 tries hit the spending cap');

    p2.setHash('#compare=context-folding-2026-12&row=oc-sol-api-64k');
    expect(p2.el('bench-select').value).toBe('context-folding-2026-12');
    expect(selectedRow(p2.el('rows-body').innerHTML)).toBe('oc-sol-api-64k');
    expect(p2.el('detail').innerHTML).toContain('45.7%');
    expect(p2.el('detail').innerHTML).toContain('69 of 151 tries; paired per-task mean 46.1% vs 38.2%');
    expect(p2.el('table-note').textContent).toContain('pooled pass rate');
    expect(p2.el('chart-caption').textContent).toContain('pooled pass rate');

    p2.setHash('#compare=return-to-project-2026-12&row=cc-opus-gbrain');
    expect(p2.el('bench-select').value).toBe('return-to-project-2026-12');
    expect(selectedRow(p2.el('rows-body').innerHTML)).toBe('cc-opus-gbrain');
    expect(p2.el('table-note').textContent).toContain('Full-pass rate is pooled across scored tries; return score and paired verdicts use per-task means.');
    expect(p2.el('chart-caption').textContent).toContain('Points plot pooled full-pass rate');
    expect(p2.el('detail').innerHTML).toContain('per-task mean');

    // Changing the Test dropdown before data.json resolves beats an initial #compare= hash and syncs the URL hash
    const pre = page({ hash: '#compare=gemini-neon-scoreboard-2026-12&row=neon-openclaw' });
    pre.el('bench-select').value = 'return-to-project-2026-12';
    pre.el('bench-select').fire('change', { target: { value: 'return-to-project-2026-12' } });
    await pre.settle();
    expect(pre.el('bench-select').value).toBe('return-to-project-2026-12');
    expect(pre.location.hash).toStartWith('#compare=return-to-project-2026-12&row=');

    // Selecting a new test after load updates the URL hash so a reload restores the current view
    pre.el('bench-select').fire('change', { target: { value: 'context-folding-2026-12' } });
    expect(pre.location.hash).toStartWith('#compare=context-folding-2026-12&row=');
    const reloaded = page({ hash: pre.location.hash });
    await reloaded.settle();
    expect(reloaded.el('bench-select').value).toBe('context-folding-2026-12');

    // Narrowing #model-filter syncs the replacement row into the URL hash so reload restores the displayed setup
    const mf = page({ hash: '#compare=frontier-shootout-2026-11-tb&row=sol-pi' });
    await mf.settle();
    expect(selectedRow(mf.el('rows-body').innerHTML)).toBe('sol-pi');
    const opusModel = data.benchmarks.find((b) => b.id === 'frontier-shootout-2026-11-tb')!.rows.find((r) => r.id === 'opus-pi')!.model;
    mf.el('model-filter').fire('change', { target: { value: opusModel } });
    const nextRow = selectedRow(mf.el('rows-body').innerHTML)!;
    expect(nextRow).not.toBe('sol-pi');
    expect(mf.location.hash).toBe(`#compare=frontier-shootout-2026-11-tb&row=${encodeURIComponent(nextRow)}`);
    const mfReload = page({ hash: mf.location.hash });
    await mfReload.settle();
    expect(selectedRow(mfReload.el('rows-body').innerHTML)).toBe(nextRow);

    // Following a [data-jump] link does not call replaceState (so the browser's anchor navigation preserves Back history)
    const nav = page();
    await nav.settle();
    nav.replaced.length = 0;
    nav.jump('gemini-neon-scoreboard-2026-12', 'neon-openclaw');
    expect(nav.el('bench-select').value).toBe('gemini-neon-scoreboard-2026-12');
    expect(selectedRow(nav.el('rows-body').innerHTML)).toBe('neon-openclaw');
    expect(nav.replaced).toEqual([]);

    const bad = page({ hash: '#compare=does-not-exist' });
    await bad.settle();
    expect(bad.el('bench-select').value).toBe(bad.first);
  });

  test('cost badges use Lowest cost per solve rather than Rank 1 tags', async () => {
    const p = page({ hash: '#compare=gemini-neon-scoreboard-2026-12&row=neon-pi' });
    await p.settle();
    expect(p.el('detail').innerHTML).toContain('Lowest cost per solve');
    expect(p.el('detail').innerHTML).not.toMatch(/Rank 1/i);
    expect(p.el('rows-body').innerHTML).not.toMatch(/Rank 1/i);

    p.setHash('#compare=frontier-harness-2026-11&row=opus-cc');
    expect(p.el('detail').innerHTML).toContain('Lowest cost per solve');
    expect(p.el('detail').innerHTML).not.toContain('Lowest cost per solve (shared)');
    expect(p.el('detail').innerHTML).not.toMatch(/Rank 1/i);

    p.setHash('#compare=frontier-shootout-2026-11-tb&row=opus-claude-code');
    expect(p.el('detail').innerHTML).toContain('Lowest cost per solve (shared)');
    expect(p.el('detail').innerHTML).not.toMatch(/Rank 1/i);
  });

  test('the simulated week plots cost per try, and the memory guide shows only on memory tests', async () => {
    const app = page({ hash: '#compare=always-on-week-2026-11' });
    await app.settle();
    const week = data.benchmarks.find((b) => b.id === 'always-on-week-2026-11')!;
    expect(selectedRow(app.el('rows-body').innerHTML)).toBe('cc-opus-gbrain-week');
    expect(costs(app.el('rows-body').innerHTML)).toEqual(week.rows.map((r) => Number(r.usd_per_trial.toFixed(2))).sort((a, b) => a - b));
    expect(app.el('rows-body').innerHTML).toContain('27.5% (11 of 40)');
    expect(app.el('rows-head').innerHTML).not.toContain('Return score');
    expect(app.el('bench-summary').innerHTML).toContain('<strong>Limit:</strong>');
    expect(app.el('memory-guide').hidden).toBe(false);
    app.setHash('#compare=return-to-project-2026-12&row=codex-sol-gbrain');
    expect(app.el('memory-guide').hidden).toBe(false);
    expect(app.el('detail').innerHTML).toContain('gbrain only imported the earlier chats');
    app.setHash('#compare=context-folding-2026-12');
    expect(app.el('memory-guide').hidden).toBe(true);
  });
});
