'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { continueMessages, join, estTokens, CONTINUE } = require('../src/main/continueReply');

test('continue: the reply so far goes back as the assistant turn, then one instruction', () => {
  const msgs = [{ role: 'system', content: 's' }, { role: 'user', content: 'write a long story' }];
  const m = continueMessages(msgs, 'Once upon a time');
  assert.deepStrictEqual(m.map((x) => x.role), ['system', 'user', 'assistant', 'user']);
  assert.strictEqual(m[2].content, 'Once upon a time');
  assert.strictEqual(m[3].content, CONTINUE);
  const long = 'word '.repeat(10_000);
  const end = continueMessages(msgs, long, 8192)[2].content;
  assert.ok(long.endsWith(end) && end.length > 4000 && estTokens(end) < 8192 / 4, 'only the end of a very long reply');
});

test('join: no repeated words at the seam, no "Sure, continuing:" preamble', () => {
  assert.strictEqual(join('The quick brown fox jumps over the lazy', ' dog.'), 'The quick brown fox jumps over the lazy dog.');
  assert.strictEqual(join('function add(a, b) {\n  return a', 'function add(a, b) {\n  return a + b;\n}'), 'function add(a, b) {\n  return a + b;\n}', 'a restated start is dropped');
  assert.strictEqual(join('jumps over the lazy', 'over the lazy dog'), 'jumps over the lazy dog');
  assert.strictEqual(join('Step 1 done.\n', "Sure, here's the rest:\nStep 2 done."), 'Step 1 done.\nStep 2 done.');
  assert.strictEqual(join('abc', ''), 'abc');
});
