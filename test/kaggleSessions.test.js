'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { KaggleClient } = require('../src/main/kaggle');

const NOW = Date.parse('2026-12-06T10:00:00Z');
const iso = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();

test('lists the queued and running sessions of an account (the app’s own and yours), not finished ones', async () => {
  const c = new KaggleClient({ username: 'ada', key: 'x' });
  const status = { 'cc-live-engine': {}, 'my-training': { status: 'RUNNING' }, 'cc-probe-gpu': {}, 'old-notebook': { status: 'COMPLETE' }, 'cc-libs-v1': { status: 'COMPLETE' } };
  const asked = [];
  c.call = async (method, body) => {
    if (method === 'ListKernels') {
      return { kernels: [
        { ref: 'ada/cc-live-engine', title: 'CC Live Engine', lastRunTime: iso(3 * 24 * 60) }, // queued version: old last run, still checked
        { ref: 'ada/my-training', title: 'My training', lastRunTime: iso(30) },
        { ref: 'ada/cc-probe-gpu', title: 'CC Probe GPU', lastRunTime: iso(90) },
        { ref: 'ada/old-notebook', title: 'Old', lastRunTime: iso(60) },
        { ref: 'ada/cc-libs-v1', title: 'CC Libs', lastRunTime: iso(5 * 24 * 60) },
        { ref: 'ada/ancient', title: 'Ancient', lastRunTime: iso(9 * 24 * 60) },
        { ref: 'bob/not-mine', title: 'Other', lastRunTime: iso(1) },
        { ref: null, lastRunTime: '2010-04-01T00:00:00Z' },
      ] };
    }
    asked.push(body.kernelSlug);
    return status[body.kernelSlug] || {};
  };
  const out = await c.activeSessions({ now: NOW });
  assert.deepStrictEqual(out.map((s) => [s.slug, s.status, s.app]), [['my-training', 'running', false], ['cc-probe-gpu', 'queued', true], ['cc-live-engine', 'queued', true]]);
  assert.ok(!asked.includes('ancient') && !asked.includes('not-mine'));
  assert.strictEqual(out[0].url, 'https://www.kaggle.com/code/ada/my-training');
});

test('cancel: done when Kaggle allows it; when it refuses, the notebook page is offered', async () => {
  const c = new KaggleClient({ username: 'ada', key: 'x' });
  c.call = async () => ({});
  assert.deepStrictEqual(await c.cancelSession('cc-live-engine'), { cancelled: true });
  c.call = async () => { throw Object.assign(new Error("Permission 'kernelSessions.cancel' was denied"), { status: 403, kind: 'auth' }); };
  assert.deepStrictEqual(await c.cancelSession('cc-live-engine'), { cancelled: false, denied: true, url: 'https://www.kaggle.com/code/ada/cc-live-engine' });
  c.call = async () => { throw Object.assign(new Error('Could not reach Kaggle'), { status: 0, kind: 'other' }); };
  await assert.rejects(c.cancelSession('x'), /Could not reach/);
});
