'use strict';
// Stopping a Kaggle job also cancels it at Kaggle.
const test = require('node:test');
const assert = require('node:assert');
const { KaggleManager, ...K } = require('../src/main/kaggle');

test('a job that was sent is cancelled at Kaggle, one still waiting here is not', async () => {
  const cancel = (KaggleManager || Object.values(K).find((c) => typeof c === 'function' && c.prototype && c.prototype.cancel && c.prototype.submit)).prototype.cancel;
  const calls = [];
  const self = (how) => ({ store: { get: () => ({}) }, client: (u) => ({ cancelSession: async (slug) => { calls.push([u, slug]); if (how === 'fail') throw new Error('offline'); return how === 'denied' ? { denied: true, url: 'u' } : { cancelled: true }; } }) });
  const waiting = { account: 'kaggle:me', kaggle: { phase: 'waiting' } };
  await cancel.call(self(), waiting);
  assert.ok(waiting.kaggle.cancelRequested && !calls.length);
  const sent = { account: 'kaggle:me', kaggle: { phase: 'pushed' } };
  assert.deepEqual(await cancel.call(self(), sent), { cancelled: true });
  await cancel.call(self(), sent);
  assert.equal(calls.length, 1, 'only once');
  assert.equal(calls[0][0], 'me');
  assert.ok((await cancel.call(self('denied'), { account: 'kaggle:me', kaggle: { phase: 'pushed' } })).denied);
  assert.match((await cancel.call(self('fail'), { account: 'kaggle:me', kaggle: { phase: 'pushed' } })).url, /kaggle\.com\/code\/me\//);
});
