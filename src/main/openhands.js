'use strict';
// OpenHands (https://github.com/OpenHands/software-agent-sdk, MIT) as the coding engine of Code.
// It runs on this PC in its own Python environment, works in the project folder with PowerShell, and gets its
// model from the app's local server (your GPUs). openhands_runner.py is the program on the other side.
//
// Safety: the engine asks before every single action; decide() below says which ones go through by themselves.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { isDangerous } = require('./agent');
const { isLocal, toUrl } = require('./codeBrowser');
const studioApps = require('./studioApps');

const VERSION = '1.66.0';
const PACKAGES = [`openhands-sdk==${VERSION}`, `openhands-tools==${VERSION}`];
const LOCK_DATE = '2026-12-07'; // the other libraries as they were when this version was tested
const MIN_CONTEXT = 24_576; // its own instructions take about 10,000; with less there is no room left to work
const MAX_LOG = 400;
const IDLE_MS = 15 * 60_000;
const MODES = ['ask', 'edits', 'auto'];
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|KAGGLE/i;

/** The real location of a path, also when its last parts don't exist yet (links are followed). */
function realPath(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch (_) {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = up;
    }
  }
}
function inside(root, file) {
  const rel = path.relative(realPath(root), realPath(path.resolve(root, String(file || ''))));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * May this step run without asking?
 * @param {{mode:string, root:string, tool:string, args:object, pageUrl?:string, hosts?:Set<string>, allowAll?:boolean, denied?:object}} o
 * @returns {{ask?:boolean, why?:string, deny?:string}}
 */
function decide({ mode, root, tool, args = {}, pageUrl = '', hosts = new Set(), allowAll = false, denied = {} }) {
  const free = mode === 'auto' || allowAll;
  if (['finish', 'think', 'task_tracker'].includes(tool)) return {};
  if (tool === 'file_editor') {
    if (args.command !== 'view' && denied.write_file === 'deny') return { deny: 'Changing files is switched off in Agent permissions.' };
    if (!args.path || !inside(root, args.path)) return { ask: true, why: 'This file is outside the project folder.' };
    return args.command === 'view' || free || mode === 'edits' ? {} : { ask: true };
  }
  if (tool === 'terminal') {
    if (denied.run_command === 'deny') return { deny: 'Running commands is switched off in Agent permissions.' };
    if (isDangerous(args.command)) return { ask: true, why: 'This command can delete or change a lot. Read it carefully.' };
    return free ? {} : { ask: true };
  }
  if (tool === 'make_media') {
    if (denied.write_file === 'deny') return { deny: 'Changing files is switched off in Agent permissions.' };
    if (!args.path || !inside(root, args.path)) return { ask: true, why: 'This saves a file outside the project folder.' };
    if (args.start_image && !inside(root, args.start_image)) return { ask: true, why: `This sends a picture from outside the project folder to the GPU: ${args.start_image}` };
    return free || mode === 'edits' ? {} : { ask: true, why: 'This uses GPU time of your accounts.' };
  }
  if (tool === 'studio_app') {
    if (args.command === 'find') return {};
    if (denied.write_file === 'deny') return { deny: 'Changing files is switched off in Agent permissions.' };
    if (!args.path || !inside(root, args.path)) return { ask: true, why: 'This saves a file outside the project folder.' };
    const out = studioFiles(args).find((f) => !inside(root, f));
    if (out) return { ask: true, why: `This sends a file from outside the project folder to the GPU: ${out}` };
    return free || mode === 'edits' ? {} : { ask: true, why: 'This uses GPU time of your accounts.' };
  }
  if (tool === 'app_browser') {
    const url = args.command === 'open' ? toUrl(args.url) : pageUrl;
    if (!url || isLocal(url)) return {}; // the pages being built here (an address that can't be opened fails by itself)
    const host = new URL(url).host;
    if (args.command === 'click' || args.command === 'type') return { ask: true, why: `This acts on ${host}, a website outside this PC. If you are signed in there, it acts as you.` };
    return hosts.has(host) ? {} : { ask: true, why: `This opens or reads ${host}, a website outside this PC.` };
  }
  return { ask: true };
}

/** The inputs of a Studio app as the agent wrote them. */
function studioInputs(args) {
  const v = typeof args.inputs === 'string' ? JSON.parse(args.inputs || '{}') : args.inputs || {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('`inputs` must be a JSON object, e.g. {"image": "img/cup.png"}.');
  return v;
}
/** The files among them. Anything unclear gives none: the app then refuses to run it. */
function studioFiles(args) {
  try {
    const v = studioInputs(args);
    return studioApps.get(args.app).inputs.filter((i) => studioApps.FILE_TYPES.has(i.type) && v[i.id]).map((i) => String(v[i.id]));
  } catch (_) {
    return [];
  }
}

/** A session is called after its first request. */
function titleOf(log) {
  const first = log.find((x) => x.k === 'goal');
  const t = first ? first.text.replace(/\s+/g, ' ').trim() : '';
  return t.length > 60 ? `${t.slice(0, 59)}…` : t || 'New session';
}

class OpenHands {
  /**
   * @param {object} o
   * @param {string} o.dir                     app folder: the engine and the sessions
   * @param {(model:string)=>{baseUrl:string,key:string,context:number}} o.server  the local AI server
   * @param {import('./codeBrowser').CodeBrowser} o.browser
   * @param {(evt:object)=>void} o.emit
   * @param {()=>object} [o.denied]            tool → 'allow' | 'ask' | 'deny' (Agent permissions)
   * @param {(pid:number)=>void} [o.killTree]
   */
  constructor({ dir, server, browser, emit = () => {}, denied = () => ({}), media = null, studio = null, spawnImpl = spawn, killTree = null }) {
    Object.assign(this, { dir, server, browser, emit, denied, media, studio, spawnImpl, killTree });
    this.sessions = new Map(); // project folder → session
    this.installing = null;
  }

  // ------------------------------------------------------------ the engine
  get envDir() {
    return path.join(this.dir, 'engine');
  }
  get python() {
    return path.join(this.envDir, 'Scripts', 'python.exe');
  }

  status() {
    let version = null;
    try {
      version = JSON.parse(fs.readFileSync(path.join(this.envDir, 'installed.json'), 'utf8')).version;
    } catch (_) {
      /* not installed */
    }
    const ok = !!version && fs.existsSync(this.python);
    return { installed: ok, version: ok ? version : null, wanted: VERSION, installing: !!this.installing, minContext: MIN_CONTEXT };
  }

  /** Puts the engine in the app's own folder with uv (about 500 MB). Nothing else on the PC changes. */
  install({ findUv, onOutput = () => {} }) {
    if (!this.installing) this.installing = this.doInstall(findUv, onOutput).finally(() => (this.installing = null));
    return this.installing;
  }

  async doInstall(findUv, onOutput) {
    this.stopAll();
    const uv = await findUv(onOutput);
    fs.mkdirSync(this.dir, { recursive: true });
    const run = (args) =>
      new Promise((resolve, reject) => {
        let tail = '';
        const p = this.spawnImpl(uv, args, { windowsHide: true, env: { ...process.env, UV_NO_PROGRESS: '1' } });
        const take = (d) => {
          tail = (tail + d).slice(-4000);
          onOutput(String(d).trim().split('\n').pop().slice(0, 200));
        };
        p.stdout.on('data', take);
        p.stderr.on('data', take);
        p.on('error', reject);
        p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`OpenHands could not be installed: ${tail.trim().slice(-600) || `code ${c}`}`))));
      });
    fs.rmSync(path.join(this.envDir, 'installed.json'), { force: true });
    onOutput('Preparing Python…');
    await run(['venv', '--clear', '--python', '3.12', this.envDir]);
    onOutput('Downloading OpenHands…');
    await run(['pip', 'install', '--python', this.python, '--exclude-newer', LOCK_DATE, ...PACKAGES]);
    fs.writeFileSync(path.join(this.envDir, 'installed.json'), JSON.stringify({ version: VERSION, at: Date.now() }));
    return { ...this.status(), installing: false };
  }

  // ------------------------------------------------------------ sessions: one conversation per project folder
  folder(root) {
    return path.join(this.dir, 'sessions', crypto.createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 20));
  }

  session(root) {
    const key = path.resolve(root).toLowerCase();
    let s = this.sessions.get(key);
    if (!s) {
      s = { root: path.resolve(root), id: crypto.randomUUID(), log: [], state: 'idle', stage: null, confirm: null, allowAll: false, hosts: new Set(), proc: null, running: null, mode: 'edits', usage: null, since: 0 };
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(this.folder(root), 'session.json'), 'utf8'));
        Object.assign(s, { id: saved.id, log: saved.log || [], usage: saved.usage || null });
      } catch (_) {
        /* a new project */
      }
      this.sessions.set(key, s);
    }
    return s;
  }

  view(root) {
    const s = this.session(root);
    return { root: s.root, id: s.id, title: titleOf(s.log), log: s.log, state: s.state, confirm: s.confirm, stage: s.stage, usage: s.usage, since: s.since };
  }

  /** Every session of a project, newest first. One of them is the open one. */
  list(root) {
    const s = this.session(root);
    const all = s.log.length ? [{ id: s.id, title: titleOf(s.log), at: s.log[s.log.length - 1].at, open: true, state: s.state }] : [];
    const dir = path.join(this.folder(s.root), 'history');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      try {
        const x = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (x.log && x.log.length && x.id !== s.id) all.push({ id: x.id, title: titleOf(x.log), at: x.log[x.log.length - 1].at, open: false, state: 'idle' });
      } catch (_) {
        /* not a session */
      }
    }
    return all.sort((a, b) => b.at - a.at);
  }

  historyFile(root, id) {
    if (!/^[0-9a-f-]{36}$/.test(String(id))) throw new Error('Unknown session.');
    return path.join(this.folder(root), 'history', `${id}.json`);
  }

  /** Puts the open session aside. */
  shelve(s) {
    if (!s.log.length) return;
    const f = this.historyFile(s.root, s.id);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, this.packed(s));
  }

  /** Opens an earlier session of this project. */
  open(root, id) {
    const s = this.session(root);
    if (s.id === id) return this.view(root);
    if (s.state !== 'idle') throw new Error('OpenHands is still working in this project. Stop it first, or wait.');
    const f = this.historyFile(root, id);
    const old = JSON.parse(fs.readFileSync(f, 'utf8'));
    const next = this.replace(s, { id: old.id, log: old.log, usage: old.usage || null });
    fs.rmSync(f, { force: true });
    return this.view(next.root);
  }

  /** Deletes a session (the project's files stay as they are). */
  remove(root, id) {
    const s = this.session(root);
    const store = path.join(this.folder(root), 'engine', String(id).replace(/-/g, ''));
    const f = this.historyFile(root, id);
    if (s.id === id) {
      if (s.state !== 'idle') throw new Error('OpenHands is still working in this session. Stop it first.');
      s.log = [];
      this.replace(s, { id: crypto.randomUUID(), log: [], usage: null });
    }
    fs.rmSync(f, { force: true });
    try {
      fs.rmSync(store, { recursive: true, force: true, maxRetries: 3 });
    } catch (_) {
      /* still in use for a moment: nothing reads it again */
    }
    return this.view(root);
  }

  /** Another session takes the place of `s`, which is put aside. */
  replace(s, data) {
    clearTimeout(s.idle);
    this.halt(s);
    this.shelve(s);
    this.sessions.delete(s.root.toLowerCase());
    const fresh = Object.assign(this.session(s.root), data);
    this.save(fresh);
    return fresh;
  }

  packed(s) {
    return JSON.stringify({ id: s.id, root: s.root, log: s.log, usage: s.usage });
  }

  save(s) {
    const d = this.folder(s.root);
    fs.mkdirSync(d, { recursive: true });
    const tmp = path.join(d, 'session.json.tmp');
    fs.writeFileSync(tmp, this.packed(s));
    fs.renameSync(tmp, path.join(d, 'session.json'));
  }

  /** Tells the window what changed; a new entry is added to the conversation first. */
  push(s, entry = null) {
    if (entry && !entry.n) {
      const last = s.log[s.log.length - 1];
      entry = { n: (last ? last.n : 0) + 1, at: Date.now(), ...entry };
      s.log.push(entry);
      if (s.log.length > MAX_LOG) s.log.splice(0, s.log.length - MAX_LOG);
    }
    this.emit({ root: s.root, entry, state: s.state, confirm: s.confirm, stage: s.stage, id: s.id, title: titleOf(s.log), usage: s.usage, since: s.since });
  }

  /** Can a request be sent now? Throws what is missing. */
  check(root, model) {
    if (!this.status().installed) throw new Error('Install OpenHands first.');
    if (this.session(root).state !== 'idle') throw new Error('OpenHands is still working on this project. Stop it first, or wait.');
    const server = this.server(model);
    if (server.context < MIN_CONTEXT) throw Object.assign(new Error(`${model} is set to ${server.context} tokens of context. OpenHands needs at least ${MIN_CONTEXT}.`), { code: 'context' });
    return server;
  }

  /** Sends a request. Starts the engine when it isn't running for this project (the conversation goes on). */
  send({ root, text, model, mode }) {
    const goal = String(text || '').trim();
    if (!goal) throw new Error('Write what to build or change.');
    const server = this.check(root, model);
    const s = this.session(root);
    s.mode = MODES.includes(mode) ? mode : 'ask';
    clearTimeout(s.idle);
    const setup = JSON.stringify([model, server.baseUrl, server.key, server.context]);
    if (s.proc && s.running !== setup) this.halt(s);
    s.running = setup;
    s.state = 'working';
    s.since = Date.now();
    s.stage = s.proc ? 'Thinking…' : 'Starting OpenHands (the first start takes a minute or two)…';
    this.push(s, { k: 'goal', text: goal });
    this.save(s);
    if (!s.proc) this.start(s, model, server);
    this.write(s, { type: 'goal', text: goal });
    return this.view(root);
  }

  write(s, msg) {
    if (s.proc && s.proc.stdin.writable) s.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  start(s, model, server) {
    const store = path.join(this.folder(s.root), 'engine');
    fs.mkdirSync(store, { recursive: true });
    const runner = path.join(this.dir, 'openhands_runner.py'); // Python can't read inside the app's archive
    fs.writeFileSync(runner, fs.readFileSync(path.join(__dirname, 'openhands_runner.py')));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k)));
    Object.assign(env, { LITELLM_LOCAL_MODEL_COST_MAP: 'True', OPENHANDS_SUPPRESS_BANNER: '1', NO_COLOR: '1' });
    const proc = this.spawnImpl(this.python, ['-I', '-X', 'utf8', runner], { cwd: s.root, env, windowsHide: true });
    s.proc = proc;
    let buf = '';
    let err = '';
    proc.stdin.on('error', () => {}); // closed while writing: 'close' below reports it
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch (_) {
          /* not ours */
        }
        if (msg && s.proc === proc) this.onMessage(s, msg).catch((e) => this.finish(s, 'error', e.message));
      }
    });
    proc.stderr.on('data', (d) => (err = (err + d).slice(-6000)));
    proc.on('error', (e) => {
      if (s.proc !== proc) return;
      s.proc = null;
      this.finish(s, 'error', `OpenHands could not start: ${e.message}`);
    });
    proc.on('close', (code) => {
      if (s.proc !== proc) return;
      s.proc = null;
      this.finish(s, 'error', s.fatal || `OpenHands stopped unexpectedly (code ${code}).\n${err.trim().slice(-800)}`);
    });
    this.write(s, { model, baseUrl: server.baseUrl, key: server.key, context: server.context, root: s.root, store, session: s.id });
  }

  async onMessage(s, m) {
    if (m.type === 'fatal') s.fatal = m.error;
    if (s.state === 'idle') return; // late news of something that was stopped
    if (m.type === 'ready') {
      s.stage = 'Thinking… (a model that is not loaded yet is put on a GPU first)';
      this.push(s);
    } else if (m.type === 'action') {
      if (m.thought) this.push(s, { k: 'say', text: m.thought });
      s.stage = 'Working…';
      if (!['finish', 'think'].includes(m.tool)) return this.push(s, { k: 'step', call: m.call, tool: m.tool, args: m.args });
      const said = (m.args && (m.args.message || m.args.thought)) || '';
      if (said) this.push(s, { k: 'say', text: said, ...(m.tool === 'finish' ? { final: true } : {}) });
    } else if (m.type === 'result') {
      s.stage = 'Thinking…';
      const step = s.log.findLast((x) => x.k === 'step' && x.call === m.call && x.result === undefined);
      if (step) Object.assign(step, { result: m.text || '', ...(m.error ? { error: true } : {}), ...(m.rejected ? { rejected: true } : {}) });
      this.push(s, step || null);
    } else if (m.type === 'message') this.push(s, { k: 'say', text: m.text, final: true });
    else if (m.type === 'usage') {
      s.usage = { used: m.used, base: m.base, total: m.total, reserve: m.reserve };
      this.push(s);
    } else if (m.type === 'confirm') this.onConfirm(s, m);
    else if (m.type === 'browser') await this.onBrowser(s, m);
    else if (m.type === 'media') await this.onMedia(s, m);
    else if (m.type === 'studio') await this.onStudio(s, m);
    else if (m.type === 'done') this.finish(s, m.status, m.error);
  }

  rule(s, a) {
    return decide({ mode: s.mode, root: s.root, tool: a.tool, args: a.args, pageUrl: this.browser.url, hosts: s.hosts, allowAll: s.allowAll, denied: this.denied() });
  }

  onConfirm(s, m) {
    const rules = m.actions.map((a) => ({ a, r: this.rule(s, a) }));
    const no = rules.find((x) => x.r.deny);
    if (no) return this.write(s, { type: 'answer', id: m.id, ok: false, reason: no.r.deny });
    const asks = rules.filter((x) => x.r.ask);
    if (!asks.length) return this.write(s, { type: 'answer', id: m.id, ok: true });
    s.state = 'waiting';
    s.confirm = { id: m.id, actions: asks.map(({ a, r }) => ({ tool: a.tool, args: a.args, why: r.why || '' })) };
    this.push(s);
  }

  async onBrowser(s, m) {
    const args = m.args || {};
    // the page can have moved to another website since the question
    const allowed = !this.rule(s, { tool: 'app_browser', args }).ask || (s.pageOk && s.pageOk === this.browser.url);
    s.pageOk = null;
    let r;
    try {
      if (!allowed) throw new Error('The page changed to another website. Use `read` to continue there (the user is asked first).');
      r = { ok: true, text: await this.browser.agentDo(args) };
      const url = this.browser.url;
      if (url && !isLocal(url) && !s.hosts.has(new URL(url).host)) r = { ok: false, text: `The page is now at ${new URL(url).host}. Use \`read\` to see it (the user is asked first).` };
    } catch (e) {
      r = { ok: false, text: e.message };
    }
    this.write(s, { type: 'answer', id: m.id, ...r });
  }

  /** Makes a picture or video and saves it in the project. Stopping the session stops it too. */
  async onMedia(s, m) {
    const { proc } = s;
    const a = m.args || {};
    const ctrl = new AbortController();
    s.media = ctrl;
    let r;
    try {
      const want = a.media === 'video' ? /\.mp4$/i : /\.(png|jpe?g)$/i;
      if (!want.test(String(a.path || ''))) throw new Error(a.media === 'video' ? 'Save a video as .mp4.' : 'Save a picture as .png or .jpg.');
      const at = (p) => path.resolve(s.root, p);
      const onStage = (x) => {
        if (s.proc !== proc) return;
        s.stage = `Making the ${a.media === 'video' ? 'video' : 'picture'}: ${String(x && x.stage ? x.stage : x)}`;
        this.push(s);
      };
      const got = await this.media({ media: a.media === 'video' ? 'video' : 'image', prompt: String(a.prompt || ''), file: at(a.path), shape: a.shape, seconds: a.seconds, image: a.start_image ? at(a.start_image) : undefined }, { signal: ctrl.signal, onStage });
      r = { ok: true, text: `Saved ${inside(s.root, got.file) ? path.relative(s.root, got.file) : got.file} (${got.model}, ${got.secs} s).` };
    } catch (e) {
      r = { ok: false, text: e.message };
    }
    if (s.media === ctrl) s.media = null;
    if (s.proc === proc) this.write(s, { type: 'answer', id: m.id, ...r });
  }

  /** Finds or runs an app of the Studio; its result is saved in the project. */
  async onStudio(s, m) {
    const { proc } = s;
    const a = m.args || {};
    const ctrl = new AbortController();
    s.media = ctrl;
    let r;
    try {
      if (a.command === 'find') {
        const apps = this.studio.find(a.query || '', 4);
        r = { ok: true, text: apps.length ? JSON.stringify(apps) : 'No app fits these words. Try others, e.g. “background”, “upscale”, “product”, “music”.' };
      } else {
        const values = studioInputs(a);
        const app = studioApps.get(a.app);
        for (const i of app.inputs) if (studioApps.FILE_TYPES.has(i.type) && values[i.id]) values[i.id] = path.resolve(s.root, String(values[i.id]));
        const to = path.resolve(s.root, a.path);
        const onStage = (x) => {
          if (s.proc !== proc) return;
          s.stage = `${app.name}: ${String(x && x.stage ? x.stage : x)}`;
          this.push(s);
        };
        const item = await this.studio.run({ app: app.id, values }, { signal: ctrl.signal, onStage });
        const saved = item.files.map((f, n) => {
          const dest = `${to.slice(0, to.length - path.extname(to).length)}${n ? `-${n + 1}` : ''}${path.extname(f.path)}`;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(f.path, dest);
          return inside(s.root, dest) ? path.relative(s.root, dest) : dest;
        });
        r = { ok: true, text: `Saved ${saved.join(', ')} (${app.name}, ${Math.round(item.ms / 1000)} s).${item.note ? ` ${item.note}` : ''}` };
      }
    } catch (e) {
      r = { ok: false, text: e.message };
    }
    if (s.media === ctrl) s.media = null;
    if (s.proc === proc) this.write(s, { type: 'answer', id: m.id, ...r });
  }

  /** @param {'no'|'once'|'all'} how  all = don't ask again for normal steps in this session */
  answer(root, id, how, reason) {
    const s = this.session(root);
    if (!s.confirm || s.confirm.id !== id) return this.view(root); // already answered
    const ok = how === 'once' || how === 'all';
    if (how === 'all') s.allowAll = true;
    for (const a of ok ? s.confirm.actions : []) {
      if (a.tool !== 'app_browser') continue;
      const url = a.args.command === 'open' ? toUrl(a.args.url) : this.browser.url;
      if (url) s.hosts.add(new URL(url).host);
      s.pageOk = this.browser.url;
    }
    Object.assign(s, { confirm: null, state: 'working', stage: 'Working…' });
    this.write(s, { type: 'answer', id, ok, ...(ok ? {} : { reason: String(reason || '').trim().slice(0, 1000) }) });
    this.push(s);
    return this.view(root);
  }

  finish(s, status, error) {
    if (s.state === 'idle') return;
    Object.assign(s, { state: 'idle', confirm: null, stage: null, fatal: null });
    for (const x of s.log) if (x.k === 'step' && x.result === undefined) Object.assign(x, { result: '', rejected: true });
    this.push(s, { k: 'end', status, ...(error ? { error: String(error) } : {}) });
    this.save(s);
    s.idle = setTimeout(() => s.state === 'idle' && this.halt(s), IDLE_MS); // frees its memory
    if (s.idle.unref) s.idle.unref();
  }

  halt(s) {
    const p = s.proc;
    s.proc = null;
    if (s.media) s.media.abort();
    if (!p) return;
    if (this.killTree && p.pid) this.killTree(p.pid);
    else p.kill();
  }

  /** Stops right away, also in the middle of a command. The conversation is kept. */
  stop(root) {
    const s = this.session(root);
    this.halt(s);
    this.finish(s, 'stopped');
    return this.view(root);
  }

  /** A new session in this project. The one that was open stays in the list. */
  reset(root) {
    const s = this.session(root);
    if (s.state !== 'idle') throw new Error('OpenHands is still working in this project. Stop it first, or wait.');
    this.replace(s, { id: crypto.randomUUID(), log: [], usage: null });
    return this.view(root);
  }

  stopAll() {
    for (const s of this.sessions.values()) {
      this.halt(s);
      this.finish(s, 'stopped');
    }
  }
}

module.exports = { OpenHands, decide, inside, MIN_CONTEXT, VERSION };
