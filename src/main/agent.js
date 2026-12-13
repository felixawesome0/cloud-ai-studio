'use strict';
// Agent: the AI model plans and performs tasks on this PC with tools, step by step.
//
// Safety model:
//  - every tool has a permission: "ask" (default for anything that changes things), "allow" or "deny";
//  - file tools only work inside folders the user allowed;
//  - commands that look destructive always ask, even when run_command is set to "allow";
//  - each task has a step limit and can be stopped at any time.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const projects = require('./projects');
const AI = require('./autoInstall');

const HOME = os.homedir();
const DEFAULT_PERMISSIONS = {
  tools: {
    list_dir: 'allow',
    read_file: 'allow',
    web_fetch: 'allow',
    web_search: 'allow',
    generate_image: 'allow',
    write_file: 'ask',
    run_command: 'ask',
    open_url: 'ask',
    open_app: 'ask',
    clone_repo: 'ask',
    inspect_project: 'allow',
    install_tool: 'ask',
    install_package: 'ask',
    search_software: 'allow',
    run_script: 'ask',
    build_project: 'ask',
    run_project: 'ask',
    stop_project: 'allow',
    create_project: 'allow',
    ssh_run: 'ask',
    remote_upload: 'ask',
    deploy_project: 'ask',
    extract_archive: 'ask',
    create_archive: 'ask',
    // Connected apps: reading is allowed, anything that posts, creates or uploads asks
    github_repos: 'allow',
    github_read: 'allow',
    github_issue: 'ask',
    notion_search: 'allow',
    notion_page: 'ask',
    slack_channels: 'allow',
    slack_post: 'ask',
    drive_upload: 'ask',
  },
  folders: [path.join(HOME, 'Documents'), path.join(HOME, 'Desktop'), path.join(HOME, 'Downloads')],
  maxSteps: 20,
  // install missing programs and libraries (winget / pip / npm) without asking each time
  autoInstall: true,
  // chat workspaces: writing files, archives, scripts and commands INSIDE a chat's workspace folder run
  // without asking (destructive-looking commands still ask)
  workspaceAuto: true,
};
// tools that run without asking inside a chat workspace (when workspaceAuto is on)
const WORKSPACE_TOOLS = new Set(['write_file', 'extract_archive', 'create_archive', 'run_script', 'run_command', 'list_dir', 'read_file']);
// Shown with the approval request: building or running a downloaded project executes its own code.
const RISK = {
  build_project: 'Building runs the project’s own install and build scripts on this PC. Only build code you trust.',
  run_project: 'Running starts the project’s own code on this PC. Only run code you trust.',
  install_tool: 'Installs a developer tool with winget (accepting its license) for your Windows user.',
  install_package: 'Installs a program (winget, accepting its license), a Python library (pip) or a Node package (npm).',
  run_script: 'Runs a script the AI wrote on this PC. Only allow code you are happy to run.',
  clone_repo: 'Downloads the project’s files into Documents\\Colab Connect\\Projects.',
  ssh_run: 'Runs a command on your server.',
  remote_upload: 'Uploads files to your server.',
  deploy_project: 'Publishes the project (to your server or a cloud service).',
  github_issue: 'Opens an issue on GitHub under your account (others can see it in that repository).',
  notion_page: 'Creates a page in your Notion workspace.',
  slack_post: 'Posts a message in Slack as your app (everyone in the channel sees it).',
  drive_upload: 'Uploads a file to your Google Drive.',
};

const TOOL_DOCS = {
  list_dir: 'list_dir {"path": "<folder>"} — list files and folders (name, size, modified).',
  read_file: 'read_file {"path": "<file>"} — read a text file, PDF or Word document (first 20,000 characters).',
  write_file: 'write_file {"path": "<file>", "content": "<text>"} — create or overwrite a text file.',
  run_command: 'run_command {"command": "<PowerShell command>", "cwd": "<folder, optional>", "timeout_minutes": <optional, max 30>} — run a Windows PowerShell command and get its output (2 minutes unless timeout_minutes is given).',
  clone_repo: 'clone_repo {"url": "https://github.com/owner/repo or owner/repo"} — download a repository into Documents\\Colab Connect\\Projects (git, or a ZIP if Git is missing); returns the folder, project type and build/run commands.',
  inspect_project: 'inspect_project {"path": "<project folder>"} — work out the project type, which tools it needs (and which are missing), and its install/build/run commands; includes the start of the README.',
  install_tool: `install_tool {"name": "${Object.keys(projects.TOOLS).join('|')}|ffmpeg|7z|yt-dlp|magick|pandoc|tesseract|soffice|…"} — install a missing program with winget (unknown names are searched).`,
  install_package: 'install_package {"manager": "pip|npm|winget", "name": "<package, e.g. pandas, sharp, Gyan.FFmpeg>", "cwd": "<project folder for a local npm install, optional>"} — install a Python library, a Node package or any Windows program (winget id).',
  search_software: 'search_software {"query": "<program name>"} — find the winget id of a Windows program to install.',
  run_script: 'run_script {"language": "python|node|powershell", "code": "<the whole script>", "cwd": "<folder, optional>", "timeout_minutes": <optional, max 60>} — write and run a script (best for converting, analysing or creating files, downloads, automation); missing libraries are installed automatically.',
  build_project: 'build_project {"path": "<project folder>", "commands": ["<optional PowerShell commands to use instead of the detected ones>"]} — install dependencies and build (up to 30 minutes); returns the end of the output.',
  run_project: 'run_project {"path": "<project folder>", "command": "<optional; default: the detected run command>"} — start the app or dev server in the background; returns its first output and local address (e.g. http://localhost:3000).',
  stop_project: 'stop_project {"id": "<id from run_project, or the project folder>"} — stop an app started with run_project.',
  create_project: 'create_project {"name": "<project name>", "template": "website|react|vue|next|node|python|electron|expo|flutter|dotnet|empty"} — create a new project folder from a template; returns its path.',
  ssh_run: 'ssh_run {"connection": "<saved connection name>", "command": "<shell command>", "cwd": "<remote folder, optional>"} — run a command on a server over SSH.',
  remote_upload: 'remote_upload {"connection": "<saved connection name>", "local": "<file or folder>", "remote": "<remote folder, optional>"} — upload over SFTP / FTP.',
  deploy_project: 'deploy_project {"path": "<project folder>", "target": "server|vercel|netlify|github-pages|docker", "connection": "<for server>", "remote": "<remote folder, optional>", "after": "<command to run on the server after upload, optional>"} — build and deploy.',
  open_url: 'open_url {"url": "https://…"} — open a web page in the user\'s browser.',
  open_app: 'open_app {"target": "<program or file path>"} — open a program or a file with its default app.',
  web_search: 'web_search {"query": "<search words>"} — search the internet; returns titles, links and snippets.',
  web_fetch: 'web_fetch {"url": "https://…"} — read a web page’s main text.',
  generate_image: 'generate_image {"prompt": "<description>"} — create an image on the GPU; returns the saved file path.',
  extract_archive: 'extract_archive {"path": "<.zip/.tar/.tar.gz/.7z/.rar/.gz file>", "to": "<folder, optional>"} — unpack an archive (into a folder named after it by default); returns the files inside.',
  create_archive: 'create_archive {"paths": ["<file or folder>", …], "out": "<result .zip / .tar.gz / .tar>"} — compress files and folders into one archive.',
  github_repos: 'github_repos {} — list your GitHub repositories (Connected apps).',
  github_read: 'github_read {"repo": "owner/name", "path": "<file or folder, empty = top>", "ref": "<branch, optional>"} — read a file or list a folder in a GitHub repository.',
  github_issue: 'github_issue {"repo": "owner/name", "title": "<title>", "body": "<Markdown>"} — open an issue on GitHub.',
  notion_search: 'notion_search {"query": "<words>"} — find Notion pages shared with Colab Connect.',
  notion_page: 'notion_page {"parent": "<page id from notion_search>", "title": "<title>", "content": "<Markdown>"} — create a Notion page under that page.',
  slack_channels: 'slack_channels {} — list Slack channels (and whether the bot is in them).',
  slack_post: 'slack_post {"channel": "<#name or id>", "text": "<message>"} — post a message to a Slack channel.',
  drive_upload: 'drive_upload {"path": "<file>"} — upload a file to your Google Drive (folder "Colab Connect").',
};
const APP_TOOLS = { github_repos: 'github', github_read: 'github', github_issue: 'github', notion_search: 'notion', notion_page: 'notion', slack_channels: 'slack', slack_post: 'slack', drive_upload: 'drive' };

const DANGEROUS = [
  /\b(remove-item|rm|del|erase|rd|rmdir)\b[^|;]*(-recurse|\/s|-r\b|-rf)/i,
  /\bformat-volume\b|\bformat(\.com)?\s+[a-z]:/i, // disk formatting (not Format-Table / Format-List)
  /\b(stop-computer|restart-computer|shutdown|logoff)\b/i,
  /\breg(\.exe)?\s+(delete|add)\b|\bremove-itemproperty\b|\bset-itemproperty\b.*hk(lm|cu)/i,
  /\b(diskpart|bcdedit|cipher\s+\/w|vssadmin\s+delete)\b/i,
  /\bset-executionpolicy\b|\bnew-localuser\b|\badd-localgroupmember\b/i,
  /\binvoke-expression\b|\biex\b.*(downloadstring|iwr|invoke-webrequest)/i,
  /\bclear-recyclebin\b|\b(stop-process|taskkill)\b.*(-force|\/f)/i,
];
const isDangerous = (cmd) => DANGEROUS.some((r) => r.test(String(cmd || '')));

function systemPrompt(perms, workspace = null, connected = []) {
  const tools = Object.entries(TOOL_DOCS)
    .filter(([name]) => perms.tools[name] !== 'deny')
    .filter(([name]) => !APP_TOOLS[name] || connected.includes(APP_TOOLS[name])) // only apps you connected
    .map(([, doc]) => `- ${doc}`)
    .join('\n');
  const ws = workspace
    ? `\n\nWORKSPACE: this chat's working folder is ${workspace}. Files the user uploaded are in ${path.join(workspace, 'uploads')} (archives are already unpacked next to it). Put every file you create there (use relative paths, or full paths inside it), run scripts and commands there, and say which files you made. Do not change files in "uploads" unless asked: write new versions next to them.`
    : '';
  return `You are an assistant that completes tasks on the user's Windows PC by using tools, one step at a time.
Home folder: ${HOME}. Folders you may read and write: ${perms.folders.join('; ') || '(none)'}.${ws}

Tools:
${tools}

Rules:
- Reply with ONE JSON object and nothing else.
- To use a tool: {"thought": "<why>", "tool": "<name>", "args": {...}}
- When the task is finished (or impossible): {"thought": "<why>", "final": "<answer for the user>"}
- Use the tool results you receive. Do not invent file contents or command output.
- Prefer safe, read-only steps first. Never delete files unless the user clearly asked for it.
- To build or run software from a repository: clone_repo → (install_tool for anything MISSING) → build_project → run_project, then open_url with the local address if there is one. If a build fails, read the error, fix the cause (missing tool, wrong command from the README) and try again with build_project "commands".
- You can do almost any task by writing a script: use run_script (Python is best for files, documents, spreadsheets, PDFs, pictures, audio/video, web scraping and data; use well-known libraries such as pandas, openpyxl, python-docx, pypdf, pillow, moviepy, requests, beautifulsoup4, yt-dlp). Save results in the user's folders and say where.
- Never give up because something is not installed: install it (install_tool / install_package, or search_software to find a program's winget id).${perms.autoInstall ? ' Missing programs, Python modules and Node packages reported in errors are installed automatically and the step is run again, so just retry or continue.' : ''}`;
}

/** Pulls the first JSON object out of a model reply (tolerates code fences, thinking tags and prose). */
function parseAction(text) {
  let t = String(text || '');
  if (t.includes('</think>')) t = t.split('</think>').pop();
  t = t.replace(/```(?:json)?/gi, '');
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        const obj = JSON.parse(t.slice(start, i + 1));
        if (obj && (typeof obj.final === 'string' || typeof obj.tool === 'string')) return obj;
      } catch (_) {
        return null;
      }
      return null;
    }
  }
  return null;
}

function insideAllowed(p, folders) {
  const full = path.resolve(String(p || ''));
  return folders.some((f) => {
    const base = path.resolve(f);
    const rel = path.relative(base, full);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

const clip = (s, n = 8000) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}\n…[${t.length - n} more characters]` : t;
};

function runPowerShell(command, { cwd, timeoutMs = 120_000, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { cwd: cwd || HOME, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      projects.killTree(child.pid);
      child.kill();
      err += `\n[stopped: took longer than ${Math.round(timeoutMs / 60_000)} minutes]`;
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(`exit code ${code}\n${clip(out, 7000)}${err.trim() ? `\n[errors]\n${clip(err, 2000)}` : ''}`);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve(`could not start PowerShell: ${e.message}`);
    });
  });
}

class AgentManager {
  /**
   * @param {object} o
   * @param {{get,set}} o.settings  holds settings.agent (permissions)
   * @param {(model:string, messages:Array) => Promise<string>} o.complete  calls the AI model
   * @param {(evt:object) => void} o.emit  sends task updates / approval requests to the UI
   * @param {object} o.actions  { openUrl, openPath, extract, fetchText, generateImage }
   */
  constructor({ settings, complete, emit, actions, spawnImpl = spawn, hasTool = projects.hasTool }) {
    Object.assign(this, { settings, complete, emit, actions, spawnImpl, hasTool });
    this.tasks = new Map();
    this.approvals = new Map(); // approval id -> resolve(decision)
    this.processes = new projects.ProcessManager({ spawnImpl });
    this.installer = new AI.Installer({ run: (cmd, o) => projects.runPs(cmd, { ...o, spawnImpl: this.spawnImpl }), hasTool: (exe) => this.hasTool(exe) });
  }

  /** May this task install something it found missing? (automatic, or asks you) */
  async mayInstall(t, item, perms) {
    const mode = perms.tools.install_package;
    if (mode === 'deny') return false;
    if (perms.autoInstall || mode === 'allow') {
      this.note(t, `📦 Installing ${item.label || item.name} automatically (${item.why || 'needed for this task'})`);
      return true;
    }
    return this.askPermission(t, 'install_package', { manager: item.manager, name: item.name }, `${item.why || 'Needed for this task'}: install ${item.label || item.name}?\n⚠ ${RISK.install_package}`);
  }

  /** A line in the task's steps (shown in the chat). */
  note(t, title) {
    if (!t) return;
    t.steps.push({ kind: 'tool', title, detail: '' });
    this.update(t);
  }

  /** Runs a PowerShell command; on "not installed" errors installs what is missing and runs it again. */
  async runFixing(t, perms, command, { cwd, timeoutMs, progress = () => {} }) {
    const step = () => projects.runPs(command, { cwd, timeoutMs, spawnImpl: this.spawnImpl, onOutput: (o) => progress(String(o).slice(-600)) });
    return this.installer.withAutoInstall(step, { cwd, progress, allowInstall: (item) => this.mayInstall(t, item, perms) });
  }

  get permissions() {
    const p = this.settings.get('agent') || {};
    return { ...DEFAULT_PERMISSIONS, ...p, tools: { ...DEFAULT_PERMISSIONS.tools, ...(p.tools || {}) }, folders: p.folders || DEFAULT_PERMISSIONS.folders };
  }

  setPermissions(patch) {
    const cur = this.permissions;
    const next = { ...cur };
    if (patch.tools) for (const [k, v] of Object.entries(patch.tools)) if (TOOL_DOCS[k] && ['ask', 'allow', 'deny'].includes(v)) next.tools = { ...next.tools, [k]: v };
    if (Array.isArray(patch.folders)) next.folders = [...new Set(patch.folders.map((f) => path.resolve(String(f))))].filter((f) => fs.existsSync(f));
    if (patch.maxSteps) next.maxSteps = Math.max(1, Math.min(40, Number(patch.maxSteps) || 12));
    if (typeof patch.autoInstall === 'boolean') next.autoInstall = patch.autoInstall;
    if (typeof patch.workspaceAuto === 'boolean') next.workspaceAuto = patch.workspaceAuto;
    this.settings.set({ agent: next });
    return next;
  }

  list() {
    return [...this.tasks.values()].map((t) => this.snapshot(t)).sort((a, b) => b.created - a.created);
  }

  snapshot(t) {
    return { id: t.id, goal: t.goal, model: t.model, status: t.status, steps: t.steps, result: t.result, created: t.created, finished: t.finished || null, waiting: t.waiting || null, workspace: t.workspace || null, chatId: t.chatId || null };
  }

  update(t) {
    this.emit({ type: 'task', task: this.snapshot(t) });
  }

  stop(id) {
    const t = this.tasks.get(id);
    if (!t) return;
    t.stopRequested = true;
    if (t.waiting) {
      const r = this.approvals.get(t.waiting.id);
      if (r) r('deny');
    }
  }

  answer(approvalId, decision) {
    const r = this.approvals.get(approvalId);
    if (r) r(decision);
  }

  /** Starts a task. Returns its id; progress arrives through emit(). */
  start({ goal, model, context = '', maxSteps = null, folders = [], workspace = null, chatId = null }) {
    const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const ws = workspace && fs.existsSync(String(workspace)) ? path.resolve(String(workspace)) : null;
    const t = { id, goal: String(goal).slice(0, 4000), model, status: 'running', steps: [], result: null, created: Date.now(), maxSteps: maxSteps ? Math.max(1, Math.min(60, Number(maxSteps))) : null, folders: [...(ws ? [ws] : []), ...(Array.isArray(folders) ? folders : []).map(String).filter((f) => fs.existsSync(f))].slice(0, 10), workspace: ws, chatId: chatId ? String(chatId) : null };
    this.tasks.set(id, t);
    this.run(t, context).catch((e) => {
      t.status = 'error';
      t.result = e.message;
      t.finished = Date.now();
      this.update(t);
    });
    this.update(t);
    return id;
  }

  async askPermission(t, tool, args, why) {
    const id = `${t.id}-${t.steps.length}`;
    t.status = 'waiting';
    t.waiting = { id, tool, args, why };
    this.update(t);
    this.emit({ type: 'approval', taskId: t.id, approval: t.waiting, goal: t.goal });
    let timer;
    const decision = await new Promise((resolve) => {
      this.approvals.set(id, resolve);
      timer = setTimeout(() => resolve('deny'), 15 * 60_000); // nobody answered
    });
    clearTimeout(timer);
    this.approvals.delete(id);
    t.waiting = null;
    t.status = 'running';
    if (decision === 'always') this.setPermissions({ tools: { [tool]: 'allow' } });
    return decision === 'allow' || decision === 'always';
  }

  async execTool(tool, args, perms, progress = () => {}, t = null) {
    const a = args || {};
    const ws = t && t.workspace;
    const need = (p0) => {
      // in a chat workspace, relative paths are inside it
      const p = ws && p0 != null && !path.isAbsolute(String(p0)) ? path.join(ws, String(p0)) : p0;
      if (!insideAllowed(p, perms.folders)) throw new Error(`"${p0}" is outside the folders the agent may use (Permissions page).`);
      return path.resolve(p);
    };
    const home = ws || perms.folders[0];
    if (APP_TOOLS[tool]) {
      if (!this.actions.app) throw new Error('Connected apps are not available.');
      if (tool === 'drive_upload') a.path = need(a.path);
      const r = await this.actions.app(tool, a);
      return typeof r === 'string' ? clip(r, 15000) : clip(JSON.stringify(r, null, 1), 15000);
    }
    switch (tool) {
      case 'extract_archive': {
        const W = require('./workspace');
        const f = need(a.path);
        const dest = need(a.to || path.join(path.dirname(f), path.basename(f).replace(W.ARCHIVE, '') || 'unpacked'));
        progress(`Unpacking ${path.basename(f)}`);
        const r = await W.extractArchive(f, dest);
        const list = W.walk(dest).filter((x) => !x.dir);
        return `Unpacked ${r.files} files (${W.human(r.bytes)}) into ${dest}:\n${list.slice(0, 120).map((x) => `  ${x.path} (${W.human(x.size)})`).join('\n')}${list.length > 120 ? `\n  … ${list.length - 120} more` : ''}`;
      }
      case 'create_archive': {
        const W = require('./workspace');
        const srcs = (Array.isArray(a.paths) ? a.paths : [a.paths]).filter(Boolean).map(need);
        const out = need(a.out || path.join(home, 'archive.zip'));
        progress(`Packing ${srcs.length} item(s) into ${path.basename(out)}`);
        const r = await W.createArchive(srcs, out);
        return `Created ${out}: ${r.files} file(s), ${W.human(r.bytes)}.`;
      }
      case 'list_dir': {
        const dir = need(a.path || home);
        const items = fs.readdirSync(dir, { withFileTypes: true }).slice(0, 300).map((d) => {
          let info = '';
          try {
            const st = fs.statSync(path.join(dir, d.name));
            info = d.isDirectory() ? 'folder' : `${st.size} bytes, modified ${st.mtime.toISOString().slice(0, 16)}`;
          } catch (_) {
            info = '?';
          }
          return `${d.name}${d.isDirectory() ? '/' : ''} — ${info}`;
        });
        return items.join('\n') || '(empty folder)';
      }
      case 'read_file': {
        const f = need(a.path);
        const r = await this.actions.extract(f);
        if (r.kind === 'text') return clip(r.text, 20000);
        if (r.kind === 'image') return `This is an image file (${r.size} bytes). Ask the user to attach it in Chat to describe it.`;
        return r.note || 'Cannot read this file.';
      }
      case 'write_file': {
        const f = need(a.path);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, String(a.content ?? ''), 'utf8');
        return `Wrote ${Buffer.byteLength(String(a.content ?? ''))} bytes to ${f}.`;
      }
      case 'run_command': {
        const cwd = a.cwd ? need(a.cwd) : home;
        const mins = Math.max(1, Math.min(30, Number(a.timeout_minutes) || 2));
        const r = await this.runFixing(t, perms, String(a.command || ''), { cwd, timeoutMs: mins * 60_000, progress });
        return `${r.installs.length ? `${r.installs.join('\n')}\n\n` : ''}exit code ${r.code}\n${clip(r.out, 7000)}`;
      }
      case 'run_script': {
        const cwd = a.cwd ? need(a.cwd) : home;
        const mins = Math.max(1, Math.min(60, Number(a.timeout_minutes) || 10));
        const s = AI.scriptFile(a.language || 'python', a.code);
        progress(`Running the ${s.ext === 'py' ? 'Python' : s.ext === 'js' ? 'Node.js' : 'PowerShell'} script`);
        const r = await this.runFixing(t, perms, s.cmd, { cwd, timeoutMs: mins * 60_000, progress });
        return `${r.installs.length ? `${r.installs.join('\n')}\n\n` : ''}exit code ${r.code}\n${clip(r.out, 7000)}`;
      }
      case 'install_package': {
        const item = { manager: String(a.manager || '').toLowerCase(), name: String(a.name || '').trim() };
        if (!AI.validName(item.manager, item.name)) throw new Error(`"${item.name}" is not a valid ${item.manager || '?'} package name (manager must be pip, npm or winget).`);
        const prog = item.manager === 'winget' ? Object.values(AI.PROGRAMS).find((p) => p.winget && p.winget.toLowerCase() === item.name.toLowerCase()) : null;
        const r = await this.installer.install({ ...item, label: prog ? prog.label : item.name }, { cwd: a.cwd ? need(a.cwd) : null, progress });
        return r.ok ? r.text : `${r.text}\n${item.manager === 'winget' ? 'Use search_software to find the right winget id.' : ''}`;
      }
      case 'search_software':
        return this.installer.search(String(a.query || ''));
      case 'clone_repo': {
        const r = projects.parseRepoUrl(a.url);
        const dest = need(path.join(projects.PROJECTS_DIR, String(a.name || r.repo).replace(/[^\w.-]/g, '_')));
        const c = await projects.cloneRepo(a.url, { dest, haveGit: this.hasTool('git'), spawnImpl: this.spawnImpl });
        const p = projects.detectProject(c.dir);
        return `Downloaded ${r.url} (${c.how}).\n${projects.describeProject(p, (exe) => this.hasTool(exe))}`;
      }
      case 'inspect_project':
        return projects.describeProject(projects.detectProject(need(a.path)), (exe) => this.hasTool(exe));
      case 'install_tool': {
        const t = projects.TOOLS[String(a.name || '').toLowerCase()];
        if (!t) {
          // any other program: a known one by its command name, otherwise search winget
          const p = AI.programFor(a.name);
          if (p) {
            if (p.exe && this.hasTool(p.exe)) return `${p.label} is already installed.`;
            return (await this.installer.install(p, { progress })).text;
          }
          return `"${a.name}" is not in the list of known programs. winget search results:\n${await this.installer.search(String(a.name || ''))}\nInstall one with install_package {"manager":"winget","name":"<Id>"}.`;
        }
        if (this.hasTool(t.exe)) return `${t.label} is already installed.`;
        if (!t.winget) throw new Error(`${t.label} has no automatic installer; the user must install it from ${t.manual}.`);
        if (!this.hasTool('winget')) throw new Error('winget (Windows Package Manager / "App Installer") is not available on this PC; install the tool manually.');
        const r = await projects.runPs(`winget install --id ${t.winget} -e --silent --scope user --accept-package-agreements --accept-source-agreements --disable-interactivity; if ($LASTEXITCODE -ne 0) { winget install --id ${t.winget} -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity }`, { cwd: HOME, timeoutMs: 20 * 60_000, spawnImpl: this.spawnImpl });
        const ok = this.hasTool(t.exe);
        return `${ok ? `Installed ${t.label}.` : `${t.label} may not be installed (exit code ${r.code}).`}\n${clip(r.out.slice(-3000), 3000)}`;
      }
      case 'build_project': {
        const p = projects.detectProject(need(a.path));
        const cmds = Array.isArray(a.commands) && a.commands.length ? a.commands.map(String) : [...p.install, ...p.build];
        if (!cmds.length) return `Nothing to build for this project (${p.kinds.join(', ') || 'unknown type'}).\n${projects.describeProject(p)}`;
        const log = [];
        for (const cmd of cmds) {
          if (isDangerous(cmd)) throw new Error(`Refusing a destructive-looking build command: ${cmd}`);
          progress(`Building: ${cmd}`);
          const r = await this.runFixing(t, perms, cmd, { cwd: p.root, timeoutMs: 30 * 60_000, progress: (o) => progress(`Building: ${cmd}\n${o}`) });
          log.push(`${r.installs.length ? `${r.installs.join('\n')}\n` : ''}> ${cmd}\nexit code ${r.code}\n${clip(r.out.slice(-2500), 2500)}`);
          if (r.code !== 0) return `BUILD FAILED at: ${cmd}\n\n${log.join('\n\n')}`;
        }
        return `BUILD SUCCEEDED in ${p.root}\n\n${log.map((l) => l.slice(-800)).join('\n\n')}\n\nRun command: ${p.run || '(not detected)'}`;
      }
      case 'run_project': {
        const p = projects.detectProject(need(a.path));
        const cmd = String(a.command || p.run || '');
        if (!cmd) throw new Error('No run command was detected; pass "command" (see the README).');
        if (isDangerous(cmd)) throw new Error(`Refusing a destructive-looking command: ${cmd}`);
        const r = await this.processes.start(p.root, cmd);
        return r.text;
      }
      case 'create_project': {
        if (!this.actions.createProject) throw new Error('Not available.');
        const dir = await this.actions.createProject(String(a.name || ''), String(a.template || 'empty'), progress);
        return `Created ${dir}\n${projects.describeProject(projects.detectProject(dir), (exe) => this.hasTool(exe))}`;
      }
      case 'ssh_run': {
        if (!this.actions.sshRun) throw new Error('Not available.');
        const r = await this.actions.sshRun(String(a.connection || ''), String(a.command || ''), a.cwd ? String(a.cwd) : undefined, progress);
        return `exit code ${r.code}\n${clip(r.out.slice(-6000), 6000)}`;
      }
      case 'remote_upload': {
        if (!this.actions.upload) throw new Error('Not available.');
        const local = need(a.local);
        const r = await this.actions.upload(String(a.connection || ''), local, a.remote ? String(a.remote) : undefined, progress);
        return `Uploaded ${r.files} file(s) to ${r.remote}.`;
      }
      case 'deploy_project': {
        if (!this.actions.deploy) throw new Error('Not available.');
        const r = await this.actions.deploy({ root: need(a.path), target: String(a.target || ''), connection: a.connection ? String(a.connection) : undefined, remoteDir: a.remote ? String(a.remote) : undefined, afterCommand: a.after ? String(a.after) : undefined }, progress);
        return `DEPLOYED${r.url ? ` — live at ${r.url}` : ''}\n${clip(r.log.slice(-3000), 3000)}`;
      }
      case 'stop_project': {
        const n = this.processes.stop(a.id || a.path);
        return n ? `Stopped ${n} process(es).` : `Nothing running for "${a.id || a.path}". Running: ${JSON.stringify(this.processes.list().filter((x) => x.running))}`;
      }
      case 'open_url': {
        const u = new URL(String(a.url || ''));
        if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links can be opened.');
        await this.actions.openUrl(u.toString());
        return `Opened ${u} in the browser.`;
      }
      case 'open_app':
        await this.actions.openPath(String(a.target || ''));
        return `Opened ${a.target}.`;
      case 'web_fetch': {
        const u = new URL(String(a.url || ''));
        if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) pages can be fetched.');
        return clip(this.actions.webPage ? await this.actions.webPage(u.toString()) : await this.actions.fetchText(u.toString()), 15000);
      }
      case 'web_search':
        if (!this.actions.webSearch) throw new Error('Web search is not available.');
        return this.actions.webSearch(String(a.query || '').slice(0, 300));
      case 'generate_image':
        return this.actions.generateImage(String(a.prompt || ''));
      default:
        throw new Error(`Unknown tool "${tool}".`);
    }
  }

  /** A step that only touches the chat's workspace folder: runs without asking (when workspaceAuto is on). */
  inWorkspace(t, tool, args, perms) {
    if (!t.workspace || perms.workspaceAuto === false || !WORKSPACE_TOOLS.has(tool)) return false;
    const a = args || {};
    const inWs = (p) => p == null || p === '' || insideAllowed(path.isAbsolute(String(p)) ? p : path.join(t.workspace, String(p)), [t.workspace]);
    if (tool === 'write_file') return a.path != null && inWs(a.path);
    if (tool === 'extract_archive') return inWs(a.path) && inWs(a.to);
    if (tool === 'create_archive') return a.out != null && inWs(a.out);
    if (tool === 'run_script' || tool === 'run_command') return inWs(a.cwd);
    return true; // list_dir / read_file
  }

  /** Permissions for this task: yours, plus the folders of files you attached to it. */
  taskPerms(t) {
    const p = this.permissions;
    return t.folders && t.folders.length ? { ...p, folders: [...new Set([...p.folders, ...t.folders])] } : p;
  }

  async run(t, context) {
    const perms = this.taskPerms(t);
    const messages = [
      { role: 'system', content: systemPrompt(perms, t.workspace, this.actions.connectedApps ? this.actions.connectedApps() : []) },
      { role: 'user', content: `${context ? `${context}\n\n` : ''}Task: ${t.goal}` },
    ];
    let badReplies = 0;
    const limit = t.maxSteps || perms.maxSteps;
    for (let step = 0; step < limit; step++) {
      if (t.stopRequested) break;
      const reply = await this.complete(t.model, messages);
      const action = parseAction(reply);
      if (!action) {
        if (++badReplies > 2) throw new Error('The model did not reply with a usable action. Try a larger or instruction-tuned model.');
        messages.push({ role: 'assistant', content: reply }, { role: 'user', content: 'Reply with ONE JSON object only, as described in the rules.' });
        continue;
      }
      messages.push({ role: 'assistant', content: JSON.stringify(action) });
      if (typeof action.final === 'string') {
        t.status = 'done';
        t.result = action.final;
        t.finished = Date.now();
        t.steps.push({ kind: 'ok', title: 'Done', detail: action.final });
        this.update(t);
        return;
      }
      const tool = action.tool;
      const args = action.args || {};
      const now = this.taskPerms(t);
      const mode = now.tools[tool] || 'deny';
      const label = `${tool} ${tool === 'run_command' ? args.command : tool === 'run_script' ? `(${args.language || 'python'}) ${String(args.code || '').split('\n').find((l) => l.trim() && !/^\s*(#|\/\/|import |from )/.test(l)) || ''}` : JSON.stringify(args)}`.slice(0, 300);
      let allowed = mode === 'allow' || (mode !== 'deny' && now.autoInstall && ['install_tool', 'install_package', 'search_software'].includes(tool)) || (mode !== 'deny' && this.inWorkspace(t, tool, args, now));
      if (mode === 'deny' || !TOOL_DOCS[tool]) allowed = false;
      else if ((mode === 'ask' && !allowed) || (['run_command', 'run_script'].includes(tool) && isDangerous(tool === 'run_script' ? args.code : args.command))) allowed = await this.askPermission(t, tool, args, [action.thought || '', RISK[tool] ? `⚠ ${RISK[tool]}` : ''].filter(Boolean).join('\n'));
      if (t.stopRequested) break;
      let observation;
      if (!allowed) {
        observation = mode === 'deny' ? `The tool "${tool}" is not allowed.` : 'The user denied this action. Choose another approach or finish.';
        t.steps.push({ kind: 'denied', title: `✋ ${label}`, detail: action.thought || '' });
      } else {
        // shown while it runs (builds and installs can take many minutes)
        const step = { kind: 'running', title: `⏳ ${label}`, detail: 'Working…' };
        t.steps.push(step);
        this.update(t);
        let lastUpd = 0;
        const progress = (text) => {
          step.detail = clip(text, 1200);
          if (Date.now() - lastUpd > 1500) {
            lastUpd = Date.now();
            this.update(t);
          }
        };
        try {
          observation = await this.execTool(tool, args, this.taskPerms(t), progress, t);
          Object.assign(step, { kind: /BUILD FAILED/.test(observation) ? 'error' : 'tool', title: `${/BUILD FAILED/.test(observation) ? '⚠' : '🔧'} ${label}`, detail: clip(observation, 1500) });
        } catch (e) {
          observation = `Error: ${e.message}`;
          Object.assign(step, { kind: 'error', title: `⚠ ${label}`, detail: e.message });
        }
      }
      this.update(t);
      messages.push({ role: 'user', content: `Result of ${tool}:\n${clip(observation, 6000)}` });
    }
    t.status = t.stopRequested ? 'stopped' : 'done';
    t.result = t.stopRequested ? 'Stopped.' : `Stopped after ${limit} steps without finishing. Raise the step limit on the Permissions page or simplify the task.`;
    t.finished = Date.now();
    this.update(t);
  }
}

module.exports = { AgentManager, parseAction, isDangerous, insideAllowed, systemPrompt, DEFAULT_PERMISSIONS, TOOL_DOCS };
