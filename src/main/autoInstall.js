'use strict';
// Automatic installs for chat tasks: when a command, script or build fails because a program, a Python
// module or a Node package is missing, the error is read, the missing piece is installed (winget, pip or
// npm) and the step runs again.
//
// Only well-formed package names are installed, never anything taken from a URL or a shell fragment.

const fs = require('fs');
const os = require('os');
const path = require('path');
const projects = require('./projects');

/** Programs by the command you type → how to install them (winget id). */
const PROGRAMS = {
  ...Object.fromEntries(Object.entries(projects.TOOLS).filter(([, t]) => t.winget).map(([k, t]) => [t.exe, { key: k, winget: t.winget, label: t.label }])),
  ffmpeg: { winget: 'Gyan.FFmpeg', label: 'FFmpeg (video and audio)' },
  ffprobe: { winget: 'Gyan.FFmpeg', label: 'FFmpeg (video and audio)' },
  '7z': { winget: '7zip.7zip', label: '7-Zip' },
  'yt-dlp': { winget: 'yt-dlp.yt-dlp', label: 'yt-dlp (video downloader)' },
  magick: { winget: 'ImageMagick.ImageMagick', label: 'ImageMagick (pictures)' },
  pandoc: { winget: 'JohnMacFarlane.Pandoc', label: 'Pandoc (document converter)' },
  tesseract: { winget: 'UB-Mannheim.TesseractOCR', label: 'Tesseract OCR (text in pictures)' },
  curl: { winget: 'cURL.cURL', label: 'curl' },
  wget: { winget: 'JernejSimoncic.Wget', label: 'Wget' },
  jq: { winget: 'jqlang.jq', label: 'jq (JSON tool)' },
  gswin64c: { winget: 'ArtifexSoftware.GhostScript', label: 'Ghostscript (PDF)' },
  soffice: { winget: 'TheDocumentFoundation.LibreOffice', label: 'LibreOffice (converts Office files)' },
  qpdf: { winget: 'QPDF.QPDF', label: 'QPDF (PDF tool)' },
  sqlite3: { winget: 'SQLite.SQLite', label: 'SQLite' },
  aria2c: { winget: 'aria2.aria2', label: 'aria2 (fast downloads)' },
  rg: { winget: 'BurntSushi.ripgrep.MSVC', label: 'ripgrep (fast search)' },
  make: { winget: 'GnuWin32.Make', label: 'GNU Make' },
  bun: { winget: 'Oven-sh.Bun', label: 'Bun' },
  deno: { winget: 'DenoLand.Deno', label: 'Deno' },
  php: { winget: 'PHP.PHP.8.3', label: 'PHP 8.3' },
  ruby: { winget: 'RubyInstallerTeam.Ruby.3.3', label: 'Ruby 3.3' },
  pnpm: { npm: 'pnpm', label: 'pnpm' },
  yarn: { npm: 'yarn', label: 'Yarn' },
  tsc: { npm: 'typescript', label: 'TypeScript' },
  'http-server': { npm: 'http-server', label: 'http-server' },
};
// commands that come with another program
const ALIAS = { npm: 'node', npx: 'node', pip: 'python', pip3: 'python', python3: 'python', py: 'python', rustc: 'cargo', rustup: 'cargo', javac: 'java', gofmt: 'go', winget: null };

/** Python import name → pip package name, where they differ. */
const IMPORT_TO_PIP = {
  cv2: 'opencv-python', PIL: 'pillow', sklearn: 'scikit-learn', skimage: 'scikit-image', yaml: 'pyyaml', bs4: 'beautifulsoup4', docx: 'python-docx', pptx: 'python-pptx',
  fitz: 'pymupdf', dotenv: 'python-dotenv', Crypto: 'pycryptodome', win32api: 'pywin32', win32com: 'pywin32', win32con: 'pywin32', pythoncom: 'pywin32', serial: 'pyserial', usb: 'pyusb',
  dateutil: 'python-dateutil', jwt: 'pyjwt', magic: 'python-magic-bin', telegram: 'python-telegram-bot', discord: 'discord.py', googleapiclient: 'google-api-python-client',
  google: 'google-api-python-client', OpenSSL: 'pyopenssl', attr: 'attrs', pkg_resources: 'setuptools', speech_recognition: 'SpeechRecognition', pydub: 'pydub', moviepy: 'moviepy',
  pytesseract: 'pytesseract', pdfplumber: 'pdfplumber', PyPDF2: 'PyPDF2', pypdf: 'pypdf', openpyxl: 'openpyxl', xlrd: 'xlrd', lxml: 'lxml', Levenshtein: 'python-Levenshtein',
  gi: 'PyGObject', wx: 'wxPython', mpl_toolkits: 'matplotlib', tensorflow: 'tensorflow', torch: 'torch', zmq: 'pyzmq', psycopg2: 'psycopg2-binary', MySQLdb: 'mysqlclient',
  sentence_transformers: 'sentence-transformers', faiss: 'faiss-cpu', yt_dlp: 'yt-dlp', pyautogui: 'pyautogui', docx2pdf: 'docx2pdf', pdf2image: 'pdf2image', qrcode: 'qrcode[pil]',
};

const NAME_RX = {
  pip: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(\[[A-Za-z0-9_,.-]{1,60}\])?([=<>!~]=?[A-Za-z0-9.*+!-]{1,40})?$/,
  npm: /^(@[a-z0-9][a-z0-9._-]{0,60}\/)?[a-z0-9][a-z0-9._-]{0,100}(@[A-Za-z0-9.^~<>=*|-]{1,40})?$/,
  winget: /^[A-Za-z0-9][A-Za-z0-9.+_-]{1,120}$/,
};
const validName = (manager, name) => !!(NAME_RX[manager] && NAME_RX[manager].test(String(name || '')));

/** A missing program by its command name → { manager, name, label } (or null when unknown). */
function programFor(cmd) {
  const exe = String(cmd || '').trim().replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  const base = ALIAS[exe] !== undefined ? ALIAS[exe] : exe;
  if (!base) return null;
  const p = PROGRAMS[base];
  if (!p) return null;
  return p.npm ? { manager: 'npm', name: p.npm, global: true, label: p.label, exe } : { manager: 'winget', name: p.winget, label: p.label, exe: base === exe ? exe : base };
}

/**
 * What an error says is missing: [{ manager:'winget'|'pip'|'npm', name, label, why, exe? }].
 * Understands PowerShell / cmd "not recognized", Python ModuleNotFoundError, Node "Cannot find module".
 */
function diagnose(output) {
  const t = String(output || '');
  const out = [];
  const add = (x, why) => {
    if (x && validName(x.manager, x.name) && !out.some((y) => y.manager === x.manager && y.name.toLowerCase() === x.name.toLowerCase())) out.push({ ...x, why });
  };
  for (const m of t.matchAll(/The term '([^']{1,80})' is not recognized as (?:the )?name of a cmdlet|'([^']{1,80})' is not recognized as an internal or external command|\b([\w.-]{1,40}): (?:command not found|not found)\b/g)) {
    const cmd = m[1] || m[2] || m[3];
    add(programFor(cmd), `"${cmd}" is not installed`);
  }
  if (/Python was not found; run without arguments to install|No Python at '/i.test(t)) add(programFor('python'), 'Python is not installed');
  for (const m of t.matchAll(/(?:ModuleNotFoundError|ImportError): No module named ['"]?([A-Za-z_][\w.]*)/g)) {
    const top = m[1].split('.')[0];
    if (top === 'pip') continue;
    add({ manager: 'pip', name: IMPORT_TO_PIP[top] || top.replace(/_/g, '-'), label: `Python library ${IMPORT_TO_PIP[top] || top}` }, `Python module "${m[1]}" is missing`);
  }
  for (const m of t.matchAll(/Cannot find (?:module|package) '([^'\s]{1,120})'/g)) {
    const spec = m[1];
    if (/^(\.|\/|[A-Za-z]:\\|node:)/.test(spec)) continue;
    const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    add({ manager: 'npm', name, label: `Node package ${name}` }, `Node package "${name}" is missing`);
  }
  return out;
}

/** The PowerShell command that installs one item. */
function installCommand(item, { cwd = null } = {}) {
  const n = item.name;
  if (!validName(item.manager, n)) throw new Error(`Not a valid ${item.manager} package name: ${n}`);
  if (item.manager === 'winget') {
    const flags = '-e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity';
    return `winget install --id ${n} ${flags} --scope user; if ($LASTEXITCODE -ne 0) { winget install --id ${n} ${flags} }`;
  }
  if (item.manager === 'pip') {
    const venv = cwd && ['.venv', 'venv'].map((v) => path.join(cwd, v, 'Scripts', 'python.exe')).find((p) => fs.existsSync(p));
    return venv ? `& "${venv}" -m pip install --disable-pip-version-check ${n}` : `python -m pip install --disable-pip-version-check --user ${n}`;
  }
  if (item.manager === 'npm') {
    const local = !item.global && cwd && fs.existsSync(path.join(cwd, 'package.json'));
    return local ? `npm install ${n}` : `npm install -g ${n}`;
  }
  throw new Error(`Unknown package manager "${item.manager}".`);
}

class Installer {
  /**
   * @param {object} o
   * @param {Function} [o.run]      projects.runPs-like: (cmd, {cwd, timeoutMs, onOutput}) → {code, out}
   * @param {Function} [o.hasTool]  (exe) → boolean
   */
  constructor({ run = projects.runPs, hasTool = projects.hasTool } = {}) {
    Object.assign(this, { run, hasTool });
    this.done = new Map(); // "manager:name" → result (this session), so nothing is installed twice
  }

  /** Installs one item (and Python / Node.js first when pip / npm need them). */
  async install(item, { cwd = null, progress = () => {} } = {}) {
    const key = `${item.manager}:${String(item.name).toLowerCase()}`;
    if (this.done.has(key) && this.done.get(key).ok) return this.done.get(key);
    const log = [];
    if (item.manager === 'pip' && !this.hasTool('python')) {
      const py = await this.install(programFor('python'), { progress });
      log.push(py.text);
      if (!py.ok) return { ok: false, text: log.join('\n') };
    }
    if (item.manager === 'npm' && !this.hasTool('npm')) {
      const nd = await this.install(programFor('node'), { progress });
      log.push(nd.text);
      if (!nd.ok) return { ok: false, text: log.join('\n') };
    }
    if (item.manager === 'winget' && !this.hasTool('winget')) {
      const r = { ok: false, text: `Can't install ${item.label || item.name}: winget (the Windows "App Installer") is missing on this PC. Install "App Installer" from the Microsoft Store, then try again.` };
      this.done.set(key, r);
      return r;
    }
    progress(`Installing ${item.label || item.name} (${item.manager})`);
    const r = await this.run(installCommand(item, { cwd }), { cwd: cwd || os.homedir(), timeoutMs: 25 * 60_000, onOutput: (o) => progress(`Installing ${item.label || item.name}\n${String(o).slice(-400)}`) });
    let ok = r.code === 0;
    if (item.manager === 'winget' && item.exe) ok = this.hasTool(item.exe) || ok;
    // winget says "already installed" with a non-zero code
    if (!ok && /already installed|No available upgrade found|No newer package versions/i.test(r.out)) ok = true;
    const res = { ok, text: `${ok ? '✅ Installed' : '⚠ Could not install'} ${item.label || item.name} (${item.manager} ${item.name}).${ok ? '' : `\n${String(r.out).slice(-1500)}`}` };
    log.push(res.text);
    const result = { ok, text: log.join('\n') };
    this.done.set(key, result);
    return result;
  }

  /** Finds winget packages by name (for programs that are not in the list above). */
  async search(query) {
    const q = String(query || '').replace(/[^\w .+-]/g, '').trim().slice(0, 60);
    if (!q) throw new Error('Say what to search for.');
    const r = await this.run(`winget search --name "${q}" --accept-source-agreements --disable-interactivity | Select-Object -First 15`, { cwd: os.homedir(), timeoutMs: 120_000 });
    return String(r.out || '').trim().slice(-3000) || 'Nothing found.';
  }

  /**
   * Runs a step; when it fails because something is missing, installs that and runs it again
   * (up to `rounds` times). `allowInstall` decides whether installing is allowed.
   * @param {() => Promise<{code:number, out:string}>} step
   */
  async withAutoInstall(step, { cwd = null, progress = () => {}, allowInstall = async () => true, rounds = 3 } = {}) {
    const notes = [];
    let r = await step();
    for (let i = 0; i < rounds && r.code !== 0; i++) {
      const missing = diagnose(r.out).filter((x) => !this.done.has(`${x.manager}:${x.name.toLowerCase()}`) || !this.done.get(`${x.manager}:${x.name.toLowerCase()}`).ok);
      if (!missing.length) break;
      let installed = 0;
      for (const m of missing) {
        if (!(await allowInstall(m))) {
          notes.push(`Not installed (not allowed): ${m.label || m.name}`);
          continue;
        }
        const res = await this.install(m, { cwd, progress });
        notes.push(res.text);
        if (res.ok) installed++;
      }
      if (!installed) break;
      progress('Running it again');
      r = await step();
    }
    return { ...r, installs: notes };
  }
}

/** Writes a script to a temporary file and returns how to run it. */
function scriptFile(language, code) {
  const lang = String(language || '').toLowerCase();
  const ext = { python: 'py', py: 'py', node: 'js', javascript: 'js', js: 'js', powershell: 'ps1', ps1: 'ps1' }[lang];
  if (!ext) throw new Error('language must be "python", "node" or "powershell".');
  const dir = path.join(os.tmpdir(), 'colab-connect-scripts');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `task-${Date.now().toString(36)}.${ext}`);
  fs.writeFileSync(file, String(code || ''), 'utf8');
  const cmd = ext === 'py' ? `python -X utf8 "${file}"` : ext === 'js' ? `node "${file}"` : `& "${file}"`;
  return { file, cmd, ext };
}

module.exports = { Installer, diagnose, installCommand, programFor, validName, scriptFile, PROGRAMS, IMPORT_TO_PIP };
