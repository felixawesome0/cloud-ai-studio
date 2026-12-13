'use strict';
// The workbench: Home, Projects and one project with its tabs (Chat · Code · Files · History · Preview).
// Shares globals with app.js: state, chat, chats, el, $, cc, act, toast, showPage, renderChat, saveChats, newChat,
// openChat, chatModels, allRuntimes, fmtTime.
// Other workbench pages register in PAGE_SHOW too (runtime.js, canvas.js, connectors.js).

const PAGE_SHOW = {};
const WB = { projects: [], project: null, tab: 'chat', loaded: false };

const ago = (t) => {
  if (!t) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
};
const KIND = { work: { icon: '📁', label: 'Work project' }, code: { icon: '🧩', label: 'Code project' } };
const icon = (paths) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'ico');
  for (const d of [].concat(paths)) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    s.append(p);
  }
  return s;
};

async function loadProjects() {
  try {
    WB.projects = await cc.projectsList();
  } catch (_) {
    WB.projects = [];
  }
  WB.loaded = true;
  renderSideProjects();
  return WB.projects;
}

/** The project folder of a chat (its workspace), or null. */
function projectOf(c) {
  return c && c.projectId ? WB.projects.find((p) => p.id === c.projectId) || null : null;
}
function projectRootOf(c) {
  const p = projectOf(c);
  return p ? p.dir : null;
}

// ------------------------------------------------------------ sidebar
function renderSideProjects() {
  const box = $('side-projects');
  if (!box) return;
  const list = WB.projects.slice(0, 6);
  box.replaceChildren(
    ...list.map((p) =>
      el('button', { class: `side-sub${WB.project && WB.project.id === p.id && mainPage === 'project' ? ' active' : ''}`, title: p.dir, onclick: () => openProject(p.id) }, el('span', { class: 'side-sub-ic' }, KIND[p.kind] ? KIND[p.kind].icon : '📁'), el('span', { class: 'side-sub-t' }, p.name))
    )
  );
}

// ------------------------------------------------------------ new project
function newProjectDialog(kind = 'work') {
  return new Promise((resolve) => {
    const name = el('input', { type: 'text', class: 'wide', placeholder: kind === 'code' ? 'e.g. Payment plugin' : 'e.g. Paris trip plan', 'aria-label': 'Project name' });
    let k = kind;
    const kinds = el('div', { class: 'kind-pick' }, ...['work', 'code'].map((x) => el('button', { class: `kind-opt${x === k ? ' active' : ''}`, 'data-k': x, onclick: (e) => { k = x; kinds.querySelectorAll('.kind-opt').forEach((b) => b.classList.toggle('active', b.dataset.k === x)); e.preventDefault(); } }, el('b', {}, `${KIND[x].icon} ${x === 'work' ? 'Work' : 'Code'}`), el('span', { class: 'muted tiny' }, x === 'work' ? 'Documents, research, presentations, spreadsheets' : 'Apps, plugins, websites, scripts (code editor + preview)'))));
    const done = (ok) => {
      dlg.close();
      resolve(ok && name.value.trim() ? { name: name.value.trim(), kind: k } : null);
    };
    const dlg = el('dialog', { class: 'doc-view wb-dialog' }, el('h3', { class: 'm0' }, 'New project'), el('label', { class: 'small' }, 'Name', name), kinds, el('p', { class: 'muted tiny m0' }, 'A folder is made for it in your data folder. Chats in the project work with its files.'), el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', { class: 'btn small ghost', onclick: () => done(false) }, 'Cancel'), el('button', { class: 'btn small primary', onclick: () => done(true) }, 'Create project')));
    name.addEventListener('keydown', (e) => e.key === 'Enter' && done(true));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    name.focus();
  });
}

async function createProject(kind) {
  const r = await newProjectDialog(kind);
  if (!r) return null;
  const p = await cc.projectsCreate(r);
  await loadProjects();
  toast(`Created “${p.name}”.`);
  openProject(p.id, 'chat');
  return p;
}

// ------------------------------------------------------------ Home
PAGE_SHOW.home = () => renderHome();
async function renderHome() {
  if (!WB.loaded) await loadProjects();
  else loadProjects().then(() => mainPage === 'home' && drawHome());
  drawHome();
}
function drawHome() {
  const first = ((state && state.account && state.account.name) || '').trim().split(/\s+/)[0];
  const runtimes = typeof allRuntimes === 'function' ? allRuntimes() : [];
  const ready = runtimes.filter((r) => r.health === 'ready' || r.health === 'busy');
  const models = typeof chatModels === 'function' ? chatModels() : [];
  const model = (chat && chat.model) || (models[0] && models[0].id) || null;

  // one list: projects and chats that aren't in a project, newest first
  const recent = [
    ...WB.projects.map((p) => ({ t: p.updated, icon: KIND[p.kind].icon, title: p.name, sub: p.kind === 'code' ? 'Code project' : 'Work project', open: () => openProject(p.id) })),
    ...(chats.list || []).filter((c) => !c.projectId && c.messages && c.messages.length).map((c) => ({ t: c.updated, icon: '💬', title: c.title || 'Chat', sub: 'Chat', open: () => { openChat(c.id); showPage('chat'); } })),
  ].sort((a, b) => b.t - a.t).slice(0, 6);

  const starts = [
    ['🧩', 'Build an app', 'A website, tool or game with a live preview', 'code', 'Build me a '],
    ['🛠', 'Design a plugin', 'Planned, coded and tested by the tool crew', 'code', 'Design a '],
    ['📊', 'Make a document', 'A presentation, Word report or spreadsheet', 'work', 'Create a presentation about '],
    ['🎨', 'Draw a diagram', 'A mind map or plan on the canvas', null, null],
  ];

  $('home-root').replaceChildren(
    el('div', { class: 'home-hero' },
      el('h1', { class: 'home-title' }, first ? `Welcome back, ${first}` : 'Welcome to Cloud AI Studio'),
      el('p', { class: 'muted m0' }, 'Chat, build and create with open models on your Colab and Kaggle GPUs.'),
      el('div', { class: 'home-actions' },
        el('button', { class: 'btn primary', onclick: () => act(null, () => createProject('work')) }, '＋ New project'),
        el('button', { class: 'btn', onclick: () => { if (typeof newChat === 'function') newChat(); showPage('chat'); } }, '💬 New chat'),
        el('button', { class: 'btn ghost', onclick: () => showPage('models') }, '🧭 Browse models'))),
    // one line: are the GPUs ready, and which model
    el('button', { class: 'home-status', title: 'Loaded models and GPU accounts', onclick: () => showPage(runtimes.length ? 'instances' : 'start') },
      el('span', { class: `dot ${ready.length ? 'ok' : runtimes.length ? 'warn' : ''}` }),
      runtimes.length ? `${ready.length} of ${runtimes.length} GPU account(s) ready` : 'No GPU account yet: set one up',
      el('span', { class: 'muted' }, ' · '),
      model ? `Model: ${model}` : 'No chat model yet',
      el('span', { class: 'home-status-go' }, '›')),
    el('div', { class: 'home-grid' },
      el('section', { class: 'home-panel' },
        el('div', { class: 'row between' }, el('h2', { class: 'm0' }, 'Continue'), el('button', { class: 'link', onclick: () => showPage('projects') }, 'All projects')),
        recent.length
          ? el('div', { class: 'home-list' }, ...recent.map((r) => el('button', { class: 'home-row', onclick: r.open }, el('span', { class: 'home-row-ic' }, r.icon), el('span', { class: 'home-row-t' }, r.title, el('span', { class: 'muted tiny home-row-sub' }, r.sub)), el('span', { class: 'muted tiny' }, ago(r.t)))))
          : el('p', { class: 'muted small' }, 'Your projects and chats will appear here.')),
      el('section', { class: 'home-panel' },
        el('h2', { class: 'm0' }, 'Start something new'),
        el('div', { class: 'home-list' }, ...starts.map(([ic, t, sub, kind, start]) =>
          el('button', { class: 'home-row', onclick: () => (start ? act(null, () => startInNewProject(t, kind, start)) : showPage('canvas')) }, el('span', { class: 'home-row-ic' }, ic), el('span', { class: 'home-row-t' }, t, el('span', { class: 'muted tiny home-row-sub' }, sub)), el('span', { class: 'muted' }, '›'))))))
  );
}

/** A template from Home: a new project of that kind, a chat in it, and the message started. */
async function startInNewProject(title, kind, start) {
  const p = await cc.projectsCreate({ name: title, kind });
  await loadProjects();
  newChatInProject(p);
  $('chat-text').value = start;
  $('chat-text').focus();
  $('chat-text').setSelectionRange(start.length, start.length);
}

// ------------------------------------------------------------ Projects list
PAGE_SHOW.projects = async () => {
  await loadProjects();
  drawProjects();
};
function drawProjects() {
  const groups = [['code', 'Code projects'], ['work', 'Work projects']];
  $('projects-root').replaceChildren(
    el('header', { class: 'wb-head row between' }, el('div', {}, el('h1', { class: 'm0' }, 'Projects'), el('p', { class: 'muted m0' }, 'Each project is a folder with its own chats, files, code and history.')), el('div', { class: 'row' }, el('button', { class: 'btn ghost', onclick: () => act(null, () => createProject('code')) }, '＋ Code project'), el('button', { class: 'btn primary', onclick: () => act(null, () => createProject('work')) }, '＋ Work project'))),
    ...groups.map(([k, label]) => {
      const list = WB.projects.filter((p) => p.kind === k);
      return el('div', { class: 'wb-section' }, el('h2', {}, `${label} `, el('span', { class: 'muted small' }, `(${list.length})`)),
        list.length
          ? el('div', { class: 'proj-grid' }, ...list.map(projectCard))
          : el('p', { class: 'muted small' }, k === 'code' ? 'Apps the chat builds and repositories you download appear here.' : 'Make a work project for documents, research and presentations.'));
    })
  );
}
function projectCard(p) {
  const nChats = (chats.list || []).filter((c) => c.projectId === p.id).length;
  return el('div', { class: 'proj-card', tabindex: '0', onclick: () => openProject(p.id), onkeydown: (e) => e.key === 'Enter' && openProject(p.id) },
    el('div', { class: 'row between' }, el('span', { class: 'proj-ic' }, KIND[p.kind].icon), el('button', { class: `icon-btn pin${p.pinned ? ' on' : ''}`, title: p.pinned ? 'Unpin' : 'Pin to the top', 'aria-label': 'Pin', onclick: (e) => { e.stopPropagation(); act(null, async () => { await cc.projectsUpdate(p.id, { pinned: !p.pinned }); await loadProjects(); drawProjects(); }); } }, '📌')),
    el('b', { class: 'proj-name' }, p.name),
    el('div', { class: 'muted tiny' }, `${nChats} chat(s) · ${ago(p.updated)}`),
    el('div', { class: 'muted tiny proj-dir', title: p.dir }, p.dir));
}

// ------------------------------------------------------------ one project
PAGE_SHOW.project = () => drawProject();
async function openProject(id, tab) {
  if (!WB.loaded || !WB.projects.some((p) => p.id === id)) await loadProjects();
  const p = WB.projects.find((x) => x.id === id);
  if (!p) return toast('That project no longer exists.', true);
  WB.project = p;
  WB.tab = tab || (WB.tab && WB.project === p ? WB.tab : 'chat');
  showPage('project');
  renderSideProjects();
}

const TABS = [['chat', 'Chat'], ['code', 'Code'], ['files', 'Files'], ['history', 'History'], ['preview', 'Preview']];
function projectTabs(p, active, onPick) {
  return el('div', { class: 'proj-tabs', role: 'tablist' }, ...TABS.map(([k, label]) => el('button', { class: `proj-tab${k === active ? ' active' : ''}`, role: 'tab', onclick: () => onPick(k) }, label)));
}

function drawProject() {
  const p = WB.project;
  if (!p) return showPage('projects');
  const body = el('div', { class: 'proj-body', id: 'proj-body' });
  $('project-root').replaceChildren(
    el('header', { class: 'wb-head proj-head' },
      el('div', { class: 'row' }, el('button', { class: 'icon-btn', 'aria-label': 'All projects', title: 'All projects', onclick: () => showPage('projects') }, '←'), el('span', { class: 'proj-ic' }, KIND[p.kind].icon), el('div', {}, el('h1', { class: 'm0 proj-title' }, p.name), el('div', { class: 'muted tiny', title: p.dir }, `${KIND[p.kind].label} · ${p.dir}`))),
      el('div', { class: 'row' }, el('button', { class: 'btn small ghost', onclick: () => cc.projectsOpen(p.id) }, '📂 Open folder'), el('button', { class: 'btn small ghost', onclick: () => act(null, () => renameProject(p)) }, 'Rename'), el('button', { class: 'btn small ghost', onclick: () => act(null, () => forgetProject(p)) }, 'Remove'))),
    projectTabs(p, WB.tab, (k) => { WB.tab = k; drawProject(); }),
    body
  );
  const draw = { chat: drawProjectChats, code: drawProjectCode, files: drawProjectFiles, history: drawProjectHistory, preview: drawProjectPreview }[WB.tab];
  draw(p, body);
}

async function renameProject(p) {
  const n = typeof askName === 'function' ? await askName('New name for the project:', p.name) : null;
  if (!n) return;
  await cc.projectsUpdate(p.id, { name: n });
  await loadProjects();
  WB.project = WB.projects.find((x) => x.id === p.id) || WB.project;
  drawProject();
}
async function forgetProject(p) {
  if (!confirm(`Remove “${p.name}” from the project list?\n\nIts folder and files stay on disk:\n${p.dir}`)) return;
  await cc.projectsRemove(p.id);
  await loadProjects();
  showPage('projects');
}

// Chat tab: the project's chats; new chats work in the project folder
function newChatInProject(p) {
  const c = typeof newChat === 'function' ? newChat() : null;
  if (!c) return;
  c.projectId = p.id;
  c.title = `${p.name}: new chat`;
  saveChats();
  cc.projectsAddChat(p.id, c.id).catch(() => {});
  showPage('chat');
}
function drawProjectChats(p, body) {
  const list = (chats.list || []).filter((c) => c.projectId === p.id);
  body.append(
    el('div', { class: 'row between' }, el('p', { class: 'muted small m0' }, 'Chats in this project read and create files in its folder: uploads, documents, code and results.'), el('button', { class: 'btn primary', onclick: () => newChatInProject(p) }, '＋ New chat in project')),
    list.length
      ? el('div', { class: 'home-list' }, ...list.map((c) => el('button', { class: 'home-row', onclick: () => { openChat(c.id); showPage('chat'); } }, el('span', { class: 'home-row-ic' }, '💬'), el('span', { class: 'home-row-t' }, c.title || 'Chat', el('span', { class: 'muted tiny' }, ` · ${c.messages.length} message(s)`)), el('span', { class: 'muted tiny' }, ago(c.updated)))))
      : el('div', { class: 'empty-state' }, el('p', {}, 'No chats in this project yet.'), el('p', { class: 'muted small' }, p.kind === 'code' ? 'Try: “build a todo app with a dark theme” or “add tests and fix what fails”.' : 'Try: “write a 2-page report from the files in this project” or “make a budget spreadsheet”.'))
  );
}

// Code tab: the editor (codeEditor.js)
function drawProjectCode(p, body) {
  if (typeof codeEditorMount !== 'function') return body.append(el('p', { class: 'muted' }, 'The code editor is not available.'));
  codeEditorMount(body, p.dir, { project: p });
}

// Files tab: everything in the folder, with previews
async function drawProjectFiles(p, body) {
  body.append(el('p', { class: 'muted small' }, 'Loading…'));
  let r;
  try {
    r = await cc.projectsFiles(p.id);
  } catch (e) {
    return body.replaceChildren(el('p', { class: 'error-text' }, e.message));
  }
  const view = el('div', { class: 'files-view' }, el('p', { class: 'muted small' }, 'Pick a file to preview it.'));
  const tree = el('div', { class: 'ws-tree files-tree' }, ...r.files.slice(0, 1500).map((f) =>
    f.dir
      ? el('div', { class: 'ws-row dir', style: `padding-left:${f.depth * 14 + 6}px` }, `📁 ${f.rel.split('/').pop()}${f.skipped ? ' …' : ''}`)
      : el('button', { class: 'ws-row file', style: `padding-left:${f.depth * 14 + 6}px`, title: f.rel, onclick: () => previewFile(f, view, p) }, el('span', {}, `${typeof fileIcon === 'function' ? fileIcon(f.rel) : '📄'} ${f.rel.split('/').pop()}`), el('span', { class: 'muted tiny' }, kbSize(f.size)))
  ));
  body.replaceChildren(
    el('div', { class: 'row between' }, el('span', { class: 'muted small' }, `${r.files.filter((f) => !f.dir).length} file(s)`), el('div', { class: 'row' }, el('button', { class: 'btn small', onclick: () => act(null, async () => { const ps = await pickAndCopy(p); if (ps) drawProject(); }) }, '＋ Add files'), el('button', { class: 'icon-btn', title: 'Refresh', onclick: () => drawProject() }, '↻'))),
    el('div', { class: 'files-split' }, r.files.length ? tree : el('p', { class: 'muted small' }, 'The folder is empty.'), view)
  );
}
const kbSize = (n) => (n == null ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

async function pickAndCopy(p) {
  // files go in through a chat in the project (they are read and indexed there)
  const c = (chats.list || []).find((x) => x.projectId === p.id) || null;
  if (c) openChat(c.id);
  else newChatInProject(p);
  if (typeof workspaceTakeIn === 'function') await workspaceTakeIn(null);
  return true;
}

async function previewFile(f, view, p) {
  const name = f.rel.split('/').pop();
  const open = el('div', { class: 'row' }, el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(f.path, false) }, 'Open'), el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(f.path, true) }, 'Show in folder'), /\.(js|jsx|ts|tsx|py|html?|css|json|md|txt|csv|java|c|cpp|cs|go|rs|rb|php|sh|ps1|yml|yaml|toml|xml|sql|vue|svelte)$/i.test(name) ? el('button', { class: 'btn small', onclick: () => { WB.tab = 'code'; WB.openFile = f.path; drawProject(); } }, 'Edit in Code') : '');
  view.replaceChildren(el('div', { class: 'row between' }, el('b', {}, name), el('span', { class: 'muted tiny' }, kbSize(f.size))), open, el('p', { class: 'muted small' }, 'Loading the preview…'));
  try {
    if (/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name)) {
      const src = await cc.studioThumb(f.path, 1200);
      view.lastChild.replaceWith(src ? el('img', { src, alt: name, class: 'files-img' }) : el('p', { class: 'muted' }, 'No preview.'));
    } else if (/\.(docx|xlsx|xlsm|pptx)$/i.test(name)) {
      const info = await cc.officeOpen(f.path, { title: name });
      view.lastChild.replaceWith(info && info.url ? el('iframe', { class: `office-frame ${/\.docx$/i.test(name) ? 'docx' : /\.pptx$/i.test(name) ? 'pptx' : ''}`, src: info.url, sandbox: 'allow-scripts allow-forms', title: name }) : el('p', { class: 'muted' }, 'No preview.'));
    } else if (/\.html?$/i.test(name)) {
      const r = await cc.devPreview(f.path.replace(/[\\/][^\\/]+$/, ''));
      view.lastChild.replaceWith(r && r.url ? el('iframe', { class: 'app-frame', src: `${r.url.replace(/\/$/, '')}/${encodeURIComponent(name)}`, sandbox: 'allow-scripts allow-forms', title: name }) : el('p', { class: 'muted' }, 'No preview.'));
    } else {
      const text = await cc.devRead(f.path);
      view.lastChild.replaceWith(el('pre', { class: 'ws-pre' }, text.length > 200000 ? `${text.slice(0, 200000)}\n…` : text));
    }
  } catch (e) {
    view.lastChild.replaceWith(el('p', { class: 'muted small' }, `${e.message} Use “Open” to view it in its own program.`));
  }
}

// History tab: chats and code checkpoints (review the changes, or go back)
async function drawProjectHistory(p, body) {
  const list = (chats.list || []).filter((c) => c.projectId === p.id);
  const events = [];
  for (const c of list) for (const m of c.messages || []) if (m.role === 'user') events.push({ t: m.time || c.updated, title: (m.content || '').slice(0, 120) || '(files)', chat: c });
  events.sort((a, b) => b.t - a.t);
  let cps = [];
  try {
    cps = await cc.devCheckpoints(p.dir);
  } catch (_) {
    cps = [];
  }
  body.append(
    el('div', { class: 'hist-split' },
      el('div', { class: 'card' }, el('h2', { class: 'm0' }, 'Code changes'), el('p', { class: 'muted tiny' }, 'Taken before each AI change. Review what changed since, or put the files back.'),
        cps.length
          ? el('div', { class: 'home-list' }, ...cps.slice(0, 40).map((cp) => el('div', { class: 'home-row' }, el('span', { class: 'home-row-ic' }, '⏱'), el('span', { class: 'home-row-t' }, new Date(cp.time).toLocaleString(), el('span', { class: 'muted tiny' }, ` · ${cp.files} file(s)`)), el('span', { class: 'row' }, el('button', { class: 'btn small', onclick: () => { WB.tab = 'code'; WB.diffFrom = cp.id; drawProject(); } }, 'Review changes'), el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { if (!confirm('Put every file back as it was at this point? Later changes are undone.')) return; const r = await cc.devRestoreCheckpoint(p.dir, cp.id); toast(`Restored ${r.restored} file(s), removed ${r.removed}.`); drawProject(); }) }, 'Restore')))))
          : el('p', { class: 'muted small' }, 'No code changes recorded yet.')),
      el('div', { class: 'card' }, el('h2', { class: 'm0' }, 'Chat history'),
        events.length
          ? el('div', { class: 'home-list' }, ...events.slice(0, 60).map((e) => el('button', { class: 'home-row', onclick: () => { openChat(e.chat.id); showPage('chat'); } }, el('span', { class: 'home-row-ic' }, '💬'), el('span', { class: 'home-row-t' }, e.title), el('span', { class: 'muted tiny' }, ago(e.t)))))
          : el('p', { class: 'muted small' }, 'Nothing asked in this project yet.')))
  );
}

// Preview tab: the app / website, or the newest document
async function drawProjectPreview(p, body) {
  body.append(el('p', { class: 'muted small' }, 'Starting the preview…'));
  try {
    const r = await cc.devPreview(p.dir);
    if (r && r.url) {
      return body.replaceChildren(el('div', { class: 'row between' }, el('span', { class: 'muted small' }, r.url), el('button', { class: 'btn small ghost', onclick: () => drawProject() }, '↻ Reload')), el('iframe', { class: 'app-frame tall', src: r.url, sandbox: 'allow-scripts allow-forms allow-same-origin', title: 'Preview' }));
    }
  } catch (_) {
    /* no app: try documents */
  }
  const files = await cc.projectsFiles(p.id).catch(() => ({ files: [] }));
  const docs = files.files.filter((f) => !f.dir && /\.(docx|xlsx|pptx)$/i.test(f.rel)).sort((a, b) => b.mtime - a.mtime);
  if (docs.length) {
    const view = el('div', {});
    body.replaceChildren(el('div', { class: 'row' }, el('span', { class: 'muted small' }, 'Newest document:'), ...docs.slice(0, 6).map((f) => el('button', { class: 'chip', onclick: () => previewFile(f, view, p) }, f.rel.split('/').pop()))), view);
    return previewFile(docs[0], view, p);
  }
  body.replaceChildren(el('div', { class: 'empty-state' }, el('p', {}, 'Nothing to preview yet.'), el('p', { class: 'muted small' }, 'Build an app or make a document in this project’s chat, and it shows here.')));
}

// ------------------------------------------------------------ the project bar on the chat page
function renderChatProjectBar() {
  const bar = $('chat-project-bar');
  if (!bar) return;
  const p = projectOf(chat);
  bar.classList.toggle('hidden', !p);
  if (!p) return bar.replaceChildren();
  bar.replaceChildren(
    el('button', { class: 'link', onclick: () => openProject(p.id) }, `${KIND[p.kind].icon} ${p.name}`),
    projectTabs(p, 'chat', (k) => openProject(p.id, k))
  );
}

// ------------------------------------------------------------ start
(function initWorkbench() {
  if (typeof document === 'undefined' || !document.getElementById('home-root')) return;
  const go = () => loadProjects().then(() => {
    if (mainPage === 'home') drawHome();
    renderChatProjectBar();
  });
  if (window.ccReady) go();
  else window.addEventListener('cc-ready', go, { once: true });
})();

if (typeof module !== 'undefined') module.exports = { ago, kbSize };
