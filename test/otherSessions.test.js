'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { KaggleClient } = require('../src/main/kaggle');

test("the app's own CPU cache notebooks are not counted as your other (busy) notebooks", async () => {
  const c = new KaggleClient({ username: 'ada', key: 'x' });
  const now = Date.now();
  const run = new Date(now - 60_000).toISOString();
  c.call = async (method) => {
    if (method === 'ListKernels') return { kernels: ['ada/cc-libs-v1', 'ada/cc-model-abc123', 'ada/colab-connect-runner', 'ada/my-training'].map((ref) => ({ ref, title: ref, lastRunTime: run })) };
    return { status: 'running' };
  };
  const out = await c.otherSessions({ now });
  assert.deepStrictEqual(out.map((s) => s.ref), ['ada/my-training']);
});
