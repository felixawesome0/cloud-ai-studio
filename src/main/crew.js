'use strict';
// The tool crew: several dedicated tools, each with its own job, working together on one request with the
// chat model. Every tool reports its step in the chat as it works.
//
//   software ("design a payment plugin")
//     🖼 image reader   pictures you attached → a written description the model can use
//     📐 architect      plan: parts, files, public API, data flow, security, how to test   → docs/ARCHITECTURE.md
//     🎨 designer       how it looks: a self-contained HTML mock-up, previewed in the chat  → design/mockup.html
//     💻 coder          writes the code (complete files) from the plan and the design
//     🧪 tester         sets up the environment (installs what's missing), writes and runs tests
//     🐞 debugger       when tests fail: reads the errors, fixes the code, runs the tests again
//
//   email ("an email template with Acme's logo, save it as .eml")
//     🖼 image reader → 🔎 researcher (finds and downloads the logo) → 🎨 designer (HTML email) →
//     📧 builder (.eml with the logo embedded) → 👁 preview → 💾 saved where you asked
//
// Changes ("make the button green", or a new screenshot) run the designer, coder and tester again.

const fs = require('fs');
const path = require('path');
const EF = require('./emailFile');

const SAVE_TO = /\b(?:save|put|store|copy|export)\b[^.\n]*?\b(?:to|in|into|on|at)\s+((?:[a-z]:\\|\\\\)[^\n"'<>|?*]*?|(?:my |the )?(?:desktop|documents|downloads|pictures)(?: folder)?(?:\\[^\s"'<>|?*]+)*)(?=[.,;!]?\s*$|[.,;!]\s|\s+(?:as|and|then)\b|$)/i;

/** "save it to D:\Mail" / "in my Downloads folder" → the folder named in a message, or null. */
function saveTarget(text) {
  const m = SAVE_TO.exec(String(text || ''));
  if (!m) return null;
  let p = m[1].trim().replace(/[.\s]+$/, '');
  if (!/^[a-z]:\\$/i.test(p)) p = p.replace(/\\+$/, ''); // "D:\Mail\" → "D:\Mail" (but keep "D:\")
  return p;
}

/** The company whose logo is wanted: "with the logo of Acme Corp", "Acme's logo", "for Acme". */
function companyOf(text) {
  const t = String(text || '');
  const m = /\blogo of ([A-Z][\w&.'-]*(?:\s+[A-Z0-9][\w&.'-]*){0,4})/.exec(t)
    || /\b([A-Z][\w&.-]*(?:\s+[A-Z0-9][\w&.-]*){0,4})'s logo/.exec(t)
    || /\b(?:for|from|by) ([A-Z][\w&.'-]*(?:\s+[A-Z0-9][\w&.'-]*){0,4})\b/.exec(t)
    || /\blogo of ([\w&.'-]+(?:\s+[\w&.'-]+){0,3}?)(?=\s+(?:and|then|to|in|as|with)\b|[.,]|$)/i.exec(t);
  return m ? m[1].replace(/\s+(and|then|to|in|as|with)$/i, '').trim() : null;
}

const block = (text, lang) => {
  const m = new RegExp('```' + lang + '\\s*\\n([\\s\\S]*?)```', 'i').exec(String(text || ''));
  return m ? m[1].trim() : null;
};
/** "compile as zip", "package it into a .zip", "zip it up", "as a zip file". */
const wantsZip = (text) => /\b(zip|zipped|\.zip)\b|\bcompress(ed)?\b|\barchive\b/i.test(String(text || '')) && !/\b(unzip|extract|decompress)\b/i.test(String(text || ''));
const slug = (s) => String(s || 'project').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';

const P = require('./platforms');

/** `php -l` on every PHP file when PHP is installed: {available, issues}. */
function phpLint(root) {
  const { execFile } = require('child_process');
  const lint = (f) => new Promise((resolve) => execFile('php', ['-l', f], { timeout: 20_000, windowsHide: true }, (err, stdout, stderr) => resolve(err && err.code === 'ENOENT' ? null : { ok: !err, out: `${stdout || ''}${stderr || ''}` })));
  return (async () => {
    const files = P.listFiles(root, (p) => /\.php$/i.test(p)).slice(0, 80);
    const issues = [];
    for (const f of files) {
      const r = await lint(f);
      if (r === null) return { available: false, issues: [] };
      if (!r.ok) issues.push({ file: path.relative(root, f).split(path.sep).join('/'), problem: `PHP syntax error: ${(/(Parse error|Fatal error)[^\n]*/.exec(r.out) || [r.out.trim().split('\n')[0]])[0].slice(0, 240)}` });
    }
    return { available: true, issues };
  })();
}

/** The architect's instructions; a known platform (WordPress, WooCommerce, browser extension…) fixes the stack. */
function architectPrompt(platform, slug) {
  const stack = platform
    ? `## Tech stack — this is a ${platform.label}. ${platform.stack} The folder / slug is "${slug}".`
    : '## Tech stack (the one the request names; otherwise something simple that runs on Windows, e.g. Node.js or Python; say why)';
  const test = platform && platform.php
    ? '## How to test (how to install it in WordPress and try every feature by hand; the app also checks PHP syntax and WordPress security rules automatically)'
    : '## How to test (exact commands, e.g. "npm test"; tests must run offline with mocks or test keys)';
  return `You are the software ARCHITECT in a team (architect, designer, coder, tester, debugger). Plan the requested software before anyone writes code.
Write Markdown with these sections:
# <name>
## What it does
${stack}
## Files (one per line: \`path\` — purpose; every file the project needs, paths relative to the project folder)
## Public API / how it is used (functions, hooks, shortcodes, events, HTTP endpoints, config)
## Data flow
## Security (secrets, validation, PCI-style rules for payments: never store card numbers, use the provider's tokens / test mode)
${test}
${platform ? `\n${platform.rules}\n` : ''}Be concrete and brief.`;
}

const DESIGNER = `You are the UI DESIGNER in a software team. Show how the requested thing looks to its users.
Reply with:
1. 3-6 bullet points of design decisions (layout, colours with hex codes, typography, states: loading / error / success).
2. ONE complete, self-contained HTML mock-up (inline CSS, no external files except Google Fonts, realistic sample content, every state the user will see shown on the page) in a \`\`\`html block.`;

const EMAIL_DESIGNER = `You design HTML e-mails that look right in Outlook, Gmail and Apple Mail.
Rules: table-based layout 600px wide, ALL CSS inline (a small <style> in <head> only for mobile tweaks), web-safe fonts, bulletproof buttons, alt text on images, a hidden preheader, footer with unsubscribe / address placeholders.
If a logo is available, use <img src="cid:logo" ...> for it (exactly that src).
Reply with:
SUBJECT: <subject line>
\`\`\`html
<the complete HTML document>
\`\`\`
\`\`\`text
<the plain-text version>
\`\`\``;

class Crew {
  /**
   * @param {object} d
   * @param {(messages, maxTokens) => Promise<string>} d.complete          the chat model
   * @param {(images:string[], question:string) => Promise<string>} d.vision
   * @param {object} d.web                                                 search / get
   * @param {(root, goal) => Promise<object>} d.buildApp
   * @param {(o, onProgress) => Promise<{status, result, steps}>} d.runAgent
   * @param {import('./workspace').Workspaces} d.workspaces
   * @param {(dir:string) => Promise<string>} d.preview                   a local http address for a folder
   * @param {(files:string[], target:string) => string[]} d.saveTo
   * @param {(f) => Promise<object>} [d.fetchImpl]
   */
  constructor(d) {
    this.d = d;
  }

  step(t, title, detail = '', kind = 'running') {
    return this.d.workspaces.step(t, title, detail, kind);
  }

  /** Runs a slow model call while the step shows how long it has been working (“· 2m 10s”). */
  async timed(t, s, fn) {
    const base = s.title;
    const t0 = Date.now();
    const iv = setInterval(() => {
      const sec = Math.round((Date.now() - t0) / 1000);
      s.title = `${base} · ${sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`}`;
      this.d.workspaces.push(t);
    }, 5000);
    try {
      return await fn();
    } finally {
      clearInterval(iv);
      s.title = base;
    }
  }

  done(t, s, title, detail, kind = 'tool') {
    Object.assign(s, { kind, title, ...(detail != null ? { detail } : {}) });
    this.d.workspaces.push(t);
  }

  /** Pictures → text the model can use (the vision model reads them). */
  async readImages(t, images, focus) {
    if (!images || !images.length) return '';
    const s = this.step(t, `🖼 Image reader: looking at ${images.length} picture(s)`);
    try {
      const text = await this.d.vision(images, `Describe this picture for a ${focus} so they can build from it: layout and parts, every visible text, colours (hex), fonts, sizes and spacing, logos, states (buttons, errors). Be exact and complete.`);
      this.done(t, s, `🖼 Image reader: described ${images.length} picture(s)`, String(text).slice(0, 1500));
      return `\n\nWhat the user's picture(s) show (described by the image reader):\n${text}`;
    } catch (e) {
      this.done(t, s, '⚠ Image reader: could not read the pictures', e.message, 'error');
      return '';
    }
  }

  /**
   * @param {{chatId, title, goal, kind:'software'|'email', images?:string[], prior?:object}} o
   */
  async run(o) {
    const ws = this.d.workspaces;
    const dir = ws.dirFor(o.chatId, o.title);
    const change = !!o.prior;
    const t = ws.task(o.chatId, `${change ? 'Changing' : 'Making'}: ${String(o.goal).slice(0, 80)}`);
    t.dir = dir;
    if (o.modelNote) this.step(t, o.modelNote, '', /^⚠/.test(o.modelNote) ? 'denied' : 'tool');
    try {
      const r = o.kind === 'email' ? await this.email(t, dir, o) : await this.software(t, dir, o);
      const target = saveTarget(o.goal);
      if (target && r.files.length) {
        const s = this.step(t, `💾 Saving to ${target}`);
        try {
          const saved = this.d.saveTo(r.files.filter((f) => f.main).map((f) => f.path).slice(0, 5), target);
          r.saved = saved;
          this.done(t, s, `💾 Saved to ${path.dirname(saved[0] || target)}`, saved.join('\n'));
        } catch (e) {
          this.done(t, s, `⚠ Could not save to ${target}`, e.message, 'error');
        }
      }
      t.status = 'done';
      this.step(t, '✅ Done', r.summary || '', 'ok');
      return { taskId: t.id, model: o.model || null, ...r };
    } catch (e) {
      t.status = 'error';
      for (const x of t.steps || []) if (x.kind === 'running') x.kind = 'error'; // no step keeps "working" after a failure
      if (/fetch failed|ECONNRESET|socket hang up|terminated/i.test(e.message)) e.message = `The connection to the model was lost (${e.message}). The GPU session may have stopped: check GPU Cloud, then ask again; the files made so far are kept.`;
      this.step(t, `⚠ ${e.message}`, '', 'error');
      throw e;
    } finally {
      t.finished = Date.now();
      ws.push(t);
    }
  }

  // ---------------------------------------------------------------- software
  async software(t, dir, o) {
    const prior = o.prior || null;
    // WordPress / WooCommerce / browser extension…: the stack, rules, required files and checks of that platform
    // "rebuild this plugin and add payment": start from the code you uploaded to this chat, not from nothing
    const source = !prior && P.ABOUT_EXISTING(o.goal) ? P.findUploadedSource(dir) : null;
    let platform = (prior && prior.platform && P.PLATFORMS.find((x) => x.id === prior.platform)) || P.detectPlatform(o.goal) || (source ? P.detectFromFiles(source.path) : null);
    const name = source
      ? `${slug(path.basename(source.path))}${platform ? '' : '-v2'}`
      : platform ? P.productSlug(o.goal, platform.suffix) : slug(o.goal.replace(/^(please\s+)?(design|build|create|make|write|develop)\s+(me\s+)?(an?\s+|the\s+)?/i, '').replace(/\s+and\s+(compile|package|zip)[\s\S]*$/i, ''));
    // never inside (or on top of) the upload: the upload stays exactly as you gave it
    const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
    const root = prior && prior.root && fs.existsSync(prior.root) ? prior.root : path.join(dir, source && overlaps(path.join(dir, name), source.path) ? `${name}-v2` : name);
    if (source && !fs.existsSync(path.join(root, 'docs', 'ARCHITECTURE.md'))) {
      fs.mkdirSync(root, { recursive: true });
      fs.cpSync(source.path, root, { recursive: true, force: false, errorOnExist: false, filter: (p) => !/[\\/](node_modules|\.git)$/.test(p) });
      this.step(t, `📂 Starting from your uploaded code: ${path.basename(source.path)} (${source.files} code file(s))`, `Copied to ${path.basename(root)} — your upload stays unchanged.`, 'tool');
      platform = platform || P.detectFromFiles(root);
    }
    const pslug = path.basename(root);
    if (platform) this.step(t, `🧭 Target: ${platform.label} · ${pslug}`, platform.stack, 'tool');
    fs.mkdirSync(root, { recursive: true });
    const pictures = await this.readImages(t, o.images, 'software designer and developer');
    const files = [];

    // 📐 architect (a change keeps the plan unless it asks for something structural)
    let plan = prior && prior.planFile && fs.existsSync(prior.planFile) ? fs.readFileSync(prior.planFile, 'utf8') : '';
    const planFile = path.join(root, 'docs', 'ARCHITECTURE.md');
    if (!plan || /\b(architecture|restructure|redesign|new feature|add (an? )?(api|endpoint|module|provider|database))\b/i.test(o.goal)) {
      const s = this.step(t, `📐 Architect: ${plan ? 'updating' : 'planning'} the structure`);
      // existing code (an upload, or an earlier version): the plan builds on it, in its language and structure
      const existing = P.listFiles(root).map((f) => path.relative(root, f).split(path.sep).join('/')).filter((f) => !/^(docs|design)\//.test(f)).slice(0, 120);
      const existingNote = existing.length ? `\n\nThe project already has these files (the user's code: keep its language, structure and working parts; change and add only what the request needs):\n${existing.join('\n')}` : '';
      plan = String(await this.timed(t, s, () => this.d.complete([{ role: 'system', content: architectPrompt(platform, pslug) }, { role: 'user', content: `${plan ? `Current plan:\n${plan}\n\nChange requested: ` : 'Request: '}${o.goal}${pictures}${existingNote}` }], 2000))).trim();
      fs.mkdirSync(path.dirname(planFile), { recursive: true });
      fs.writeFileSync(planFile, plan, 'utf8');
      const stack = (/##\s*Tech stack[^\n]*\n([\s\S]*?)(\n##|$)/i.exec(plan) || [])[1] || '';
      this.done(t, s, `📐 Architect: plan written (docs/ARCHITECTURE.md)`, `${stack.trim().slice(0, 400)}\n\n${plan.slice(0, 900)}`);
    }
    files.push({ path: planFile, name: 'ARCHITECTURE.md', mime: 'text/markdown' });

    // 🎨 designer: how it looks, as a page you can open
    const mock = path.join(root, 'design', 'mockup.html');
    let designNotes = '';
    {
      const s = this.step(t, `🎨 Designer: ${prior ? 'updating' : 'drawing'} how it looks`);
      const before = fs.existsSync(mock) ? fs.readFileSync(mock, 'utf8').slice(0, 14_000) : '';
      // the mock-up helps but is not needed: if it fails, the coder works from the plan
      try {
        const reply = await this.timed(t, s, () => this.d.complete([{ role: 'system', content: DESIGNER }, { role: 'user', content: `Request: ${o.goal}${pictures}\n\nArchitecture:\n${plan.slice(0, 5000)}${before ? `\n\nCurrent mock-up (change it as asked, keep the rest):\n\`\`\`html\n${before}\n\`\`\`` : ''}` }], 3500));
        const html = block(reply, 'html') || ((/```html\s*\n([\s\S]*<\/html>)/i.exec(String(reply)) || [])[1] || null);
        designNotes = String(reply).split('```')[0].trim();
        if (html) {
          fs.mkdirSync(path.dirname(mock), { recursive: true });
          fs.writeFileSync(mock, html, 'utf8');
          this.done(t, s, '🎨 Designer: mock-up ready (design/mockup.html)', designNotes.slice(0, 900));
        } else this.done(t, s, '⚠ Designer: no mock-up came back (the coder works from the plan)', designNotes.slice(0, 600), 'denied');
      } catch (e) {
        this.done(t, s, '⚠ Designer: skipped the mock-up (the coder works from the plan)', String(e.message || e), 'denied');
      }
    }
    let mockupUrl = null;
    if (fs.existsSync(mock)) {
      files.push({ path: mock, name: 'mockup.html', mime: 'text/html' });
      mockupUrl = await this.d.preview(path.dirname(mock)).then((u) => `${u.replace(/\/$/, '')}/mockup.html`).catch(() => null);
    }

    // 💻 coder
    const c = this.step(t, `💻 Coder: ${prior ? 'changing' : 'writing'} the code`);
    const mockHtml = fs.existsSync(mock) ? fs.readFileSync(mock, 'utf8').slice(0, 9000) : '';
    const goal = `${prior ? `Change the project: ${o.goal}` : o.goal}${pictures}

Follow this architecture (docs/ARCHITECTURE.md):
${plan.slice(0, 7000)}

Design decisions:
${designNotes.slice(0, 1500)}
${mockHtml ? `The UI must look like this mock-up (design/mockup.html):\n${mockHtml}` : ''}

${platform
    ? `This is a ${platform.label}; the project folder is "${pslug}"${platform.php && platform.id !== 'wp-theme' ? ` and the main file is ${P.mainPluginFile(root) || `${pslug}.php`}` : ''}. ${platform.stack}
${platform.rules}
Write every file of the plan, complete and working, with real functionality (no TODOs, no stubs). Do not add package.json, Node.js or Python files unless the plan needs them.`
    : 'Write a complete, working project with automated tests that run offline (mock external services / use test keys), a README with how to run and test it, and package.json / requirements.txt as needed.'}`;
    const b = await this.timed(t, c, () => this.d.buildApp(root, goal));
    this.done(t, c, `💻 Coder: ${b.written.length} file(s) written`, b.written.slice(0, 40).join('\n'));

    // 📋 completeness: files the plan lists or the platform needs, that the coder left out (common with long projects)
    for (let round = 0; round < 2; round++) {
      const missing = [...new Set([...P.missingRequired(platform, root, pslug), ...P.missingPlanned(plan, root)])];
      if (!missing.length) break;
      const s = this.step(t, `📋 Coder: writing ${missing.length} missing file(s)`, missing.join('\n'));
      try {
        const more = await this.timed(t, s, () => this.d.buildApp(root, `${platform ? `${platform.label} "${pslug}". ${platform.rules}\n\n` : ''}The project is not complete. Write ONLY these missing files, complete and working, consistent with the existing files (same prefix, function names, hooks):\n${missing.map((f) => `- ${f}`).join('\n')}\n\nArchitecture:\n${plan.slice(0, 5000)}`));
        for (const f of more.written) if (!b.written.includes(f)) b.written.push(f);
        this.done(t, s, `📋 Coder: ${more.written.length} missing file(s) written`, more.written.join('\n'));
      } catch (e) {
        this.done(t, s, '⚠ Coder: could not write the missing files', e.message, 'error');
        break;
      }
    }

    // 🔍 platform checks (WordPress: header, ABSPATH guard, nonces, sanitizing, $wpdb->prepare, includes, PHP syntax)
    let checked = null;
    if (platform && platform.verify) checked = await this.checkAndFix(t, root, platform, pslug, plan, b);

    // 🧪 tester: environment + tests  →  🐞 debugger when something fails
    const testCtx = `Project folder: ${root}\nArchitecture (how to test):\n${((/##\s*How to test[^\n]*\n([\s\S]*?)(\n##|$)/i.exec(plan) || [])[1] || '').trim().slice(0, 1500)}`;
    // the generic tester (npm / pytest) only for projects that have such tests; platforms with their own checks skip it
    let test = platform && platform.agentTests === false ? { result: checked && checked.ok ? 'RESULT: PASS (platform checks)' : `RESULT: FAIL\n${checked ? checked.report : ''}`, skipped: true } : await this.agentStep(t, '🧪 Tester: setting up the environment and running the tests', o, `In the project folder ${root}: set up everything needed to run it on this PC (inspect_project, install missing tools and dependencies), make sure automated tests exist (write them if missing), then run the tests. Finish with a line "RESULT: PASS" or "RESULT: FAIL" and the important output.`, testCtx);
    let rounds = 0;
    while (test && !test.skipped && /RESULT:\s*FAIL|tests? failed|\bfailing\b|error/i.test(test.result || '') && !/RESULT:\s*PASS/i.test(test.result || '') && rounds < 2) {
      rounds++;
      test = await this.agentStep(t, `🐞 Debugger: fixing what failed (round ${rounds})`, o, `In the project folder ${root} the tests fail:\n${String(test.result || '').slice(0, 3000)}\nFind the cause in the code (read the files), fix it with write_file, and run the tests again. Finish with "RESULT: PASS" or "RESULT: FAIL" and the output.`, testCtx);
    }
    const passed = test && /RESULT:\s*PASS/i.test(test.result || '');

    let previewUrl = null;
    if (fs.existsSync(path.join(root, 'index.html')) || fs.existsSync(path.join(root, 'public', 'index.html'))) previewUrl = await this.d.preview(fs.existsSync(path.join(root, 'index.html')) ? root : path.join(root, 'public')).catch(() => null);
    files.unshift({ path: root, name: path.basename(root), mime: 'inode/directory', main: true });
    // "…and compile / package it as a zip": the project folder packed (WordPress installs plugins from such a zip)
    let zip = null;
    if (wantsZip(o.goal)) {
      const z = this.step(t, '🗜 Packing the zip');
      try {
        zip = `${root}.zip`;
        if (fs.existsSync(zip)) fs.rmSync(zip);
        const { createArchive } = require('./workspace');
        // WordPress installs a zip whose single top folder is the plugin / theme: leave out the plan, mock-up and dev files
        const r = await createArchive([root], zip, platform && platform.pack === 'wordpress' ? { skip: ['docs', 'design', 'node_modules', 'tests', '.github'] } : {});
        files.unshift({ path: zip, name: path.basename(zip), mime: 'application/zip', main: true });
        this.done(t, z, `🗜 Packed ${path.basename(zip)} (${r.files} file(s))`, zip);
      } catch (e) {
        zip = null;
        this.done(t, z, '⚠ Could not pack the zip', e.message, 'error');
      }
    }
    return {
      kind: 'software',
      platform: platform ? platform.id : null,
      platformLabel: platform ? platform.label : null,
      checks: checked ? { ok: checked.ok, issues: checked.issues.slice(0, 20), php: checked.php } : null,
      root,
      planFile,
      mockup: fs.existsSync(mock) ? mock : null,
      mockupUrl,
      previewUrl,
      written: b.written,
      zip,
      tests: test ? (passed ? 'pass' : 'fail') : 'not run',
      files,
      summary: `${path.basename(root)}: ${b.written.length} file(s) · tests ${passed ? 'pass' : test ? 'still failing' : 'not run'}${zip ? ` · ${path.basename(zip)}` : ''}`,
    };
  }

  /**
   * Platform checks, then up to two fix rounds by the coder with the exact problems. PHP syntax is checked
   * with `php -l` when PHP is installed on this PC (otherwise only the static checks run, and the step says so).
   */
  async checkAndFix(t, root, platform, pslug, plan, b) {
    let php = null;
    const run = async () => {
      const issues = platform.verify(root);
      if (platform.php) {
        const lint = await phpLint(root);
        php = lint.available;
        issues.push(...lint.issues);
      }
      return issues;
    };
    let issues = await run();
    for (let round = 0; round < 2 && issues.length; round++) {
      const s = this.step(t, `🔍 Checker: ${issues.length} problem(s) found — the coder fixes them (round ${round + 1})`, issues.map((i) => `${i.file}: ${i.problem}`).join('\n').slice(0, 3000));
      try {
        const fix = await this.timed(t, s, () => this.d.buildApp(root, `${platform.label} "${pslug}". ${platform.rules}\n\nThe automatic checks found these problems. Fix every one of them; output only the files you change, complete:\n${issues.map((i) => `- ${i.file}: ${i.problem}`).join('\n')}\n\nArchitecture:\n${plan.slice(0, 3000)}`));
        for (const f of fix.written) if (!b.written.includes(f)) b.written.push(f);
        this.done(t, s, `🔍 Checker: ${issues.length} problem(s) sent to the coder, ${fix.written.length} file(s) fixed, checking again`, issues.map((i) => `${i.file}: ${i.problem}`).join('\n').slice(0, 3000), 'tool');
      } catch (e) {
        this.done(t, s, '⚠ Checker: the coder could not fix them', e.message, 'error');
        break;
      }
      issues = await run();
    }
    const ok = !issues.length;
    const note = platform.php && php === false ? ' (PHP is not installed on this PC, so PHP syntax was not run; the WordPress rules were checked)' : '';
    this.step(t, ok ? `✅ Checker: ${platform.label} checks pass${note}` : `⚠ Checker: ${issues.length} problem(s) left${note}`, issues.map((i) => `${i.file}: ${i.problem}`).join('\n').slice(0, 3000), ok ? 'ok' : 'denied');
    return { ok, issues, php, report: issues.map((i) => `${i.file}: ${i.problem}`).join('\n') };
  }

  /** A tester / debugger step: an agent task in the workspace, its progress shown on the step. */
  async agentStep(t, title, o, goal, context) {
    const s = this.step(t, title);
    try {
      const r = await this.d.runAgent({ goal, context, chatId: o.chatId, title: o.title, model: o.model }, (line) => {
        s.detail = String(line).slice(0, 600);
        this.d.workspaces.push(t);
      });
      const pass = /RESULT:\s*PASS/i.test(r.result || '');
      this.done(t, s, `${title.split(':')[0]}: ${pass ? 'tests pass ✓' : r.status === 'done' ? 'finished — tests still failing' : r.status}`, String(r.result || '').slice(-1500), pass ? 'ok' : r.status === 'done' ? 'denied' : 'error');
      return r;
    } catch (e) {
      this.done(t, s, `⚠ ${title.split(':')[0]}: ${e.message}`, '', 'error');
      return null;
    }
  }

  // ---------------------------------------------------------------- email templates
  async email(t, dir, o) {
    const out = path.join(dir, 'email');
    fs.mkdirSync(out, { recursive: true });
    const pictures = await this.readImages(t, o.images, 'e-mail designer');
    const prior = o.prior || null;

    // 🔎 researcher: the logo
    let logo = prior && prior.logo && fs.existsSync(prior.logo) ? { file: prior.logo, source: prior.logoSource } : null;
    const company = companyOf(o.goal) || (prior && prior.company) || null;
    if (company && (!logo || (prior && prior.company !== company))) {
      const s = this.step(t, `🔎 Researcher: looking for ${company}'s logo on the web`);
      logo = await EF.findLogo(company, path.join(dir, 'assets'), { web: this.d.web, fetchImpl: this.d.fetchImpl }).catch(() => null);
      if (logo) this.done(t, s, `🔎 Researcher: found ${company}'s logo (${logo.source})`, `${logo.url}\n→ ${path.relative(dir, logo.file)}`);
      else this.done(t, s, `⚠ Researcher: no logo found for ${company} — attach it (📎) and say “use this logo”`, '', 'error');
    }
    const userLogo = (o.images || []).find((p) => /logo/i.test(path.basename(p)));
    if (userLogo) logo = { file: userLogo, source: 'your picture' };

    // 🎨 designer
    const s = this.step(t, `🎨 Designer: ${prior ? 'changing' : 'designing'} the e-mail`);
    const before = prior && prior.html ? prior.html.slice(0, 16_000) : '';
    const reply = await this.d.complete([{ role: 'system', content: EMAIL_DESIGNER }, { role: 'user', content: `${before ? `Current e-mail:\n\`\`\`html\n${before}\n\`\`\`\nChange it: ` : 'Make: '}${o.goal}${company ? `\nCompany: ${company}` : ''}${logo ? '\nA logo is available: use <img src="cid:logo">.' : '\nNo logo picture is available: use the company name as a styled wordmark.'}${pictures}` }], 7000);
    const html = block(reply, 'html');
    if (!html) throw new Error('The designer did not return an HTML e-mail. Try again (a larger model writes better e-mails).');
    const subject = ((/^\s*SUBJECT:\s*(.+)$/im.exec(reply) || [])[1] || (prior && prior.subject) || `${company || 'Our'} news`).trim().slice(0, 200);
    const text = block(reply, 'text') || '';
    this.done(t, s, `🎨 Designer: “${subject}”`, String(reply).split('```')[0].trim().slice(0, 600));

    // 📧 builder: the .eml (logo embedded), plus the HTML
    const b = this.step(t, '📧 Builder: making the .eml file');
    const name = slug(`${company || ''} ${subject}`).slice(0, 50) || 'email';
    const emlPath = path.join(out, `${name}.eml`);
    const htmlPath = path.join(out, `${name}.html`);
    const eml = EF.buildEml({ subject, html, text, inline: logo && /cid:logo/.test(html) ? [{ cid: 'logo', file: logo.file }] : [] });
    fs.writeFileSync(emlPath, eml, 'utf8');
    fs.writeFileSync(htmlPath, html, 'utf8');
    this.done(t, b, `📧 Builder: ${path.basename(emlPath)} (${Math.round(eml.length / 1024)} KB${logo ? ', logo embedded' : ''})`, path.relative(dir, emlPath));

    // 👁 preview: what a mail program shows
    const p = this.step(t, '👁 Preview: rendering it');
    fs.writeFileSync(path.join(out, 'preview.html'), EF.emlHtml(eml), 'utf8');
    const url = await this.d.preview(out).catch(() => null);
    this.done(t, p, url ? '👁 Preview ready (below)' : '👁 Preview saved (open preview.html)', '');
    return {
      kind: 'email',
      root: out,
      subject,
      company,
      html,
      logo: logo ? logo.file : null,
      logoSource: logo ? logo.source : null,
      previewUrl: url ? `${url.replace(/\/$/, '')}/preview.html` : null,
      files: [
        { path: emlPath, name: path.basename(emlPath), mime: 'message/rfc822', main: true },
        { path: htmlPath, name: path.basename(htmlPath), mime: 'text/html' },
        ...(logo ? [{ path: logo.file, name: path.basename(logo.file), mime: 'image/*' }] : []),
      ],
      summary: `${path.basename(emlPath)} · subject “${subject}”${logo ? ` · logo from ${logo.source}` : ''}`,
    };
  }
}

const ARCHITECT = architectPrompt(null, 'project');
module.exports = { Crew, saveTarget, companyOf, ARCHITECT, architectPrompt, phpLint, DESIGNER, EMAIL_DESIGNER };
