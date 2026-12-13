'use strict';
// Replies have no length limit: a long reply is written in parts and joined without losing or repeating anything.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { writeAll, isLooping, continueMessages, partSize, estTokens, CONTINUE } = require('../src/main/continueReply');
const { Gateway } = require('../src/main/gateway');
const { LiveEngines } = require('../src/main/live');

const ASK = [{ role: 'system', content: 'You are a writer.' }, { role: 'user', content: 'Write a very long book.' }];
const BOOK = Array.from({ length: 9000 }, (_, i) => `${i % 400 === 0 ? `\n\n## Chapter ${i / 400 + 1}\n\n` : ''}Sentence ${i} says ${(i * 7919) % 10007}. `).join('').trim();

/** A model that always writes BOOK, going on from the assistant text it gets back. `size`: characters per part. */
const bookModel = (size, calls = []) => async ({ messages, maxTokens, continuing }) => {
  calls.push({ messages, maxTokens });
  let at = 0;
  if (continuing) {
    const soFar = messages[messages.length - 2];
    assert.equal(soFar.role, 'assistant');
    assert.equal(messages[messages.length - 1].content, CONTINUE);
    at = BOOK.indexOf(soFar.content) + soFar.content.length;
    assert.ok(BOOK.includes(soFar.content));
  }
  const content = BOOK.slice(at, at + size);
  return { content, finishReason: at + size >= BOOK.length ? 'stop' : 'length', prefilled: true, usage: { completion_tokens: Math.ceil(size / 4) } };
};

test('a reply of any length is written to its end, without gaps or repeats', async () => {
  const calls = [];
  const parts = [];
  const r = await writeAll({ messages: ASK, ctx: 8192, once: bookModel(5001, calls), onPart: (t) => parts.push(t.length) });
  assert.ok(BOOK.length > 200_000);
  assert.equal(r.content, BOOK);
  assert.equal(r.finishReason, 'stop');
  assert.ok(r.continued > 40, 'far more than the old 6 parts');
  assert.deepEqual(parts, [...parts].sort((a, b) => a - b));
  for (const c of calls) {
    assert.ok(c.messages.some((m) => m.content.startsWith('Write a very long book.')), 'your request is always there');
    assert.ok(c.messages.reduce((n, m) => n + estTokens(m.content) + 10, 0) + c.maxTokens <= 8192, 'fits in the model memory');
  }
  assert.match(calls.at(-1).messages[1].content, /## Chapter 2\b/); // knows what is already written
});

test('a limit you set is kept; Stop ends it between parts', async () => {
  const r = await writeAll({ messages: ASK, limit: 3000, once: async ({ maxTokens }) => ({ content: `${'abcd'.repeat(maxTokens)}`.slice(0, 10) + Math.random(), finishReason: 'length', usage: { completion_tokens: Math.min(1000, maxTokens) } }) });
  assert.equal(r.usage.completion_tokens, 3000);
  assert.equal(r.finishReason, 'length');
  let n = 0;
  const s = await writeAll({ messages: ASK, once: bookModel(5000), stopped: () => ++n > 3 });
  assert.ok(s.content.length < 40_000 && BOOK.startsWith(s.content));
});

test('a broken connection in the middle of a reply goes on from there; a GPU that stays away keeps the text', async () => {
  const book = bookModel(5000);
  let n = 0;
  const r = await writeAll({ messages: ASK, pauseMs: 0, once: async (p) => {
    const x = await book(p);
    if (++n % 4 === 2) throw Object.assign(new Error('connection lost'), { partial: x.content.slice(0, 1234) });
    if (n % 4 === 3) throw new Error('GPU is starting');
    return x;
  } });
  assert.equal(r.content, BOOK);
  let k = 0;
  const gone = await writeAll({ messages: ASK, pauseMs: 0, once: async (p) => { if (k++) throw new Error('No GPU'); return book(p); } });
  assert.equal(gone.content, BOOK.slice(0, 5000));
  assert.equal(gone.continueError, 'No GPU');
  await assert.rejects(writeAll({ messages: ASK, pauseMs: 0, once: async () => { throw new Error('No GPU at all'); } }), /No GPU at all/);
});

test('a part that was all thinking is followed by the answer', async () => {
  const seen = [];
  const r = await writeAll({ messages: ASK, once: async (p) => {
    seen.push(p);
    return p.noThinking ? { content: 'The answer.', finishReason: 'stop' } : { content: '(The model used up the reply length before answering. …)', reasoning: 'idea one', finishReason: 'length' };
  } });
  assert.equal(r.content, 'The answer.');
  assert.equal(r.reasoning, 'idea one');
  assert.match(seen[1].messages[1].content, /idea one/);
});

test('a model stuck in a loop is ended; normal text, code and tables are not', async () => {
  const para = Array.from({ length: 60 }, (_, i) => `word${(i * 37) % 101}`).join(' ') + '. ';
  for (const unit of ['I am sorry. ', para, para.repeat(1) + BOOK.slice(0, 1500)]) assert.equal(isLooping(unit.repeat(Math.ceil(70_000 / unit.length))), true, `${unit.length}`);
  const table = Array.from({ length: 3000 }, (_, i) => `| ${i} | item ${i} | ${(i * 31) % 997} | yes |`).join('\n');
  const code = Array.from({ length: 1500 }, (_, i) => `  case ${i}:\n    return handle(${i * 3});`).join('\n');
  for (const t of [BOOK, table, code, 'short '.repeat(20)]) assert.equal(isLooping(t), false);
  const r = await writeAll({ messages: ASK, once: async () => ({ content: 'I am sorry. '.repeat(1000), prefilled: true, finishReason: 'length' }) });
  assert.equal(r.looped, true);
});

test('long conversations and documents still leave room for the reply', () => {
  const big = [{ role: 'system', content: 'doc '.repeat(20_000) }, ...Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `old ${i} `.repeat(200) })), { role: 'user', content: 'x'.repeat(50_000) }];
  for (const ctx of [4096, 8192, 32_768]) {
    const m = continueMessages(big, BOOK, ctx);
    assert.ok(m.reduce((n, x) => n + estTokens(x.content) + 10, 0) <= ctx / 2, `ctx ${ctx}`);
    assert.ok(BOOK.endsWith(m.at(-2).content));
  }
  assert.ok(partSize(ASK, 8192) > 7000, 'a short question may use nearly all of the memory');
});

async function withGateway(live, fn) {
  const g = new Gateway({ config: () => ({ port: 0, models: [{ id: 'm', type: 'chat', engine: 'gguf', hf: 'a/b', file: 'm.gguf', n_ctx: 8192 }] }), apps: { find: () => null, authenticate: () => null, touch: () => {} }, runJob: async () => { throw new Error('no job expected'); }, readOutput: () => null, outputPath: () => null, live, allowAnonymous: true, internalKey: 'k' });
  g.port = 0;
  await g.start();
  const port = g.server.address().port;
  const post = (body) => new Promise((ok, no) => {
    const d = JSON.stringify(body);
    const q = http.request({ port, host: '127.0.0.1', path: '/v1/chat/completions', method: 'POST', headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } }, (res) => { let t = ''; res.setEncoding('utf8'); res.on('data', (c) => (t += c)); res.on('end', () => ok({ status: res.statusCode, text: t })); });
    q.on('error', no);
    q.end(d);
  });
  try {
    await fn(post);
  } finally {
    await g.stop();
  }
}

test('other programs: no max_tokens means the whole reply; a number is respected (over 8192 too)', async () => {
  const book = bookModel(5001);
  const asked = [];
  const live = async ({ payload }) => {
    asked.push(payload.max_tokens);
    const x = await book({ messages: payload.messages, maxTokens: payload.max_tokens, continuing: payload.continue });
    return { text: x.content, finish_reason: x.finishReason, completion_tokens: 1251, prefilled: true };
  };
  await withGateway(live, async (post) => {
    const a = JSON.parse((await post({ model: 'm', messages: ASK })).text);
    assert.equal(a.choices[0].message.content, BOOK);
    assert.equal(a.choices[0].finish_reason, 'stop');
    const s = (await post({ model: 'm', messages: ASK, stream: true })).text;
    const got = s.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices[0].delta.content || '').join('');
    assert.equal(got, BOOK);
    const b = JSON.parse((await post({ model: 'm', messages: ASK, max_tokens: 12_000 })).text);
    assert.equal(b.choices[0].finish_reason, 'length');
    assert.ok(b.usage.completion_tokens >= 12_000 && b.usage.completion_tokens < 13_300);
    asked.length = 0;
    const one = JSON.parse((await post({ model: 'm', messages: ASK, max_tokens: 50 })).text);
    assert.deepEqual(asked, [50]);
    assert.equal(one.choices[0].finish_reason, 'length');
  });
  await withGateway(async () => { throw Object.assign(new Error('lost'), { dispatched: true, partial: 'half a ' }); }, async (post) => {
    const r = await post({ model: 'm', messages: ASK, cc_part: true });
    assert.equal(r.status, 502);
    assert.equal(JSON.parse(r.text).error.partial, 'half a ', 'the app gets what was written, to go on from it');
  });
});

test('live engine: spaces at the seam are kept, and a stream that just ends is not taken for a finished reply', async () => {
  const sse = (evts) => new Response(evts.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { status: 200 });
  const piece = (c) => ({ choices: [{ delta: { content: c } }] });
  const run = (evts, payload = {}) => {
    const l = Object.create(LiveEngines.prototype);
    Object.assign(l, { aborts: new Map(), now: Date.now, count: () => {}, fetchImpl: async () => sse(evts) });
    return l.complete({ url: 'http://x', key: 'k', username: 'u' }, { messages: ASK, ...payload });
  };
  const cut = await run([piece('the lazy'), piece(' '), { choices: [{ delta: {}, finish_reason: 'length' }], cc: { text: 'the lazy', finish_reason: 'length' } }, '[DONE]']);
  assert.equal(cut.text, 'the lazy ');
  const next = await run([piece(' dog.'), { choices: [{ delta: {}, finish_reason: 'stop' }], cc: { text: 'dog.', finish_reason: 'stop', prefilled: true } }, '[DONE]'], { continue: true });
  assert.equal(next.text, ' dog.');
  assert.equal(next.prefilled, true);
  await assert.rejects(run([piece('half a '), piece('sentence')]), (e) => e.partial === 'half a sentence' && e.dispatched);
});

const python = ['python', 'python3'].find((p) => spawnSync(p, ['--version']).status === 0);
test('the code on the GPU continues the model’s own message from the exact character', { skip: !python && 'Python is not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gen-'));
  const src = fs.readFileSync(path.join(__dirname, '../src/main/apiJobs.js'), 'utf8');
  const gen = /const GGUF_GEN = `([\s\S]*?)\n`;/.exec(src)[1];
  // eslint-disable-next-line no-eval
  fs.writeFileSync(path.join(dir, 'gen.py'), `import json, os\n${eval(`\`${gen}\``)}`);
  fs.writeFileSync(path.join(dir, 'run.py'), `
import sys, types, json
fmt = types.ModuleType("llama_cpp.llama_chat_format")
class F:
    def __init__(self, template, eos_token, bos_token): pass
    def __call__(self, messages):
        return types.SimpleNamespace(prompt="".join("<|%s|>%s\\n" % (m["role"], m["content"]) for m in messages) + "<|assistant|>")
fmt.Jinja2ChatFormatter = F
sys.modules["llama_cpp"] = types.ModuleType("llama_cpp"); sys.modules["llama_cpp.llama_chat_format"] = fmt
sys.path.insert(0, ${JSON.stringify(dir)})
from gen import _cc_generate
BOOK = " ".join("w%d" % i for i in range(20000))
class LLM:  # one character = one token; writes BOOK from where the prompt's assistant text ends
    def __init__(self, tmpl): self.metadata = {"tokenizer.chat_template": tmpl}; self.seen = []
    def n_ctx(self): return 4096
    def tokenize(self, b, add_bos=True, special=False): return list(b)
    def detokenize(self, t, special=False): return b""
    def token_eos(self): return 1
    def token_bos(self): return -1
    def reset(self): pass
    def create_completion(self, prompt, max_tokens, **k):
        assert len(prompt) + max_tokens <= 4096, (len(prompt), max_tokens)
        self.seen.append(prompt)
        so = prompt.split("<|assistant|>")[-1].split("</think>\\n\\n")[-1]
        at = BOOK.index(so) + len(so) if so else 0
        end = min(len(BOOK), at + max_tokens)
        for i in range(at, end): yield {"choices": [{"text": BOOK[i]}]}
        yield {"choices": [{"text": "", "finish_reason": "stop" if end == len(BOOK) else "length"}]}
for tmpl in ["plain", "<think> enable_thinking"]:
    llm = LLM(tmpl); text = ""; n = 0; first = True
    while True:
        msgs = [{"role": "user", "content": "Write it."}]
        if not first: msgs += [{"role": "assistant", "content": text[-1000:]}, {"role": "user", "content": "Continue"}]
        req = {"messages": msgs, "max_tokens": 1000000, "thinking": True, "continue": True} if not first else {"messages": msgs, "max_tokens": 1000000}
        if first and tmpl == "plain":
            llm.create_chat_completion = lambda messages, **k: ({"choices": [{"delta": {"content": c["choices"][0]["text"]}, "finish_reason": c["choices"][0].get("finish_reason")}]} for c in llm.create_completion("<|assistant|>", **k))
        out = _cc_generate(llm, req, lambda d: None)
        assert first or out["prefilled"]
        text += out["text"]; n += 1; first = False
        if out["finish_reason"] == "stop": break
    assert text == BOOK, (len(text), len(BOOK))
    assert "Continue" not in llm.seen[-1]
    print("ok", tmpl[:7], n, len(text))
`);
  const r = spawnSync(python, [path.join(dir, 'run.py')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal((r.stdout.match(/^ok/gm) || []).length, 2, r.stdout);
});
