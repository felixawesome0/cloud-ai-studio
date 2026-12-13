'use strict';
// Chat workspaces: one folder per chat where its files live and its background tasks run.
//
//   Documents\Colab Connect\Workspaces\<chat title>-<id>\
//     uploads\        files you attach (copied, so the originals are never changed)
//     <archive name>\ archives you attach, unpacked
//     ...             everything the AI creates or edits for this chat
//
// Uploads are processed in the background, step by step (copy → unpack archives → read documents →
// describe spreadsheets / code / pictures), and every step is reported to the chat as it happens.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ROOT = path.join(os.homedir(), 'Documents', 'Colab Connect', 'Workspaces');
const ARCHIVE = /\.(zip|tar|tgz|tar\.gz|tbz2?|tar\.bz2|txz|tar\.xz|7z|rar|gz)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.next', 'dist', 'build', '.cache']);
const MAX_UNPACK_FILES = 20_000;
const MAX_UNPACK_BYTES = 4 * 1024 ** 3;

const slug = (s) => String(s || 'chat').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'chat';
const human = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** A path inside the workspace, or an error (no "..", no absolute paths elsewhere). */
function inside(dir, rel) {
  const full = path.resolve(dir, String(rel || ''));
  const r = path.relative(path.resolve(dir), full);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`"${rel}" is outside this chat's workspace.`);
  return full;
}

/** A free name: "report.zip" → "report (2).zip" when taken. */
function freeName(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let n = name;
  for (let i = 2; fs.existsSync(path.join(dir, n)); i++) n = `${base} (${i})${ext}`;
  return n;
}

function walk(dir, { max = 2000, skip = SKIP_DIRS } = {}) {
  const out = [];
  const go = (d, rel) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of ents.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))) {
      if (out.length >= max) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        const skipped = skip.has(e.name);
        out.push({ path: r, dir: true, skipped });
        if (!skipped) go(full, r);
      } else {
        let st = null;
        try {
          st = fs.statSync(full);
        } catch (_) {
          continue;
        }
        out.push({ path: r, size: st.size, mtime: st.mtimeMs });
      }
    }
  };
  go(dir, '');
  return out;
}

// ------------------------------------------------------------------ archives
/** Unpacks a .zip safely in JS (paths that would escape the folder are refused). */
async function unzip(file, dest) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const names = Object.keys(zip.files);
  if (names.length > MAX_UNPACK_FILES) throw new Error(`The archive has ${names.length} files (more than ${MAX_UNPACK_FILES}).`);
  let bytes = 0;
  let count = 0;
  for (const n of names) {
    const e = zip.files[n];
    const target = inside(dest, n.replace(/\\/g, '/'));
    if (e.dir) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    const buf = await e.async('nodebuffer');
    bytes += buf.length;
    if (bytes > MAX_UNPACK_BYTES) throw new Error('The archive unpacks to more than 4 GB.');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
    count++;
  }
  return { files: count, bytes };
}

/** Windows' own tar.exe (libarchive): .tar .tar.gz .tar.bz2 .tar.xz, and .7z / .rar reading. */
function tarExe() {
  const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(p) ? p : 'tar';
}

function run(exe, args, cwd, timeoutMs = 30 * 60_000) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().slice(-800)));
      else resolve(String(stdout || ''));
    });
  });
}

/** Unpacks any supported archive into dest. */
async function extractArchive(file, dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (/\.zip$/i.test(file)) return unzip(file, dest);
  if (/\.gz$/i.test(file) && !/\.tar\.gz$/i.test(file)) {
    // a single gzipped file
    const out = path.join(dest, path.basename(file).replace(/\.gz$/i, ''));
    fs.writeFileSync(out, require('zlib').gunzipSync(fs.readFileSync(file)));
    return { files: 1, bytes: fs.statSync(out).size };
  }
  // tar.exe refuses absolute paths and ".." by default (no -P)
  await run(tarExe(), ['-xf', file, '-C', dest], dest);
  const files = walk(dest, { max: MAX_UNPACK_FILES + 1, skip: new Set() }).filter((f) => !f.dir);
  return { files: files.length, bytes: files.reduce((s, f) => s + f.size, 0) };
}

/** Packs files / folders into a .zip (JS) or .tar / .tar.gz (tar.exe). */
/** @param {{skip?: string[]}} [opts]  folder names left out of a .zip (e.g. a WordPress plugin zip without docs/ and design/) */
async function createArchive(sources, out, { skip = [] } = {}) {
  const list = sources.map((s) => path.resolve(s)).filter((s) => fs.existsSync(s));
  if (!list.length) throw new Error('Nothing to pack: none of those files exist.');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (/\.zip$/i.test(out)) {
    const JSZip = require('jszip');
    const zip = new JSZip();
    let count = 0;
    for (const src of list) {
      const base = path.basename(src);
      if (fs.statSync(src).isDirectory()) {
        for (const f of walk(src, { max: MAX_UNPACK_FILES, skip: new Set(['node_modules', '.git', ...skip]) })) {
          if (f.dir || skip.some((s) => String(f.path).replace(/\\/g, '/').startsWith(`${s}/`))) continue;
          zip.file(`${base}/${f.path}`, fs.readFileSync(path.join(src, f.path)));
          count++;
        }
      } else zip.file(base, fs.readFileSync(src)), count++;
    }
    fs.writeFileSync(out, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } }));
    return { files: count, bytes: fs.statSync(out).size };
  }
  const flag = /\.(tar\.gz|tgz)$/i.test(out) ? '-czf' : /\.(tar\.bz2|tbz2?)$/i.test(out) ? '-cjf' : /\.(tar\.xz|txz)$/i.test(out) ? '-cJf' : '-cf';
  const cwd = path.dirname(list[0]);
  await run(tarExe(), [flag, out, ...list.map((s) => path.relative(cwd, s) || '.')], cwd);
  return { files: list.length, bytes: fs.statSync(out).size };
}

// ------------------------------------------------------------------ "save it to D:\Mail"
const KNOWN = { desktop: 'Desktop', documents: 'Documents', downloads: 'Downloads', pictures: 'Pictures', music: 'Music', videos: 'Videos' };

/** The folder a person named: an absolute path, or "my Desktop", "Downloads\\invoices"… */
function resolveTarget(target, home = os.homedir()) {
  let t = String(target || '').trim().replace(/^["']|["']$/g, '');
  const known = /^(?:my |the )?(desktop|documents|downloads|pictures|music|videos)(?: folder)?(\\.*)?$/i.exec(t);
  if (known) t = path.join(home, KNOWN[known[1].toLowerCase()], (known[2] || '').replace(/^\\/, ''));
  if (/^[a-z]:$/i.test(t)) t += '\\';
  if (!path.isAbsolute(t)) throw new Error(`"${target}" is not a folder path. Say for example “save it to D:\\Mail” or “to my Desktop”.`);
  const full = path.resolve(t);
  const sys = [process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', process.env.ProgramData || 'C:\\ProgramData'];
  if (sys.some((s) => full.toLowerCase() === s.toLowerCase() || full.toLowerCase().startsWith(`${s.toLowerCase()}\\`))) throw new Error(`Won't save into ${full}: that is a Windows or program folder.`);
  return full;
}

/** Copies files / folders into a folder (never overwrites: "name (2).ext"). Returns the new paths. */
function saveTo(files, target, { home } = {}) {
  const dest = resolveTarget(target, home);
  fs.mkdirSync(dest, { recursive: true });
  const out = [];
  for (const src of files) {
    if (!src || !fs.existsSync(src)) continue;
    const to = path.join(dest, freeName(dest, path.basename(src)));
    if (fs.statSync(src).isDirectory()) fs.cpSync(src, to, { recursive: true, filter: (p) => !['node_modules', '.git'].includes(path.basename(p)) });
    else fs.copyFileSync(src, to);
    out.push(to);
  }
  if (!out.length) throw new Error('There is nothing to save yet.');
  return out;
}

// ------------------------------------------------------------------ workspaces
class Workspaces {
  /**
   * @param {object} o
   * @param {{get,set}} o.settings              keeps chat id → folder
   * @param {(file) => Promise<object>} o.readDoc  reads a document into the chat's document store (docStore.add)
   * @param {(evt) => void} o.emit                task progress for the chat
   * @param {string} [o.root]
   */
  constructor({ settings, readDoc, emit = () => {}, root = ROOT }) {
    Object.assign(this, { settings, readDoc, emit, root });
    this.tasks = new Map();
  }

  dirFor(chatId, title) {
    const id = String(chatId || '').replace(/[^\w-]/g, '').slice(0, 40);
    if (!id) throw new Error('No chat.');
    const map = this.settings.get('workspaces') || {};
    let dir = map[id];
    if (!dir || !fs.existsSync(dir)) {
      dir = path.join(this.root, `${slug(title)}-${id.slice(-6)}`);
      fs.mkdirSync(dir, { recursive: true });
      this.settings.set({ workspaces: { ...map, [id]: dir } });
    }
    return dir;
  }

  existing(chatId) {
    const dir = (this.settings.get('workspaces') || {})[String(chatId)];
    return dir && fs.existsSync(dir) ? dir : null;
  }

  /** Files of the workspace (folders like node_modules are listed but not opened). */
  list(chatId) {
    const dir = this.existing(chatId);
    if (!dir) return { dir: null, files: [], bytes: 0 };
    const files = walk(dir);
    return { dir, files, bytes: files.reduce((s, f) => s + (f.size || 0), 0) };
  }

  // ---- background tasks reported to the chat
  task(chatId, title) {
    const t = { id: `w${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, chatId, title, status: 'running', steps: [], created: Date.now() };
    this.tasks.set(t.id, t);
    this.push(t);
    return t;
  }

  step(t, title, detail = '', kind = 'tool') {
    const s = { kind, title, detail };
    t.steps.push(s);
    this.push(t);
    return s;
  }

  push(t) {
    this.emit({ type: 'workspace-task', task: { ...t, steps: t.steps.map((s) => ({ ...s })) } });
  }

  /**
   * Takes attached files into the chat's workspace and processes them, reporting each step.
   * @returns {Promise<{taskId, dir, items:[attachment], summary}>}
   */
  async ingest(chatId, title, files) {
    const dir = this.dirFor(chatId, title);
    const up = path.join(dir, 'uploads');
    fs.mkdirSync(up, { recursive: true });
    const t = this.task(chatId, files.length === 1 ? `Taking in ${path.basename(files[0])}` : `Taking in ${files.length} files`);
    t.dir = dir;
    const items = [];
    const lines = [];
    try {
      for (const src of files) {
        const name = path.basename(src);
        const st = fs.statSync(src);
        if (st.isDirectory()) {
          const s = this.step(t, `📁 Copying the folder ${name}`, '', 'running');
          const dest = path.join(dir, freeName(dir, name));
          fs.cpSync(src, dest, { recursive: true, filter: (p) => !SKIP_DIRS.has(path.basename(p)) });
          const n = walk(dest).filter((f) => !f.dir);
          Object.assign(s, { kind: 'tool', title: `📁 Copied the folder ${name} (${n.length} files)`, detail: path.relative(dir, dest) });
          this.push(t);
          lines.push(`Folder ${path.relative(dir, dest)}: ${n.length} files`);
          for (const f of n.slice(0, 40)) items.push(...(await this.readOne(t, path.join(dest, f.path), dir, { quiet: n.length > 8 })));
          continue;
        }
        const copy = path.join(up, freeName(up, name));
        fs.copyFileSync(src, copy);
        this.step(t, `📥 Saved ${name} in the workspace (${human(st.size)})`, path.relative(dir, copy));
        if (ARCHIVE.test(name)) {
          const s = this.step(t, `🗜 Unpacking ${name}`, '', 'running');
          const dest = path.join(dir, freeName(dir, name.replace(ARCHIVE, '') || 'archive'));
          try {
            const r = await extractArchive(copy, dest);
            const tree = walk(dest);
            const fileList = tree.filter((f) => !f.dir);
            const kinds = {};
            for (const f of fileList) kinds[path.extname(f.path).toLowerCase() || '(none)'] = (kinds[path.extname(f.path).toLowerCase() || '(none)'] || 0) + 1;
            const top = Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([e, n]) => `${n} ${e}`).join(', ');
            Object.assign(s, { kind: 'tool', title: `🗜 Unpacked ${name}: ${r.files} files, ${human(r.bytes)} → ${path.relative(dir, dest)}\\`, detail: `${top}\n${fileList.slice(0, 25).map((f) => `  ${f.path}`).join('\n')}${fileList.length > 25 ? `\n  … ${fileList.length - 25} more` : ''}` });
            this.push(t);
            lines.push(`Archive ${name} unpacked to ${path.relative(dir, dest)}: ${r.files} files (${top})`);
            const docsInside = fileList.filter((f) => /\.(pdf|docx?|xlsx|xlsm|pptx?|odt|ods|odp|rtf|epub|txt|md|csv|tsv|json|html?|ipynb|eml)$/i.test(f.path) && f.size < 60 * 1024 * 1024).slice(0, 25);
            for (const f of docsInside) items.push(...(await this.readOne(t, path.join(dest, f.path), dir, { quiet: docsInside.length > 6 })));
            if (docsInside.length > 6) this.step(t, `📖 Read ${docsInside.length} documents from the archive (they are searchable in this chat)`);
          } catch (e) {
            Object.assign(s, { kind: 'error', title: `⚠ Could not unpack ${name}`, detail: `${e.message}${/\.(7z|rar)$/i.test(name) ? '\nAsk the chat: “install 7-Zip and unpack it”.' : ''}` });
            this.push(t);
          }
          continue;
        }
        const r = await this.readOne(t, copy, dir, { original: src });
        items.push(...r);
        const it = r[0];
        if (it) lines.push(`${it.name}: ${it.kind === 'text' ? `${it.loader}${it.pages ? `, ${it.pages} pages` : ''}, ${it.chars} characters` : it.kind}`);
      }
      t.status = 'done';
      t.summary = lines.join('\n');
      this.step(t, `✅ Ready — ${items.filter((i) => i.docId).length} document(s) readable in this chat, everything is in the workspace folder`, dir, 'ok');
    } catch (e) {
      t.status = 'error';
      this.step(t, `⚠ ${e.message}`, '', 'error');
    }
    t.finished = Date.now();
    this.push(t);
    return { taskId: t.id, dir, items, summary: t.summary || '' };
  }

  /** Reads one file (documents into the chat's store) and reports what it is. */
  async readOne(t, file, dir, { quiet = false, original = null } = {}) {
    const name = path.basename(file);
    const rel = path.relative(dir, file);
    if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
      if (!quiet) this.step(t, `🖼 ${name}: picture (the vision model looks at it when you ask about it)`, rel);
      return [{ name, path: original || file, workspacePath: file, kind: 'image', size: fs.statSync(file).size }];
    }
    const s = quiet ? null : this.step(t, `📖 Reading ${name}`, '', 'running');
    try {
      const it = await this.readDoc(file);
      if (s) {
        if (it.kind === 'text') Object.assign(s, { kind: 'tool', title: `📖 Read ${name}: ${it.loader}${it.pages ? ` · ${it.pages} pages` : ''} · ${Number(it.chars || 0).toLocaleString('en')} characters`, detail: rel });
        else Object.assign(s, { kind: it.kind === 'other' ? 'denied' : 'tool', title: `📄 ${name}: kept in the workspace${it.note ? ` (${it.note})` : ''}`, detail: rel });
        this.push(t);
      }
      return [{ ...it, workspacePath: file }];
    } catch (e) {
      if (s) Object.assign(s, { kind: 'error', title: `⚠ Could not read ${name}`, detail: e.message }), this.push(t);
      return [];
    }
  }

  /** Text of a workspace file for the viewer (pictures as data URLs). */
  async read(chatId, rel) {
    const dir = this.existing(chatId);
    if (!dir) throw new Error('This chat has no workspace yet.');
    const f = inside(dir, rel);
    const st = fs.statSync(f);
    const ext = path.extname(f).toLowerCase();
    if (/^\.(png|jpe?g|webp|gif|bmp|svg)$/.test(ext) && st.size < 15 * 1024 * 1024) return { path: f, size: st.size, kind: 'image', dataUrl: `data:image/${ext === '.svg' ? 'svg+xml' : ext.slice(1).replace('jpg', 'jpeg')};base64,${fs.readFileSync(f).toString('base64')}` };
    const r = await require('./fileLoaders').load(f).catch((e) => ({ kind: 'other', note: e.message }));
    const editable = r.kind === 'text' && (r.loader === 'Text' || r.loader === 'Code' || r.loader === 'Table (CSV)' || r.loader === 'Web page' || ext === '.json' || ext === '.md') && st.size < 2 * 1024 * 1024;
    const raw = editable ? fs.readFileSync(f, 'utf8') : null;
    return { path: f, size: st.size, kind: r.kind, loader: r.loader, note: r.note || null, editable, text: raw != null ? raw : r.text ? String(r.text).slice(0, 400_000) : null };
  }

  /** Saves a text file edited in the viewer. */
  write(chatId, rel, content) {
    const dir = this.existing(chatId);
    if (!dir) throw new Error('This chat has no workspace yet.');
    const f = inside(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, String(content ?? ''), 'utf8');
    return { path: f, size: fs.statSync(f).size };
  }

  /** Files changed since a moment (for "the task made these files"). */
  changedSince(chatId, since) {
    const { dir, files } = this.list(chatId);
    if (!dir) return [];
    return files.filter((f) => !f.dir && f.mtime >= since - 1000 && !/^uploads\//.test(f.path)).map((f) => ({ ...f, full: path.join(dir, f.path) }));
  }
}

module.exports = { Workspaces, extractArchive, createArchive, unzip, inside, walk, saveTo, resolveTarget, ARCHIVE, ROOT, human };
