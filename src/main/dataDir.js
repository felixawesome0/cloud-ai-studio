'use strict';
// The data folder: where Colab Connect keeps your chats and every file it works with.
//
//   <data folder>\
//     Chats\chats.json       chat history
//     Chats\Documents\       files attached to chats, read and split into passages
//     Workspaces\            each chat's working folder (uploads, files the AI makes)
//     Projects\ Designs\ Images\ Videos\ Writing\ Office\ Job outputs\
//
// Chosen in the installer (saved in HKCU\Software\Colab Connect → DataDir) or in Settings → General,
// on any drive. Settings, sign-ins and caches stay in the app's own folder (%APPDATA%).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const SUBS = {
  chats: 'Chats',
  documents: path.join('Chats', 'Documents'),
  workspaces: 'Workspaces',
  projects: 'Projects',
  designs: 'Designs',
  images: 'Images',
  videos: 'Videos',
  writing: 'Writing',
  office: 'Office',
  outputs: 'Job outputs',
};
const REG_KEY = 'HKCU\\Software\\Colab Connect';

const defaultDir = () => path.join(os.homedir(), 'Documents', 'Colab Connect');

/** Reads both installer values from the output of one `reg query` of the key. */
function parseRegistry(out) {
  const val = (name) => {
    const m = new RegExp(`^\\s*${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)`, 'im').exec(String(out || ''));
    return m ? m[1].trim() : null;
  };
  return { dir: val('DataDir'), fresh: val('DataDirNew') === '1' };
}
/** The folder picked in the installer, and whether that choice is new (not yet seen by the app). */
function registryDataDir(exec = execFileSync) {
  if (process.platform !== 'win32') return parseRegistry('');
  try {
    return parseRegistry(exec('reg', ['query', REG_KEY], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch (_) {
    return parseRegistry('');
  }
}
/** The same without blocking the app. */
const registryDataDirAsync = () =>
  new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(parseRegistry(''));
    execFile('reg', ['query', REG_KEY], { encoding: 'utf8', windowsHide: true }, (e, out) => resolve(parseRegistry(e ? '' : out)));
  });
/** The app has seen the installer's choice. */
function clearInstallerFlag(exec = execFileSync) {
  if (process.platform !== 'win32') return;
  try {
    exec('reg', ['delete', REG_KEY, '/v', 'DataDirNew', '/f'], { windowsHide: true, stdio: 'ignore' });
  } catch (_) {
    /* not there */
  }
}

function writable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.cc-write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

/** Free space on the drive of a folder (bytes), or null. */
function freeSpace(dir) {
  try {
    const s = fs.statfsSync(fs.existsSync(dir) ? dir : path.parse(path.resolve(dir)).root);
    return s.bavail * s.bsize;
  } catch (_) {
    return null;
  }
}

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const isInside = (child, parent) => {
  const r = path.relative(path.resolve(parent), path.resolve(child));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

class DataDir {
  /**
   * @param {object} o
   * @param {{get,set}} o.settings     keeps settings.dataDir
   * @param {() => string|null} [o.registry]
   */
  constructor({ settings, registry = registryDataDir, registryAsync = registryDataDirAsync, clearFlag = clearInstallerFlag, fallback = defaultDir() }) {
    this.settings = settings;
    this.fallback = fallback;
    this.clearFlag = clearFlag;
    this.registryAsync = registryAsync;
    this.missing = null;
    this.installerChoice = null;
    let dir = settings.get('dataDir');
    // Reading the registry starts a program and blocks the window from opening, so it only happens here while the
    // folder isn't known yet; otherwise checkInstaller() looks for a new choice after the window is up.
    const reg = dir ? {} : registry() || {};
    // files from before the data folder existed (Documents\Colab Connect): moving them is offered, not done silently
    const oldFiles = !dir && Object.values(SUBS).some((s) => s !== SUBS.chats && s !== SUBS.documents && fs.existsSync(path.join(fallback, s)));
    if (!dir && reg.dir && oldFiles && !same(reg.dir, fallback)) {
      this.installerChoice = reg.dir;
    } else if (!dir && reg.dir) {
      // first start after installing: the folder picked in the installer
      dir = reg.dir;
      settings.set({ dataDir: dir });
      clearFlag();
    }
    if (dir && !writable(dir)) {
      // e.g. a USB / external drive that isn't connected: work in the default folder for now, and say so
      this.missing = dir;
      dir = null;
    }
    this.dir = path.resolve(dir || fallback);
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** Installed again over an existing setup and a different folder was picked: the app offers to switch. */
  async checkInstaller() {
    if (this.installerChoice) return false;
    const reg = (await this.registryAsync()) || {};
    if (!reg.fresh || !reg.dir) return false;
    if (same(reg.dir, this.settings.get('dataDir') || this.fallback)) {
      this.clearFlag();
      return false;
    }
    this.installerChoice = reg.dir;
    return true;
  }

  get root() {
    return this.dir;
  }

  /** A sub-folder (created when needed). */
  sub(name) {
    const d = path.join(this.dir, SUBS[name] || name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  info() {
    return { dir: this.dir, missing: this.missing, installerChoice: this.installerChoice, isDefault: same(this.dir, this.fallback), free: freeSpace(this.dir), subs: Object.fromEntries(Object.keys(SUBS).map((k) => [k, path.join(this.dir, SUBS[k])])) };
  }

  /** The installer's choice was answered (switched, or kept the current folder). */
  installerSeen() {
    this.installerChoice = null;
    this.clearFlag();
  }

  /** Checks a new folder before switching to it. */
  check(to) {
    if (!path.isAbsolute(String(to || ''))) throw new Error('Pick a folder.');
    let t = path.resolve(String(to));
    // a whole drive (D:\): use a "Colab Connect" folder on it
    if (path.parse(t).root === t) t = path.join(t, 'Colab Connect');
    if (same(t, this.dir)) throw new Error('That is already the data folder.');
    if (isInside(t, this.dir)) throw new Error('Pick a folder outside the current data folder.');
    if (isInside(this.dir, t)) throw new Error('Pick a folder that is not a parent of the current data folder.');
    const appDir = path.dirname(process.execPath);
    if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT && isInside(t, appDir)) throw new Error('Pick a folder outside the program folder: it is replaced when the app updates.');
    if (!writable(t)) throw new Error(`Can't write to ${t}. Pick another folder.`);
    return t;
  }

  /**
   * Switches to a new folder. With move: copies everything the app keeps there to the new folder,
   * checks it, then removes the old copies (nothing is deleted before the copy is complete).
   * @returns {{dir, moved:number, bytes:number, from:string}}
   */
  async change(to, { move = true, onStage = () => {} } = {}) {
    const from = this.dir;
    const dest = this.check(to);
    let moved = 0;
    let bytes = 0;
    if (move) {
      const names = [...new Set(Object.values(SUBS).map((s) => s.split(path.sep)[0]))].filter((n) => fs.existsSync(path.join(from, n)));
      // room on the new drive?
      const need = names.reduce((s, n) => s + sizeOf(path.join(from, n)), 0);
      const free = freeSpace(dest);
      if (free != null && path.parse(dest).root.toLowerCase() !== path.parse(from).root.toLowerCase() && need > free - 200 * 1024 ** 2) throw new Error(`Not enough space on ${path.parse(dest).root}: the files need ${(need / 1024 ** 3).toFixed(1)} GB.`);
      for (const n of names) {
        onStage(`Copying ${n}`);
        const src = path.join(from, n);
        const target = path.join(dest, n);
        fs.cpSync(src, target, { recursive: true, force: false, errorOnExist: false, preserveTimestamps: true });
        const a = countOf(src);
        const b = countOf(target);
        if (b.files < a.files) throw new Error(`Copying ${n} did not finish (${b.files} of ${a.files} files). Nothing was removed; the data folder is unchanged.`);
        moved += a.files;
        bytes += a.bytes;
      }
      for (const n of names) {
        onStage(`Removing the old copy of ${n}`);
        try {
          fs.rmSync(path.join(from, n), { recursive: true, force: true });
        } catch (_) {
          /* a file in use: the old copy stays, the new folder is complete */
        }
      }
    }
    this.dir = dest;
    this.missing = null;
    this.settings.set({ dataDir: dest });
    if (this.installerChoice) this.installerSeen();
    return { dir: dest, moved, bytes, from };
  }
}

function countOf(dir) {
  let files = 0;
  let bytes = 0;
  const go = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) go(p);
      else {
        files++;
        try {
          bytes += fs.statSync(p).size;
        } catch (_) {
          /* gone */
        }
      }
    }
  };
  try {
    go(dir);
  } catch (_) {
    /* unreadable */
  }
  return { files, bytes };
}
const sizeOf = (dir) => countOf(dir).bytes;

/** Replaces a folder prefix in stored paths (chat history, job records, workspace list) after a move. */
function rebase(value, from, to) {
  if (typeof value === 'string') {
    if (path.isAbsolute(value) && isInside(value, from)) return path.join(to, path.relative(from, value));
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => rebase(v, from, to));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rebase(v, from, to)]));
  return value;
}

module.exports = { DataDir, SUBS, parseRegistry, registryDataDir, clearInstallerFlag, defaultDir, freeSpace, rebase, REG_KEY };
