'use strict';
// File checkpoints for Dev studio projects: a copy of the project's own files (not node_modules, build
// output or .git) taken before each AI build, so a rewind can put every file back the way it was.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'target', 'bin', 'obj', 'venv', '.venv', 'env', '__pycache__', '.gradle', '.idea', '.vs', 'coverage', '.cache', '.parcel-cache', '.turbo', 'Pods', '.dart_tool']);
const MAX_FILE = 5 * 1024 * 1024;
const MAX_TOTAL = 300 * 1024 * 1024;

/** The project's own files, as relative paths (forward slashes). */
function projectFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const d of list) {
      if (d.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (!SKIP.has(d.name)) walk(path.join(dir, d.name), r);
      } else if (d.isFile()) out.push(r);
    }
  };
  walk(root, '');
  return out.sort();
}

const keyOf = (root) => crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 16);

function inside(root, rel) {
  const full = path.resolve(root, rel);
  const base = path.resolve(root) + path.sep;
  if (!full.startsWith(base)) throw new Error(`Unsafe path in checkpoint: ${rel}`);
  return full;
}

class Checkpoints {
  constructor(dir) {
    this.dir = dir;
  }

  base(root) {
    return path.join(this.dir, keyOf(root));
  }

  /** Copies the project's files; returns the checkpoint id. */
  create(root) {
    if (!root || !fs.existsSync(root)) throw new Error('The project folder was not found.');
    const id = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    const dest = path.join(this.base(root), id);
    const files = [];
    const big = [];
    let total = 0;
    for (const rel of projectFiles(root)) {
      const src = inside(root, rel);
      const size = fs.statSync(src).size;
      if (size > MAX_FILE || total + size > MAX_TOTAL) {
        big.push(rel);
        continue;
      }
      const to = path.join(dest, 'files', rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(src, to);
      files.push(rel);
      total += size;
    }
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify({ root: path.resolve(root), time: Date.now(), files, big }));
    return { id, files: files.length, bytes: total, skipped: big.length };
  }

  /** Puts the project back to the checkpoint: changed files restored, files added since then removed. */
  restore(root, id) {
    const dest = path.join(this.base(root), String(id).replace(/[^a-z0-9]/gi, ''));
    const mf = path.join(dest, 'manifest.json');
    if (!fs.existsSync(mf)) throw new Error('This checkpoint is no longer on this PC.');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    const keep = new Set([...m.files, ...(m.big || [])]);
    let removed = 0;
    let restored = 0;
    for (const rel of projectFiles(root)) {
      if (keep.has(rel)) continue;
      fs.rmSync(inside(root, rel), { force: true });
      removed++;
    }
    for (const rel of m.files) {
      const to = inside(root, rel);
      const from = path.join(dest, 'files', rel);
      const same = fs.existsSync(to) && fs.statSync(to).size === fs.statSync(from).size && fs.readFileSync(to).equals(fs.readFileSync(from));
      if (same) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      restored++;
    }
    pruneEmptyDirs(root);
    return { restored, removed };
  }

  manifest(root, id) {
    const dest = path.join(this.base(root), String(id).replace(/[^a-z0-9]/gi, ''));
    const mf = path.join(dest, 'manifest.json');
    if (!fs.existsSync(mf)) throw new Error('This checkpoint is no longer on this PC.');
    return { dest, m: JSON.parse(fs.readFileSync(mf, 'utf8')) };
  }

  /** What changed since the checkpoint: [{rel, status: 'added' | 'modified' | 'deleted', before, after}] (line counts). */
  diff(root, id) {
    const { dest, m } = this.manifest(root, id);
    const before = new Set(m.files);
    const now = new Set(projectFiles(root));
    const lines = (f) => {
      try {
        const b = fs.readFileSync(f);
        return b.includes(0) ? null : b.toString('utf8').split('\n').length;
      } catch (_) {
        return null;
      }
    };
    const out = [];
    for (const rel of now) {
      const cur = inside(root, rel);
      if (!before.has(rel)) {
        if (!(m.big || []).includes(rel)) out.push({ rel, status: 'added', before: 0, after: lines(cur) });
        continue;
      }
      const old = path.join(dest, 'files', rel);
      if (fs.statSync(cur).size === fs.statSync(old).size && fs.readFileSync(cur).equals(fs.readFileSync(old))) continue;
      out.push({ rel, status: 'modified', before: lines(old), after: lines(cur) });
    }
    for (const rel of before) if (!now.has(rel)) out.push({ rel, status: 'deleted', before: lines(path.join(dest, 'files', rel)), after: 0 });
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }

  /** A file's text at the checkpoint ('' when it did not exist then). */
  fileAt(root, id, rel) {
    const { dest, m } = this.manifest(root, id);
    if (!m.files.includes(rel)) return '';
    const f = path.join(dest, 'files', rel);
    if (!path.resolve(f).startsWith(path.resolve(dest) + path.sep)) throw new Error('Unsafe path.');
    const b = fs.readFileSync(f);
    return b.includes(0) ? '(binary file)' : b.toString('utf8');
  }

  /** Checkpoints of a project, newest first. */
  list(root) {
    const base = this.base(root);
    if (!fs.existsSync(base)) return [];
    return fs
      .readdirSync(base)
      .map((id) => {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(base, id, 'manifest.json'), 'utf8'));
          return { id, time: m.time, files: m.files.length };
        } catch (_) {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.time - a.time);
  }

  drop(root, ids) {
    for (const id of ids || []) fs.rmSync(path.join(this.base(root), String(id).replace(/[^a-z0-9]/gi, '')), { recursive: true, force: true });
  }
}

function pruneEmptyDirs(root) {
  const walk = (dir) => {
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return false;
    }
    let empty = true;
    for (const d of list) {
      if (d.isDirectory() && !SKIP.has(d.name)) {
        if (walk(path.join(dir, d.name))) fs.rmdirSync(path.join(dir, d.name));
        else empty = false;
      } else empty = false;
    }
    return empty;
  };
  walk(root);
}

module.exports = { Checkpoints, projectFiles };
