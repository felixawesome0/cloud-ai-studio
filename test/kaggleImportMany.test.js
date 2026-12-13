// Importing several kaggle.json files at once adds every account, replaces an old key, and reports bad files.
const test = require('node:test');
const assert = require('node:assert');
const { KaggleManager, KaggleStore } = require('../src/main/kaggle');

const memStore = () => {
  let saved = null;
  return new KaggleStore({ load: () => saved, save: (d) => (saved = JSON.parse(JSON.stringify(d))), clear: () => (saved = null) });
};
// Kaggle accepts every key except "bad"; the quota reply is the same for all.
const fetchImpl = async (_url, opts) => {
  const auth = Buffer.from(String(opts.headers.Authorization).replace(/^Basic /, ''), 'base64').toString();
  const ok = !auth.endsWith(':bad');
  return { ok, status: ok ? 200 : 401, headers: { get: () => null }, text: async () => (ok ? JSON.stringify({ gpuQuota: { timeUsed: '0s', totalTimeAllowed: '108000s' } }) : JSON.stringify({ error: { code: 401, message: 'Unauthenticated' } })) };
};
const file = (username, key) => JSON.stringify({ username, key });

test('several kaggle.json files add several accounts in one go', async () => {
  const store = memStore();
  const m = new KaggleManager({ store, fetchImpl });
  const r = await m.addMany([file('ada', 'a'.repeat(32)), file('bob', 'b'.repeat(32)), file('cy', 'c'.repeat(32))]);
  assert.deepStrictEqual(r.added.map((a) => a.username), ['ada', 'bob', 'cy']);
  assert.strictEqual(r.failed.length, 0);
  assert.deepStrictEqual(store.list().map((a) => a.username), ['ada', 'bob', 'cy']);
});

test('importing a new file for an existing account replaces its key', async () => {
  const store = memStore();
  const m = new KaggleManager({ store, fetchImpl });
  await m.addMany([file('ada', 'a'.repeat(32))]);
  await m.addMany([file('ada', 'n'.repeat(32)), file('bob', 'b'.repeat(32))]);
  assert.strictEqual(store.list().length, 2);
  assert.strictEqual(store.get('ada').key, 'n'.repeat(32));
});

test('a rejected key or a non-Kaggle file does not stop the others', async () => {
  const store = memStore();
  const m = new KaggleManager({ store, fetchImpl });
  const r = await m.addMany([file('ada', 'a'.repeat(32)), file('eve', 'bad'), '{"name":"not a key"}', file('ada', 'a'.repeat(32))]);
  assert.deepStrictEqual(r.added.map((a) => a.username), ['ada']);
  assert.deepStrictEqual(r.failed.map((f) => f.label).sort(), ['eve', '{"name":"not a key"}'].sort());
});
