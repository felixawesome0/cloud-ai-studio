'use strict';
// Apps built from the chat: a project folder, the AI builder, and a live preview shown inside the chat.
//
// Static sites (index.html) are served by a tiny local web server on 127.0.0.1 (one port per project);
// web projects with a dev server (Vite, Next, Flask, Express…) are started and their local address is used.
// Mobile, desktop and .NET apps have no in-chat preview: the chat offers "Run" instead.

const fs = require('fs');
const http = require('http');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.map': 'application/json',
};

/** A free project folder name: "Todo App", then "Todo App 2", "Todo App 3"… */
function uniqueName(parent, name) {
  const clean = String(name || 'My App').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().slice(0, 50) || 'My App';
  let n = clean;
  for (let i = 2; fs.existsSync(path.join(parent, n)) && fs.readdirSync(path.join(parent, n)).length; i++) n = `${clean} ${i}`;
  return n;
}

/** The folder a static site is served from: the project root, or public/ docs/ dist/ when that is where index.html is. */
function staticRoot(root) {
  for (const sub of ['', 'public', 'docs', 'site', 'www', 'dist', 'build']) {
    const dir = path.join(root, sub);
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return null;
}

/** Does this project need its own dev server (rather than plain files)? */
function needsServer(root) {
  const pkg = path.join(root, 'package.json');
  if (fs.existsSync(pkg)) {
    try {
      const p = JSON.parse(fs.readFileSync(pkg, 'utf8'));
      const deps = { ...(p.dependencies || {}), ...(p.devDependencies || {}) };
      if (deps.vite || deps.next || deps['react-scripts'] || deps.express || deps.fastify || deps.koa || deps.nuxt || deps['@sveltejs/kit']) return true;
    } catch (_) {
      /* unreadable package.json */
    }
  }
  return ['app.py', 'main.py', 'manage.py', 'server.py'].some((f) => fs.existsSync(path.join(root, f)));
}

/** Kinds that can't be shown in a web frame. */
const NOT_WEB = /^(expo|flutter|electron|dotnet|android|ios)$/i;

class StaticServers {
  constructor() {
    this.servers = new Map(); // dir -> { server, url }
  }

  /** Serves a folder on 127.0.0.1 and returns its address (reused while the app runs). */
  async serve(dir) {
    const key = path.resolve(dir).toLowerCase();
    const have = this.servers.get(key);
    if (have) return have.url;
    const base = path.resolve(dir);
    const server = http.createServer((req, res) => {
      let rel;
      try {
        rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      } catch (_) {
        res.writeHead(400).end();
        return;
      }
      let file = path.resolve(base, `.${rel}`);
      if (file !== base && !file.startsWith(base + path.sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      try {
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
        if (!fs.existsSync(file) && !path.extname(file)) file = path.join(base, 'index.html'); // single-page apps
        if (!fs.existsSync(file)) {
          res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        fs.createReadStream(file).pipe(res);
      } catch (e) {
        res.writeHead(500).end(String(e.message));
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${server.address().port}/`;
    this.servers.set(key, { server, url });
    return url;
  }

  stop(dir) {
    const key = path.resolve(dir).toLowerCase();
    const s = this.servers.get(key);
    if (s) s.server.close();
    this.servers.delete(key);
  }

  stopAll() {
    for (const s of this.servers.values()) s.server.close();
    this.servers.clear();
  }
}

/**
 * A preview address for a project: { url, how: 'static'|'server', text } or { url: null, reason }.
 * @param {object} o  { root, kinds, run, statics: StaticServers, startProcess(root, cmd) -> {url, text} }
 */
async function previewFor({ root, kinds = [], run, statics, startProcess, running = null }) {
  if (kinds.some((k) => NOT_WEB.test(k))) return { url: null, reason: 'This kind of app runs on a phone or as a desktop program, so it has no preview inside the chat. Use ▶ Run.' };
  if (!needsServer(root)) {
    const dir = staticRoot(root);
    if (dir) return { url: await statics.serve(dir), how: 'static' };
  }
  // a dev server that is already running reloads changed files by itself
  if (running) return { url: running, how: 'server' };
  if (!run) return { url: null, reason: 'No start command was found for this project.' };
  const r = await startProcess(root, run);
  if (r && r.url) return { url: r.url, how: 'server', text: r.text };
  return { url: null, reason: `Started with "${run}", but it did not show a local web address yet.${r && r.text ? `\n${String(r.text).slice(-600)}` : ''}` };
}

module.exports = { StaticServers, previewFor, uniqueName, staticRoot, needsServer, MIME };
