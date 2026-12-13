'use strict';
// Chat files and workspace panel (renderer). Shares globals with app.js: chat, el, $, cc, act, toast, saveChats, renderChat.
//
// Files: every document attached to a chat stays with it (chat.docs) and is read in full by the main process
// (docStore.js). For each question the model gets the full text of short files, or the passages that
// matter for the question from long ones, or (for "summarize…") a summary made section by section.
//
// Workspace panel: the files of a chat and the background tasks working on them.

const DOCS = { stage: null };

const kb = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** Files kept in this chat. */
function chatDocList() {
  if (!chat) return [];
  if (!Array.isArray(chat.docs)) chat.docs = [];
  return chat.docs;
}

/** Adds sent attachments (read into the document store) to the chat's files. */
function keepChatDocs(atts) {
  const list = chatDocList();
  for (const a of atts || []) {
    if (!a.docId || list.some((d) => d.id === a.docId)) continue;
    list.push({ id: a.docId, name: a.name, path: a.path, loader: a.loader || '', chars: a.chars || (a.text || '').length, chunks: a.chunks || 1, pages: a.pages || null, on: true });
  }
}

/** One file chip: click to include / leave out, 👁 to view, × to remove from the chat. */
function docChip(d) {
  return el(
    'span',
    { class: `chip doc-chip${d.on === false ? ' off' : ''}`, title: `${d.loader || ''}${d.pages ? ` · ${d.pages} pages` : ''} · ${kb(d.chars)} characters · ${d.chunks} passages\nClick to ${d.on === false ? 'use it again' : 'leave it out of the next questions'}.` },
    el('button', { class: 'doc-toggle', onclick: () => { d.on = d.on === false; saveChats(); renderChatDocs(); } }, `${d.on === false ? '○' : '📄'} ${d.name}`),
    el('span', { class: 'muted tiny' }, ` ${kb(d.chars)}`),
    el('button', { 'aria-label': `View ${d.name}`, title: 'Show the text the AI reads', onclick: () => act(null, () => viewDocText(d)) }, '👁'),
    el('button', { 'aria-label': `Remove ${d.name} from this chat`, onclick: () => { chat.docs = chatDocList().filter((x) => x !== d); saveChats(); renderChatDocs(); } }, '×')
  );
}

/**
 * Above the message box: just one small line ("📚 25 files used for answers · Manage"). The files themselves
 * show in the chat, in the message where they were added; "Manage" opens the full list (scrolls when long).
 */
function renderChatDocs() {
  const box = $('chat-docs');
  if (!box) return;
  const list = chatDocList();
  if (!list.length) {
    DOCS.open = false;
    return box.replaceChildren();
  }
  const on = list.filter((d) => d.on !== false).length;
  box.classList.toggle('open', !!DOCS.open);
  box.replaceChildren(
    el('div', { class: 'docs-line' },
      el('span', { class: 'muted tiny', title: 'Files stay in this chat: every question is answered from them. Short files are read in full; for long files the passages that matter for the question are found and read.' },
        `📚 ${list.length} file${list.length === 1 ? '' : 's'} in this chat${on < list.length ? ` · ${on} used for answers` : ' · used for answers'}`),
      el('button', { class: 'link tiny', 'aria-expanded': String(!!DOCS.open), onclick: () => { DOCS.open = !DOCS.open; renderChatDocs(); } }, DOCS.open ? 'Hide ▴' : 'Manage ▾'),
      DOCS.open ? el('button', { class: 'link tiny', title: 'Remove every file from this chat (the workspace folder keeps them)', onclick: () => { if (confirm(`Remove all ${list.length} files from this chat? They stay in the workspace folder.`)) { chat.docs = []; saveChats(); renderChatDocs(); } } }, 'Remove all') : ''),
    DOCS.open ? el('div', { class: 'docs-list' }, ...list.map(docChip)) : ''
  );
}

/** Chips for the files added in one message (shown inside the chat). */
function uploadChips(m) {
  const list = chatDocList();
  const docs = (m.uploads || []).map((u) => list.find((d) => d.id === u.docId) || { ...u, gone: true });
  if (!docs.length) return '';
  return el('div', { class: 'chips msg-uploads' }, ...docs.map((d) => (d.gone ? el('span', { class: 'chip off', title: 'Removed from this chat (still in the workspace folder)' }, `${fileIcon(d.name)} ${d.name}`) : docChip(d))));
}

/** Shows the extracted text of a file (what the model reads). */
async function viewDocText(d) {
  const r = await cc.docsText(d.id);
  const dlg = el(
    'dialog',
    { class: 'doc-view' },
    el('div', { class: 'row between' }, el('b', {}, `${r.name}`), el('span', { class: 'muted small' }, `${r.loader}${r.pages ? ` · ${r.pages} pages` : ''} · ${r.chars.toLocaleString()} characters · ${r.chunks} passages`)),
    el('pre', { class: 'doc-view-text' }, r.text.length > 400_000 ? `${r.text.slice(0, 400_000)}\n…` : r.text),
    el('div', { class: 'row' }, el('button', { class: 'btn small', onclick: () => navigator.clipboard.writeText(r.text).then(() => toast('Text copied.')) }, 'Copy text'), el('span', { class: 'grow' }), el('button', { class: 'btn small primary', onclick: () => dlg.close() }, 'Close'))
  );
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

/** The file text for this question (full text, relevant passages, or summaries). */
async function chatDocsContext(question) {
  const ids = chatDocList().filter((d) => d.on !== false).map((d) => d.id);
  if (!ids.length) return null;
  DOCS.stage = 'Finding the parts of your files that answer this';
  try {
    return await cc.docsContext({ ids, query: question, model: chat.model });
  } finally {
    DOCS.stage = null;
  }
}

const DOCS_RULES = `The user attached the files below. Answer from them. Quote or cite the file name (and page / slide / passage when shown) for facts you take from them. If the passages shown don't contain the answer, say so and say what you'd need, instead of guessing. Passages marked "chosen for this question" are only parts of a longer file.`;

// ------------------------------------------------------------ workspace panel
// Older chats (and models that remember them) can still contain <scratchpad> blocks: they are never shown.
const SCRATCH_RX = /<scratchpad(-add)?>([\s\S]*?)(?:<\/scratchpad(?:-add)?>|$)/gi;
function hideScratch(text) {
  const t = String(text || '');
  return t.includes('<') ? t.replace(SCRATCH_RX, '').replace(/<scratchpad(-add)?>?$/i, '').trimEnd() : t;
}

function openWorkspacePanel(open) {
  const p = $('ws-panel');
  if (!p) return;
  const show = open == null ? p.classList.contains('hidden') : open;
  p.classList.toggle('hidden', !show);
  $('ws-btn').classList.toggle('on', show);
  try {
    localStorage.setItem('cc.workspace.open', show ? '1' : '0');
  } catch (_) {
    /* private storage */
  }
  if (show) {
    renderWorkspace();
    refreshWorkspace();
  }
}

function initWorkspacePanel() {
  $('ws-btn').onclick = () => openWorkspacePanel();
  $('ws-close').onclick = () => openWorkspacePanel(false);
  try {
    if (localStorage.getItem('cc.workspace.open') === '1') openWorkspacePanel(true);
  } catch (_) {
    /* private storage */
  }
}

// ------------------------------------------------------------ workspace: the chat's own folder and its background tasks
// Uploads are copied into the workspace and processed there step by step (unpack archives, read documents);
// file jobs ("unzip it", "chart the sales", "convert them to PDF") run there as agent tasks. Every step is
// shown in the chat as it happens, and the panel lists the files, notes and tasks of the chat.
const WS = { tab: 'files', list: null, listFor: null, viewing: null, loading: false };
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf', zip: 'application/zip', html: 'text/html', csv: 'text/csv', json: 'application/json', txt: 'text/plain', md: 'text/markdown', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
function mimeOf(p) {
  return MIME[String(p).split('.').pop().toLowerCase()] || '';
}
const fileIcon = (p) => (/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(p) ? '🖼' : /\.(zip|7z|rar|tar|gz|tgz)$/i.test(p) ? '🗜' : /\.(pdf)$/i.test(p) ? '📕' : /\.(docx?|odt|rtf)$/i.test(p) ? '📘' : /\.(xlsx?|csv|tsv|ods)$/i.test(p) ? '📗' : /\.(pptx?|odp)$/i.test(p) ? '📙' : /\.(mp3|wav|m4a|ogg|flac)$/i.test(p) ? '🎵' : /\.(mp4|mov|mkv|webm|avi)$/i.test(p) ? '🎬' : /\.(js|ts|py|java|c|cpp|cs|go|rs|rb|php|html?|css|json|sh|ps1)$/i.test(p) ? '📜' : '📄');

/** Upload → workspace: a live "taking in your files" message in the chat, then the files are ready to use. */
async function workspaceTakeIn(paths) {
  const forChat = chat;
  const msg = { role: 'assistant', content: '', steps: [{ kind: 'running', title: '📥 Adding your files to this chat’s workspace', detail: '' }], wsPending: true, meta: '🗂 Workspace' };
  forChat.messages.push(msg);
  renderChat();
  let r;
  try {
    r = await cc.workspaceIngest(forChat.id, forChat.title === 'New chat' ? (paths && paths[0] ? String(paths[0]).split(/[\\/]/).pop() : 'chat') : forChat.title, paths || null);
  } catch (e) {
    Object.assign(msg, { wsPending: false, error: true, steps: [], content: `Could not add the files: ${e.message}` });
    saveChats();
    return renderChat();
  }
  if (!r) {
    forChat.messages.splice(forChat.messages.indexOf(msg), 1); // the picker was cancelled
    return renderChat();
  }
  msg.wsPending = false;
  msg.wsTask = r.taskId;
  const docsN = r.items.filter((i) => i.docId).length;
  const imgs = r.items.filter((i) => i.kind === 'image');
  msg.content = `${docsN ? `I've read ${docsN === 1 ? 'the document' : `${docsN} documents`} and kept ${docsN === 1 ? 'it' : 'them'} with this chat. ` : ''}Everything is in this chat's workspace. Ask me about ${r.items.length === 1 ? 'it' : 'them'}, or tell me what to do: convert, edit, analyse, chart, zip / unzip, or build something from ${r.items.length === 1 ? 'it' : 'them'}.`;
  const firstName = paths && paths[0] ? String(paths[0]).split(/[\\/]/).pop() : r.items[0] && r.items[0].name;
  if (forChat.title === 'New chat' && firstName) forChat.title = `Files: ${firstName}`.slice(0, 48);
  // documents stay with the chat (searchable); pictures wait in the message box for a question
  keepChatDocs(r.items.filter((i) => i.docId));
  // the files show here, in this message, not in the message box
  msg.uploads = r.items.filter((i) => i.docId).slice(0, 60).map((i) => ({ docId: i.docId, name: i.name }));
  if (forChat === chat) for (const i of imgs) pendingAttachments.push(i);
  forChat.wsCount = (forChat.wsCount || 0) + r.items.length + 1;
  WS.listFor = null;
  saveChats();
  renderChat();
  refreshWorkspace();
}

/** Live steps of workspace tasks (upload processing) into their chat message. */
function onWorkspaceEvent(evt) {
  if (!evt || evt.type !== 'workspace-task') return;
  const t = evt.task;
  const c = (typeof chats !== 'undefined' && chats.list.find((x) => x.id === t.chatId)) || null;
  if (!c) return;
  const m = c.messages.find((x) => x.wsTask === t.id) || c.messages.find((x) => x.wsPending && !x.wsTask);
  if (!m) return;
  m.wsTask = t.id;
  m.steps = t.steps;
  if (c === chat && document.querySelector('#page-chat.active')) {
    clearTimeout(onWorkspaceEvent.t);
    onWorkspaceEvent.t = setTimeout(renderChat, 120);
  }
  if (t.status !== 'running') {
    WS.listFor = null;
    refreshWorkspace();
  }
}

function wsTaskStarted(c) {
  c.wsCount = c.wsCount || 1;
}
function wsTaskFinished(c) {
  c.wsCount = (c.wsCount || 0) + 1;
  WS.listFor = null;
  refreshWorkspace();
}

async function refreshWorkspace(force = false) {
  const p = $('ws-panel');
  if (!p || p.classList.contains('hidden') || !chat) return;
  if (WS.viewFor !== chat.id) {
    WS.viewing = null; // another chat was opened
    WS.viewFor = chat.id;
  }
  if (!force && WS.listFor === chat.id && WS.list) return; // up to date (and a file being edited is left alone)
  WS.loading = true;
  renderWorkspace();
  try {
    WS.list = await cc.workspaceList(chat.id);
    WS.listFor = chat.id;
    chat.wsCount = WS.list.files.filter((f) => !f.dir).length;
  } catch (_) {
    WS.list = { dir: null, files: [] };
  }
  WS.loading = false;
  renderWorkspace();
}

function renderWorkspace() {
  const box = $('ws-body');
  if (!box || !chat) return;
  document.querySelectorAll('.ws-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === WS.tab));
  if (WS.tab === 'activity') return box.replaceChildren(...wsActivity());
  if (WS.viewing) return box.replaceChildren(wsViewer());
  const l = WS.listFor === chat.id ? WS.list : null;
  const files = l ? l.files : [];
  const apps = [...new Map(chat.messages.filter((m) => m.app && m.app.root).map((m) => [m.app.root, m.app])).values()];
  const tree = el('div', { class: 'ws-tree' });
  for (const f of files.slice(0, 600)) {
    const depth = f.path.split('/').length - 1;
    const name = f.path.split('/').pop();
    tree.append(
      f.dir
        ? el('div', { class: 'ws-row dir', style: `padding-left:${depth * 14}px`, title: f.skipped ? 'Not listed (dependencies / build output)' : f.path }, `📁 ${name}${f.skipped ? ' …' : ''}`)
        : el('button', { class: 'ws-row file', style: `padding-left:${depth * 14}px`, title: `${f.path} · ${kb(f.size)}B`, onclick: () => wsOpen(f.path) }, el('span', {}, `${fileIcon(name)} ${name}`), el('span', { class: 'muted tiny' }, `${kb(f.size)}B`))
    );
  }
  box.replaceChildren(
    el('div', { class: 'row ws-acts' },
      el('button', { class: 'btn small', onclick: () => act(null, () => workspaceTakeIn(null)) }, '＋ Add files'),
      el('button', { class: 'btn small ghost', title: 'Open the folder in Explorer', onclick: () => act(null, () => cc.workspaceOpen(chat.id, chat.title)) }, '📂 Folder'),
      el('button', { class: 'btn small ghost', title: 'Save everything as a .zip', onclick: () => act(null, async () => { const p = await cc.workspaceZip(chat.id, chat.title); if (p) toast(`Saved ${p}`); }) }, '🗜 .zip'),
      el('button', { class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => refreshWorkspace(true) }, '↻')
    ),
    WS.loading && !l ? el('p', { class: 'muted tiny' }, 'Loading…') : files.length ? tree : el('p', { class: 'muted tiny' }, 'Empty. Attach files (📎 or drag them here) or ask for something to be made: it all lands in this folder, and every step shows in the chat.'),
    apps.length ? el('div', { class: 'ws-apps' }, el('div', { class: 'muted tiny' }, 'Apps built in this chat'), ...apps.map((a) => el('div', { class: 'ws-row' }, el('span', {}, `🧩 ${a.name || a.root.split(/[\\/]/).pop()}`), el('button', { class: 'link', onclick: () => cc.studioOpen(a.root, false) }, 'Open folder')))) : '',
    l && l.dir ? el('p', { class: 'muted tiny ws-path', title: l.dir }, `${files.filter((f) => !f.dir).length} files · ${kb(l.bytes || 0)}B · ${l.dir}`) : ''
  );
}

function wsActivity() {
  const rows = chat.messages.filter((m) => (m.steps && m.steps.length && (m.taskId || m.wsTask || m.wsPending)) || (m.app && m.app.root));
  if (!rows.length) return [el('p', { class: 'muted tiny' }, 'Background tasks of this chat appear here: files being taken in, unpacked and read, and tasks that create or change files.')];
  return rows.slice(-30).reverse().map((m) => {
    const running = m.wsPending || (m.steps || []).some((s) => s.kind === 'running') || (m.taskId && typeof agentTasks !== 'undefined' && agentTasks[m.taskId] && ['running', 'waiting'].includes(agentTasks[m.taskId].status));
    const title = m.app ? `🧩 App: ${m.app.name || ''}` : m.taskId ? `🛠 ${(typeof agentTasks !== 'undefined' && agentTasks[m.taskId] && agentTasks[m.taskId].goal) || 'Task'}` : '📥 Files taken in';
    const last = (m.steps || []).slice(-1)[0];
    return el('div', { class: `ws-act${running ? ' running' : ''}` }, el('div', {}, el('b', {}, title.slice(0, 80)), running ? el('span', { class: 'pill run' }, 'running') : ''), last ? el('div', { class: 'muted tiny' }, String(last.title).slice(0, 140)) : '');
  });
}

async function wsOpen(rel) {
  WS.viewing = { rel, loading: true };
  renderWorkspace();
  try {
    WS.viewing = { rel, ...(await cc.workspaceRead(chat.id, rel)) };
  } catch (e) {
    WS.viewing = { rel, kind: 'other', note: e.message };
  }
  renderWorkspace();
}

function wsViewer() {
  const v = WS.viewing;
  const close = el('button', { class: 'icon-btn', 'aria-label': 'Back to the files', onclick: () => { WS.viewing = null; renderWorkspace(); } }, '←');
  const head = el('div', { class: 'row between' }, el('div', { class: 'row' }, close, el('b', { class: 'ws-file-name', title: v.rel }, v.rel.split('/').pop())), el('span', { class: 'muted tiny' }, v.loader || ''));
  if (v.loading) return el('div', {}, head, el('p', { class: 'muted tiny' }, 'Opening…'));
  const acts = el('div', { class: 'row' },
    el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(v.path, false) }, 'Open'),
    el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(v.path, true) }, 'Show in folder'),
    el('button', { class: 'btn small ghost', title: 'Put the file name in your message', onclick: () => { const b = $('chat-text'); b.value = `${b.value}${b.value ? ' ' : ''}${v.rel} `; b.focus(); } }, '↳ Mention'));
  if (v.kind === 'image') return el('div', { class: 'ws-view' }, head, el('img', { src: v.dataUrl, alt: v.rel, class: 'ws-img' }), acts);
  if (v.editable) {
    const ta = el('textarea', { class: 'ws-edit', spellcheck: 'false' });
    ta.value = v.text || '';
    const save = el('button', { class: 'btn small primary', onclick: (e) => act(e.currentTarget, async () => { await cc.workspaceWrite(chat.id, v.rel, ta.value); toast(`Saved ${v.rel}`); WS.listFor = null; }) }, '💾 Save');
    return el('div', { class: 'ws-view' }, head, ta, el('div', { class: 'row' }, save, acts));
  }
  if (v.text) return el('div', { class: 'ws-view' }, head, el('div', { class: 'muted tiny' }, 'The text the AI reads from this file:'), el('pre', { class: 'ws-pre' }, v.text.length > 200_000 ? `${v.text.slice(0, 200_000)}\n…` : v.text), acts);
  return el('div', { class: 'ws-view' }, head, el('p', { class: 'muted small' }, v.note || 'This file can’t be shown here.'), acts);
}

function initWorkspace() {
  document.querySelectorAll('.ws-tab').forEach((b) => (b.onclick = () => { WS.tab = b.dataset.tab; if (WS.tab === 'files') refreshWorkspace(); else renderWorkspace(); }));
  if (cc.onWorkspace) cc.onWorkspace(onWorkspaceEvent);
}

if (typeof document !== 'undefined' && document.getElementById('ws-panel')) {
  initWorkspace();
  initWorkspacePanel();
}

if (typeof module !== 'undefined') module.exports = { hideScratch };
