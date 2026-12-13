'use strict';
// Deploying a Dev studio project:
//   server  — upload the built site/app to your own server (SFTP or FTP), then optionally run a command
//             there over SSH (e.g. "npm ci && pm2 restart app")
//   vercel / netlify — their official command-line tools (with a token you add once; stored encrypted)
//   github-pages — publishes the build folder to the gh-pages branch of the project's GitHub repo
//   docker  — builds a container image locally
// And new projects from templates (website, React, Node API, Python, Electron, Expo mobile, Flutter, .NET).

const fs = require('fs');
const path = require('path');
const projects = require('./projects');
const conns = require('./connections');

/** The folder that holds the finished site/app after a build. */
function outputDir(root) {
  for (const d of ['dist', 'build', 'out', '_site', 'public', 'www']) {
    const p = path.join(root, d);
    if (fs.existsSync(path.join(p, 'index.html'))) return p;
  }
  for (const d of ['dist', 'build', 'out']) if (fs.existsSync(path.join(root, d))) return path.join(root, d);
  return root;
}

const TARGETS = {
  server: { label: 'My server (SFTP / FTP)', needs: 'connection' },
  vercel: { label: 'Vercel', needs: 'token', token: 'VERCEL_TOKEN', help: 'vercel.com → Account settings → Tokens' },
  netlify: { label: 'Netlify', needs: 'token', token: 'NETLIFY_AUTH_TOKEN', help: 'app.netlify.com → User settings → Applications → Personal access tokens' },
  'github-pages': { label: 'GitHub Pages', needs: 'git', help: 'the project must be a GitHub repository you can push to' },
  docker: { label: 'Docker image (local)', needs: 'docker' },
};

/**
 * @param {object} o
 * @param {string} o.root            project folder
 * @param {string} o.target          server | vercel | netlify | github-pages | docker
 * @param {string} [o.connection]    for server
 * @param {string} [o.remoteDir]
 * @param {string} [o.afterCommand]  run over SSH after uploading
 * @param {boolean} [o.build=true]   build first (detected build command)
 * @param {ConnectionStore} o.store
 */
async function deploy(o, { onStage = () => {}, run = projects.runPs, spawnImpl } = {}) {
  const root = projects.projectRoot(o.root);
  const p = projects.detectProject(root);
  const log = [];
  const sh = async (cmd, env = {}) => {
    onStage(`> ${cmd}`);
    const r = await run(cmd, { cwd: root, timeoutMs: 30 * 60_000, ...(spawnImpl ? { spawnImpl } : {}), env });
    log.push(`> ${cmd}\n${r.out.slice(-3000)}`);
    if (r.code !== 0) throw Object.assign(new Error(`Failed at: ${cmd}\n${r.out.slice(-2000)}`), { log: log.join('\n\n') });
    return r.out;
  };
  if (o.build !== false && (o.target === 'server' || o.target === 'github-pages' || o.target === 'netlify')) {
    for (const cmd of [...p.install, ...p.build]) await sh(cmd);
  }
  const out = outputDir(root);
  let url = null;
  switch (o.target) {
    case 'server': {
      if (!o.connection) throw new Error('Choose a saved server connection.');
      onStage(`Uploading ${path.relative(root, out) || 'the project'} to ${o.store.get(o.connection).name}`);
      const r = await conns.upload(o.store, o.connection, out, o.remoteDir, { onProgress: (n, t, f) => onStage(`Uploading ${n}/${t}: ${f}`) });
      log.push(`Uploaded ${r.files} file(s) to ${r.remote}`);
      if (o.afterCommand) {
        onStage(`Running on the server: ${o.afterCommand}`);
        const x = await conns.sshExec(o.store, o.connection, o.afterCommand, { cwd: r.remote });
        log.push(`(server) $ ${o.afterCommand}\n${x.out.slice(-3000)}`);
        if (x.code !== 0) throw Object.assign(new Error(`The server command failed (exit ${x.code}).\n${x.out.slice(-1500)}`), { log: log.join('\n\n') });
      }
      break;
    }
    case 'vercel': {
      const token = o.store.token('VERCEL_TOKEN');
      if (!token) throw new Error('Add your Vercel token first (Code → Deploy → Tokens).');
      const res = await sh(`npx --yes vercel@latest deploy --prod --yes --token "$env:CC_TOKEN"`, { CC_TOKEN: token });
      url = (res.match(/https:\/\/[\w.-]+\.vercel\.app\S*/g) || []).pop() || null;
      break;
    }
    case 'netlify': {
      const token = o.store.token('NETLIFY_AUTH_TOKEN');
      if (!token) throw new Error('Add your Netlify token first (Code → Deploy → Tokens).');
      const res = await sh(`npx --yes netlify-cli@latest deploy --prod --dir "${out}"`, { NETLIFY_AUTH_TOKEN: token });
      url = (res.match(/https:\/\/[\w.-]+\.netlify\.app\S*/g) || []).pop() || null;
      break;
    }
    case 'github-pages': {
      await sh('git remote get-url origin');
      await sh(`npx --yes gh-pages@6 -d "${out}"`);
      const remote = (await sh('git remote get-url origin')).trim();
      const m = /github\.com[/:]([^/]+)\/(.+?)(\.git)?$/.exec(remote);
      url = m ? `https://${m[1]}.github.io/${m[2]}/` : null;
      break;
    }
    case 'docker': {
      if (!fs.existsSync(path.join(root, 'Dockerfile'))) throw new Error('This project has no Dockerfile. Ask the AI builder to add one.');
      const tag = path.basename(root).toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
      await sh(`docker build -t ${tag}:latest .`);
      log.push(`Built image ${tag}:latest. Run it with: docker run -p 8080:8080 ${tag}:latest`);
      break;
    }
    default:
      throw new Error(`Unknown deploy target "${o.target}".`);
  }
  return { ok: true, url, output: out, log: log.join('\n\n') };
}

// ------------------------------------------------------------------ new projects
const TEMPLATES = {
  website: { label: 'Website (HTML, CSS, JavaScript)', tools: [] },
  react: { label: 'React web app (Vite)', tools: ['node'], cmd: (name) => `npm create vite@latest "${name}" -- --template react` },
  vue: { label: 'Vue web app (Vite)', tools: ['node'], cmd: (name) => `npm create vite@latest "${name}" -- --template vue` },
  next: { label: 'Next.js full-stack app', tools: ['node'], cmd: (name) => `npx --yes create-next-app@latest "${name}" --yes --use-npm` },
  node: { label: 'Node.js API (Express)', tools: ['node'] },
  python: { label: 'Python web app (Flask)', tools: ['python'] },
  electron: { label: 'Desktop app (Electron)', tools: ['node'] },
  expo: { label: 'Mobile app — Android & iOS (Expo / React Native)', tools: ['node'], cmd: (name) => `npx --yes create-expo-app@latest "${name}" --yes` },
  flutter: { label: 'Mobile & desktop app (Flutter)', tools: ['flutter'], cmd: (name) => `flutter create "${name.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}"` },
  dotnet: { label: 'C# web app (.NET)', tools: ['dotnet'], cmd: (name) => `dotnet new webapp -o "${name}"` },
  empty: { label: 'Empty folder (the AI decides)', tools: [] },
};

const FILES = {
  website: {
    'index.html': '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1">\n  <title>__NAME__</title>\n  <link rel="stylesheet" href="style.css">\n</head>\n<body>\n  <main class="wrap">\n    <h1>__NAME__</h1>\n    <p>Your new website. Ask the AI builder to design it.</p>\n  </main>\n  <script src="script.js"></script>\n</body>\n</html>\n',
    'style.css': '*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui,sans-serif;color:#1f1e1d;background:#faf9f5}.wrap{max-width:860px;margin:0 auto;padding:64px 24px}h1{font-size:2.4rem}\n',
    'script.js': "console.log('Ready');\n",
  },
  node: {
    'package.json': '{\n  "name": "__SLUG__",\n  "version": "1.0.0",\n  "private": true,\n  "scripts": { "start": "node index.js", "dev": "node --watch index.js" },\n  "dependencies": { "express": "^4.21.0" }\n}\n',
    'index.js': "const express = require('express');\nconst app = express();\napp.use(express.json());\napp.get('/', (req, res) => res.json({ ok: true, app: '__NAME__' }));\nconst port = process.env.PORT || 3000;\napp.listen(port, () => console.log(`Listening on http://localhost:${port}`));\n",
  },
  python: {
    'requirements.txt': 'flask>=3\n',
    'app.py': "from flask import Flask, jsonify\n\napp = Flask(__name__)\n\n\n@app.get('/')\ndef home():\n    return jsonify(ok=True, app='__NAME__')\n\n\nif __name__ == '__main__':\n    app.run(debug=True, port=5000)\n",
  },
  electron: {
    'package.json': '{\n  "name": "__SLUG__",\n  "version": "1.0.0",\n  "private": true,\n  "main": "main.js",\n  "scripts": { "start": "electron ." },\n  "devDependencies": { "electron": "^33.0.0" }\n}\n',
    'main.js': "const { app, BrowserWindow } = require('electron');\napp.whenReady().then(() => {\n  const win = new BrowserWindow({ width: 1000, height: 700 });\n  win.loadFile('index.html');\n});\napp.on('window-all-closed', () => app.quit());\n",
    'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>__NAME__</title></head><body style="font-family:system-ui;padding:40px"><h1>__NAME__</h1><p>Your desktop app.</p></body></html>\n',
  },
  empty: { 'README.md': '# __NAME__\n\nDescribe what to build in the AI builder.\n' },
};

/** Creates a new project from a template. Returns the project folder. */
async function createProject({ name, template, parent = projects.PROJECTS_DIR }, { onStage = () => {}, run = projects.runPs, hasTool = projects.hasTool } = {}) {
  const t = TEMPLATES[template] ? template : 'empty';
  const clean = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '').slice(0, 60);
  if (!clean) throw new Error('Give the project a name.');
  const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app';
  fs.mkdirSync(parent, { recursive: true });
  const dir = path.join(parent, template === 'flutter' ? slug.replace(/-/g, '_') : clean);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`A project called "${clean}" already exists.`);
  for (const tool of TEMPLATES[t].tools) {
    const T = projects.TOOLS[tool];
    if (T && !hasTool(T.exe)) throw Object.assign(new Error(`This template needs ${T.label}. Install it in Code → Tools (or let the AI builder install it).`), { missingTool: tool });
  }
  if (TEMPLATES[t].cmd) {
    onStage(`Creating the ${TEMPLATES[t].label} project`);
    const r = await run(TEMPLATES[t].cmd(path.basename(dir)), { cwd: parent, timeoutMs: 15 * 60_000 });
    if (r.code !== 0 || !fs.existsSync(dir)) throw new Error(`Creating the project failed:\n${r.out.slice(-1500)}`);
  } else {
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, body] of Object.entries(FILES[t] || FILES.empty)) fs.writeFileSync(path.join(dir, f), body.replace(/__NAME__/g, clean).replace(/__SLUG__/g, slug));
  }
  return dir;
}

module.exports = { deploy, outputDir, TARGETS, TEMPLATES, createProject };
