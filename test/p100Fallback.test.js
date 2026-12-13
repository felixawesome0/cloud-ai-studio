'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { LiveEngines, P100 } = require('../src/main/live');

function setup(now, { full = false } = {}) {
  const data = {};
  const settings = { get: (k) => data[k], set: (p) => Object.assign(data, p) };
  const pushes = [];
  const status = {};
  const logs = {};
  const shutdowns = [];
  const kaggle = {
    store: { get: () => ({}) },
    info: new Map(),
    setBusy() {},
    cacheReady: async () => null,
    ensureCache: async () => null,
    client: () => ({
      status: async (slug) => ({ status: status[slug] || 'queued' }),
      liveLog: async (slug) => logs[slug] || '',
      push: async (o) => {
        if (full) throw new Error('Kaggle refused the job: Maximum batch GPU session count of 2 reached.');
        pushes.push(o);
      },
    }),
  };
  const fetchImpl = async (url) => {
    if (/\/shutdown$/.test(url)) shutdowns.push(url);
    return { ok: true, json: async () => ({ ready: true }) };
  };
  const live = new LiveEngines({ kaggle, settings, now: () => now.t, fetchImpl });
  return { live, pushes, status, logs, shutdowns, data };
}
const entry = { hf: 'org/M-GGUF', file: 'M.gguf' };
const T0 = Date.parse('2026-12-06T10:00:00Z');

test('a T4 session queued for 5 minutes moves to a P100; the T4 one is ended when it comes up', async () => {
  const now = { t: T0 };
  const { live, pushes, status, logs, shutdowns } = setup(now);
  const e = await live.start('ada', entry);
  assert.strictEqual(pushes[0].machineShape, 'NvidiaTeslaT4');
  e.kstatus = 'queued';
  now.t += 4 * 60_000;
  await live.fallback();
  assert.strictEqual(pushes.length, 1, 'not yet');
  now.t += 2 * 60_000;
  await live.fallback();
  assert.strictEqual(pushes.length, 2);
  assert.deepStrictEqual([pushes[1].machineShape, pushes[1].slug], [P100.machine, P100.slug]);
  assert.strictEqual(e.machine, P100.machine);
  assert.strictEqual(live.list()[0].gpu, 'Tesla P100');
  assert.deepStrictEqual(e.orphans.map((o) => o.slug), ['cc-live-engine']);
  // the P100 session is followed from now on (its own notebook)
  status[P100.slug] = 'running';
  logs[P100.slug] = '@@LIVE@@{"url":"https://p100.trycloudflare.com"}\n';
  e.statusAt = 0;
  e.logAt = 0;
  now.t += 60_000;
  await live.pollOne(e);
  assert.strictEqual(e.state, 'ready');
  assert.strictEqual(e.url, 'https://p100.trycloudflare.com');
  // later the old T4 session starts: it is shut down with the shared key
  status['cc-live-engine'] = 'running';
  logs['cc-live-engine'] = '@@LIVE@@{"url":"https://t4.trycloudflare.com"}\n';
  now.t += 2 * 60_000;
  await live.endOrphans();
  assert.deepStrictEqual(shutdowns, ['https://t4.trycloudflare.com/shutdown']);
  assert.deepStrictEqual(e.orphans, []);
});

test('no P100 fallback when it is switched off, when the T4 session already runs, or when no session is free', async () => {
  const now = { t: T0 };
  const a = setup(now);
  a.live.setConfig({ p100: false });
  const e = await a.live.start('ada', entry);
  e.kstatus = 'queued';
  now.t += 10 * 60_000;
  await a.live.fallback();
  assert.strictEqual(a.pushes.length, 1);

  const b = setup(now);
  const e2 = await b.live.start('bob', entry);
  e2.kstatus = 'running';
  e2.runningAt = now.t;
  now.t += 10 * 60_000;
  await b.live.fallback();
  assert.strictEqual(b.pushes.length, 1);

  const c = setup({ t: T0 });
  const e3 = { username: 'cy', entry, key: 'k', state: 'starting', startedAt: T0, pushedAt: T0, kstatus: 'queued', log: '' };
  c.live.engines.set('cy', e3);
  c.live.now = () => T0 + 10 * 60_000;
  c.live.kaggle.client = () => ({ status: async () => ({ status: 'queued' }), push: async () => { throw new Error('Kaggle refused the job: Maximum batch GPU session count of 2 reached.'); } });
  c.live.onSessionsFull = async () => false;
  await c.live.fallback();
  assert.strictEqual(e3.state, 'starting', 'keeps waiting for the T4 session');
  assert.strictEqual(e3.machine, null);
  assert.strictEqual(e3.kstatus, 'queued');
  assert.ok(!e3.orphans || !e3.orphans.length);
});
