'use strict';
// The Studio: every app's recipe, the values that go in it, and a run on a GPU account and on your own ComfyUI.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const A = require('../src/main/studioApps');
const C = require('../src/main/comfy');
const SM = require('../src/main/studioMedia');
const { StudioService } = require('../src/main/studioService');
const { ffmpeg } = require('../src/main/videoStudio');

const apps = A.load().apps;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
const FILE = { image: 'in.png', video: 'in.mp4', audio: 'in.mp3' };
const filesOf = (a) => Object.fromEntries(a.inputs.filter((i) => A.FILE_TYPES.has(i.type)).map((i) => [i.id, FILE[i.type]]));
const textsOf = (a) => Object.fromEntries(a.inputs.filter((i) => i.required && i.type.startsWith('text') && !i.default).map((i) => [i.id, 'a red fox']));
const linked = (g) => Object.entries(g).every(([, n]) => Object.values(n.inputs).every((v) => !(Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && Number.isInteger(v[1])) || g[v[0]]));
/** Every model file a loader names is in the list of files to download. */
function check(a, values, preset, version) {
  const r = A.fill(a, { values: A.resolveValues(a, { ...textsOf(a), ...filesOf(a), ...values }), preset, version });
  const where = `${a.id} ${version} ${preset || ''} ${JSON.stringify(values)}`;
  assert.ok(linked(r.graph), where);
  const have = new Set(r.files.map((f) => f.name));
  for (const n of Object.values(r.graph)) {
    for (const [k, v] of Object.entries(n.inputs)) {
      if (typeof v !== 'string') continue;
      if (/\.(safetensors|pt|pth|ckpt|gguf|bin|sft)$/.test(v)) assert.ok(have.has(v), `${where}: ${v} has no download`);
      assert.doesNotMatch(v, /\{(prompt|subject|details|product|scene)\}/, `${where}: ${k}`);
    }
  }
  return r;
}

test('115 apps: every choice, speed setting and version makes a complete workflow', () => {
  assert.equal(apps.length, 115);
  for (const id of ['face-swap', 'character-swap', 'recast']) assert.throws(() => A.get(id));
  for (const a of apps) {
    for (const version of A.modelsOf(a, 'lite').some((m, i) => m.file !== a.models[i].file) ? ['full', 'lite'] : ['full']) {
      check(a, {}, undefined, version);
      for (const p of a.presets || []) check(a, {}, p.id, version);
      for (const i of a.inputs) for (const o of i.options || []) check(a, { [i.id]: i.multiple ? [o.value] : o.value }, undefined, version);
      if (a.example) check(a, Object.fromEntries(Object.entries(a.example.values || {}).filter(([k]) => a.inputs.some((i) => i.id === k && !A.FILE_TYPES.has(i.type)))), undefined, version);
    }
    for (const m of [...A.modelsOf(a, 'full'), ...A.modelsOf(a, 'lite')]) {
      assert.match(m.repo, /^[\w.-]+\/[\w.-]+$/);
      assert.match(m.file, /^[\p{L}\w./ -]+\.(safetensors|pt|pth|ckpt|gguf|bin|sft|task|onnx)$/u, `${a.id}: ${m.file}`);
      assert.match(m.dir, /^[a-z_]+$/);
      assert.ok(!m.file.includes('..'));
    }
    for (const n of a.nodes || []) assert.match(`${n.repo}@${n.commit}`, /^https:\/\/github\.com\/(Lightricks\/ComfyUI-LTXVideo|comfyrob\/ComfyUI-CrossViewWarp)@[0-9a-f]{40}$/);
    assert.ok(['ok', 'slow', 'tight', 'big'].includes(A.fitOf(a).level));
    for (const p of [a.example.card, a.example.poster, ...a.example.inputs.map((x) => x.src)].filter(Boolean)) assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'renderer', p)), p);
  }
});

test('values: defaults, limits, choices, seeds', () => {
  const z = A.get('z-image');
  assert.ok(A.resolveValues(z, {}).prompt, 'its example sentence');
  assert.throws(() => A.resolveValues(A.get('edit-text'), { image: 'a.png' }), /fill this in first/);
  const v = A.resolveValues(z, { prompt: 'fox', seed: -1 });
  assert.ok(v.seed >= 0 && Number.isInteger(v.seed));
  assert.equal(A.resolveValues(z, { prompt: 'fox', seed: 7 }).seed, 7);
  assert.throws(() => A.resolveValues(z, { prompt: 'fox', steps: 9999 }), /or less/);
  assert.throws(() => A.resolveValues(z, { prompt: 'fox', width: 'x"; rm' }), /not one of the choices/);
  assert.throws(() => A.resolveValues(A.get('remove-bg'), {}), /add a picture first/);
  assert.equal(A.renderTemplate('A {a} , , {b}, end ,', { a: 'cat', b: '' }), 'A cat, end');
});

test('finding an app by words', () => {
  assert.equal(A.find('relight')[0].id, 'relight');
  assert.equal(A.find('remove the background')[0].id, 'remove-bg');
  assert.equal(A.find('sound effects')[0].id, 'sfx');
  assert.ok(A.find('slow motion').some((a) => a.id === 'smooth'));
  assert.deepEqual(A.find('qqqq'), []);
});

function service(o = {}) {
  const dir = tmp();
  const s = new StudioService({
    dir: path.join(dir, 'app'), tmp: () => dir, config: () => ({ where: 'gpu', address: '' }), out: (k) => path.join(dir, k),
    token: { v: null, load() { return this.v; }, save(x) { this.v = x; } }, limit: () => 600 * 1024,
    media: { ...SM, shrinkImage: (f, n) => { fs.writeFileSync(f, Buffer.alloc(Math.min(n, 1000))); return f; } }, trash: async (f) => fs.rmSync(f),
    gpu: async (spec) => { s.jobs.push(spec); const f = path.join(dir, `comfy_0${o.ext || '.png'}`); fs.writeFileSync(f, 'made'); return { files: [f], account: 'kaggle:me' }; }, ...o,
  });
  s.jobs = [];
  s.root = dir;
  return s;
}
const request = (spec) => JSON.parse(Buffer.from(/b64decode\("([^"]+)"\)/.exec(spec.code)[1], 'base64').toString('utf8'));

test('a run on a GPU account: files, links, library', async () => {
  const s = service();
  const cat = path.join(s.root, 'cat.png');
  fs.writeFileSync(cat, Buffer.alloc(2e6));
  const r = await s.run({ id: 'r1', app: 'remove-bg', values: { image: cat } });
  const req = request(s.jobs[0]);
  assert.equal(req.inputs.length, 1);
  assert.equal(path.basename(s.jobs[0].inputs[0]), req.inputs[0]);
  assert.ok(Object.values(req.graph).some((n) => n.class_type === 'LoadImage' && n.inputs.image === req.inputs[0]));
  assert.ok(!fs.existsSync(s.jobs[0].inputs[0]), 'the copy is removed afterwards');
  assert.ok(fs.existsSync(cat));
  assert.equal(r.files[0].mime, 'image/png');
  assert.equal(s.list()[0].id, 'r1');
  assert.deepEqual(await s.remove('r1'), []);
  assert.ok(!fs.existsSync(r.files[0].path));
});

test('a licensed model: the key stays here, the GPU gets a link, and an old link is renewed once', async () => {
  const KEY = `hf_${'a'.repeat(30)}`;
  const asked = [];
  let n = 0;
  const net = async (url, o) => {
    asked.push([url, (o.headers || {}).Authorization]);
    if (url.endsWith('/whoami-v2')) return { ok: true, status: 200 };
    return { status: 302, headers: new Map([['location', `https://cdn.example/file?sig=${++n}`]]) };
  };
  const s = service({ fetch: net });
  await assert.rejects(s.run({ app: 'create-image', values: { prompt: 'fox' } }), /Hugging Face key/);
  assert.equal(s.jobs.length, 0);
  await assert.rejects(s.setKey('nonsense'), /hf_/);
  await s.setKey(KEY);
  const ok = s.gpu;
  s.gpu = async (spec) => { if (!s.jobs.length) { s.jobs.push(spec); throw new Error('LINK_EXPIRED: gone'); } return ok(spec); };
  await s.run({ app: 'create-image', values: { prompt: 'fox' } });
  assert.equal(s.jobs.length, 2);
  for (const j of s.jobs) assert.ok(!JSON.stringify(j).includes(KEY) && !JSON.stringify(request(j)).includes(KEY));
  assert.ok(request(s.jobs[1]).files.some((f) => /^https:\/\/cdn\.example/.test(f.url || '')));
  assert.notDeepEqual(request(s.jobs[0]).files, request(s.jobs[1]).files);
  assert.ok(asked.every(([u, a]) => u.startsWith('https://huggingface.co/') && a === `Bearer ${KEY}`));
});

test('clips: cut to length and made small enough for Kaggle', async () => {
  const s = service({ ext: '.mp4' });
  const clip = path.join(s.root, 'clip.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=12,noise=alls=40:allf=t', '-f', 'lavfi', '-i', 'sine=duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '8M', '-pix_fmt', 'yuv420p', clip]);
  const a = apps.find((x) => x.inputs.some((i) => i.type === 'video' && (i.limits || {}).seconds) && !x.models.some((m) => m.gated));
  const input = a.inputs.find((i) => i.type === 'video');
  let seen = 0;
  const ok = s.gpu;
  s.gpu = async (spec) => { const f = spec.inputs.find((x) => x.endsWith('.mp4')); seen = fs.statSync(f).size; s.secs = await SM.length(f); return ok(spec); };
  const img = path.join(s.root, 'p.png');
  fs.writeFileSync(img, 'x');
  const r = await s.run({ app: a.id, values: { ...textsOf(a), ...Object.fromEntries(a.inputs.filter((i) => i.type === 'image').map((i) => [i.id, img])), [input.id]: clip } });
  assert.ok(seen > 100_000 && seen <= 600 * 1024, `${seen}`);
  assert.ok(Math.abs(s.secs - Math.min(12, input.limits.seconds[1])) < 0.3, `${s.secs}`);
  assert.match(r.note, /compressed/);
});

test('Stop, and words and files from Chat land in the right fields', async () => {
  const s = service({ gpu: (spec, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('x')))) });
  const p = s.run({ id: 'w', app: 'z-image', values: { prompt: 'fox' } });
  setTimeout(() => s.stop('w'), 50);
  await assert.rejects(p, /^Error: Stopped\.$/);
  assert.equal(s.running.size, 0);
  assert.equal(s.quick('z-image', { prompt: 'fox' }).prompt, 'fox');
  const t = s.quick('try-on', { files: ['C:/a.png', 'C:/b.jpg'] });
  assert.deepEqual(Object.values(t), ['C:/a.png', 'C:/b.jpg']);
  assert.ok(s.find('upscale').length > 1);
});

test('/studio in Chat and the tool in Code', () => {
  const s = service();
  assert.deepEqual(s.ask('remove background', ['C:/a.png']), { app: 'remove-bg', name: 'Remove Background', values: { image: 'C:/a.png' }, missing: [] });
  const r = s.ask('Relight: warm light', ['C:/a.png']);
  assert.equal(r.app, 'relight');
  assert.ok(Object.values(r.values).includes('warm light') && Object.values(r.values).includes('C:/a.png'));
  assert.equal(s.ask('upscale image').missing.length, 1);
  assert.ok(s.ask('something to get rid of a background').choices.length);
  const { decide } = require('../src/main/openhands');
  const root = tmp();
  const d = (args, mode = 'auto') => decide({ mode, root, tool: 'studio_app', args });
  assert.deepEqual(d({ command: 'find', query: 'x' }, 'ask'), {});
  assert.deepEqual(d({ command: 'run', app: 'remove-bg', inputs: '{"image":"a.png"}', path: 'b.png' }), {});
  assert.ok(d({ command: 'run', app: 'remove-bg', inputs: '{"image":"a.png"}', path: 'b.png' }, 'ask').ask);
  assert.ok(d({ command: 'run', app: 'remove-bg', inputs: '{"image":"C:/Users/x/secret.png"}', path: 'b.png' }).ask);
  assert.ok(d({ command: 'run', app: 'remove-bg', inputs: '{}', path: '../b.png' }).ask);
});
