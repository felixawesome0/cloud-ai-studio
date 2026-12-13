// The GPU panel shows an account as full when its 2 Kaggle GPU slots are held by queued/running runs.
const test = require('node:test');
const assert = require('node:assert');
const { gpuSlotsHeld, _setGpSessions } = require('../src/renderer/gpuPanel');

test('counts queued and running runs per account', () => {
  _setGpSessions([
    { username: 'bramjohn', sessions: [{ slug: 'cc-live-engine', status: 'queued' }, { slug: 'x', status: 'running' }] },
    { username: 'someone', sessions: [{ slug: 'cc-libs-v1', status: 'complete' }] },
    { username: 'ada', sessions: [{ slug: 'cc-libs-v1', status: 'queued' }, { slug: 'cc-model-cfc5416c73', status: 'queued' }, { slug: 'cc-live-engine', status: 'queued' }] },
  ]);
  assert.strictEqual(gpuSlotsHeld('bramjohn'), 2);
  assert.strictEqual(gpuSlotsHeld('BramJohn'), 2);
  assert.strictEqual(gpuSlotsHeld('someone'), 0);
  assert.strictEqual(gpuSlotsHeld('nobody'), 0);
  assert.strictEqual(gpuSlotsHeld('ada'), 1, 'download jobs run without a GPU');
});

test('nothing is counted while the list is loading or not read yet', () => {
  _setGpSessions('loading');
  assert.strictEqual(gpuSlotsHeld('bramjohn'), 0);
  _setGpSessions(null);
  assert.strictEqual(gpuSlotsHeld('bramjohn'), 0);
});
