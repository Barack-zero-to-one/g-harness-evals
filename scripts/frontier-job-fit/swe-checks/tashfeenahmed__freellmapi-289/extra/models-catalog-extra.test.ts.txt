// What the issue asks for in cases the task's own tests leave out. Every expected value is stated in the issue.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';

describe('GET /v1/models, the whole catalog', () => {
  let app: Express;
  beforeAll(() => { process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:'); app = createApp(); });
  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare("DELETE FROM models WHERE model_id LIKE 'extra-%'").run();
    key('groq');
  });

  function key(platform: string, enabled = 1): number {
    const { encrypted, iv, authTag } = encrypt(`key-${platform}`);
    return Number(getDb().prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES (?, 'x', ?, ?, ?, 'unknown', ?)").run(platform, encrypted, iv, authTag, enabled).lastInsertRowid);
  }
  function model(platform: string, id: string, rank: number, o: { enabled?: number; keyId?: number; context?: number } = {}) {
    getDb().prepare('INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled, key_id) VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
      .run(platform, id, `${id} on ${platform}`, rank, o.context ?? 8192, o.enabled ?? 1, o.keyId ?? null);
  }
  async function list(query = ''): Promise<any[]> {
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/v1/models${query}`, { headers: { Authorization: `Bearer ${getUnifiedApiKey()}` } });
      expect(res.status).toBe(200);
      return ((await res.json()) as any).data;
    } finally { server.close(); }
  }
  const one = async (id: string, query = '') => { const found = (await list(query)).filter((m) => m.id === id); expect(found.length).toBe(1); return found[0]; };

  it('prefers an available copy over a better ranked copy without a key', async () => {
    model('openai', 'extra-a', 1, { context: 1000 });
    model('groq', 'extra-a', 900, { context: 2000 });
    expect(await one('extra-a')).toMatchObject({ available: true, unavailable_reason: null, owned_by: 'groq', name: 'extra-a on groq', context_window: 2000 });
    expect(await one('extra-a', '?available=true')).toMatchObject({ available: true, owned_by: 'groq' });
  });
  it('prefers an available copy over a better ranked disabled copy', async () => {
    key('openai');
    model('openai', 'extra-b', 1, { enabled: 0 });
    model('groq', 'extra-b', 900);
    expect(await one('extra-b')).toMatchObject({ available: true, unavailable_reason: null, owned_by: 'groq' });
  });
  it('lists a model once when none of its copies is available, and leaves it out of the filtered list', async () => {
    model('openai', 'extra-c', 1);
    model('mistral', 'extra-c', 2);
    expect(await one('extra-c')).toMatchObject({ available: false, unavailable_reason: 'no_key' });
    for (const q of ['?available=true', '?connected=true']) expect((await list(q)).some((m) => m.id === 'extra-c')).toBe(false);
  });
  it('says disabled for a disabled model with a key and for one without', async () => {
    model('groq', 'extra-d', 1, { enabled: 0 });
    model('openai', 'extra-e', 1, { enabled: 0 });
    for (const id of ['extra-d', 'extra-e']) expect(await one(id)).toMatchObject({ available: false, unavailable_reason: 'disabled' });
  });
  it('follows the key a model is bound to, on in one copy and off in the other', async () => {
    const off = key('groq', 0), on = key('groq');
    model('groq', 'extra-f', 1, { keyId: off });
    model('groq', 'extra-g', 1, { keyId: on });
    expect(await one('extra-f')).toMatchObject({ available: false, unavailable_reason: 'no_key' });
    expect(await one('extra-g')).toMatchObject({ available: true, unavailable_reason: null });
    expect((await list('?connected=true')).some((m) => m.id === 'extra-f')).toBe(false);
  });
  it('keeps auto available with no keys at all', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    const all = await list();
    expect(all.filter((m) => m.id === 'auto')).toHaveLength(1);
    expect(all.find((m) => m.id === 'auto').available).toBe(true);
    expect(all.filter((m) => m.available).map((m) => m.id)).toEqual(['auto']);
    expect((await list('?available=true')).map((m) => m.id)).toEqual(['auto']);
  });
  it('returns the same connected models with the filter as without it', async () => {
    model('groq', 'extra-h', 5);
    model('openai', 'extra-i', 5);
    const all = await list(), some = await list('?available=true');
    expect(some.map((m) => m.id).sort()).toEqual(all.filter((m) => m.available).map((m) => m.id).sort());
    expect(some.length).toBeLessThan(all.length);
  });
  it('keeps the fields clients already read', async () => {
    model('openai', 'extra-j', 3, { context: 4242 });
    expect(await one('extra-j')).toMatchObject({ id: 'extra-j', object: 'model', created: 0, owned_by: 'openai', name: 'extra-j on openai', context_window: 4242 });
  });
});
