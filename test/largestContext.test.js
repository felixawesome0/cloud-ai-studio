'use strict';
// No fixed context: the GPU takes the largest one that fits, and longer chats are summed up instead of cut off.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { contextOf, contextKey, FIT_CTX, GUESS } = require('../src/main/contextSize');
const { LongChat } = require('../src/main/longChat');
const { estTokens } = require('../src/main/continueReply');
const { ggufChatCode, liveServerCode } = require('../src/main/apiJobs');
const { nodeCode } = require('../src/main/gpuPool');
const R = require('../src/main/modelRouter');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-'));
const py = (code) => {
  const f = path.join(dir, 'run.py');
  fs.writeFileSync(f, code);
  const r = spawnSync('python', ['-I', f], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
/** The start of a GGUF file like Qwen3-14B's. */
function gguf(name, over = {}) {
  const b = [];
  const u32 = (n) => { const x = Buffer.alloc(4); x.writeUInt32LE(n); b.push(x); };
  const u64 = (n) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(n)); b.push(x); };
  const str = (s) => { u64(Buffer.byteLength(s)); b.push(Buffer.from(s)); };
  const nums = { context_length: 40960, block_count: 40, embedding_length: 5120, 'attention.head_count': 40, 'attention.head_count_kv': 8, 'attention.key_length': 128, 'attention.value_length': 128, ...over };
  b.push(Buffer.from('GGUF')); u32(3); u64(0); u64(2 + Object.keys(nums).length);
  str('general.architecture'); u32(8); str('qwen3');
  str('tokenizer.ggml.tokens'); u32(9); u32(8); u64(3); str('a'); str('bb'); str('ccc');
  for (const [k, v] of Object.entries(nums)) { str(`qwen3.${k}`); u32(4); u32(v); }
  const f = path.join(dir, name);
  fs.writeFileSync(f, Buffer.concat(b));
  return f.replace(/\\/g, '/');
}

test('the largest context that fits the model and the GPU', () => {
  const f = gguf('a.gguf');
  const long = gguf('b.gguf', { context_length: 262144 });
  const small = gguf('c.gguf', { context_length: 4096 });
  const [both, one, big, tiny, none, broken] = JSON.parse(py(`${FIT_CTX}
import json
G = 1e9
print(json.dumps([_cc_fit_ctx("${f}", 9*G, [15.6*G, 15.6*G]), _cc_fit_ctx("${f}", 9*G, [15.6*G], False), _cc_fit_ctx("${long}", 9*G, [15.6*G, 15.6*G]), _cc_fit_ctx("${small}", 2*G, [15.6*G]), _cc_fit_ctx("${f}", 15*G, [15.6*G]), _cc_fit_ctx("missing.gguf", 1, [1])]).replace("\\n", ""))`).split('\n').pop());
  assert.equal(both, 40960, 'all the model was made for');
  assert.ok(one > 24_000 && one < 40960 && one % 1024 === 0, `one T4, 16-bit: ${one}`);
  assert.ok(big > 180_000 && big < 235_000, `two T4 and a long model: ${big}`);
  assert.equal(tiny, 4096);
  assert.equal(none, 8192);
  assert.equal(broken, 16384);
});

test('the GPU program uses it, spreads over two GPUs only when needed, and goes down when memory is short', () => {
  const code = ggufChatCode({ hf_model: 'a/b', gguf_file: 'a.gguf', messages: [] });
  const load = code.slice(code.indexOf('_CC_CTX = int('), code.indexOf('llm = _models[KEY]'));
  const run = (file, req, limit, refuse = false, fa = true) => JSON.parse(py(`import os, re, glob, json, subprocess, time as _cc_time
${FIT_CTX}
tried = []
class Llama:
    def __init__(self, **k):
        q8 = k.get("type_k") == 8 and k.get("type_v") == 8
        tried.append([k["n_ctx"], k.get("split_mode", 1), 8 if q8 else 16])
        if (q8 and ${refuse ? 'True' : 'False'}) or k["n_ctx"] * (1 if q8 else 2) > ${limit}: raise ValueError("no memory")
class llama_cpp:
    llama_supports_gpu_offload = staticmethod(lambda: True)
class Out:
    def __init__(s, t): s.stdout = t
subprocess.run = lambda a, **k: Out("GPU 0\\nGPU 1\\n" if "-L" in a else "14900\\n14900\\n")
os.path.getsize = lambda p: 9e9
MODEL_ID, FILE, REQ, _CC_FA, _models = "a/b", "a.gguf", ${req}, ${fa ? 'True' : 'False'}, {}
_cc_free_gpu = lambda: None
_cc_stage = lambda *a, **k: None
_cc_download = lambda m, f: ["${file}"]
${load}
print(json.dumps(tried))`).split('\n').pop());
  assert.deepEqual(run(gguf('d.gguf'), '{}', 1e9), [[40960, 0, 8]], 'the full context on one GPU');
  const long = gguf('long.gguf', { context_length: 1_000_000 });
  const [top] = run(long, '{}', 1e9);
  assert.ok(top[0] > 180_000 && top[1] === 1, `both GPUs for a long context: ${top}`);
  assert.deepEqual(run(gguf('e.gguf', { context_length: 16384 }), '{}', 1e9), [[16384, 0, 8]], 'one GPU is enough');
  assert.deepEqual(run(gguf('d.gguf'), '{}', 12000).map((x) => [x[0], x[2]]), [[40960, 8], [40960, 8], [30720, 8], [40960, 16], [20480, 8], [10240, 8]]);
  assert.deepEqual(run(gguf('d.gguf'), '{}', 1e9, true).map((x) => [x[0], x[2]]), [[40960, 8], [40960, 8], [30720, 8], [40960, 16]], 'a model that refuses 8-bit numbers');
  assert.deepEqual(run(gguf('d.gguf'), '{"n_ctx": 8192}', 1e9, true).map((x) => x[2]), [8, 8, 16]);
  assert.equal(run(gguf('d.gguf'), '{}', 1e9, false, false)[0][2], 16, 'without flash attention');
  assert.deepEqual(run(gguf('d.gguf'), '{"n_ctx": 8192}', 1e9), [[8192, 0, 8]], 'your own size is kept');
  for (const [i, c] of [code, liveServerCode({ hf_model: 'a/b', gguf_file: 'a.gguf', n_ctx: 0, key: 'k' }), nodeCode({ role: 'head', files: ['a'] })].entries()) {
    fs.writeFileSync(path.join(dir, `p${i}.py`), c);
    py(`import ast; ast.parse(open(r"${path.join(dir, `p${i}.py`)}", encoding="utf-8").read())`);
  }
});

test('what the GPU got is remembered; a long request never leaves Auto without a model', () => {
  const m = { id: 'q', type: 'chat', engine: 'gguf', hf: 'a/b', file: 'c.gguf', needGb: 10 };
  assert.equal(contextOf(m), GUESS);
  assert.equal(contextOf(m, { [contextKey(m)]: 40960 }), 40960);
  assert.equal(contextOf({ ...m, n_ctx: 8192 }, { [contextKey(m)]: 40960 }), 8192);
  assert.equal(R.rank([m], { kaggleReady: 1 }, { needCtx: 900_000 }).pick.id, 'q');
});

test('a chat longer than the context is summed up, and the summary is used again', async () => {
  const ctx = 8192;
  const asked = [];
  let saved = null;
  const make = () => new LongChat({ load: () => saved, save: (x) => (saved = JSON.parse(JSON.stringify(x))) });
  const ask = async (msgs, max) => { asked.push(msgs); assert.ok(msgs.reduce((n, m) => n + estTokens(m.content), 0) + max < ctx, 'fits'); return `NOTES ${asked.length}`; };
  const talk = [{ role: 'system', content: 'Be kind.' }];
  const add = (n) => { for (let i = 0; i < n; i++) talk.push({ role: talk.length % 2 ? 'user' : 'assistant', content: `Message ${talk.length} ${'word '.repeat(300)}` }); };
  let lc = make();
  add(3);
  assert.equal(await lc.fit({ messages: talk, ctx, ask }), talk, 'short chats are sent as they are');
  add(40);
  const a = await lc.fit({ messages: talk, ctx, ask });
  assert.ok(asked.length > 2);
  assert.equal(a[0].content, 'Be kind.');
  assert.match(a[1].content, /NOTES/);
  assert.equal(a.at(-1), talk.at(-1));
  assert.ok(a.reduce((n, m) => n + estTokens(m.content) + 10, 0) < ctx * 0.6);
  assert.ok(asked.map((m) => m[1].content).join(' ').includes('Message 1 '), 'the oldest message is in the notes');
  const n = asked.length;
  add(2);
  lc = make(); // the app was restarted
  assert.equal((await lc.fit({ messages: talk, ctx, ask })).at(-1), talk.at(-1));
  assert.equal(asked.length, n, 'no new summary needed');
  add(10);
  await lc.fit({ messages: talk, ctx, ask });
  assert.ok(asked.length > n && asked[n][1].content.includes('NOTES SO FAR'), 'goes on from the last one');
  // one message that is too long by itself
  const book = `Summarize this. ${'x'.repeat(200)} ${'long text '.repeat(9000)} THE END`;
  const b = await lc.fit({ messages: [talk[0], { role: 'user', content: book }], ctx, ask });
  assert.match(b[1].content, /^Summarize this\.[\s\S]*NOTES[\s\S]*THE END$/);
  // stopped or no answer: nothing is lost
  assert.equal(await new LongChat().fit({ messages: talk, ctx, ask, stopped: () => true }), talk);
});
