'use strict';
// Projects: a named folder of work with its own chats, files, code and history.
//
//   kind 'work'  documents, research, presentations, spreadsheets…   <data folder>\Projects\Work\<name>
//   kind 'code'  software (the Dev studio and app builder use it)    <data folder>\Projects\<name>
//
// Metadata lives in <data folder>\Projects\projects.json. Folders already in the Projects folder (apps the
// chat built, repositories you downloaded) show up as code projects without being registered first.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.next', 'dist', 'build', '.cache', 'Work']);
const clean = (s) => String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

class ProjectsHub {
  /** @param {{root: () => string}} o  root: the Projects folder (inside the data folder) */
  constructor({ root }) {
    this.rootFn = root;
  }

  get root() {
    const r = this.rootFn();
    fs.mkdirSync(r, { recursive: true });
    return r;
  }

  get file() {
    return path.join(this.root, 'projects.json');
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(j.projects) ? j.projects : [];
    } catch (_) {
      return [];
    }
  }

  save(list) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, projects: list }, null, 1), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  /** Every project, newest activity first (registered ones plus folders found in the Projects folder). */
  list() {
    const reg = this.load().filter((p) => p.dir && fs.existsSync(p.dir));
    const known = new Set(reg.map((p) => path.resolve(p.dir).toLowerCase()));
    const found = [];
    for (const e of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith('.')) continue;
      const dir = path.join(this.root, e.name);
      if (known.has(dir.toLowerCase())) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(dir).mtimeMs;
      } catch (_) {
        /* gone */
      }
      found.push({ id: `dir-${crypto.createHash('sha1').update(dir.toLowerCase()).digest('hex').slice(0, 10)}`, name: e.name, kind: 'code', dir, created: mtime, updated: mtime, chats: [], found: true });
    }
    return [...reg, ...found].map((p) => ({ ...p, updated: Math.max(p.updated || 0, this.touchedAt(p.dir)) })).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updated - a.updated);
  }

  touchedAt(dir) {
    try {
      return fs.statSync(dir).mtimeMs;
    } catch (_) {
      return 0;
    }
  }

  get(id) {
    return this.list().find((p) => p.id === id) || null;
  }

  /** A new project (its folder is created; a name already in use gets " 2"). */
  create({ name, kind = 'work', template = null }) {
    const n = clean(name) || (kind === 'code' ? 'New code project' : 'New project');
    const parent = kind === 'code' ? this.root : path.join(this.root, 'Work');
    fs.mkdirSync(parent, { recursive: true });
    let dir = path.join(parent, n);
    for (let i = 2; fs.existsSync(dir); i++) dir = path.join(parent, `${n} ${i}`);
    fs.mkdirSync(dir, { recursive: true });
    if (kind === 'work') fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n\nFiles for this project. Chats in the project can read and create files here.\n`, 'utf8');
    const p = { id: `p${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, name: path.basename(dir), kind: kind === 'code' ? 'code' : 'work', dir, created: Date.now(), updated: Date.now(), chats: [], template };
    this.save([p, ...this.load()]);
    return p;
  }

  /** Registers a found folder (so it can keep chats, a pin, a kind). */
  ensure(id) {
    const reg = this.load();
    const hit = reg.find((p) => p.id === id);
    if (hit) return { reg, p: hit };
    const f = this.list().find((p) => p.id === id);
    if (!f) throw new Error('That project no longer exists.');
    const p = { ...f, found: undefined };
    reg.unshift(p);
    return { reg, p };
  }

  update(id, patch) {
    const { reg, p } = this.ensure(id);
    if (patch.name != null && clean(patch.name)) p.name = clean(patch.name);
    if (patch.kind === 'work' || patch.kind === 'code') p.kind = patch.kind;
    if (typeof patch.pinned === 'boolean') p.pinned = patch.pinned;
    p.updated = Date.now();
    this.save(reg);
    return p;
  }

  /** A chat belongs to this project (its workspace is the project folder). */
  addChat(id, chatId) {
    const { reg, p } = this.ensure(id);
    p.chats = [...new Set([String(chatId), ...(p.chats || [])])].slice(0, 200);
    p.updated = Date.now();
    this.save(reg);
    return p;
  }

  /** Forgets the project (the folder and its files stay on disk). */
  remove(id) {
    this.save(this.load().filter((p) => p.id !== id));
  }

  /** The project's files for the Files tab (no dependency / build folders). */
  files(id, { max = 3000 } = {}) {
    const p = this.get(id);
    if (!p) throw new Error('That project no longer exists.');
    const out = [];
    const walk = (d, rel, depth) => {
      if (out.length >= max || depth > 8) return;
      let ents = [];
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch (_) {
        return;
      }
      ents.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
      for (const e of ents) {
        if (out.length >= max) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        const full = path.join(d, e.name);
        if (e.isDirectory()) {
          const skipped = SKIP.has(e.name) && e.name !== 'Work';
          out.push({ rel: r, path: full, dir: true, depth, skipped });
          if (!skipped) walk(full, r, depth + 1);
        } else {
          let st = null;
          try {
            st = fs.statSync(full);
          } catch (_) {
            continue;
          }
          out.push({ rel: r, path: full, dir: false, depth, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    walk(p.dir, '', 0);
    return { project: p, files: out };
  }
}

module.exports = { ProjectsHub };
