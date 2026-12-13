'use strict';
// The Studio for the rest of the app: its page, Chat (/studio) and Code (the studio_app tool) all come here.
// It runs an app on a GPU account or on your own ComfyUI (the choice on the ComfyUI page) and keeps the library.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./comfy');
const A = require('./studioApps');

const HF = 'https://huggingface.co';
const KEEP = 400; // results remembered in the library
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const EXT = { image: /\.(png|jpe?g|webp|bmp)$/i, video: /\.(mp4|mov|webm|mkv|m4v)$/i, audio: /\.(mp3|wav|flac|ogg|m4a|opus)$/i };
const mb = (n) => `${(n / 1e6).toFixed(n > 1e7 ? 0 : 1)} MB`;

class StudioService {
  /**
   * @param {object} o
   * @param {string} o.dir                                     the app's own folder: library.json
   * @param {()=>{where:'gpu'|'own', address:string}} o.config  where ComfyUI runs
   * @param {(kind:'image'|'video'|'audio')=>string} o.out     where the results go
   * @param {object} o.token                                   encrypted store {load,save} for the Hugging Face key
   * @param {Function} o.gpu                                   runs a job on a GPU account
   * @param {()=>number} o.limit                               bytes a GPU job can carry as input (Kaggle: little)
   * @param {{shrinkImage:Function, shrinkClip:Function, trim:Function, length:Function}} o.media
   */
  constructor(o) {
    Object.assign(this, { fetch, ...o });
    this.running = new Map(); // id -> AbortController
  }

  // ---- your Hugging Face key. It stays on this PC: the GPU machine only gets links that work for an hour.
  get key() {
    const t = this.token.load();
    return (t && t.hf) || '';
  }

  meta() {
    const { source, commit, apps } = A.load();
    return { source, commit, where: this.config().where, hasKey: !!this.key, apps: apps.map(A.card) };
  }

  async setKey(key) {
    const k = String(key || '').trim();
    if (!k) {
      this.token.save({});
      return { hasKey: false };
    }
    if (!/^hf_[A-Za-z0-9]{20,}$/.test(k)) throw new Error('A Hugging Face key starts with “hf_”. Copy it from huggingface.co → Settings → Access Tokens.');
    const r = await this.fetch(`${HF}/api/whoami-v2`, { headers: { Authorization: `Bearer ${k}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (!r) throw new Error('Hugging Face does not answer. Check your internet connection.');
    if (r.status === 401) throw new Error('Hugging Face does not accept this key. Make a new one with the type “Read”.');
    if (!r.ok) throw new Error(`Hugging Face could not check the key (error ${r.status}). Try again later.`);
    this.token.save({ hf: k });
    return { hasKey: true };
  }

  /** A download link for a licensed file. It works for about an hour and does not contain the key. */
  async signed({ repo, file }) {
    let url = `${HF}/${repo}/resolve/main/${file.split('/').map(encodeURIComponent).join('/')}`;
    for (let hop = 0; hop < 4; hop++) {
      const r = await this.fetch(url, { headers: { Authorization: `Bearer ${this.key}` }, redirect: 'manual', signal: AbortSignal.timeout(30_000) }).catch(() => null);
      if (!r) throw new Error('Hugging Face does not answer. Check your internet connection.');
      if (r.body && r.body.cancel) await r.body.cancel().catch(() => {});
      if (r.status === 401) throw new Error('Hugging Face no longer accepts your key. Import a new one in the Studio under “Models & key”.');
      if (r.status === 403) throw new Error(`This app’s model has a license you have to accept first. Open ${HF}/${repo}, sign in, accept it, then try again.`);
      const to = r.headers.get('location');
      if (r.status < 300 || r.status >= 400 || !to) throw new Error(`Hugging Face did not give a download link for ${file.split('/').pop()} (error ${r.status}).`);
      const next = new URL(to, url);
      if (next.protocol !== 'https:') break;
      if (next.hostname !== 'huggingface.co') return next.href; // the key is only ever sent to huggingface.co
      url = next.href;
    }
    throw new Error(`Hugging Face did not give a download link for ${file.split('/').pop()}.`);
  }

  /** Can this key open the licensed models of an app? */
  async checkAccess(id) {
    const repos = new Map();
    for (const m of A.get(id).models) if (m.gated && !repos.has(m.repo)) repos.set(m.repo, m);
    if (repos.size && !this.key) throw new Error('Import your Hugging Face key first.');
    const out = [];
    for (const [repo, m] of repos) out.push(await this.signed(m).then(() => ({ repo, ok: true }), (e) => ({ repo, ok: false, why: e.message })));
    return out;
  }

  // ---- files that go to the GPU
  /** Copies of the files, short enough for the app and small enough for the GPU account. */
  async prepare(app, values, { own, dir }) {
    const notes = [];
    const files = [];
    for (const input of app.inputs) {
      if (!A.FILE_TYPES.has(input.type)) continue;
      const src = values[input.id];
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new Error(`${input.label}: the file was not found.`);
      if (!EXT[input.type].test(src)) throw new Error(`${input.label}: this kind of file can’t be used here (${path.extname(src) || 'no ending'}).`);
      const size = fs.statSync(src).size;
      const lim = input.limits || {};
      let file = path.join(dir, `${files.length}-${crypto.randomUUID().slice(0, 8)}${path.extname(src).toLowerCase()}`);
      const secs = input.type === 'image' ? 0 : await this.media.length(src);
      if (lim.seconds && secs && secs < lim.seconds[0] - 0.05) throw new Error(`${input.label}: the clip is ${secs.toFixed(1)} s long; this app needs at least ${lim.seconds[0]} s.`);
      if (lim.seconds && secs > lim.seconds[1] + 0.05) {
        await this.media.trim(src, file, lim.seconds[1]);
        notes.push(`Only the first ${lim.seconds[1]} s of “${path.basename(src)}” were used.`);
      } else {
        if (own && lim.max_mb && size > lim.max_mb * 1e6) throw new Error(`${input.label}: the file is over ${lim.max_mb} MB.`);
        fs.copyFileSync(src, file);
      }
      files.push({ input, file, secs: lim.seconds ? Math.min(secs, lim.seconds[1]) : secs });
    }
    const limit = own ? Infinity : this.limit();
    const sizes = files.map((f) => fs.statSync(f.file).size);
    if (sizes.reduce((a, b) => a + b, 0) > limit) {
      // small files stay as they are; the big ones share the room that is left
      let room = limit;
      const order = files.map((f, i) => i).sort((a, b) => sizes[a] - sizes[b]);
      let left = order.length;
      for (const i of order) {
        const share = Math.floor(room / left--);
        const f = files[i];
        if (sizes[i] > share) {
          f.file = f.input.type === 'image' ? await this.media.shrinkImage(f.file, share, !!f.input.paint) : await this.media.shrinkClip(f.file, share, { secs: f.secs, kind: f.input.type });
          const now = fs.statSync(f.file).size;
          if (now > share) throw new Error(`${f.input.label}: this file is too big for a free Kaggle GPU. Use a shorter clip, or your own ComfyUI.`);
          if (f.input.type !== 'image') notes.push(`The ${f.input.type === 'video' ? 'clip' : 'sound'} was compressed from ${mb(sizes[i])} to ${mb(now)}: a Kaggle GPU job can’t carry more.`);
        }
        room -= fs.statSync(f.file).size;
      }
    }
    return { files: files.map((f) => ({ id: f.input.id, path: f.file, name: path.basename(f.file) })), notes };
  }

  /**
   * Runs an app.
   * @param {{id?:string, app:string, values:object, preset?:string, version?:'auto'|'full'|'lite'}} req
   */
  async run(req, { signal, onStage = () => {} } = {}) {
    const app = A.get(req.app);
    const cfg = this.config();
    const own = cfg.where === 'own';
    const fit = A.fitOf(app);
    const version = ['full', 'lite'].includes(req.version) ? req.version : own ? 'full' : fit.version;
    const values = A.resolveValues(app, req.values);
    const id = String(req.id || crypto.randomUUID());
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) stop();
      signal.addEventListener('abort', stop, { once: true });
    }
    this.running.set(id, ctrl);
    const dir = fs.mkdtempSync(path.join(this.tmp(), 'studio-'));
    const t0 = Date.now();
    try {
      const sent = await this.prepare(app, values, { own, dir });
      const names = Object.fromEntries(sent.files.map((f) => [f.id, f.name]));
      const { graph, files } = A.fill(app, { values: { ...values, ...names }, preset: req.preset, version });
      const made = [];
      const dest = (i, ext) => {
        const kind = (C.MIME[ext] || '').split('/')[0];
        const folder = this.out(['video', 'audio'].includes(kind) ? kind : 'image');
        fs.mkdirSync(folder, { recursive: true });
        const to = path.join(folder, `${stamp()}-${app.id}-${crypto.randomUUID().slice(0, 4)}-${i + 1}${ext}`);
        made.push(to);
        return to;
      };
      let account = 'your ComfyUI';
      if (own) await new C.OwnComfy(cfg.address).run({ graph, inputs: sent.files, dest, signal: ctrl.signal, onStage });
      else {
        const r = await this.onGpu({ app, version, graph, files, sent, signal: ctrl.signal, onStage });
        account = r.account;
        r.files.forEach((f, i) => fs.copyFileSync(f, dest(i, path.extname(f).toLowerCase())));
      }
      const item = {
        id, app: app.id, name: app.name, at: Date.now(), ms: Date.now() - t0, account, version, preset: req.preset || null, values, note: sent.notes.join(' '),
        files: made.map((f) => ({ path: f, name: path.basename(f), mime: C.MIME[path.extname(f)] || 'application/octet-stream', size: fs.statSync(f).size })),
      };
      this.save([item, ...this.library()]);
      return item;
    } catch (e) {
      throw ctrl.signal.aborted ? new Error('Stopped.') : e;
    } finally {
      if (signal) signal.removeEventListener('abort', stop);
      this.running.delete(id);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async onGpu({ app, version, graph, files, sent, signal, onStage }) {
    const gated = files.some((f) => f.gated);
    if (gated && !this.key) throw Object.assign(new Error(`${app.name} uses a licensed model. Import your own free Hugging Face key first: Studio → Models & key.`), { needsKey: true });
    const biggest = Math.max(0, ...files.map((f) => f.gb || 0));
    const peak = (((app.gb || {})[version] || {}).peak) || 0;
    for (let attempt = 0; ; attempt++) {
      // the links are made at the last moment, again for a second try
      const list = [];
      for (const { gated: g, license, ...f } of files) list.push(g ? { ...f, url: await this.signed(f) } : f);
      if (signal.aborted) throw new Error('Stopped.');
      try {
        return await this.gpu({
          title: `Studio · ${app.name}`,
          code: C.gpuCode({ graph, files: list, inputs: sent.files.map((f) => f.name), packs: app.nodes || [], needGb: Math.min(13, Math.max(4, peak + 3)) }),
          inputs: sent.files.map((f) => f.path),
          needGb: biggest > A.COLAB_FILE ? 16 : Math.min(13, Math.max(4, peak + 3)), // over 15: not on a free Colab, which has too little memory for it
        }, { signal, onStage });
      } catch (e) {
        if (!/^LINK_EXPIRED: /.test(e.message)) throw e;
        if (attempt || signal.aborted) throw new Error(e.message.replace(/^LINK_EXPIRED: /, ''));
        onStage('The download links ran out while waiting. Trying once more…');
      }
    }
  }

  stop(id) {
    const c = this.running.get(String(id));
    if (c) c.abort();
  }

  // ---- library
  get file() {
    return path.join(this.dir, 'library.json');
  }

  library() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (_) {
      return [];
    }
  }

  save(items) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items.slice(0, KEEP)));
    fs.renameSync(tmp, this.file);
  }

  /** What the page lists: results whose files are still there. */
  list() {
    return this.library().map((i) => ({ ...i, files: i.files.filter((f) => fs.existsSync(f.path)) })).filter((i) => i.files.length);
  }

  /** Takes a result out of the library. Its files go to the Recycle Bin. */
  async remove(id) {
    const items = this.library();
    const hit = items.find((i) => i.id === id);
    if (!hit) return this.list();
    for (const f of hit.files) if (fs.existsSync(f.path)) await this.trash(f.path);
    this.save(items.filter((i) => i !== hit));
    return this.list();
  }

  // ---- for Chat and Code
  /** The apps that fit some words, described for a model or a person. */
  find(query, max = 8) {
    return A.find(query, max).map((a) => ({
      app: a.id, name: a.name, makes: a.outputs[0].type, what: a.tagline, free_gpu: A.fitOf(a).level, needs_key: a.models.some((m) => m.gated && !m.optional),
      inputs: a.inputs.filter((i) => i.type !== 'seed').map((i) => ({ id: i.id, type: i.type, label: i.label, required: !!i.required || A.FILE_TYPES.has(i.type), default: i.default, ...(i.options ? { choices: i.options.slice(0, 30).map((o) => o.value) } : {}), ...(i.min !== undefined ? { min: i.min, max: i.max } : {}) })),
    }));
  }

  /**
   * "/studio relight: warm light from the left" → the app and its filled-in fields, or the apps it could mean.
   * @returns {{app:string, name:string, values:object, missing:string[]}|{choices:object[]}}
   */
  ask(text, files = []) {
    const t = text.trim().replace(/\s+/g, ' ');
    const low = t.toLowerCase();
    const named = A.load().apps.flatMap((a) => [a.name, a.id, a.id.replace(/-/g, ' ')].map((n) => ({ a, n: n.toLowerCase() })))
      .filter(({ n }) => low === n || (low.startsWith(n) && /[\s:,.]/.test(low[n.length]))).sort((x, y) => y.n.length - x.n.length)[0];
    if (!named) return { choices: (t ? A.find(t, 6) : []).map((a) => ({ app: a.id, name: a.name, what: a.tagline })) };
    const { a, n } = named;
    const values = this.quick(a.id, { prompt: t.slice(n.length).replace(/^[\s:,.]+/, ''), files });
    const missing = a.inputs.filter((i) => (A.FILE_TYPES.has(i.type) && !values[i.id]) || (i.required && !values[i.id] && !i.default)).map((i) => i.label);
    return { app: a.id, name: a.name, values, missing };
  }

  /** Puts some words and files into the fields of an app they belong to. */
  quick(id, { prompt = '', files = [], values = {} } = {}) {
    const app = A.get(id);
    const out = { ...values };
    const left = [...files];
    for (const i of app.inputs) {
      if (!A.FILE_TYPES.has(i.type) || i.paint || out[i.id]) continue;
      const at = left.findIndex((f) => EXT[i.type].test(f));
      if (at >= 0) out[i.id] = left.splice(at, 1)[0];
    }
    const texts = app.inputs.filter((i) => i.type === 'textarea' || i.type === 'text').filter((i) => !/negative/.test(i.id));
    const main = texts.find((i) => i.required) || texts.find((i) => i.type === 'textarea') || texts[0];
    if (main && prompt && !out[main.id]) out[main.id] = prompt;
    return out;
  }
}

module.exports = { StudioService, EXT };
