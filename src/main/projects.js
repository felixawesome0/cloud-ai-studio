'use strict';
// Software projects for the agent: download a repository, work out how it is built and run,
// install missing developer tools, build it, and run it in the background.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

// in the data folder the user picked (Settings → General); set by main at start-up
let projectsDir = path.join(os.homedir(), 'Documents', 'Colab Connect', 'Projects');

/** Developer tools the agent can install with winget (Windows' own package manager). */
const TOOLS = {
  git: { winget: 'Git.Git', exe: 'git', label: 'Git' },
  node: { winget: 'OpenJS.NodeJS.LTS', exe: 'node', label: 'Node.js (with npm)' },
  python: { winget: 'Python.Python.3.12', exe: 'python', label: 'Python 3.12' },
  dotnet: { winget: 'Microsoft.DotNet.SDK.8', exe: 'dotnet', label: '.NET 8 SDK' },
  rust: { winget: 'Rustlang.Rustup', exe: 'cargo', label: 'Rust (rustup + cargo)' },
  go: { winget: 'GoLang.Go', exe: 'go', label: 'Go' },
  java: { winget: 'EclipseAdoptium.Temurin.21.JDK', exe: 'java', label: 'Java 21 (Temurin JDK)' },
  maven: { winget: 'Apache.Maven', exe: 'mvn', label: 'Maven' },
  cmake: { winget: 'Kitware.CMake', exe: 'cmake', label: 'CMake' },
  docker: { winget: 'Docker.DockerDesktop', exe: 'docker', label: 'Docker Desktop (containers)' },
  vscode: { winget: 'Microsoft.VisualStudioCode', exe: 'code', label: 'Visual Studio Code' },
  gh: { winget: 'GitHub.cli', exe: 'gh', label: 'GitHub CLI' },
  flutter: { winget: null, exe: 'flutter', label: 'Flutter SDK', manual: 'https://docs.flutter.dev/get-started/install/windows' },
  android: { winget: 'Google.AndroidStudio', exe: 'studio64', label: 'Android Studio (Android SDK + emulator)' },
  putty: { winget: 'PuTTY.PuTTY', exe: 'putty', label: 'PuTTY (SSH terminal)' },
  winscp: { winget: 'WinSCP.WinSCP', exe: 'winscp', label: 'WinSCP (SFTP / FTP file manager)' },
};

// New installs land in the registry PATH; refresh it so freshly installed tools work right away.
const PATH_REFRESH = "$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') + ';' + $env:Path; ";

function hasTool(exe, spawnSyncImpl = spawnSync) {
  try {
    const r = spawnSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${PATH_REFRESH}if (Get-Command ${exe} -ErrorAction SilentlyContinue) { 'yes' }`], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return /yes/.test(String(r.stdout || ''));
  } catch (_) {
    return false;
  }
}

/** Which developer tools are installed (one PowerShell call for all of them). */
function toolsStatus(spawnSyncImpl = spawnSync) {
  const names = Object.entries(TOOLS);
  const script = `${PATH_REFRESH}${names.map(([k, t]) => `if (Get-Command ${t.exe} -ErrorAction SilentlyContinue) { '${k}' }`).join('; ')}; if (Test-Path "$env:ProgramFiles\\Android\\Android Studio\\bin\\studio64.exe") { 'android' }`;
  let found = new Set();
  try {
    const r = spawnSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    found = new Set(String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch (_) {
    /* none known */
  }
  return names.map(([id, t]) => ({ id, label: t.label, installed: found.has(id), auto: !!t.winget, manual: t.manual || null }));
}

/** "owner/repo", github.com/owner/repo(.git), gitlab… → { url, host, owner, repo } (https only). */
function parseRepoUrl(input) {
  let s = String(input || '').trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) s = `https://github.com/${s}`;
  if (/^(github|gitlab)\.com\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    throw new Error(`"${input}" is not a repository address. Use https://github.com/owner/repo or owner/repo.`);
  }
  if (u.protocol !== 'https:') throw new Error('Only https:// repository addresses are supported.');
  const parts = u.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('The address must point to a repository, like https://github.com/owner/repo.');
  // github.com/owner/repo/tree/branch/... → the repository itself
  const [owner, repo] = parts;
  return { url: `${u.origin}/${owner}/${repo}`, host: u.hostname.toLowerCase(), owner, repo: repo.replace(/[^\w.-]/g, '') };
}

const exists = (dir, f) => fs.existsSync(path.join(dir, f));
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return null;
  }
};

/** Finds the project root: the folder itself, or its single sub-folder (ZIP downloads add one). */
function projectRoot(dir) {
  const markers = ['package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'CMakeLists.txt', 'Makefile', 'index.html'];
  if (markers.some((m) => exists(dir, m)) || fs.readdirSync(dir).some((f) => /\.(sln|csproj)$/i.test(f))) return dir;
  const subs = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
  return subs.length === 1 ? projectRoot(path.join(dir, subs[0].name)) : dir;
}

/**
 * Works out how a project is built and run. Returns
 * { root, kinds, tools, install:[cmd], build:[cmd], run: cmd|null, url: guess|null, notes:[], readme }
 * Commands are PowerShell, run inside the project folder.
 */
function detectProject(dir) {
  const root = projectRoot(path.resolve(dir));
  const files = fs.readdirSync(root);
  const out = { root, kinds: [], tools: [], install: [], build: [], run: null, notes: [], readme: '' };
  const tool = (t) => !out.tools.includes(t) && out.tools.push(t);

  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg) {
    out.kinds.push('Node.js');
    tool('node');
    const s = pkg.scripts || {};
    const pm = exists(root, 'pnpm-lock.yaml') ? 'pnpm' : exists(root, 'yarn.lock') ? 'yarn' : exists(root, 'bun.lockb') ? 'bun' : 'npm';
    if (pm === 'pnpm' || pm === 'yarn') out.install.push('corepack enable');
    out.install.push(pm === 'npm' ? (exists(root, 'package-lock.json') ? 'npm ci' : 'npm install') : `${pm} install`);
    const runS = (name) => (pm === 'npm' ? `npm run ${name}` : `${pm} ${name}`);
    if (s.build) out.build.push(runS('build'));
    out.run = s.dev ? runS('dev') : s.start ? (pm === 'npm' ? 'npm start' : `${pm} start`) : s.serve ? runS('serve') : s.preview ? runS('preview') : null;
    if (pkg.dependencies && pkg.dependencies.electron || pkg.devDependencies && pkg.devDependencies.electron) out.notes.push('Electron desktop app: "run" opens its window.');
    if (pm === 'bun') {
      out.notes.push('Uses Bun; install it from bun.sh if the commands fail.');
    }
  }

  const reqs = exists(root, 'requirements.txt');
  const pyproj = exists(root, 'pyproject.toml') || exists(root, 'setup.py');
  if (reqs || pyproj) {
    out.kinds.push('Python');
    tool('python');
    out.install.push('python -m venv .venv');
    out.install.push('.\\.venv\\Scripts\\python -m pip install --upgrade pip');
    if (reqs) out.install.push('.\\.venv\\Scripts\\python -m pip install -r requirements.txt');
    else out.install.push('.\\.venv\\Scripts\\python -m pip install -e .');
    const reqText = reqs ? fs.readFileSync(path.join(root, 'requirements.txt'), 'utf8').toLowerCase() : '';
    const main = ['app.py', 'main.py', 'run.py', 'server.py', 'bot.py'].find((f) => exists(root, f));
    if (exists(root, 'manage.py')) out.run = '.\\.venv\\Scripts\\python manage.py runserver';
    else if (/streamlit/.test(reqText) && main) out.run = `.\\.venv\\Scripts\\python -m streamlit run ${main}`;
    else if (/gradio|flask|fastapi|uvicorn/.test(reqText) && main) out.run = `.\\.venv\\Scripts\\python ${main}`;
    else if (main && !out.run) out.run = `.\\.venv\\Scripts\\python ${main}`;
  }

  if (exists(root, 'Cargo.toml')) {
    out.kinds.push('Rust');
    tool('rust');
    out.build.push('cargo build --release');
    out.run = out.run || 'cargo run --release';
  }
  if (exists(root, 'go.mod')) {
    out.kinds.push('Go');
    tool('go');
    out.build.push('go build ./...');
    out.run = out.run || 'go run .';
  }
  const sln = files.find((f) => /\.sln$/i.test(f));
  const csproj = files.find((f) => /\.csproj$/i.test(f));
  if (sln || csproj) {
    out.kinds.push('.NET');
    tool('dotnet');
    out.build.push(`dotnet build "${sln || csproj}" -c Release`);
    if (csproj) out.run = out.run || `dotnet run --project "${csproj}" -c Release`;
  }
  if (exists(root, 'pom.xml')) {
    out.kinds.push('Java (Maven)');
    tool('java');
    if (!exists(root, 'mvnw.cmd')) tool('maven');
    out.build.push(exists(root, 'mvnw.cmd') ? '.\\mvnw.cmd -q package -DskipTests' : 'mvn -q package -DskipTests');
  } else if (exists(root, 'build.gradle') || exists(root, 'build.gradle.kts')) {
    out.kinds.push('Java (Gradle)');
    tool('java');
    out.build.push(exists(root, 'gradlew.bat') ? '.\\gradlew.bat build -x test' : 'gradle build -x test');
  }
  if (exists(root, 'CMakeLists.txt') && !out.kinds.length) {
    out.kinds.push('C/C++ (CMake)');
    tool('cmake');
    out.build.push('cmake -S . -B build', 'cmake --build build --config Release');
    out.notes.push('C/C++ also needs a compiler (Visual Studio Build Tools with "Desktop development with C++").');
  }
  if (exists(root, 'Makefile') && !out.kinds.length) {
    out.kinds.push('Makefile');
    out.build.push('make');
    out.notes.push('Needs "make" (for example from MSYS2 or WSL).');
  }
  if (!out.kinds.length && exists(root, 'index.html')) {
    out.kinds.push('Static website');
    out.notes.push('No build needed: open index.html in the browser (open_app).');
  }
  if (exists(root, 'docker-compose.yml') || exists(root, 'compose.yaml')) out.notes.push('Also runs with Docker: docker compose up -d (needs Docker Desktop).');
  const readme = files.find((f) => /^readme(\.md|\.rst|\.txt)?$/i.test(f));
  if (readme) out.readme = fs.readFileSync(path.join(root, readme), 'utf8').slice(0, 4000);
  if (!out.kinds.length) out.notes.push('Project type not recognised: read the README for build steps and use run_command.');
  return out;
}

function describeProject(p, haveTool = () => true) {
  const missing = p.tools.filter((t) => TOOLS[t] && !haveTool(TOOLS[t].exe));
  return [
    `Project folder: ${p.root}`,
    `Type: ${p.kinds.join(', ') || 'unknown'}`,
    p.tools.length ? `Tools needed: ${p.tools.map((t) => (TOOLS[t] ? TOOLS[t].label : t)).join(', ')}${missing.length ? ` — MISSING: ${missing.join(', ')} (use install_tool)` : ' (all installed)'}` : '',
    p.install.length ? `Install dependencies: ${p.install.join(' ; ')}` : '',
    p.build.length ? `Build: ${p.build.join(' ; ')}` : 'Build: (no build step)',
    `Run: ${p.run || '(not detected — check the README)'}`,
    ...p.notes.map((n) => `Note: ${n}`),
    p.readme ? `\nREADME (start):\n${p.readme}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `…[${t.length - n} earlier characters]\n${t.slice(-n)}` : t;
};

/** Runs PowerShell (PATH refreshed) and resolves with "exit code N" + the end of the output. */
function runPs(command, { cwd, timeoutMs = 30 * 60_000, spawnImpl = spawn, onOutput = () => {}, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${PATH_REFRESH}$ProgressPreference='SilentlyContinue'; ${command}`], { cwd, windowsHide: true, env: { ...process.env, CI: '1', npm_config_yes: 'true', ...env } });
    let out = '';
    const add = (d) => {
      out += d;
      if (out.length > 400_000) out = out.slice(-200_000);
      onOutput(out);
    };
    const timer = setTimeout(() => {
      killTree(child.pid);
      out += `\n[stopped: took longer than ${Math.round(timeoutMs / 60_000)} minutes]`;
    }, timeoutMs);
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: `could not start PowerShell: ${e.message}` });
    });
  });
}

function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } catch (_) {
    /* already gone */
  }
}

/** Downloads a repository: git clone if Git is installed, else the ZIP that GitHub / GitLab offer. */
async function cloneRepo(input, { dest, haveGit = hasTool('git'), fetchImpl = fetch, spawnImpl = spawn } = {}) {
  const r = parseRepoUrl(input);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) {
    if (haveGit && fs.existsSync(path.join(dest, '.git'))) {
      const u = await runPs('git pull --ff-only', { cwd: dest, timeoutMs: 10 * 60_000, spawnImpl });
      return { dir: dest, how: 'updated (git pull)', log: clip(u.out, 1500) };
    }
    return { dir: dest, how: 'already downloaded', log: '' };
  }
  if (haveGit) {
    const g = await runPs(`git clone --depth 1 --recurse-submodules "${r.url}.git" "${dest}"`, { cwd: path.dirname(dest), timeoutMs: 30 * 60_000, spawnImpl });
    if (g.code === 0) return { dir: dest, how: 'git clone', log: clip(g.out, 1500) };
    if (!/github\.com|gitlab\.com/.test(r.host)) throw new Error(`git clone failed:\n${clip(g.out, 2000)}`);
  }
  let zipUrl;
  if (r.host === 'github.com') zipUrl = `https://codeload.github.com/${r.owner}/${r.repo}/zip/HEAD`;
  else if (r.host === 'gitlab.com') zipUrl = `https://gitlab.com/${r.owner}/${r.repo}/-/archive/HEAD/${r.repo}-HEAD.zip`;
  else throw new Error('Git is not installed, and only GitHub / GitLab repositories can be downloaded without it. Use install_tool {"name":"git"} first.');
  const res = await fetchImpl(zipUrl, { headers: { 'User-Agent': 'ColabConnect' } });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}). Is the repository public?`);
  const zip = path.join(os.tmpdir(), `cc-repo-${Date.now()}.zip`);
  fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
  const tmp = `${dest}.unzip`;
  const x = await runPs(`Expand-Archive -LiteralPath "${zip}" -DestinationPath "${tmp}" -Force`, { cwd: path.dirname(dest), timeoutMs: 10 * 60_000, spawnImpl });
  fs.rmSync(zip, { force: true });
  if (x.code !== 0) throw new Error(`Could not unpack the download:\n${clip(x.out, 1500)}`);
  const inner = fs.readdirSync(tmp, { withFileTypes: true }).filter((d) => d.isDirectory());
  fs.renameSync(inner.length === 1 ? path.join(tmp, inner[0].name) : tmp, dest);
  fs.rmSync(tmp, { recursive: true, force: true });
  return { dir: dest, how: 'ZIP download (no Git history; install Git for updates)', log: '' };
}

/** Apps the agent started in the background (dev servers, desktop apps). */
class ProcessManager {
  constructor({ spawnImpl = spawn } = {}) {
    this.spawnImpl = spawnImpl;
    this.procs = new Map(); // id -> { id, dir, command, child, out, started, exit }
  }

  /** Starts a command and waits up to waitMs for it to print a local address (or exit). */
  start(dir, command, { waitMs = 20_000 } = {}) {
    const id = `p${this.procs.size + 1}`;
    const child = this.spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${PATH_REFRESH}${command}`], { cwd: dir, windowsHide: true, env: { ...process.env, BROWSER: 'none', CI: '1' } });
    const p = { id, dir, command, child, out: '', started: Date.now(), exit: null };
    this.procs.set(id, p);
    const add = (d) => {
      p.out += d;
      if (p.out.length > 200_000) p.out = p.out.slice(-100_000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    return new Promise((resolve) => {
      const t0 = Date.now();
      const done = () => resolve(this.describe(p));
      child.on('close', (code) => {
        p.exit = code;
        done();
      });
      child.on('error', (e) => {
        p.exit = -1;
        p.out += `could not start: ${e.message}`;
        done();
      });
      const tick = setInterval(() => {
        if (p.exit != null || urlIn(p.out) || Date.now() - t0 > waitMs) {
          clearInterval(tick);
          done();
        }
      }, 500);
    });
  }

  describe(p) {
    const url = urlIn(p.out);
    return {
      id: p.id,
      running: p.exit == null,
      url,
      text: `${p.exit == null ? `Running in the background (id ${p.id})` : `Exited with code ${p.exit}`}: ${p.command}\nFolder: ${p.dir}${url ? `\nAddress: ${url}` : ''}\nOutput so far:\n${clip(p.out, 3000)}`,
    };
  }

  stop(idOrDir) {
    const list = [...this.procs.values()].filter((p) => p.exit == null && (p.id === idOrDir || path.resolve(p.dir) === path.resolve(String(idOrDir || ''))));
    for (const p of list) killTree(p.child.pid);
    return list.length;
  }

  list() {
    return [...this.procs.values()].map((p) => ({ id: p.id, dir: p.dir, command: p.command, running: p.exit == null, url: urlIn(p.out) }));
  }

  stopAll() {
    for (const p of this.procs.values()) if (p.exit == null) killTree(p.child.pid);
  }
}

function urlIn(text) {
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}[^\s"'<>)\]]*/i.exec(String(text || '').replace(/\x1b\[[0-9;]*m/g, ''));
  return m ? m[0].replace('0.0.0.0', 'localhost').replace(/[.,;]+$/, '') : null;
}

module.exports = {
  get PROJECTS_DIR() {
    return projectsDir;
  },
  setProjectsDir(d) {
    projectsDir = path.resolve(d);
  },
  toolsStatus, TOOLS, PATH_REFRESH, parseRepoUrl, detectProject, describeProject, projectRoot, cloneRepo, runPs, ProcessManager, urlIn, hasTool, killTree };
