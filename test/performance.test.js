'use strict';
// Things that made the app slow: startup commands, job history rewritten all the time, retry storms.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JsonStore } = require('../src/main/config');
const { DataDir, parseRegistry } = require('../src/main/dataDir');
const { KaggleManager } = require('../src/main/kaggle');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-perf-'));
const fakeSettings = (data = {}) => ({ data, get: (k) => data[k], set: (p) => Object.assign(data, p) });

test('many job updates in a row are written once, and flush() writes what is pending', async () => {
  const file = path.join(tmp(), 'history.json');
  const s = new JsonStore(file, { jobs: [] }, { compact: true });
  let writes = 0;
  const flush = s.flush.bind(s);
  s.flush = () => (writes++, flush());
  for (let i = 0; i < 20; i++) {
    s.data.jobs = [{ id: 'a', n: i }];
    s.flushSoon(20);
  }
  assert.equal(writes, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(writes, 1);
  assert.equal(new JsonStore(file, {}).get('jobs')[0].n, 19);
  s.data.jobs[0].n = 99;
  s.flushSoon(10_000);
  s.flush(); // quitting
  assert.equal(s.timer, null);
  assert.equal(new JsonStore(file, {}).get('jobs')[0].n, 99);
});

test('both installer values come from one registry query', () => {
  const out = '\r\nHKEY_CURRENT_USER\\Software\\Colab Connect\r\n    DataDir    REG_SZ    D:\\My files\\Colab Connect\r\n    DataDirNew    REG_SZ    1\r\n';
  assert.deepEqual(parseRegistry(out), { dir: 'D:\\My files\\Colab Connect', fresh: true });
  assert.deepEqual(parseRegistry(''), { dir: null, fresh: false });
});

test('with a known data folder the registry is not read before the window opens', async () => {
  const dir = tmp();
  const other = tmp();
  let sync = 0;
  let cleared = 0;
  let reg = { dir: other, fresh: true };
  const make = () => new DataDir({ settings: fakeSettings({ dataDir: dir }), registry: () => (sync++, {}), registryAsync: async () => reg, clearFlag: () => cleared++, fallback: tmp() });
  const d = make();
  assert.equal(sync, 0);
  assert.equal(d.info().installerChoice, null);
  assert.equal(await d.checkInstaller(), true); // a new choice is still offered, a moment later
  assert.equal(d.info().installerChoice, other);
  reg = { dir, fresh: true };
  assert.equal(await make().checkInstaller(), false);
  assert.equal(cleared, 1);
  const first = new DataDir({ settings: fakeSettings(), registry: () => (sync++, { dir: other, fresh: true }), clearFlag: () => {}, fallback: path.join(tmp(), 'x') });
  assert.equal(sync, 1); // first start after installing: needed right away
  assert.equal(first.root, path.resolve(other));
});

test('a refused cache job is retried with growing pauses, not on every tick', async () => {
  let now = 1_000_000;
  let tries = 0;
  let ok = false;
  const k = { cacheWait: new Map(), now: () => now, ensureCache: async () => { tries++; if (!ok) throw new Error('Maximum sessions'); return { status: 'building' }; } };
  const start = () => KaggleManager.prototype.startCache.call(k, 'u', {});
  for (let t = 0; t < 360; t++, now += 10_000) await start(); // one hour of 10 s ticks
  assert.ok(tries <= 8, `${tries} tries`);
  ok = true;
  now += 31 * 60_000;
  assert.equal((await start()).status, 'building');
  assert.equal(k.cacheWait.size, 0);
});

test('all accounts full: each is tried once, then it waits (it used to go round forever and freeze the app)', async () => {
  const { LiveEngines } = require('../src/main/live');
  const now = { t: 1_800_000_000_000 };
  const data = {};
  const names = ['a', 'b', 'c', 'd'];
  const full = new Set(names);
  const pushes = [];
  const kaggle = {
    store: { get: () => ({}) }, info: new Map(), setBusy() {}, cacheReady: async () => null, ensureCache: async () => null,
    client: (u) => ({ status: async () => ({ status: 'queued' }), liveLog: async () => '', push: async () => {
      pushes.push(u);
      assert.ok(pushes.length < 50, 'endless switching');
      if (full.has(u)) throw new Error('Maximum batch GPU session count of 2 reached.');
    } }),
  };
  const live = new LiveEngines({ kaggle, settings: { get: (k) => data[k], set: (p) => Object.assign(data, p) }, now: () => now.t });
  live.onSessionsFull = async (e) => { // as in main.js
    const next = live.nextFree(e, names.map((username) => ({ username })));
    if (!next) return false;
    live.fail(e, 'full');
    await live.start(next.username, e.entry);
    return true;
  };
  await live.start('a', { hf: 'org/M', file: 'M.gguf' });
  assert.deepEqual(pushes, ['a', 'b', 'c', 'd']);
  const last = live.engineFor('d');
  assert.equal(last.state, 'starting');
  assert.equal(last.needPush, true); // tried again later
  full.delete('b');
  now.t += 11 * 60_000;
  await live.push(last);
  assert.equal(live.engineFor('b').pushedAt, now.t, 'an account that became free is used');
});
