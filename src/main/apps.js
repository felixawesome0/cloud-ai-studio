'use strict';
// Windows programs allowed to use your Colab GPU through the local API.
// Each one gets its own key, so you can see who is calling and switch any program off.

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const newKey = () => `cc-${crypto.randomBytes(24).toString('base64url')}`;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;

class AppRegistry {
  /** @param {{get,set,flush}} store JsonStore with { apps: [] } */
  constructor(store) {
    this.store = store;
  }

  list() {
    return this.store.get('apps') || [];
  }

  get(id) {
    return this.list().find((a) => a.id === id) || null;
  }

  byKey(key) {
    if (!key) return null;
    const k = Buffer.from(String(key));
    return (
      this.list().find((a) => {
        const b = Buffer.from(a.key);
        return b.length === k.length && crypto.timingSafeEqual(b, k);
      }) || null
    );
  }

  /** @param {{name?:string, path?:string|null, args?:string}} o  path=null adds a key-only client */
  add({ name, path: exe = null, args = '' }) {
    if (exe) {
      if (!/\.(exe|bat|cmd)$/i.test(exe)) throw new Error('Choose a program file (.exe, .bat or .cmd).');
      if (!fs.existsSync(exe)) throw new Error('That file does not exist.');
    }
    const app = {
      id: crypto.randomBytes(6).toString('hex'),
      name: String(name || (exe ? path.basename(exe).replace(/\.(exe|bat|cmd)$/i, '') : 'API client')).slice(0, 80),
      path: exe,
      args: String(args || '').slice(0, 1000),
      key: newKey(),
      env: {},
      disabled: false,
      createdAt: Date.now(),
      lastUsed: null,
      requests: 0,
    };
    this.store.set({ apps: [...this.list(), app] });
    return app;
  }

  update(id, patch) {
    const apps = this.list().map((a) => {
      if (a.id !== id) return a;
      const next = { ...a };
      if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim().slice(0, 80);
      if (typeof patch.args === 'string') next.args = patch.args.slice(0, 1000);
      if (typeof patch.disabled === 'boolean') next.disabled = patch.disabled;
      if (patch.craftAnything === true) next.craftAnything = true; // the key Craft Anything uses
      if (patch.env && typeof patch.env === 'object') {
        next.env = {};
        for (const [k, v] of Object.entries(patch.env)) if (ENV_NAME.test(k)) next.env[k] = String(v).slice(0, 2000);
      }
      return next;
    });
    this.store.set({ apps });
    return this.get(id);
  }

  regenerateKey(id) {
    this.store.set({ apps: this.list().map((a) => (a.id === id ? { ...a, key: newKey() } : a)) });
    return this.get(id);
  }

  remove(id) {
    this.store.set({ apps: this.list().filter((a) => a.id !== id) });
  }

  touch(id) {
    const a = this.get(id);
    if (!a) return;
    a.lastUsed = Date.now();
    a.requests = (a.requests || 0) + 1;
    this.store.flush();
  }

  /** Environment variables that most OpenAI-compatible programs and SDKs read. */
  static envFor(app, baseUrl) {
    return {
      OPENAI_BASE_URL: baseUrl,
      OPENAI_API_BASE: baseUrl,
      OPENAI_API_HOST: baseUrl.replace(/\/v1$/, ''),
      OPENAI_API_KEY: app.key,
      COLAB_CONNECT_BASE_URL: baseUrl,
      COLAB_CONNECT_API_KEY: app.key,
      ...(app.env || {}),
    };
  }

  /** Starts the program with the API settings in its environment. */
  static launch(app, baseUrl, spawnImpl = spawn) {
    if (!app.path) throw new Error('This entry has no program to launch (key-only client).');
    if (!fs.existsSync(app.path)) throw new Error(`Program not found: ${app.path}`);
    const env = { ...process.env, ...AppRegistry.envFor(app, baseUrl) };
    const args = splitArgs(app.args);
    const isScript = /\.(bat|cmd)$/i.test(app.path);
    const child = isScript
      ? spawnImpl('cmd.exe', ['/d', '/c', app.path, ...args], { env, cwd: path.dirname(app.path), detached: true, stdio: 'ignore', windowsHide: false })
      : spawnImpl(app.path, args, { env, cwd: path.dirname(app.path), detached: true, stdio: 'ignore' });
    if (child.unref) child.unref();
    return child;
  }
}

/** Splits a command line into arguments, honouring "double quotes". */
function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(s || '')))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

module.exports = { AppRegistry, splitArgs };
