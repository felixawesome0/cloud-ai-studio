'use strict';
// ComfyUI for the rest of the app: its page, Chat ("make a video of…") and Code (the make_media tool) all come here.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./comfy');

const ART = /\b(anime|cartoon|illustration|drawing|painting|watercolou?r|sketch|digital art|concept art|fantasy art|pixel art|3d render|logo|comic|art)\b/i;
const shapeOf = (t) => (/\b(wallpaper|landscape|banner|wide|panorama|16:9|desktop|cinematic)\b/i.test(t) ? 'wide' : /\b(portrait|phone|story|poster|reel|tiktok|9:16|vertical)\b/i.test(t) ? 'tall' : null);
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

class ComfyService {
  /**
   * @param {object} o
   * @param {{get:Function,set:Function}} o.settings
   * @param {string} o.dir                         your own workflows
   * @param {(kind:'image'|'video')=>string} o.out  where the results go
   * @param {(file:string)=>string} o.compact       a copy of a picture small enough to send
   * @param {(spec:object, o:{signal?:AbortSignal,onStage?:Function})=>Promise<{files:string[],account:string}>} o.gpu
   */
  constructor(o) {
    Object.assign(this, o);
  }

  get config() {
    const c = this.settings.get('comfy') || {};
    return { where: c.where === 'own' ? 'own' : 'gpu', address: c.address || 'http://127.0.0.1:8188', image: c.image || 'auto', video: c.video || 'ltx', chat: c.chat !== false };
  }

  setConfig(patch) {
    const next = { ...this.config };
    if (patch.where) next.where = patch.where === 'own' ? 'own' : 'gpu';
    if (patch.address != null) next.address = C.ownAddress(patch.address);
    if (patch.chat != null) next.chat = !!patch.chat;
    for (const kind of ['image', 'video']) {
      if (patch[kind] == null) continue;
      const id = String(patch[kind]);
      if (!this.models(kind).some((m) => m.id === id)) throw new Error('That model is not in the list.');
      next[kind] = id;
    }
    this.settings.set({ comfy: next });
    return this.meta();
  }

  // ---- your own workflows: <dir>/<id>.json = {name, graph, links}
  file(id) {
    if (!/^[\w-]{1,60}$/.test(String(id))) throw new Error('Workflow not found.');
    return path.join(this.dir, `${id}.json`);
  }

  load(id) {
    const f = this.file(id);
    if (!fs.existsSync(f)) throw new Error('This workflow is no longer there. Choose another model on the ComfyUI page.');
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  }

  save(id, w) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file(id), JSON.stringify(w));
  }

  workflows() {
    const out = [];
    for (const f of fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((x) => x.endsWith('.json')) : []) {
      try {
        const id = f.slice(0, -5);
        const w = this.load(id);
        const r = C.readWorkflow(JSON.stringify(w.graph));
        out.push({ id, name: w.name, kind: r.kind, needsImage: r.needsImage, files: r.files.map((x) => ({ ...x, link: (w.links || {})[x.name] || '' })) });
      } catch (_) {
        /* a damaged file is left out */
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  add(file) {
    if (fs.statSync(file).size > 5 * 1024 * 1024) throw new Error('This file is too big for a workflow.');
    const { graph } = C.readWorkflow(fs.readFileSync(file, 'utf8'));
    this.save(crypto.randomUUID().slice(0, 12), { name: path.basename(file, path.extname(file)).slice(0, 80), graph, links: {} });
    return this.meta();
  }

  remove(id) {
    fs.rmSync(this.file(id), { force: true });
    const c = this.config;
    if (c.image === `wf:${id}`) c.image = 'auto';
    if (c.video === `wf:${id}`) c.video = 'ltx';
    this.settings.set({ comfy: c });
    return this.meta();
  }

  link(id, name, url) {
    const w = this.load(id);
    if (url) C.parseLink(url);
    this.save(id, { ...w, links: { ...w.links, [String(name)]: String(url || '').trim() } });
    return this.meta();
  }

  models(kind) {
    const own = this.workflows().filter((w) => w.kind === kind).map((w) => ({ id: `wf:${w.id}`, label: w.name, needsImage: w.needsImage }));
    const built = Object.entries(C.PRESETS).filter(([, p]) => p.kind === kind).map(([id, p]) => ({ id, label: p.label }));
    return [...(kind === 'image' ? [{ id: 'auto', label: 'Automatic (photo or art)' }] : []), ...built, ...own];
  }

  meta() {
    return { config: this.config, version: C.VERSION, image: this.models('image'), video: this.models('video'), workflows: this.workflows() };
  }

  check(address) {
    return new C.OwnComfy(address || this.config.address).check();
  }

  /**
   * Makes pictures or a video.
   * @param {{kind:'image'|'video', prompt:string, model?:string, negative?:string, shape?:string, seconds?:number, n?:number, seed?:number, image?:string}} req
   */
  async run(req, { signal, onStage = () => {} } = {}) {
    const cfg = this.config;
    const kind = req.kind === 'video' ? 'video' : 'image';
    const prompt = String(req.prompt || '');
    let model = req.model || cfg[kind];
    if (model === 'auto') model = ART.test(prompt) ? 'art' : 'photo';
    const t0 = Date.now();
    let pic = null;
    if (req.image) {
      if (!fs.existsSync(req.image)) throw new Error('The start picture was not found.');
      pic = this.compact(req.image);
    }
    try {
      const wf = model.startsWith('wf:') ? this.load(model.slice(3)) : null;
      const p = C.plan({ ...req, kind, prompt, preset: model, workflow: wf && wf.graph, links: wf && wf.links, shape: req.shape || shapeOf(prompt), image: pic });
      const files = [];
      const dest = (i, ext) => {
        const k = (C.MIME[ext] || '').startsWith('video/') ? 'video' : 'image';
        fs.mkdirSync(this.out(k), { recursive: true });
        const to = path.join(this.out(k), `${stamp()}-comfy-${crypto.randomUUID().slice(0, 4)}-${i + 1}${ext}`);
        files.push(to);
        return to;
      };
      let account;
      if (cfg.where === 'own') {
        account = 'your ComfyUI';
        await new C.OwnComfy(cfg.address).run({ graph: p.graph, image: pic, imageName: p.imageName, dest, signal, onStage });
      } else {
        const r = await this.gpu({ title: `ComfyUI · ${kind === 'video' ? 'video' : 'picture'}`, code: C.gpuCode({ graph: p.graph, files: p.files(), imageName: p.imageName, needGb: p.needGb }), inputs: pic ? [pic] : [], needGb: p.needGb }, { signal, onStage });
        account = r.account;
        r.files.forEach((f, i) => fs.copyFileSync(f, dest(i, path.extname(f).toLowerCase())));
      }
      return { files: files.map((f) => ({ path: f, name: path.basename(f), mime: C.MIME[path.extname(f)] || 'application/octet-stream', size: fs.statSync(f).size, seed: p.seed })), account, ms: Date.now() - t0, model: `ComfyUI · ${wf ? wf.name : p.label}`, seed: p.seed };
    } finally {
      if (pic) fs.rmSync(pic, { force: true });
    }
  }
}

/** The useful part of a failed GPU job's report. */
function jobError(text) {
  const t = String(text || '');
  const m = [...t.matchAll(/^RuntimeError: ([\s\S]*?)(?=\n\S*(?:Error|Exception): |\n\nDuring |\n\nThe above |$(?![\s\S]))/gm)].pop();
  const msg = m ? m[1].trim() : t.slice(-800);
  return Object.assign(new Error(msg.replace(/^COMFY_SETUP: /, '')), { comfySetup: /^COMFY_SETUP: /.test(msg) });
}

module.exports = { ComfyService, jobError, shapeOf };
