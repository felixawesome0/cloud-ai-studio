'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { LiveEngines } = require('../src/main/live');

function engines(now) {
  const data = {};
  const settings = { get: (k) => data[k], set: (p) => Object.assign(data, p) };
  const kaggle = { store: { get: () => ({}) }, info: new Map(), setBusy() {}, client: () => ({ status: async () => ({ status: 'running' }) }) };
  const live = new LiveEngines({ kaggle, settings, now: () => now.t, fetchImpl: async () => ({ ok: true }) });
  const stalled = [];
  live.onStalled = async (e) => stalled.push(e.username);
  return { live, stalled, data };
}
const entry = { hf: 'org/M-GGUF', file: 'M.gguf' };

test('watchdog: a starting session with no log progress for 8 minutes is stopped and replaced', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live, stalled } = engines(now);
  const e = { username: 'ada', entry, key: 'k', state: 'starting', startedAt: now.t, pushedAt: now.t, log: '', kstatus: 'running' };
  live.engines.set('ada', e);
  now.t += 5 * 60_000;
  e.progressAt = now.t; // the log moved at minute 5
  now.t += 7 * 60_000;
  await live.watchdog();
  assert.strictEqual(e.state, 'starting', 'progress 7 min ago: still waiting');
  now.t += 2 * 60_000;
  await live.watchdog();
  assert.strictEqual(e.state, 'error');
  assert.match(e.error, /no progress for 8 minutes/);
  assert.deepStrictEqual(stalled, ['ada'], 'another GPU takes over');
});

test('watchdog: a reply with no words for 5 minutes is cut off with a clear message; one that streams is left alone', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live, stalled } = engines(now);
  const e = { username: 'bob', entry, key: 'k', state: 'ready', url: 'https://x', busy: 1, busySince: now.t, ctrls: new Set() };
  const ctrl = new AbortController();
  e.ctrls.add(ctrl);
  live.engines.set('bob', e);
  now.t += 4 * 60_000;
  e.lastTokenAt = now.t; // still streaming
  now.t += 4 * 60_000;
  await live.watchdog();
  assert.strictEqual(e.state, 'ready');
  assert.strictEqual(ctrl.signal.aborted, false);
  now.t += 2 * 60_000; // 6 min without a word
  await live.watchdog();
  assert.strictEqual(ctrl.signal.aborted, true);
  assert.strictEqual(ctrl.stuck, true);
  assert.strictEqual(e.state, 'error');
  assert.deepStrictEqual(stalled, ['bob']);
});

test('keep warm is on by default; idle stop after 30 minutes', () => {
  const { live } = engines({ t: Date.now() });
  assert.deepStrictEqual([live.config.warm, live.config.idleMin], [true, 30]);
  live.setConfig({ warm: false });
  assert.strictEqual(live.config.warm, false);
});

test('watchdog: a session still queued at Kaggle (no GPU handed out yet) is never stopped', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live, stalled } = engines(now);
  const e = { username: 'cy', entry, key: 'k', state: 'starting', startedAt: now.t, pushedAt: now.t, log: '', kstatus: 'queued' };
  live.engines.set('cy', e);
  now.t += 20 * 60_000;
  await live.watchdog();
  assert.strictEqual(e.state, 'starting');
  assert.deepStrictEqual(stalled, []);
});

test('a session the app gave up on but still queued at Kaggle is taken back, not pushed again (even after a restart)', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live, data } = engines(now);
  let kstatus = 'queued';
  let pushes = 0;
  live.kaggle.client = () => ({ status: async () => ({ status: kstatus }), push: async () => { pushes++; } });
  live.kaggle.cacheReady = async () => null;
  live.kaggle.ensureCache = async () => null;
  const e = { username: 'ada', entry, key: 'k1', state: 'starting', startedAt: now.t, pushedAt: now.t, log: '' };
  live.engines.set('ada', e);
  live.fail(e, 'gave up');
  assert.ok(data.liveSaved.ada.gaveUp, 'remembered for a restart');
  const after = new LiveEngines({ kaggle: live.kaggle, settings: live.settings, now: () => now.t, fetchImpl: async () => ({ ok: true }) });
  after.restore();
  now.t += 20 * 60_000;
  const back = await after.start('ada', entry);
  assert.strictEqual(pushes, 0, 'no second Kaggle session');
  assert.strictEqual(back.key, 'k1');
  assert.strictEqual(back.state, 'starting');
  assert.match(back.stage, /Queued at Kaggle/);
  // a stuck one (watchdog) or one Kaggle has finished is started fresh
  after.fail(back, 'x');
  kstatus = 'complete';
  await after.start('ada', entry);
  assert.strictEqual(pushes, 1);
});

test('a session queued at Kaggle is not given up after 25 minutes', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live } = engines(now);
  live.kaggle.client = () => ({ status: async () => ({ status: 'queued' }), liveLog: async () => '' });
  const e = { username: 'ada', entry, key: 'k', state: 'starting', startedAt: now.t, pushedAt: now.t, log: '' };
  live.engines.set('ada', e);
  now.t += 40 * 60_000;
  await live.pollOne(e);
  assert.strictEqual(e.state, 'starting');
  now.t += 60 * 60_000;
  e.statusAt = 0;
  await live.pollOne(e);
  assert.strictEqual(e.state, 'error');
  assert.match(e.error, /no GPU for 90 minutes/);
});

test('Start after End, while the session is still queued, keeps that session (no second Kaggle session)', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live } = engines(now);
  let pushes = 0;
  live.kaggle.client = () => ({ status: async () => ({ status: 'queued' }), push: async () => { pushes++; } });
  const e = { username: 'ada', entry, key: 'k1', state: 'starting', startedAt: now.t, pushedAt: now.t, log: '', kstatus: 'queued' };
  live.engines.set('ada', e);
  await live.stop('ada');
  assert.strictEqual(e.stopWhenReady, true);
  const back = await live.start('ada', entry);
  assert.strictEqual(back, e);
  assert.strictEqual(back.stopWhenReady, false);
  assert.match(back.stage, /Queued at Kaggle/);
  assert.strictEqual(pushes, 0);
});

test('a long wait in Kaggle\'s queue tells the user what to check', async () => {
  const now = { t: Date.parse('2026-12-05T10:00:00Z') };
  const { live } = engines(now);
  live.kaggle.client = () => ({ status: async () => ({ status: 'queued' }), liveLog: async () => '' });
  const e = { username: 'ada', entry, key: 'k', state: 'starting', startedAt: now.t, pushedAt: now.t, log: '' };
  live.engines.set('ada', e);
  now.t += 5 * 60_000;
  await live.pollOne(e);
  assert.match(e.stage, /^Queued at Kaggle: waiting/);
  now.t += 15 * 60_000;
  e.statusAt = 0;
  e.logAt = 0;
  await live.pollOne(e);
  assert.match(e.stage, /for 20 min.*phone-verified/);
});
