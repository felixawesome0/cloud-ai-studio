'use strict';
/* global cc, $, el, toast, act, chat, state, richText, chatModels, showPage, mainPage, DV, devOpen, devTab, devTree, devProjects, devKinds, devBuild, devCheckpointStep, tlUpdateLast, frameVisit, frameMore, renderEnv, envMakeRoom, envReturn */
// The app has two parts, like two programs in one window: Chat and Code (switch in the bar at the top).
// This file: the switch, the Code conversation with OpenHands (openhands.js in the main process) and the built-in
// browser's bar (the page itself is drawn by the main process, see codeBrowser.js). Projects, files, terminal and
// deploy are in dev.js.

const CODE_PAGES = new Set(['dev', 'run']);
const SHARED_PAGES = new Set(['models', 'gpu', 'agent']); // in both menus: they keep the part you are in
const CD = { engine: null, session: null, browser: { url: '' }, placed: '', timer: null, waiting: new Set() };

const codeKeep = (key, value) => {
  try {
    if (value === undefined) return localStorage.getItem(`cc.code.${key}`);
    localStorage.setItem(`cc.code.${key}`, value);
  } catch (_) {
    /* private storage */
  }
  return value;
};

// ------------------------------------------------------------ Chat | Code
function appPartOf(page, now) {
  return CODE_PAGES.has(page) ? 'code' : SHARED_PAGES.has(page) ? now : 'chat';
}
/** Called by showPage for every main page. */
function syncAppPart(page) {
  const part = appPartOf(page, document.body.dataset.part || 'chat');
  document.body.dataset.part = part;
  document.querySelectorAll('[data-part-go]').forEach((b) => {
    b.classList.toggle('active', b.dataset.partGo === part);
    b.setAttribute('aria-selected', String(b.dataset.partGo === part));
  });
  codeBrowserPlace();
  frameVisit(page);
}

// ------------------------------------------------------------ model and engine
function codeModel() {
  const list = chatModels();
  const want = codeKeep('model') || (chat && chat.model);
  return (list.find((m) => m.id === want) || list.find((m) => chat && m.id === chat.model) || list[0] || { id: null }).id;
}
const codeEngine = () => $('cd-engine').value;

function renderCodeBar() {
  const list = chatModels();
  const cur = codeModel();
  $('cd-model').replaceChildren(...(list.length ? list.map((m) => el('option', { value: m.id, ...(m.id === cur ? { selected: '' } : {}) }, m.id)) : [el('option', { value: '' }, 'Add a model first')]));
  const oh = codeEngine() === 'openhands';
  $('cd-mode').classList.toggle('hidden', !oh);
  $('cd-new').classList.toggle('hidden', !oh);
  $('cd-log').classList.toggle('hidden', !oh);
  $('dv-log').classList.toggle('hidden', oh);
  const m = list.find((x) => x.id === cur);
  const box = $('cd-setup');
  const st = CD.engine;
  let card = '';
  if (oh && st && !st.installed)
    card = el('div', { class: 'cd-card' }, el('b', {}, 'OpenHands is not installed yet'),
      el('p', { class: 'muted small' }, 'The open-source coding engine (MIT license). It plans, writes files, runs commands, tests in the browser and fixes its own mistakes, with the models on your GPUs.'),
      el('p', { class: 'muted small' }, `Downloads version ${st.wanted} from PyPI with uv, about 500 MB, into this app’s own folder. If uv is missing, it is installed with winget first.`),
      el('div', { class: 'row' }, el('button', { class: 'btn primary', id: 'cd-install', ...(st.installing ? { disabled: '' } : {}), onclick: codeInstall }, st.installing ? 'Installing…' : 'Install OpenHands'), el('span', { class: 'muted tiny', id: 'cd-install-out' }, '')));
  else if (oh && st && m && (Number(m.n_ctx) || m.ctxNow || 8192) < st.minContext)
    card = el('div', { class: 'cd-card' }, el('b', {}, 'This model has too little memory for the conversation'),
      el('p', { class: 'muted small' }, m.n_ctx
        ? `${m.id} is set to ${Number(m.n_ctx).toLocaleString()} tokens of context. OpenHands needs at least ${st.minContext.toLocaleString()}. The largest one that fits is used from the next time the model is loaded.`
        : `${m.id} gets ${m.ctxNow.toLocaleString()} tokens of context on your GPU, and that is its largest. OpenHands needs at least ${st.minContext.toLocaleString()}: pick another model, or a GPU with more memory.`),
      el('div', { class: 'row' }, m.n_ctx ? el('button', { class: 'btn primary', onclick: (e) => act(e.currentTarget, async () => { state = await cc.codeSetContext(m.id, 0); toast(`${m.id}: the largest context that fits.`); renderCodeBar(); }) }, 'Use the largest') : el('button', { class: 'btn', onclick: () => showPage('models') }, 'Choose a model')));
  box.replaceChildren(card);
  box.classList.toggle('hidden', !card);
  codeButtons();
  renderEnv();
}

function codeButtons() {
  const s = CD.session;
  const busy = codeEngine() === 'openhands' ? !!s && s.state !== 'idle' : !!DV.task || !!DV.building;
  $('dv-build').classList.toggle('hidden', busy);
  $('dv-stop').classList.toggle('hidden', !busy || (codeEngine() !== 'openhands' && !DV.task));
  $('cd-new').disabled = busy;
  $('dv-build').disabled = CD.sending || !$('dv-goal').value.trim();
}

function codeInstall() {
  CD.engine = { ...CD.engine, installing: true };
  renderCodeBar();
  return act(null, async () => {
    try {
      CD.engine = await cc.codeInstall();
      toast('OpenHands is ready.');
    } finally {
      CD.engine = await cc.codeStatus();
      renderCodeBar();
    }
  });
}

// ------------------------------------------------------------ the conversation
async function codeShow() {
  CD.engine = await cc.codeStatus();
  renderCodeBar();
  codeBrowserWatch();
  if (!DV.root && codeKeep('root')) {
    const list = await cc.devProjects().catch(() => []);
    if (!DV.root && list.some((p) => p.dir === codeKeep('root'))) await devOpen(codeKeep('root'));
  }
}

/** Another project was opened (dev.js). */
async function codeOpened(dir) {
  codeKeep('root', dir);
  CD.session = null;
  $('cd-log').replaceChildren();
  $('dv-log').replaceChildren();
  const s = await cc.codeSession(dir);
  if (DV.root !== dir) return; // yet another one meanwhile
  codeUse(s);
}
const codeName = (s) => ($('dv-name').textContent = s.log.length ? s.title : s.root.split('\\').pop());
/** Shows a session of the open project. */
function codeUse(s) {
  CD.session = s;
  codeName(s);
  drawCodeLog();
  renderEnv();
}
async function codeOpenSession(root, id) {
  if (mainPage !== 'dev') showPage('dev');
  if (DV.root !== root) await devOpen(root);
  if (DV.root !== root) return; // unsaved changes: you stayed where you were
  codeUse(await cc.codeOpen(root, id));
  devProjects();
}
async function codeRemoveSession(root, id) {
  if (!confirm('Delete this session? The conversation is gone for good. The project’s files stay as they are.')) return;
  const s = await cc.codeRemove(root, id);
  if (DV.root === root && CD.session && CD.session.id !== s.id) codeUse(s);
  devProjects();
}

/** Steps that follow each other are one line in the conversation: "Created a.js, ran a command +12". */
function codeBlocks(log) {
  const out = [];
  for (const x of log) {
    const last = out[out.length - 1];
    if (x.k === 'step' && last && last.steps) last.steps.push(x);
    else out.push(x.k === 'step' ? { n: x.n, steps: [x] } : { n: x.n, entry: x });
  }
  return out;
}

function drawCodeLog() {
  const s = CD.session;
  const box = $('cd-log');
  if (!s) return;
  box.replaceChildren(
    ...(s.log.length ? codeBlocks(s.log).map(codeBlock) : [el('div', { class: 'cd-hello' }, el('b', {}, 'What should we build?'), el('p', { class: 'muted small' }, 'For example “a to-do web app with dark mode, then open it in the browser and check that adding a task works”. It works in this project’s folder.'))]),
    el('div', { id: 'cd-now' })
  );
  drawCodeNow();
  $('cd-scroll').scrollTop = $('cd-scroll').scrollHeight;
}

/** The latest plan of the request it is working on. */
function codePlan(log) {
  const from = log.findLastIndex((x) => x.k === 'goal');
  const step = log.slice(Math.max(0, from)).findLast((x) => x.tool === 'task_tracker' && x.args && Array.isArray(x.args.task_list) && x.args.task_list.length);
  return step ? step.args.task_list : null;
}
const codeTime = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/** The end of the conversation: the plan, what it is doing, or what it needs your OK for. */
function drawCodeNow() {
  const s = CD.session;
  const box = $('cd-now');
  if (!s || !box) return;
  const plan = s.state === 'idle' ? null : codePlan(s.log);
  const step = s.log[s.log.length - 1];
  const doing = step && step.k === 'step' && step.result === undefined ? codeStepText(step)[1] : s.stage || 'Working…';
  box.replaceChildren(
    plan ? el('ul', { class: 'cd-plan', 'aria-label': 'Plan' }, ...plan.map((t) => el('li', { class: { done: 'done', in_progress: 'now' }[t.status] || 'todo' }, el('i', {}), el('span', {}, t.title)))) : '',
    s.confirm ? codeConfirm(s) : s.state === 'working' ? el('div', { class: 'cd-doing' }, el('span', { class: 'cd-dots' }, el('i', {}), el('i', {}), el('i', {}), el('i', {})), el('span', { class: 'cd-title' }, doing), el('span', { id: 'cd-time' }, s.since ? codeTime(Date.now() - s.since) : '')) : ''
  );
  codeButtons();
}

const relPath = (p) => {
  const root = `${(CD.session && CD.session.root) || ''}\\`.toLowerCase();
  const full = String(p || '').replace(/\//g, '\\');
  return full.toLowerCase().startsWith(root) ? full.slice(root.length) : full;
};

/** A step in words: [icon, title, detail]. */
function codeStepText({ tool, args = {} }) {
  if (tool === 'terminal') return ['⌨', String(args.command || (args.reset ? 'Restart the terminal' : '')).split('\n')[0], args.command || ''];
  if (tool === 'file_editor') {
    const p = relPath(args.path);
    const text = args.command === 'create' ? args.file_text : args.command === 'str_replace' ? `${String(args.old_str || '').replace(/^/gm, '- ')}\n${String(args.new_str || '').replace(/^/gm, '+ ')}` : args.command === 'insert' ? String(args.new_str || '').replace(/^/gm, '+ ') : '';
    return [args.command === 'view' ? '👁' : '✏️', `${{ view: 'Read', create: 'Write', str_replace: 'Change', insert: 'Add to', undo_edit: 'Undo the change in' }[args.command] || args.command} ${p}`, text || ''];
  }
  if (tool === 'app_browser') return ['🌐', { open: `Open ${args.url}`, read: 'Read the page', click: `Click element ${args.element}`, type: `Type “${args.text}” in element ${args.element}${args.enter ? ' and press Enter' : ''}`, console: 'Look at the console', back: 'Go back', reload: 'Reload the page' }[args.command] || args.command, ''];
  if (tool === 'make_media') return [args.media === 'video' ? '🎬' : '🖼', `Make ${args.media === 'video' ? `a ${args.seconds || 3} s video` : 'a picture'}: ${relPath(args.path)}`, `${args.prompt || ''}${args.start_image ? `\nStarts from ${relPath(args.start_image)}` : ''}`];
  if (tool === 'studio_app') return args.command === 'find' ? ['🎞', `Look for a Studio app: ${args.query || ''}`, ''] : ['🎞', `Studio · ${args.app}: ${relPath(args.path)}`, typeof args.inputs === 'string' ? args.inputs : JSON.stringify(args.inputs || {}, null, 2)];
  if (tool === 'task_tracker') {
    const list = Array.isArray(args.task_list) ? args.task_list : [];
    return ['☑', list.length ? `Plan: ${list.filter((t) => t.status === 'done').length} of ${list.length} done` : 'Look at the plan', list.map((t) => `${{ done: '✓', in_progress: '▸' }[t.status] || '·'} ${t.title}`).join('\n')];
  }
  return ['🛠', tool, JSON.stringify(args, null, 2)];
}

const codeLines = (t) => (t ? String(t).replace(/\n$/, '').split('\n').length : 0);
const codeProblem = (x) => !x.rejected && (x.error || /\[Command finished with exit code (?!0\])/.test(x.result || ''));

/** What a group of steps did, in words, and how many lines it added and removed. */
function codeSummary(steps) {
  const files = { create: new Set(), change: new Set(), view: new Set() };
  let [plus, minus, commands, pages, media, other] = [0, 0, 0, 0, 0, 0];
  for (const { tool, args = {} } of steps) {
    if (tool === 'file_editor') {
      files[args.command === 'create' ? 'create' : args.command === 'view' ? 'view' : 'change'].add(relPath(args.path).split('\\').pop());
      plus += codeLines(args.command === 'create' ? args.file_text : args.new_str);
      minus += codeLines(args.old_str);
    } else if (tool === 'terminal') commands++;
    else if (tool === 'app_browser') pages++;
    else if (tool === 'make_media' || (tool === 'studio_app' && args.command === 'run')) media++;
    else if (tool !== 'task_tracker' && tool !== 'studio_app') other++;
  }
  const names = (set) => {
    const a = [...set];
    return a.length < 3 ? a.join(' and ') : `${a[0]}, ${a[1]} and ${a.length - 2} more`;
  };
  const text = [
    files.create.size && `created ${names(files.create)}`,
    files.change.size && `changed ${names(files.change)}`,
    files.view.size && (files.view.size === 1 ? `read ${names(files.view)}` : `read ${files.view.size} files`),
    commands && (commands === 1 ? 'ran a command' : `ran ${commands} commands`),
    pages && 'used the browser',
    media && (media === 1 ? 'made a picture or video' : `made ${media} pictures or videos`),
    other && (other === 1 ? 'used a tool' : `used ${other} tools`),
  ].filter(Boolean).join(', ') || 'updated the plan';
  return { text: text[0].toUpperCase() + text.slice(1), plus, minus };
}

function codeBlock(b) {
  if (b.entry) return codeEntry(b.entry);
  const isOpen = !!document.querySelector(`#cd-log > details[data-n="${b.n}"][open]`);
  const { text, plus, minus } = codeSummary(b.steps);
  return el('details', { class: 'cd-group', 'data-n': b.n, ...(isOpen ? { open: '' } : {}) },
    el('summary', {}, el('span', { class: 'cd-title' }, text), plus ? el('b', { class: 'plus' }, `+${plus}`) : '', minus ? el('b', { class: 'minus' }, `−${minus}`) : '', b.steps.some(codeProblem) ? el('span', { class: 'pill warn' }, 'problem') : '', el('span', { class: 'cd-arrow' }, '›')),
    ...b.steps.map(codeStep));
}

function codeEntry(x) {
  const attrs = { 'data-n': x.n };
  if (x.k === 'goal') return el('div', { class: 'cd-goal', ...attrs }, x.text);
  if (x.k === 'say') return el('div', { class: 'cd-say bubble md', ...attrs }, richText(x.text || ''));
  const text = { finished: '', stopped: 'Stopped.', error: 'It could not go on.', stuck: 'It kept repeating itself and was stopped. Say what to do differently.', paused: 'Paused.' }[x.status];
  return el('div', { class: `cd-end ${x.status}`, ...attrs }, text === undefined ? x.status : text, x.error ? el('pre', {}, x.error) : '');
}

function codeStep(x) {
  const [, title, detail] = codeStepText(x);
  const mark = x.result === undefined ? '' : x.rejected ? el('span', { class: 'pill' }, 'not done') : codeProblem(x) ? el('span', { class: 'pill warn' }, 'problem') : el('span', { class: 'cd-ok' }, '✓');
  const isOpen = !!document.querySelector(`#cd-log details[data-step="${x.n}"][open]`);
  return el('details', { class: 'cd-step', 'data-step': x.n, ...(isOpen ? { open: '' } : {}) }, el('summary', {}, el('span', { class: 'cd-title' }, title), mark),
    detail ? el('pre', {}, detail) : '', x.result ? el('pre', { class: 'cd-result' }, x.result) : '');
}

function codeConfirm(s) {
  const why = el('input', { class: 'grow', placeholder: 'Or say what to do instead', 'aria-label': 'What to do instead' });
  const answer = (how) => act(null, async () => { CD.session = { ...CD.session, ...(await cc.codeAnswer(s.root, s.confirm.id, how, why.value)) }; drawCodeNow(); });
  why.addEventListener('keydown', (e) => e.key === 'Enter' && why.value.trim() && answer('no'));
  return el('div', { class: 'cd-card cd-confirm', role: 'alertdialog', 'aria-label': 'OpenHands asks for your OK' },
    el('b', {}, 'OpenHands wants to do this:'),
    ...s.confirm.actions.map((a) => {
      const [icon, title, detail] = codeStepText(a);
      return el('div', {}, a.tool === 'terminal' ? '' : el('div', {}, `${icon} ${title}`), detail ? el('pre', {}, detail) : '', a.why ? el('p', { class: 'cd-why' }, `⚠ ${a.why}`) : '');
    }),
    el('div', { class: 'row' }, el('button', { class: 'btn primary small', onclick: () => answer('once') }, 'Allow'),
      s.confirm.actions.some((a) => a.why) ? '' : el('button', { class: 'btn small', title: 'Commands that can delete a lot, files outside the project and other websites still ask', onclick: () => answer('all') }, 'Allow all in this session'),
      el('button', { class: 'btn small', onclick: () => answer('no') }, 'Don’t allow'), why));
}

function onCodeEvent(e) {
  CD.waiting[e.confirm ? 'add' : 'delete'](e.root);
  $('part-code-dot').classList.toggle('hidden', !CD.waiting.size);
  const s = CD.session;
  if (!s || e.root !== s.root || e.id !== s.id) return;
  Object.assign(s, { state: e.state, confirm: e.confirm, stage: e.stage, usage: e.usage, since: e.since, title: e.title });
  const scroll = $('cd-scroll');
  const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
  if (e.entry) {
    const i = s.log.findIndex((x) => x.n === e.entry.n);
    if (i >= 0) s.log[i] = e.entry;
    else s.log.push(e.entry);
    const block = codeBlocks(s.log).findLast((b) => b.n <= e.entry.n);
    const old = document.querySelector(`#cd-log > [data-n="${block.n}"]`);
    if (old) old.replaceWith(codeBlock(block));
    else {
      const hello = document.querySelector('#cd-log > .cd-hello');
      if (hello) hello.remove();
      $('cd-now').before(codeBlock(block));
    }
    if (s.log.length === 1) codeName(s); // a new session is called after its first request
    if (e.entry.k === 'goal') devProjects();
    if (e.entry.tool === 'app_browser' && e.entry.result === undefined && e.state === 'working') devTab('browser');
    if (e.entry.k === 'end') {
      if (DV.tab === 'files') devTree();
      devProjects();
      devKinds(s.root);
      const last = s.log.findLast((x) => x.k === 'say');
      if (typeof tlUpdateLast === 'function') tlUpdateLast('dev', { reply: String(e.entry.error || (last && last.text) || e.entry.status).slice(0, 300) });
    }
  }
  drawCodeNow();
  renderEnv();
  if (atEnd || (e.entry && e.entry.k === 'goal')) scroll.scrollTop = scroll.scrollHeight;
}

async function codeSend() {
  if (codeEngine() !== 'openhands') {
    const p = devBuild();
    codeButtons();
    await p;
    return codeButtons();
  }
  const goal = $('dv-goal').value.trim();
  if (!goal || !DV.root) return;
  const root = DV.root;
  CD.sending = true;
  codeButtons();
  try {
    const model = codeModel();
    if (!model) throw new Error('Add a model on the Models page first.');
    await cc.codeCheck(root, model); // says what is missing before anything is written down
    await devCheckpointStep(goal, 'openhands');
    await cc.codeSend({ root, text: goal, model, mode: $('cd-mode').value });
    $('dv-goal').value = '';
  } catch (e) {
    toast(e.message, true);
    renderCodeBar();
  } finally {
    CD.sending = false;
    codeGrow();
  }
}

/** The message box grows with the text. */
function codeGrow() {
  const t = $('dv-goal');
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight, 260)}px`;
  codeButtons();
}

// ------------------------------------------------------------ the browser
function codeBrowserOpen(url) {
  devTab('browser');
  $('cb-url').value = url;
  return act(null, () => cc.browserOpen(url));
}

function onCodeBrowser(b) {
  CD.browser = b;
  if (document.activeElement !== $('cb-url')) $('cb-url').value = b.url || '';
  $('cb-back').disabled = !b.back;
  $('cb-forward').disabled = !b.forward;
  $('cb-reload').textContent = b.loading ? '✕' : '↻';
  $('cb-reload').title = b.loading ? 'Stop loading' : 'Reload';
  $('cb-external').disabled = !b.url;
  $('cb-errors').classList.toggle('hidden', !b.errors);
  $('cb-errors').textContent = `${b.errors} error${b.errors === 1 ? '' : 's'}`;
  $('cb-note').textContent = b.error || (b.url ? '' : 'Enter an address above, or press ▶ Run to see your app here.');
  CD.placed = ''; // a page that just opened has no place yet
  codeBrowserPlace();
}

/** Where the page goes: over #cb-view while that is on screen and nothing (a dialog, a menu) covers it. */
function codeBrowserRect() {
  if (mainPage !== 'dev' || DV.tab !== 'browser' || !DV.root) return null;
  const v = $('cb-view');
  const r = v.getBoundingClientRect();
  if (r.width < 40 || r.height < 40) return null;
  for (const [x, y] of [[0.5, 0.5], [0.04, 0.04], [0.96, 0.04], [0.04, 0.96], [0.96, 0.96]]) {
    const top = document.elementFromPoint(r.left + r.width * x, r.top + r.height * y);
    if (!top || (!v.contains(top) && !top.closest('#toast'))) return null;
  }
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
function codeBrowserPlace() {
  const r = codeBrowserRect();
  const key = JSON.stringify(r);
  if (key === CD.placed) return;
  CD.placed = key;
  cc.browserPlace(r).catch(() => {});
}
function codeBrowserWatch() {
  if (CD.timer) return;
  CD.timer = setInterval(() => {
    codeBrowserPlace();
    if ($('cd-time') && CD.session && CD.session.since) $('cd-time').textContent = codeTime(Date.now() - CD.session.since);
    if (mainPage === 'dev') return;
    clearInterval(CD.timer);
    CD.timer = null;
  }, 150);
}

// ------------------------------------------------------------ buttons
function codeWire() {
  document.querySelectorAll('[data-part-go]').forEach((b) => (b.onclick = () => showPage(b.dataset.partGo === 'code' ? 'dev' : 'chat')));
  $('cd-engine').value = codeKeep('engine') || 'openhands';
  $('cd-mode').value = codeKeep('mode') || 'edits';
  $('cd-engine').onchange = () => { codeKeep('engine', codeEngine()); renderCodeBar(); };
  $('cd-mode').onchange = () => { codeKeep('mode', $('cd-mode').value); renderEnv(); };
  $('cd-model').onchange = () => { codeKeep('model', $('cd-model').value); renderCodeBar(); };
  $('dv-build').onclick = codeSend;
  $('dv-goal').onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (!$('dv-build').classList.contains('hidden')) codeSend();
  };
  $('dv-stop').onclick = () => act(null, () => (codeEngine() === 'openhands' ? cc.codeStop(DV.root) : cc.agentStop(DV.task)));
  $('cd-new').onclick = () => act(null, async () => {
    if (mainPage !== 'dev') showPage('dev');
    if (!DV.root) throw new Error('Create or open a project first.');
    codeUse(await cc.codeNew(DV.root));
    devProjects();
    $('dv-goal').focus();
  });
  $('cd-more').onclick = () => frameMore($('cd-more'), [
    ['New session', () => $('cd-new').click()],
    ['Run the app', () => $('dv-run-app').click()],
    ['Open in VS Code', () => $('dv-vscode').click()],
    ['Show the folder', () => act(null, () => cc.studioOpen(DV.root, false))],
    ...(CD.session && CD.session.log.length ? [['Delete this session', () => act(null, () => codeRemoveSession(DV.root, CD.session.id)), true]] : []),
  ]);
  $('cd-attach').onclick = () => act(null, async () => {
    const files = await cc.pickInputs();
    if (!files.length) return;
    const t = $('dv-goal');
    t.value = `${t.value}${t.value && !t.value.endsWith('\n') ? '\n' : ''}${files.map((f) => `Use this file: ${f.path}`).join('\n')}\n`;
    codeGrow();
    t.focus();
  });
  $('dv-goal').addEventListener('input', codeGrow);
  codeGrow();
  $('code-side-btn').onclick = () => {
    if ($('dv-project').classList.toggle('side-closed')) envReturn();
    else envMakeRoom();
    codeBrowserPlace();
  };
  $('cb-form').onsubmit = (e) => {
    e.preventDefault();
    $('cb-url').blur();
    codeBrowserOpen($('cb-url').value);
  };
  $('cb-url').onfocus = () => $('cb-url').select();
  $('cb-back').onclick = () => cc.browserGo('back');
  $('cb-forward').onclick = () => cc.browserGo('forward');
  $('cb-reload').onclick = () => cc.browserGo(CD.browser.loading ? 'stop' : 'reload');
  $('cb-external').onclick = () => cc.browserGo('external');
  $('cb-clear').onclick = () => confirm('Clear this browser? It signs you out of websites you used here.') && cc.browserGo('clear');
  cc.onCode(onCodeEvent);
  cc.onBrowser(onCodeBrowser);
  cc.onCodeInstall((line) => $('cd-install-out') && ($('cd-install-out').textContent = line));
  onCodeBrowser({ url: '', errors: 0 });
}

if (typeof window !== 'undefined') {
  if (window.ccReady) codeWire();
  else window.addEventListener('cc-ready', () => codeWire(), { once: true });
}
