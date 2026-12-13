'use strict';
// Craft Anything connector: makes Colab Connect one of Craft Anything's AI backends, so Craft Anything can
// build applications with your models (Colab / Kaggle GPUs, the GPU pool, or the local model).
//
// Craft Anything keeps its AI backends in %APPDATA%\craft-anything\config.toml:
//
//   [[ai.backends]]
//   enabled = true
//   kind = "openai_compatible"        (its other kinds: anthropic, openai, openrouter, agent_cli)
//   model = "<model id>"
//   name = "Colab Connect"
//   base_url = "http://127.0.0.1:8765/k/<key>/v1"
//
//   [ai.roles]
//   builder = "Colab Connect"         (optional: the backend Craft Anything builds apps with)
//
// The key is in the address because Craft Anything keeps API keys in the Windows credential store, which this
// app doesn't write to. The config is backed up before every change, and only our own block is touched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const NAME = 'Colab Connect';
const configPath = () => path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'craft-anything', 'config.toml');
const EXE_PLACES = () => [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Craft Anything', 'craft-anything.exe'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Craft Anything', 'craft-anything.exe')];

const tomlStr = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
const unq = (v) => {
  const t = String(v || '').trim();
  if (/^".*"$/.test(t)) return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  if (/^'.*'$/.test(t)) return t.slice(1, -1);
  return t;
};

/** Splits a TOML file into header-led sections (keeps every line, so writing back changes nothing else). */
function sections(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [{ header: null, lines: [] }];
  for (const l of lines) {
    const h = /^\s*(\[\[?[^\]]+\]\]?)\s*(#.*)?$/.exec(l);
    if (h) out.push({ header: h[1].replace(/\s+/g, ''), lines: [l] });
    else out[out.length - 1].lines.push(l);
  }
  return out;
}

const keyOf = (sec, k) => {
  for (const l of sec.lines) {
    const m = new RegExp(`^\\s*${k}\\s*=\\s*(.+?)\\s*(#.*)?$`).exec(l);
    if (m) return unq(m[1]);
  }
  return null;
};

/** The AI backends and roles in a Craft Anything config. */
function parse(text) {
  const secs = sections(text);
  const backends = secs.filter((s) => s.header === '[[ai.backends]]').map((s) => ({ name: keyOf(s, 'name'), kind: keyOf(s, 'kind'), model: keyOf(s, 'model'), base_url: keyOf(s, 'base_url'), enabled: keyOf(s, 'enabled') !== 'false' }));
  const roles = secs.find((s) => s.header === '[ai.roles]');
  const roleMap = {};
  if (roles) for (const l of roles.lines.slice(1)) {
    const m = /^\s*([\w-]+)\s*=\s*(.+?)\s*(#.*)?$/.exec(l);
    if (m) roleMap[m[1]] = unq(m[2]);
  }
  return { backends, roles: roleMap };
}

/** The config with our backend block set (or removed when backend is null), and the builder role set if asked. */
function edit(text, { backend = null, builder } = {}) {
  let secs = sections(text);
  const ours = (s) => s.header === '[[ai.backends]]' && keyOf(s, 'name') === NAME;
  // our block: replaced in place, else added right after the last backend
  const block = backend
    ? { header: '[[ai.backends]]', lines: ['[[ai.backends]]', 'enabled = true', 'kind = "openai_compatible"', `model = ${tomlStr(backend.model || '')}`, `name = ${tomlStr(NAME)}`, `base_url = ${tomlStr(backend.base_url)}`, ''] }
    : null;
  const at = secs.findIndex(ours);
  secs = secs.filter((s) => !ours(s));
  if (block) {
    let idx = at >= 0 ? at : -1;
    if (idx < 0) {
      const lastBackend = secs.map((s) => s.header).lastIndexOf('[[ai.backends]]');
      if (lastBackend >= 0) idx = lastBackend + 1;
      else {
        const ai = secs.findIndex((s) => s.header === '[ai]');
        idx = ai >= 0 ? ai + 1 : secs.length;
      }
    }
    // keep a blank line before the next header
    const prev = secs[idx - 1];
    if (prev && prev.lines.length && prev.lines[prev.lines.length - 1].trim() !== '') prev.lines.push('');
    secs.splice(idx, 0, block);
  }
  if (builder !== undefined) {
    let roles = secs.find((s) => s.header === '[ai.roles]');
    if (!roles) {
      roles = { header: '[ai.roles]', lines: ['[ai.roles]', ''] };
      const lastAi = secs.map((s) => /^\[\[?ai\./.test(s.header || '') || s.header === '[ai]').lastIndexOf(true);
      secs.splice(lastAi + 1, 0, roles);
    }
    const i = roles.lines.findIndex((l) => /^\s*builder\s*=/.test(l));
    if (builder === null) {
      if (i >= 0) roles.lines.splice(i, 1);
    } else if (i >= 0) roles.lines[i] = `builder = ${tomlStr(builder)}`;
    else roles.lines.splice(1, 0, `builder = ${tomlStr(builder)}`);
  }
  return secs.map((s) => s.lines.join('\n')).join('\n');
}

function running() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq craft-anything.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
    return /craft-anything\.exe/i.test(out);
  } catch (_) {
    return false;
  }
}

class CraftAnything {
  /**
   * @param {object} o
   * @param {{get,set}} o.settings     remembers the builder role we replaced
   * @param {string} [o.config]
   * @param {() => boolean} [o.isRunning]
   */
  constructor({ settings, config = configPath(), isRunning = running }) {
    Object.assign(this, { settings, config, isRunning });
  }

  status() {
    const installed = fs.existsSync(this.config) || EXE_PLACES().some((p) => fs.existsSync(p));
    if (!fs.existsSync(this.config)) return { installed, configured: false, connected: false, running: installed && this.isRunning(), backends: [], config: this.config };
    const c = parse(fs.readFileSync(this.config, 'utf8'));
    const ours = c.backends.find((b) => b.name === NAME);
    return {
      installed: true,
      configured: true,
      running: this.isRunning(),
      connected: !!ours,
      model: ours ? ours.model : null,
      baseUrl: ours ? String(ours.base_url || '').replace(/\/k\/[^/]+/, '/k/•••') : null,
      builder: c.roles.builder || null,
      isBuilder: c.roles.builder === NAME,
      backends: c.backends.map((b) => ({ name: b.name, kind: b.kind, model: b.model, enabled: b.enabled })),
      config: this.config,
    };
  }

  write(next) {
    const cur = fs.readFileSync(this.config, 'utf8');
    if (cur === next) return;
    fs.copyFileSync(this.config, `${this.config}.colab-connect-backup`);
    const tmp = `${this.config}.tmp`;
    fs.writeFileSync(tmp, next, 'utf8');
    fs.renameSync(tmp, this.config);
  }

  /**
   * Adds (or updates) Colab Connect as a Craft Anything AI backend.
   * @param {{baseUrl:string, key:string, model:string, asBuilder?:boolean}} o
   */
  connect({ baseUrl, key, model, asBuilder = false }) {
    if (!fs.existsSync(this.config)) throw new Error('Craft Anything has not been set up on this PC yet: open it once, then connect.');
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(String(baseUrl).replace(/\/v1\/?$/, ''))) throw new Error('The Local AI API must be on this PC.');
    const text = fs.readFileSync(this.config, 'utf8');
    const before = parse(text).roles.builder || null;
    let builder;
    if (asBuilder && before !== NAME) {
      this.settings.set({ craftAnything: { ...(this.settings.get('craftAnything') || {}), previousBuilder: before } });
      builder = NAME;
    } else if (!asBuilder && before === NAME) builder = (this.settings.get('craftAnything') || {}).previousBuilder || null;
    const root = String(baseUrl).replace(/\/v1\/?$/, '');
    this.write(edit(text, { backend: { model, base_url: `${root}/k/${key}/v1` }, builder }));
    return this.status();
  }

  /** Removes Colab Connect from Craft Anything (and gives the builder role back). */
  disconnect() {
    if (!fs.existsSync(this.config)) return this.status();
    const text = fs.readFileSync(this.config, 'utf8');
    const roles = parse(text).roles;
    const builder = roles.builder === NAME ? (this.settings.get('craftAnything') || {}).previousBuilder || null : undefined;
    this.write(edit(text, { backend: null, builder }));
    return this.status();
  }
}

module.exports = { CraftAnything, parse, edit, sections, NAME, configPath };
