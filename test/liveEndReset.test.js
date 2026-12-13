// End stops a Kaggle GPU reliably (engine shutdown → Kaggle cancel → stop at next sign of life) and checks
// with Kaggle that the session really ended; Reset also clears the engine's errors and marks.
const test = require('node:test');
const assert = require('node:assert');
const { LiveEngines } = require('../src/main/live');

function setup(now, { shutdownOk = true, cancelOk = false } = {}) {
  const data = {};
  const settings = { get: (k) => data[k], set: (p) => Object.assign(data, p) };
  const status = {};
  const cancels = [];
  const shutdowns = [];
  const kaggle = {
    store: { get: () => ({}) },
    info: new Map(),
    setBusy() {},
    cacheReady: async () => null,
    ensureCache: async () => null,
    client: () => ({
      status: async (slug) => ({ status: status[slug] || 'running' }),
      liveLog: async () => '',
      push: async () => {},
      cancelSession: async (slug) => {
        cancels.push(slug);
        return { cancelled: cancelOk };
      },
    }),
  };
  const fetchImpl = async (url) => {
    if (/\/shutdown$/.test(url)) {
      shutdowns.push(url);
      return { ok: shutdownOk };
    }
    return { ok: true, json: async () => ({ ready: true }) };
  };
  const live = new LiveEngines({ kaggle, settings, now: () => now.t, fetchImpl });
  return { live, status, cancels, shutdowns, data };
}
const entry = { hf: 'org/M-GGUF', file: 'M.gguf' };
const T0 = Date.parse('2026-12-06T10:00:00Z');
async function readyEngine(live) {
  const e = await live.start('ada', entry);
  Object.assign(e, { state: 'ready', url: 'https://x.trycloudflare.com' });
  return e;
}

test('End on a running GPU shuts it down, then confirms with Kaggle that the session ended', async () => {
  const now = { t: T0 };
  const { live, status, shutdowns } = setup(now);
  const e = await readyEngine(live);
  const r = await live.stop('ada');
  assert.deepStrictEqual([r.ended, r.how], [true, 'shutdown']);
  assert.strictEqual(e.state, 'stopped');
  assert.strictEqual(shutdowns.length, 1);
  assert.ok(e.orphans.some((o) => o.slug === 'cc-live-engine' && o.confirm), 'keeps checking with Kaggle');
  now.t += 61_000;
  status['cc-live-engine'] = 'complete';
  await live.endOrphans();
  assert.strictEqual(e.orphans.length, 0);
  assert.match(e.stage, /released/);
});

test('End when the GPU does not answer asks Kaggle to cancel the session', async () => {
  const now = { t: T0 };
  const { live, cancels } = setup(now, { shutdownOk: false, cancelOk: true });
  const e = await readyEngine(live);
  const r = await live.stop('ada');
  assert.deepStrictEqual([r.ended, r.how], [true, 'cancel']);
  assert.deepStrictEqual(cancels, ['cc-live-engine']);
  assert.strictEqual(e.state, 'stopped');
});

test('End when neither works: stopped at its next sign of life, and remembered across a restart', async () => {
  const now = { t: T0 };
  const { live, data } = setup(now, { shutdownOk: false, cancelOk: false });
  const e = await readyEngine(live);
  const r = await live.stop('ada');
  assert.strictEqual(r.pending, true);
  assert.strictEqual(r.queued, false, 'it was running, not queued');
  assert.strictEqual(e.stopWhenReady, true);
  assert.ok(data.liveSaved.ada && data.liveSaved.ada.stopping, 'saved as stopping');
});

test('Reset ends the GPU and clears errors, given-up and P100 marks', async () => {
  const now = { t: T0 };
  const { live } = setup(now, { shutdownOk: false, cancelOk: true });
  const e = await readyEngine(live);
  Object.assign(e, { failedAt: now.t, stalled: true, p100Tried: true });
  const r = await live.reset('ada');
  assert.strictEqual(r.ended, true);
  const left = live.engines.get('ada');
  assert.ok(!left || (!left.failedAt && !left.stalled && !left.p100Tried));
  // nothing running: reset still clears
  const r2 = await live.reset('ada');
  assert.strictEqual(r2.already, true);
  assert.ok(!live.engines.get('ada'));
});
