'use strict';
// ComfyUI: built-in and your own workflows, on a GPU account and on your own ComfyUI (a stand-in server here).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const C = require('../src/main/comfy');
const { ComfyService, jobError } = require('../src/main/comfyService');
const { decide } = require('../src/main/openhands');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'comfy-'));

/** A ComfyUI that "makes" one file per request. mode: ok | refuse | error */
async function fakeComfy(outDir) {
  const f = { mode: 'ok', asked: [], posts: [], uploads: 0, ext: '.png', polls: 0 };
  const body = (q) => new Promise((r) => { const b = []; q.on('data', (d) => b.push(d)); q.on('end', () => r(Buffer.concat(b))); });
  const srv = http.createServer(async (q, r) => {
    const send = (o, code = 200) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
    const u = new URL(q.url, 'http://x');
    if (u.pathname === '/system_stats') return send({ system: { comfyui_version: '0.48.0' }, devices: [{ name: 'cuda:0 NVIDIA GeForce RTX 4090 : native' }] });
    if (u.pathname === '/upload/image') { const b = await body(q); f.uploads++; f.uploaded = /filename="([^"]+)"/.exec(b.toString('latin1'))[1]; return send({ name: f.uploaded }); }
    if (u.pathname === '/prompt') {
      f.asked.push(JSON.parse(await body(q)).prompt);
      if (f.mode === 'refuse') return send({ error: { message: 'Prompt outputs failed validation' }, node_errors: { 4: { class_type: 'CheckpointLoaderSimple', errors: [{ message: 'Value not in list', details: 'ckpt_name' }] } } }, 400);
      if (outDir) { fs.mkdirSync(outDir, { recursive: true }); fs.writeFileSync(path.join(outDir, `cas_1${f.ext}`), 'made'); }
      return send({ prompt_id: 'p1' });
    }
    if (u.pathname === '/history/p1') {
      if (f.mode === 'slow' || f.polls++ < 1) return send({});
      if (f.mode === 'error') return send({ p1: { status: { status_str: 'error', messages: [['execution_error', { node_type: 'KSampler', exception_message: 'out of memory' }]] }, outputs: {} } });
      return send({ p1: { status: { status_str: 'success' }, outputs: { save: { images: [{ filename: `cas_1${f.ext}`, subfolder: '', type: 'output' }, { filename: 'x.png', subfolder: '', type: 'temp' }], animated: [true] } } } });
    }
    if (u.pathname === '/view') { r.writeHead(200); return r.end('made'); }
    if (q.method === 'POST') { f.posts.push([u.pathname, JSON.parse(await body(q))]); return send({}); }
    r.writeHead(404); return r.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return Object.assign(f, { port: srv.address().port, url: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } });
}

/** Every connection in a workflow leads to a node that exists. */
const linked = (g) => Object.values(g).every((n) => Object.values(n.inputs).every((v) => !Array.isArray(v) || (g[v[0]] && Number.isInteger(v[1]))));

test('built-in workflows are complete, with and without a start picture', () => {
  for (const [preset, p] of Object.entries(C.PRESETS)) {
    for (const image of [null, 'C:/x/cat.JPG']) {
      const r = C.plan({ kind: p.kind, preset, prompt: 'a red fox', shape: 'wide', seconds: 3, n: 2, seed: 7, image });
      assert.ok(linked(r.graph), preset);
      assert.equal(r.graph.positive.inputs.text, 'a red fox');
      assert.equal(!!r.graph.load, !!image);
      if (image) assert.equal(r.graph.load.inputs.image, 'start.jpg');
      assert.ok(r.files().every((f) => f.repo && f.dir && f.file));
      const latent = r.graph.latent.inputs;
      if (p.kind === 'video') {
        assert.equal(latent.length % 8, 1, 'frames the model accepts');
        assert.ok(latent.width % 32 === 0 && latent.height % 32 === 0);
      }
    }
  }
  assert.throws(() => C.plan({ kind: 'image', preset: 'photo', prompt: ' ' }), /Describe/);
});

const SDXL = {
  3: { class_type: 'KSampler', inputs: { seed: 5, steps: 20, positive: ['10', 0], negative: ['10', 1], model: ['4', 0], latent_image: ['5', 0] } },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'mine.safetensors' } },
  5: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: 'old words', clip: ['4', 1] } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: 'old bad words', clip: ['4', 1] } },
  10: { class_type: 'ControlNetApplyAdvanced', inputs: { positive: ['6', 0], negative: ['7', 0], strength: 1 } },
  9: { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
};

test('your own workflow gets your words, seed and picture in the right places', () => {
  const r = C.readWorkflow(JSON.stringify(SDXL));
  assert.deepEqual([r.kind, r.needsImage, r.files], ['image', false, [{ name: 'mine.safetensors', dir: 'checkpoints', known: false }]]);
  const g = C.fillWorkflow(SDXL, { prompt: 'a "new" {thing}', negative: 'fog', seed: 99 });
  assert.deepEqual([g[6].inputs.text, g[7].inputs.text, g[3].inputs.seed], ['a "new" {thing}', 'fog', 99]);
  assert.equal(SDXL[6].inputs.text, 'old words', 'the saved workflow is not changed');
  const marked = C.fillWorkflow({ 1: { class_type: 'X', inputs: { words: 'photo of {prompt}, sharp' } } }, { prompt: 'a cat', seed: 1 });
  assert.equal(marked[1].inputs.words, 'photo of a cat, sharp');
  assert.throws(() => C.fillWorkflow({ 1: { class_type: 'X', inputs: {} } }, { prompt: 'a', seed: 1 }), /\{prompt\}/);
  assert.throws(() => C.fillWorkflow({ ...SDXL, 11: { class_type: 'LoadImage', inputs: { image: 'a.png' } } }, { prompt: 'a', seed: 1 }), /starts from a picture/);
  assert.throws(() => C.readWorkflow('{"nodes":[],"links":[]}'), /Export \(API\)/);
  assert.throws(() => C.readWorkflow('[]'), /Export \(API\)/);
  // model files: only Hugging Face, only formats without programs in them
  assert.throws(() => C.neededFiles(SDXL), /mine\.safetensors/);
  const [f] = C.neededFiles(SDXL, { 'mine.safetensors': 'https://huggingface.co/me/repo/blob/main/a/mine.safetensors?download=true' });
  assert.deepEqual([f.repo, f.rev, f.file, f.dir], ['me/repo', 'main', 'a/mine.safetensors', 'checkpoints']);
  for (const bad of ['https://evil.example/a.safetensors', 'https://huggingface.co/me/repo/resolve/main/a.ckpt', 'http://huggingface.co/me/repo/resolve/main/a.safetensors']) assert.throws(() => C.parseLink(bad), bad);
  assert.throws(() => C.neededFiles({ 4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '../../x.safetensors' } } }), /not allowed/);
});

test('the GPU program runs a workflow and hands over the files', async () => {
  const home = tmp();
  const comfy = path.join(home, 'ComfyUI');
  const f = await fakeComfy(path.join(comfy, 'output'));
  const run = async (files, image) => {
    const out = tmp();
    const input = tmp();
    if (image) fs.writeFileSync(path.join(input, 'image-1.png'), 'pic');
    const code = C.gpuCode({ graph: { save: { class_type: 'SaveImage', inputs: {} } }, files, imageName: image, port: f.port });
    const pre = `import sys, types, os
m = types.ModuleType("huggingface_hub")
def dl(repo, file, revision=None):
    p = os.path.join(${JSON.stringify(home)}, "cache-" + os.path.basename(file))
    open(p, "w").write(repo)
    return p
m.hf_hub_download = dl
sys.modules["huggingface_hub"] = m
OUTPUT_DIR, INPUT_DIR = ${JSON.stringify(out)}, ${JSON.stringify(input)}
_d = os.path.isdir
os.path.isdir = lambda p: p not in ("/kaggle", "/content") and _d(p)  # this PC is neither
_e = os.path.expanduser
os.path.expanduser = lambda p: ${JSON.stringify(home)} if p == "~" else _e(p)
`;
    const file = path.join(out, 'job.py');
    fs.writeFileSync(file, pre + code);
    const r = await new Promise((done) => { const p = spawn('python', ['-I', '-X', 'utf8', file]); let t = ''; p.stdout.on('data', (d) => (t += d)); p.stderr.on('data', (d) => (t += d)); p.on('close', (c) => done({ c, t })); });
    return { ...r, out };
  };
  try {
    f.ext = '.mp4';
    const r = await run([{ name: 'sub/a.safetensors', dir: 'checkpoints', repo: 'me/r', file: 'a.safetensors', gb: 1 }], 'start.png');
    assert.equal(r.c, 0, r.t);
    assert.equal(fs.readFileSync(path.join(r.out, 'comfy_0.mp4'), 'utf8'), 'made');
    assert.equal(fs.readFileSync(path.join(comfy, 'models', 'checkpoints', 'sub', 'a.safetensors'), 'utf8'), 'me/r');
    assert.equal(fs.readFileSync(path.join(comfy, 'input', 'start.png'), 'utf8'), 'pic');
    assert.equal(f.posts.at(-1)[0], '/free', 'makes room for the chat model again');
    f.mode = 'refuse';
    assert.match((jobError((await run([])).t)).message, /^ComfyUI refused this workflow\. .*CheckpointLoaderSimple: Value not in list/);
    f.mode = 'error';
    const e = jobError((await run([])).t);
    assert.match(e.message, /^ComfyUI: KSampler: out of memory$/);
    assert.equal(e.comfySetup, false);
  } finally {
    f.close();
  }
  const s = jobError('Traceback…\nRuntimeError: COMFY_SETUP: ComfyUI could not be started on this GPU machine: no internet\n');
  assert.ok(s.comfySetup && /^ComfyUI could not be started/.test(s.message));
});

test('your own ComfyUI: pictures, video from a picture, refusals and Stop', async () => {
  const f = await fakeComfy();
  const dir = tmp();
  const store = {};
  const gpu = [];
  const svc = new ComfyService({ settings: { get: (k) => store[k], set: (o) => Object.assign(store, o) }, dir: path.join(dir, 'wf'), out: (k) => path.join(dir, k), compact: (p) => { const c = path.join(dir, 'copy.png'); fs.copyFileSync(p, c); return c; }, gpu: async (spec) => { gpu.push(spec); const p = path.join(dir, 'comfy_0.png'); fs.writeFileSync(p, 'gpu'); return { files: [p], account: 'kaggle:me' }; } });
  try {
    let r = await svc.run({ kind: 'image', prompt: 'an anime girl, wallpaper' });
    assert.match(gpu[0].code, /ComfyUI/);
    assert.ok(!gpu[0].code.includes('anime girl'), 'your words are only in the encoded part');
    assert.match(r.model, /DreamShaper/);
    assert.equal(r.files[0].mime, 'image/png');
    svc.setConfig({ where: 'own', address: `127.0.0.1:${f.port}` });
    assert.deepEqual(await svc.check(), { version: '0.48.0', device: 'NVIDIA GeForce RTX 4090', address: f.url });
    f.ext = '.mp4';
    const pic = path.join(dir, 'cat.png');
    fs.writeFileSync(pic, 'cat');
    r = await svc.run({ kind: 'video', prompt: 'the cat runs', image: pic });
    assert.equal(r.files[0].mime, 'video/mp4');
    assert.equal(fs.readFileSync(r.files[0].path, 'utf8'), 'made');
    assert.equal(f.asked.at(-1).load.inputs.image, f.uploaded, 'the uploaded picture is used');
    assert.ok(fs.existsSync(pic) && !fs.existsSync(path.join(dir, 'copy.png')));
    f.mode = 'refuse';
    await assert.rejects(svc.run({ kind: 'image', prompt: 'x' }), /does not have this model file yet/);
    f.mode = 'slow';
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    await assert.rejects(svc.run({ kind: 'image', prompt: 'x' }, { signal: ctrl.signal }), /Stopped/);
    assert.deepEqual(f.posts.slice(-2), [['/queue', { delete: ['p1'] }], ['/interrupt', { prompt_id: 'p1' }]]);
    // a workflow of your own
    const file = path.join(dir, 'My look.json');
    fs.writeFileSync(file, JSON.stringify(SDXL));
    const { id } = svc.add(file).workflows[0];
    svc.setConfig({ image: `wf:${id}`, where: 'gpu' });
    await assert.rejects(svc.run({ kind: 'image', prompt: 'x' }), /Hugging Face link/);
    svc.link(id, 'mine.safetensors', 'https://huggingface.co/me/repo/resolve/main/mine.safetensors');
    assert.equal((await svc.run({ kind: 'image', prompt: 'x' })).model, 'ComfyUI · My look');
    assert.equal(svc.remove(id).config.image, 'auto');
    assert.throws(() => svc.load('../settings'), /not found/);
  } finally {
    f.close();
  }
  await assert.rejects(new C.OwnComfy(f.url).check(), /does not answer/);
});

test('Code asks before it uses your GPU time or leaves the project', () => {
  const root = tmp();
  const d = (args, o = {}) => decide({ mode: 'ask', root, tool: 'make_media', args: { media: 'image', prompt: 'x', path: 'img/a.png', ...args }, ...o });
  assert.ok(d({}).ask);
  assert.deepEqual(d({}, { mode: 'auto' }), {});
  assert.ok(d({ path: '../a.png' }, { mode: 'auto' }).ask);
  assert.ok(d({ start_image: 'C:/Users/me/private.png' }, { mode: 'auto' }).ask);
  assert.ok(d({}, { denied: { write_file: 'deny' } }).deny);
});
