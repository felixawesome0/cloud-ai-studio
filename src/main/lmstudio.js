'use strict';
// LM Studio integration.
//
// LM Studio runs GGUF models on this PC's GPU and serves them on an OpenAI-compatible
// server (default http://127.0.0.1:1234). Colab Connect:
//   * detects the LM Studio install, its `lms` CLI, its downloaded models and its server,
//   * can run those same GGUF models on the Colab GPU (llama.cpp, the engine LM Studio uses),
//   * can answer with LM Studio on this PC when no Colab runtime is available (fallback),
//   * can serve Colab on LM Studio's port so apps set up for LM Studio work unchanged.

//
// Bionic (by Element Labs, the makers of LM Studio) is the same engine with a new app: same data home
// (~/.lmstudio, or wherever ~/.lmstudio-home-pointer points), same models folder, same server on
// port 1234, and its own bundled `lms.exe`. Everything here works for both.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const PRODUCTS = [
  { id: 'bionic', name: 'Bionic', exeName: 'Bionic.exe', dirs: ['Bionic'], bundledLms: ['resources', 'app', '.webpack-bionic', 'lms.exe'], match: /^Bionic\b/i },
  { id: 'lmstudio', name: 'LM Studio', exeName: 'LM Studio.exe', dirs: ['LM Studio', 'lm-studio'], bundledLms: ['resources', 'app', '.webpack', 'lms.exe'], match: /^LM Studio\b/i },
];

const DEFAULTS = {
  fallback: false, // cloud-only by default: answer on this PC (Bionic / LM Studio) only if you switch it on
  compatPort: false, // serve Colab on LM Studio's port when LM Studio's server is off
  compatPortNumber: 1234,
  serverUrl: 'http://127.0.0.1:1234',
  exe: null, // set when the user locates LM Studio by hand
  autoAdd: true, // offer every model downloaded in Bionic / LM Studio on Colab automatically
  preload: true, // when a model is loaded in Bionic / LM Studio, load it on a Colab GPU too
  seen: [], // model files already handled by autoAdd (a model you remove stays removed)
};

const SPLIT = /-\d{5}-of-\d{5}\.gguf$/i;

/**
 * The engine's data home, resolved the way LM Studio and Bionic resolve it:
 * ~/.lmstudio-home-pointer (contains a path) → ~/.cache/lm-studio → ~/.lmstudio
 */
function dataHomes(home = os.homedir(), exists = fs.existsSync, readFile = fs.readFileSync) {
  const homes = [];
  try {
    const ptr = path.join(home, '.lmstudio-home-pointer');
    if (exists(ptr)) {
      const p = String(readFile(ptr, 'utf8')).trim();
      if (p) homes.push(p);
    }
  } catch (_) {
    /* unreadable pointer */
  }
  homes.push(path.join(home, '.cache', 'lm-studio'), path.join(home, '.lmstudio'));
  return [...new Set(homes)];
}

function candidates(env = process.env, home = os.homedir(), exists = fs.existsSync) {
  const la = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const homes = dataHomes(home, exists);
  const exe = {};
  for (const p of PRODUCTS) {
    exe[p.id] = p.dirs.flatMap((d) => [path.join(la, 'Programs', d, p.exeName), path.join(pf, d, p.exeName)]);
  }
  exe.lmstudio.push(path.join(la, 'LM-Studio', 'LM Studio.exe'));
  return {
    exe,
    homes,
    lms: homes.map((h) => path.join(h, 'bin', 'lms.exe')),
    modelDirs: homes.map((h) => path.join(h, 'models')),
    settings: homes.map((h) => path.join(h, 'settings.json')),
  };
}

/** Parses `reg query ...\Uninstall /s` output into entries. */
function parseUninstall(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      cur = { key: line.trim() };
      out.push(cur);
      continue;
    }
    const m = /^\s+(\S[^\t]*?)\s{2,}REG_(?:SZ|EXPAND_SZ)\s{2,}(.*)$/.exec(line);
    if (m && cur) cur[m[1].trim()] = m[2].trim();
  }
  return out.filter((e) => e.DisplayName);
}

const run = (file, args, timeout = 8000) =>
  new Promise((resolve) => execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout))));

/** Windows-only extras: installed apps from the uninstall registry, running processes, graphics cards. */
async function detectSystem({ runImpl = run, platform = process.platform } = {}) {
  if (platform !== 'win32') return { registry: [], running: [], gpus: [] };
  const keys = ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'];
  const [r1, r2, tasks, gpuJson] = await Promise.all([
    runImpl('reg', ['query', keys[0], '/s']),
    runImpl('reg', ['query', keys[1], '/s']),
    runImpl('tasklist', ['/FO', 'CSV', '/NH']),
    runImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress'], 15000),
  ]);
  const registry = parseUninstall(`${r1}\n${r2}`).filter((e) => PRODUCTS.some((p) => p.match.test(e.DisplayName)));
  const running = PRODUCTS.filter((p) => new RegExp(`^"${p.exeName.replace('.', '\\.')}"`, 'im').test(tasks)).map((p) => p.id);
  return { registry, running, gpus: parseGpus(gpuJson) };
}

/** Classifies graphics adapters: a "dedicated" GPU is NVIDIA, AMD Radeon (not integrated) or Intel Arc. */
function parseGpus(json) {
  let list = [];
  try {
    const j = JSON.parse(json || '[]');
    list = Array.isArray(j) ? j : [j];
  } catch (_) {
    return [];
  }
  return list
    .filter((g) => g && g.Name)
    .map((g) => {
      const name = String(g.Name);
      const dedicated = /NVIDIA|GeForce|Quadro|RTX|Tesla|Radeon RX|Radeon Pro|Intel\(R\) Arc|Arc A\d/i.test(name) && !/Radeon\(TM\) Graphics|Vega \d+ Graphics/i.test(name);
      const virtual = /Microsoft Basic|Remote Display|Hyper-V|VMware|VirtualBox|Parsec|Citrix/i.test(name);
      return { name, dedicated: dedicated && !virtual, virtual };
    });
}

/** LM Studio lets users move the models folder; it is stored as "downloadsFolder" in settings.json. */
function customModelDirs(settingsFiles, readFile = fs.readFileSync) {
  const out = [];
  for (const f of settingsFiles) {
    try {
      const j = JSON.parse(readFile(f, 'utf8'));
      if (typeof j.downloadsFolder === 'string' && j.downloadsFolder) out.push(j.downloadsFolder);
    } catch (_) {
      /* not there */
    }
  }
  return out;
}

/**
 * Reads a GGUF file's header (metadata only, never tensor data) to tell real models from helper files
 * such as speculative-decoding drafts / MTP heads and vision projectors, which can't chat on their own.
 */
const ggufCache = new Map(); // path|size|mtime -> info
function readGgufInfo(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (_) {
    return null;
  }
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (ggufCache.has(key)) return ggufCache.get(key);
  let info = null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, 24 * 1024 * 1024); // header incl. tokenizer fits well within this
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    if (buf.toString('ascii', 0, 4) !== 'GGUF') throw new Error('not gguf');
    let o = 8;
    const u32 = () => ((o += 4), buf.readUInt32LE(o - 4));
    const u64 = () => ((o += 8), Number(buf.readBigUInt64LE(o - 8)));
    const str = () => {
      const n = u64();
      o += n;
      return buf.toString('utf8', o - n, o);
    };
    const sizes = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    const val = (t) => {
      if (t === 8) return str();
      if (t === 9) {
        const at = u32();
        const n = u64();
        if (at === 8) for (let i = 0; i < n; i++) str();
        else o += n * sizes[at];
        return undefined;
      }
      const at = o;
      o += sizes[t];
      if (t === 4) return buf.readUInt32LE(at);
      if (t === 10) return Number(buf.readBigUInt64LE(at));
      return undefined;
    };
    const nTensors = Number(buf.readBigUInt64LE(8));
    o = 16;
    const nKv = u64();
    const kv = {};
    for (let i = 0; i < nKv && o < len; i++) {
      const k = str();
      const v = val(u32());
      if (/^general\.(architecture|type|description|name|size_label)$|\.block_count$/.test(k)) kv[k] = v;
    }
    const arch = kv['general.architecture'] || null;
    const desc = String(kv['general.description'] || '');
    const type = String(kv['general.type'] || 'model');
    let helper = null;
    if (type !== 'model' || arch === 'clip') helper = `This is a ${type === 'model' ? 'vision add-on' : type} file, not a chat model.`;
    else if (/\b(draft|speculative|mtp|nextn)\b/i.test(desc) || nTensors < 60) {
      helper = 'This is a speed-up helper ("draft"/MTP) for a bigger model, not a full chat model. Download the main model file in Bionic / LM Studio.';
    }
    info = { arch, nTensors, sizeLabel: kv['general.size_label'] || null, description: desc.slice(0, 200), helper };
  } catch (_) {
    info = { arch: null, nTensors: null, helper: null, unreadable: true };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  ggufCache.set(key, info);
  return info;
}

/** Rough GPU fit for llama.cpp with every layer on the GPU (weights + KV cache + overhead). */
function gpuFit(sizeBytes) {
  const needGb = (sizeBytes * 1.15) / 1e9 + 1.2;
  if (needGb <= 14.5) return { fit: 'colab', needGb, label: 'Fits a Colab T4 (15 GB)' };
  if (needGb <= 29) return { fit: 'kaggle', needGb, label: 'Too big for one T4: runs on Kaggle T4 ×2 only' };
  return { fit: 'none', needGb, label: 'Too big for free GPUs' };
}

/** Finds GGUF models in LM Studio's layout: <models>/<publisher>/<repo>/<file>.gguf (publisher/repo = Hugging Face repo). */
function scanModels(dir) {
  const found = [];
  const walk = (d, depth) => {
    if (depth > 4 || found.length > 500) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/\.gguf$/i.test(e.name) && !/^mmproj/i.test(e.name)) {
        const rel = path.relative(dir, p).split(path.sep);
        if (rel.length < 3) continue;
        let size = 0;
        try {
          size = fs.statSync(p).size;
        } catch (_) {
          /* ignore */
        }
        const split = SPLIT.test(e.name);
        if (split && !/-00001-of-/i.test(e.name)) continue; // list a split model once
        const meta = readGgufInfo(p) || {};
        found.push({
          arch: meta.arch || null,
          helper: meta.helper || null,
          fit: gpuFit(split ? size * Number((/-of-(\d{5})/.exec(e.name) || [0, 1])[1]) : size),
          id: modelId(e.name),
          file: e.name,
          path: p,
          size,
          publisher: rel[0],
          repo: rel[1],
          hfRepo: `${rel[0]}/${rel[1]}`,
          split,
        });
      }
    }
  };
  walk(dir, 0);
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

const modelId = (file) => file.replace(SPLIT, '').replace(/\.gguf$/i, '');

/**
 * Finds Bionic and/or LM Studio, the shared `lms` CLI, the models folders and the GGUF models.
 * @param {object} o
 * @param {Array} [o.registry]  entries from detectSystem() (uninstall registry)
 */
function detectInstall({ env = process.env, home = os.homedir(), exists = fs.existsSync, extraExe = null, registry = [] } = {}) {
  const c = candidates(env, home, exists);
  const apps = [];
  for (const p of PRODUCTS) {
    const fromReg = registry
      .filter((e) => p.match.test(e.DisplayName))
      .flatMap((e) => [e.InstallLocation && path.join(e.InstallLocation, p.exeName), e.DisplayIcon && e.DisplayIcon.replace(/^"|"?,\d+$|"$/g, '')])
      .filter((x) => x && x.toLowerCase().endsWith(p.exeName.toLowerCase()));
    const userPick = extraExe && path.basename(extraExe).toLowerCase() === p.exeName.toLowerCase() ? [extraExe] : [];
    const exe = [...userPick, ...fromReg, ...c.exe[p.id]].find((x) => exists(x));
    if (exe) {
      const reg = registry.find((e) => p.match.test(e.DisplayName));
      apps.push({ id: p.id, name: p.name, exe, version: (reg && reg.DisplayVersion) || null, bundledLms: path.join(path.dirname(exe), ...p.bundledLms) });
    }
  }
  if (extraExe && !apps.some((a) => a.exe === extraExe) && exists(extraExe)) apps.push({ id: 'custom', name: path.basename(extraExe, '.exe'), exe: extraExe, version: null, bundledLms: null });
  // Prefer Bionic (the newer app) as the one we open; the CLI can come from the data home or the app bundle.
  const exe = apps.length ? apps[0].exe : null;
  const lms = [...c.lms, ...apps.map((a) => a.bundledLms).filter(Boolean)].find((p) => exists(p)) || null;
  const dirs = [...new Set([...customModelDirs(c.settings), ...c.modelDirs])].filter((d) => exists(d));
  const models = [];
  const seen = new Set();
  for (const d of dirs)
    for (const m of scanModels(d))
      if (!seen.has(m.path)) {
        seen.add(m.path);
        models.push(m);
      }
  const dataHome = c.homes.find((h) => exists(h)) || null;
  return { installed: !!(exe || lms || dirs.length), apps, exe, lms, home: dataHome, modelDirs: dirs, models };
}

/** Asks LM Studio's server which models it offers. */
async function pingServer(baseUrl, fetchImpl = fetch, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/v1/models`, { signal: ctrl.signal, headers: { 'X-Colab-Connect-Hop': '1' } });
    if (!res.ok) return { running: false };
    const j = await res.json();
    if (j && j.service === 'colab-connect') return { running: false, isUs: true };
    return { running: true, models: ((j && j.data) || []).map((m) => m.id) };
  } catch (_) {
    return { running: false };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Which models are loaded right now. LM Studio / Bionic's REST API (/api/v0/models) reports
 * state "loaded" | "not-loaded" per model; older versions without it report nothing (→ []).
 */
async function loadedOnServer(baseUrl, fetchImpl = fetch, timeoutMs = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/v0/models`, { signal: ctrl.signal, headers: { 'X-Colab-Connect-Hop': '1' } });
    if (!res.ok) return [];
    const j = await res.json();
    return ((j && j.data) || []).filter((m) => m.state === 'loaded' && (!m.type || m.type === 'llm' || m.type === 'vlm')).map((m) => m.id);
  } catch (_) {
    return [];
  } finally {
    clearTimeout(t);
  }
}

const norm = (s) => String(s || '').toLowerCase().replace(/\.gguf$/, '').replace(/-gguf$/, '').replace(/[^a-z0-9]/g, '');

/** Does a server model id ("qwen3-8b", "lmstudio-community/qwen3-8b-gguf", …) refer to this local file? */
function sameModel(id, m) {
  const a = norm(String(id).split('/').pop());
  if (!a) return false;
  const repo = norm(m.repo);
  const file = norm(m.id);
  return a === repo || a === file || (a.length >= 6 && (repo.startsWith(a) || file.startsWith(a) || a.startsWith(repo)));
}

/** Picks the LM Studio model that best matches what the client asked for. */
function pickLocalModel(requested, ids) {
  if (!ids || !ids.length) return requested || undefined;
  if (!requested) return ids[0];
  const r = String(requested).toLowerCase();
  const tail = r.split('/').pop().replace(/\.gguf$/, '');
  return (
    ids.find((i) => i.toLowerCase() === r) ||
    ids.find((i) => i.toLowerCase().split('/').pop() === tail) ||
    ids.find((i) => i.toLowerCase().includes(tail) || tail.includes(i.toLowerCase().split('/').pop())) ||
    ids[0]
  );
}

class LmStudio {
  constructor({ settings, fetchImpl = (...a) => fetch(...a), env = process.env, spawnImpl = spawn, systemImpl = detectSystem }) {
    this.settings = settings;
    this.fetch = fetchImpl;
    this.env = env;
    this.spawn = spawnImpl;
    this.systemImpl = systemImpl;
    this.install = { installed: false, apps: [], models: [], modelDirs: [] };
    this.system = { registry: [], running: [], gpus: [] };
    this.server = { running: false };
    this.checkedAt = null;
  }

  get config() {
    return { ...DEFAULTS, ...(this.settings.get('lmstudio') || {}) };
  }

  setConfig(patch) {
    const c = this.config;
    if (typeof patch.fallback === 'boolean') c.fallback = patch.fallback;
    if (typeof patch.compatPort === 'boolean') c.compatPort = patch.compatPort;
    if (patch.compatPortNumber !== undefined) {
      const n = Number(patch.compatPortNumber);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error('Port must be between 1024 and 65535.');
      c.compatPortNumber = n;
    }
    if (typeof patch.serverUrl === 'string') {
      const u = new URL(patch.serverUrl);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('LM Studio must be on this PC (127.0.0.1).');
      c.serverUrl = `${u.protocol}//${u.host}`;
    }
    if (patch.exe !== undefined) c.exe = patch.exe;
    if (typeof patch.autoAdd === 'boolean') c.autoAdd = patch.autoAdd;
    if (typeof patch.preload === 'boolean') c.preload = patch.preload;
    if (Array.isArray(patch.seen)) c.seen = patch.seen.slice(-2000);
    this.settings.set({ lmstudio: c });
    return c;
  }

  /**
   * Detection. `system` re-reads the registry, running apps and graphics cards (slow-ish: startup and
   * Refresh only); `rescan` re-reads the models folder (cheap: every poll, so new downloads appear).
   */
  async refresh({ rescan = true, system = rescan } = {}) {
    if (system) {
      try {
        this.system = await this.systemImpl();
      } catch (_) {
        /* keep previous */
      }
    }
    if (rescan) this.install = detectInstall({ env: this.env, extraExe: this.config.exe, registry: this.system.registry });
    this.server = await pingServer(this.config.serverUrl, this.fetch);
    if (this.server.running) this.server.loaded = await loadedOnServer(this.config.serverUrl, this.fetch);
    this.checkedAt = Date.now();
    return this.status();
  }

  /** Local model files that are currently loaded in Bionic / LM Studio. */
  loadedLocalModels() {
    const ids = (this.server && this.server.loaded) || [];
    return (this.install.models || []).filter((m) => ids.some((id) => sameModel(id, m)));
  }

  status() {
    const c = this.config;
    const gpus = this.system.gpus || [];
    return {
      ...this.install,
      apps: (this.install.apps || []).map((a) => ({ ...a, running: (this.system.running || []).includes(a.id) })),
      productName: (this.install.apps || []).map((a) => a.name).join(' + ') || 'LM Studio / Bionic',
      gpus,
      hasDedicatedGpu: gpus.length ? gpus.some((g) => g.dedicated) : null,
      loadedLocal: this.loadedLocalModels().map((m) => m.path),
      server: { ...this.server, url: c.serverUrl },
      config: c,
      checkedAt: this.checkedAt,
    };
  }

  findModel(p) {
    return this.install.models.find((m) => m.path === p) || null;
  }

  /** Opens Bionic / LM Studio (a specific one by id, else the first found). */
  open(id) {
    const app = (this.install.apps || []).find((a) => a.id === id) || (this.install.apps || [])[0];
    const exe = app && app.exe;
    if (!exe) throw new Error('Bionic / LM Studio was not found. Use "Locate app…".');
    const child = this.spawn(exe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(exe) });
    if (child.unref) child.unref();
  }

  /** Starts LM Studio's server with its `lms` CLI and waits until it answers. */
  async startServer(waitMs = 20_000) {
    if (!this.install.lms) throw new Error('The "lms" command was not found. Start the server inside Bionic / LM Studio (Developer → Start server).');
    const port = new URL(this.config.serverUrl).port || '1234';
    const child = this.spawn(this.install.lms, ['server', 'start', '--port', String(port)], { detached: true, stdio: 'ignore', windowsHide: true });
    if (child.unref) child.unref();
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1000));
      this.server = await pingServer(this.config.serverUrl, this.fetch);
      if (this.server.running) return this.status();
    }
    throw new Error('The local server did not start. Open Bionic / LM Studio and start it from the Developer tab.');
  }

  /**
   * Answers a chat request with LM Studio on this PC. Returns the same shape as a Colab chat job:
   * { text, finish_reason, prompt_tokens, completion_tokens }.
   */
  async complete({ requestedModel, messages, payload }) {
    let st = await pingServer(this.config.serverUrl, this.fetch);
    if (!st.running && this.install.lms) {
      try {
        st = (await this.startServer()).server;
      } catch (_) {
        /* reported below */
      }
    }
    this.server = st;
    if (!st.running) {
      const e = new Error(`No Colab runtime is available, and the Bionic / LM Studio server is not running at ${this.config.serverUrl}.`);
      e.status = 503;
      throw e;
    }
    const model = pickLocalModel(requestedModel, st.models);
    const res = await this.fetch(`${this.config.serverUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Colab-Connect-Hop': '1' },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: payload.max_tokens,
        temperature: payload.temperature,
        top_p: payload.top_p,
        stop: payload.stop && payload.stop.length ? payload.stop : undefined,
        // the other sampling settings, in LM Studio's names
        ...(payload.top_k != null ? { top_k: payload.top_k } : {}),
        ...(payload.min_p != null ? { min_p: payload.min_p } : {}),
        ...(payload.repeat_penalty != null ? { repeat_penalty: payload.repeat_penalty } : {}),
        ...(payload.presence_penalty != null ? { presence_penalty: payload.presence_penalty } : {}),
        ...(payload.frequency_penalty != null ? { frequency_penalty: payload.frequency_penalty } : {}),
        ...(payload.seed != null ? { seed: payload.seed } : {}),
        ...(payload.json_schema != null ? { response_format: { type: 'json_schema', json_schema: { name: 'reply', schema: payload.json_schema, strict: true } } } : {}),
        stream: false,
      }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(`LM Studio: ${(j.error && (j.error.message || j.error)) || `HTTP ${res.status}`}`);
      e.status = 502;
      throw e;
    }
    const c = (j.choices || [])[0] || {};
    return {
      text: (c.message && c.message.content) || c.text || '',
      reasoning: (c.message && (c.message.reasoning_content || c.message.reasoning)) || '',
      finish_reason: c.finish_reason || 'stop',
      prompt_tokens: (j.usage && j.usage.prompt_tokens) || 0,
      completion_tokens: (j.usage && j.usage.completion_tokens) || 0,
      model,
    };
  }
}

/** Converts a detected LM Studio model to an entry for "Models served to apps". */
function toGatewayModel(m) {
  return { id: m.id, type: 'chat', engine: 'gguf', hf: m.hfRepo, file: m.file, source: 'lmstudio', ...(m.fit ? { needGb: Math.round(m.fit.needGb * 10) / 10 } : {}) };
}

/** Checks the GGUF file is downloadable from Hugging Face (the Colab runtime downloads it from there). */
async function checkOnHuggingFace(m, fetchImpl = fetch) {
  const url = `https://huggingface.co/${m.hfRepo.split('/').map(encodeURIComponent).join('/')}/resolve/main/${encodeURIComponent(m.file)}`;
  try {
    const res = await fetchImpl(url, { method: 'HEAD', redirect: 'manual' });
    if (res.status >= 200 && res.status < 400) return { ok: true };
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'gated or private on Hugging Face (add an HF_TOKEN secret in Colab)' };
    return { ok: false, reason: 'not found on Hugging Face (probably imported by hand into LM Studio)' };
  } catch (e) {
    return { ok: false, reason: `could not reach Hugging Face (${e.message})` };
  }
}

module.exports = {
  LmStudio,
  loadedOnServer,
  sameModel,
  readGgufInfo,
  gpuFit,
  detectInstall,
  detectSystem,
  parseUninstall,
  parseGpus,
  dataHomes,
  scanModels,
  pingServer,
  pickLocalModel,
  toGatewayModel,
  checkOnHuggingFace,
  candidates,
  modelId,
  PRODUCTS,
  DEFAULTS,
};
