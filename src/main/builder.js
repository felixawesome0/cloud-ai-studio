'use strict';
// Dev studio builder: writes or changes a whole app from one prompt.
//
// Small models are poor at squeezing source files into JSON tool calls, so the builder asks for plain
// "file blocks" instead and writes every file itself:
//
//   <<<FILE src/App.jsx>>>
//   …the complete file…
//   <<<END>>>
//
// Then it installs dependencies and builds; if that fails, the error goes back to the model to fix
// (up to two rounds). Replies that get cut off are continued automatically.

const fs = require('fs');
const path = require('path');
const projects = require('./projects');

const TEXT_EXT = /\.(html?|css|scss|js|jsx|ts|tsx|mjs|cjs|json|md|txt|py|rb|go|rs|java|kt|cs|cpp|c|h|php|vue|svelte|dart|yaml|yml|toml|ini|env\.example|xml|sql|sh|ps1|gradle)$/i;
const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'out', '.dart_tool', 'bin', 'obj', '.gradle', '.expo', 'coverage']);

/** Project files (relative paths) and the contents of the important small ones, within a size budget. */
function projectContext(root, budget = 9000) {
  const files = [];
  const walk = (d, depth) => {
    if (depth > 6 || files.length > 400) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(e.name) || e.name.startsWith('.') && e.name !== '.env.example') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else files.push({ rel: path.relative(root, p).split(path.sep).join('/'), size: fs.statSync(p).size });
    }
  };
  walk(root, 0);
  const rank = (f) => (/^(index\.html|package\.json|app\.py|main\.py|requirements\.txt|src\/(main|index|app)\.(jsx?|tsx?)|src\/App\.(jsx|tsx|vue)|lib\/main\.dart|pubspec\.yaml|style\.css|script\.js)$/i.test(f.rel) ? 0 : f.rel.split('/').length);
  const shown = [];
  let used = 0;
  for (const f of [...files].filter((x) => TEXT_EXT.test(x.rel) && x.size < 40_000 && !/lock|\.min\./i.test(x.rel)).sort((a, b) => rank(a) - rank(b) || a.size - b.size)) {
    if (used + f.size > budget) continue;
    shown.push({ rel: f.rel, text: fs.readFileSync(path.join(root, f.rel), 'utf8') });
    used += f.size;
  }
  return { files, shown };
}

/** File blocks from a reply: { files: [{path, content}], deletes: [path], run: cmd|null, plan, open: path|null } */
function parseBlocks(text) {
  const t = String(text || '').replace(/\r\n/g, '\n').replace(/<think>[\s\S]*?<\/think>/g, '');
  const files = [];
  const re = /<<<FILE\s+([^>\n]+?)\s*>>>\n?([\s\S]*?)(?:\n?<<<END>>>|$)/g;
  let m;
  let open = null;
  while ((m = re.exec(t))) {
    let content = m[2];
    // a file wrapped in a Markdown code fence by habit
    const fence = /^\s*```[\w+-]*\n([\s\S]*?)\n```\s*$/.exec(content);
    if (fence) content = fence[1];
    const ended = t.slice(m.index, re.lastIndex).includes('<<<END>>>');
    if (!ended) open = m[1].trim();
    files.push({ path: m[1].trim().replace(/^["'`]|["'`]$/g, ''), content: content.replace(/\n$/, '') + '\n', complete: ended });
  }
  const deletes = [...t.matchAll(/<<<DELETE\s+([^>\n]+?)\s*>>>/g)].map((x) => x[1].trim());
  const run = (/^\s*RUN:\s*(.+)$/m.exec(t) || [])[1] || null;
  const plan = t.split('<<<FILE')[0].replace(/^\s*RUN:.*$/m, '').trim().slice(0, 2000);
  return { files, deletes, run: run && run.trim(), plan, open };
}

/** A path inside the project (no escaping with ".." or absolute paths). */
function safePath(root, rel) {
  const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(root, clean);
  const r = path.relative(path.resolve(root), full);
  if (!clean || r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Refusing to write outside the project: ${rel}`);
  return full;
}

const SYSTEM = `You are a senior full-stack engineer. You build complete, working, good-looking applications.
Answer in this exact format:
1. A short plan (2-6 bullet points).
2. Every file you create or change, COMPLETE (never "..." or "rest unchanged"), each as:
<<<FILE relative/path/to/file>>>
the full file content
<<<END>>>
3. Optionally <<<DELETE relative/path>>> for files to remove.
4. Last line: RUN: <the command that starts the app> (for example "npm run dev"), or RUN: open index.html for a static site.
Rules: modern, clean, accessible code; responsive design; no placeholder lorem ipsum unless asked; keep the existing project structure and dependencies where possible; when you add a dependency, also update package.json / requirements.txt.`;

/**
 * Builds or changes an app.
 * @param {object} o  { root, goal, complete(messages, maxTokens) -> {text, finish}, build?: boolean }
 */
async function buildApp({ root, goal, complete, build = true }, { onStage = () => {}, run = projects.runPs } = {}) {
  const ctx = projectContext(root);
  const info = projects.detectProject(root);
  const listing = ctx.files.slice(0, 200).map((f) => f.rel).join('\n') || '(empty project)';
  const shown = ctx.shown.map((f) => `<<<FILE ${f.rel}>>>\n${f.text}\n<<<END>>>`).join('\n\n');
  const user = `Project type: ${info.kinds.join(', ') || 'new / unknown'}
Files in the project:
${listing}

Current contents of the main files:
${shown || '(none)'}

Task: ${goal}`;
  const written = [];
  const deleted = [];
  let plan = '';
  let runCmd = null;

  const apply = (parsed) => {
    for (const f of parsed.files) {
      const full = safePath(root, f.path);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, f.content, 'utf8');
      if (!written.includes(f.path)) written.push(f.path);
    }
    for (const d of parsed.deletes) {
      const full = safePath(root, d);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        fs.rmSync(full);
        deleted.push(d);
      }
    }
    if (parsed.run) runCmd = parsed.run;
  };

  /** One model turn; continues a reply that was cut off inside a file (up to 3 times). */
  const turn = async (messages) => {
    let r = await complete(messages, 8192);
    let text = r.text;
    for (let i = 0; i < 3; i++) {
      const p = parseBlocks(text);
      const cut = r.finish === 'length' || (p.open && p.files.length);
      if (!cut) break;
      onStage(`Continuing (the reply was long, part ${i + 2})`);
      r = await complete([...messages, { role: 'assistant', content: text }, { role: 'user', content: 'Continue exactly where you stopped, inside the same file. Do not repeat anything already written. Keep the same <<<FILE>>> / <<<END>>> format.' }], 8192);
      text += r.text.replace(/^\s*<<<FILE[^\n]*>>>\n?/, ''); // a restated header for the same file
    }
    return text;
  };

  onStage('Writing the code');
  let messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }];
  let text = await turn(messages);
  let parsed = parseBlocks(text);
  if (!parsed.files.length) {
    onStage('Asking again for complete files');
    messages = [...messages, { role: 'assistant', content: text }, { role: 'user', content: 'You did not output any files. Output every file now, complete, in the <<<FILE path>>> ... <<<END>>> format.' }];
    text = await turn(messages);
    parsed = parseBlocks(text);
  }
  if (!parsed.files.length) throw new Error('The model did not write any files. Try again, or use a larger model (14B+ writes much better code).');
  plan = parsed.plan;
  apply(parsed);
  onStage(`Wrote ${written.length} file${written.length === 1 ? '' : 's'}`);

  // install + build, and let the model fix errors
  let buildLog = '';
  let ok = true;
  const now = projects.detectProject(root);
  const cmds = build ? [...now.install, ...now.build] : [];
  for (let round = 0; round < 3 && cmds.length; round++) {
    ok = true;
    buildLog = '';
    for (const cmd of cmds) {
      onStage(`> ${cmd}`);
      const r = await run(cmd, { cwd: now.root, timeoutMs: 20 * 60_000 });
      buildLog += `> ${cmd}\n${r.out.slice(-2500)}\n`;
      if (r.code !== 0) {
        ok = false;
        break;
      }
    }
    if (ok || round === 2) break;
    onStage(`The build failed: fixing it (round ${round + 1})`);
    const fix = await turn([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `${user}\n\nYou wrote these files: ${written.join(', ')}.\nThe install/build failed:\n${buildLog.slice(-4000)}\n\nFix the cause. Output only the files you change, complete, in the same format.` },
    ]);
    apply(parseBlocks(fix));
  }
  return { plan, written, deleted, run: runCmd || now.run || null, built: cmds.length ? ok : null, buildLog: buildLog.slice(-6000) };
}

module.exports = { buildApp, parseBlocks, projectContext, safePath };
