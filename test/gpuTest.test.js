// Setup wizard GPU test: a tiny Kaggle job shows whether Kaggle really hands out a GPU right now.
const test = require('node:test');
const assert = require('node:assert');
const { kaggleTest, colabTest, TEST_SLUG } = require('../src/main/gpuTest');

// fake Kaggle client: `statuses` are returned one per status() call (the first call is the check before pushing)
function fake({ statuses = [], pushError = null, cancel = false } = {}) {
  const calls = { push: 0, cancel: 0 };
  let i = 0;
  return {
    calls,
    async status(slug) {
      assert.strictEqual(slug, TEST_SLUG);
      const s = statuses[Math.min(i++, statuses.length - 1)];
      if (s === 404) throw new Error('not found');
      return { status: s, failureMessage: null };
    },
    async push(o) {
      calls.push++;
      assert.strictEqual(o.slug, TEST_SLUG);
      assert.ok(o.timeoutSec <= 300);
      if (pushError) throw new Error(pushError);
      return {};
    },
    async cancelSession() {
      calls.cancel++;
      return { cancelled: cancel };
    },
  };
}
let t = 0;
const clock = { now: () => t, sleep: async (ms) => { t += ms; } };

test('Kaggle starts the test: free', async () => {
  t = 0;
  const c = fake({ statuses: [404, 'queued', 'running'] });
  const r = await kaggleTest(c, { ...clock, pollMs: 10_000 });
  assert.strictEqual(r.state, 'free');
  assert.strictEqual(c.calls.push, 1);
  assert.strictEqual(r.startedAfterSec, 10);
});

test('Kaggle keeps it queued: queued, and the test is cancelled when allowed', async () => {
  t = 0;
  const c = fake({ statuses: [404, 'queued'], cancel: true });
  const r = await kaggleTest(c, { ...clock, waitMs: 60_000, pollMs: 10_000 });
  assert.strictEqual(r.state, 'queued');
  assert.strictEqual(c.calls.cancel, 1);
  assert.match(r.detail, /cancelled/);
});

test('both GPU sessions taken: full, without starting another job', async () => {
  t = 0;
  const c = fake({ statuses: [404] });
  const r = await kaggleTest(c, { ...clock, held: 2 });
  assert.strictEqual(r.state, 'full');
  assert.strictEqual(c.calls.push, 0);
});

test('Kaggle refuses the push because the account is full: full', async () => {
  t = 0;
  const r = await kaggleTest(fake({ statuses: [404], pushError: 'Kaggle refused the job: Maximum batch GPU session count of 2 reached.' }), clock);
  assert.strictEqual(r.state, 'full');
});

test('a test still waiting from before is watched again, not started twice', async () => {
  t = 0;
  const c = fake({ statuses: ['queued', 'queued', 'complete'] });
  const r = await kaggleTest(c, { ...clock, pollMs: 10_000 });
  assert.strictEqual(r.state, 'free');
  assert.strictEqual(c.calls.push, 0);
});

test('phone verification problems are named', async () => {
  t = 0;
  const r = await kaggleTest(fake({ statuses: [404], pushError: 'Phone verification is required to use accelerators' }), clock);
  assert.strictEqual(r.state, 'unavailable');
  assert.match(r.detail, /phone-verified/);
});

test('Colab rows: free, off (Run all), sign in again', () => {
  assert.strictEqual(colabTest({ state: 'free', detail: 'Tesla T4 is online and idle.' }).state, 'free');
  assert.strictEqual(colabTest({ state: 'standby', detail: 'Runtime is off.' }).state, 'standby');
  assert.strictEqual(colabTest({ state: 'unavailable', detail: 'Sign in to Google again.' }).state, 'signin');
  assert.strictEqual(colabTest({ state: 'unavailable', detail: 'GPU limit reached for now.' }).state, 'unavailable');
});
