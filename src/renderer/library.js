'use strict';
/* global chats, chat, el, $, cc, act, toast, showPage, openChat, renderChat, mainPage, PAGE_SHOW, fileIcon, imgFor */
// Search chats (Ctrl+K) and the Library: every file the AI made, across all chats.
//
// Search: every word must appear in the chat's title or messages; title hits rank first, then the newest chat.
// Library: files from the chat messages (documents, images, videos, zips, app and project folders), newest
// first, each with the chat it came from, its size, date and SHA-256, and "version N" when the same file was
// made again in that chat. Filter by kind and search by name.

// ------------------------------------------------------------------ search
const words = (q) => String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
const plain = (s) => String(s || '').replace(/[`*_#>]/g, '').replace(/\s+/g, ' ');

/** A short piece of text around the first hit. */
function snippetOf(text, w) {
  const t = plain(text);
  const i = t.toLowerCase().indexOf(w);
  if (i < 0) return t.slice(0, 120);
  const a = Math.max(0, i - 50);
  return `${a ? '…' : ''}${t.slice(a, i + w.length + 70)}${i + w.length + 70 < t.length ? '…' : ''}`;
}

/**
 * @param {object[]} list  chats ({id, title, updated, messages: [{role, content}]})
 * @returns {{id, title, snippet, inTitle: boolean, updated}[]}
 */
function searchChats(list, q, max = 40) {
  const ws = words(q);
  if (!ws.length) return [];
  const out = [];
  for (const c of list || []) {
    const title = String(c.title || '').toLowerCase();
    const texts = (c.messages || []).map((m) => String(m.content || ''));
    const all = `${title}\n${texts.join('\n').toLowerCase()}`;
    if (!ws.every((w) => all.includes(w))) continue;
    const inTitle = ws.every((w) => title.includes(w));
    const hit = texts.find((t) => t.toLowerCase().includes(ws[0]));
    out.push({ id: c.id, title: c.title || 'Chat', snippet: hit ? snippetOf(hit, ws[0]) : '', inTitle, updated: c.updated || 0 });
  }
  return out.sort((a, b) => (b.inTitle - a.inTitle) || b.updated - a.updated).slice(0, max);
}

function openSearch() {
  if ($('search-dlg')) return $('search-input').focus();
  const input = el('input', { id: 'search-input', type: 'search', placeholder: 'Search chats: titles and messages…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Search chats' });
  const results = el('div', { class: 'search-results', role: 'listbox' });
  let sel = 0;
  let rows = [];
  const go = (r) => {
    dlg.close();
    openChat(r.id);
    if (mainPage !== 'chat') showPage('chat');
    else renderChat();
  };
  const draw = () => {
    rows = input.value.trim() ? searchChats(chats.list, input.value) : (chats.list || []).slice(0, 8).map((c) => ({ id: c.id, title: c.title || 'Chat', snippet: '', updated: c.updated }));
    sel = Math.min(sel, Math.max(0, rows.length - 1));
    results.replaceChildren(
      ...(rows.length
        ? rows.map((r, i) => el('button', { class: `search-row${i === sel ? ' sel' : ''}`, role: 'option', 'aria-selected': String(i === sel), onclick: () => go(r) }, el('b', {}, r.title), r.snippet ? el('span', { class: 'muted small' }, r.snippet) : '', el('span', { class: 'muted tiny' }, r.updated ? new Date(r.updated).toLocaleDateString() : '')))
        : [el('p', { class: 'muted small search-empty' }, input.value.trim() ? 'No chat contains all of those words.' : 'No chats yet.')])
    );
  };
  input.addEventListener('input', () => {
    sel = 0;
    draw();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') sel = Math.min(rows.length - 1, sel + 1);
    else if (e.key === 'ArrowUp') sel = Math.max(0, sel - 1);
    else if (e.key === 'Enter' && rows[sel]) return go(rows[sel]);
    else return;
    e.preventDefault();
    draw();
  });
  const dlg = el('dialog', { class: 'search-dlg', id: 'search-dlg' }, el('div', { class: 'search-head' }, input, el('span', { class: 'muted tiny' }, '↑↓ to choose · Enter to open · Esc to close')), results);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('mousedown', (e) => e.target === dlg && dlg.close());
  document.body.append(dlg);
  dlg.showModal();
  draw();
  input.focus();
}

// ------------------------------------------------------------------ library
const LIB_KIND = (p, dir) => (dir ? 'code' : /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(p) ? 'image' : /\.(mp4|mov|webm|mkv|mp3|wav|m4a)$/i.test(p) ? 'media' : /\.(zip|7z|tar|gz)$/i.test(p) ? 'archive' : /\.(docx?|pdf|xlsx?|xlsm|pptx?|csv|md|txt|eml|odt)$/i.test(p) ? 'doc' : 'code');
const KIND_LABEL = { all: 'All', doc: 'Documents', image: 'Images', media: 'Video & audio', code: 'Code & apps', archive: 'Archives' };

/**
 * Files the AI made, from the chats' messages, newest first; the same path made several times in a chat
 * gets "version N".
 * @returns {{path, name, kind, dir, chatId, chatTitle, at, version, versions}[]}
 */
function collectArtifacts(list) {
  const byPath = new Map();
  for (const c of list || []) {
    (c.messages || []).forEach((m, mi) => {
      if (m.role !== 'assistant') return;
      const at = m.time || c.updated || 0;
      const found = [];
      for (const f of m.files || []) if (f && f.path && f.mime !== 'inode/directory') found.push({ path: f.path, name: f.name || f.path.split(/[\\/]/).pop() });
      if (m.crew && m.crew.zip) found.push({ path: m.crew.zip });
      else if (m.crew && m.crew.root) found.push({ path: m.crew.root, dir: true });
      if (m.app && m.app.root) found.push({ path: m.app.root, dir: true, name: m.app.name });
      if (m.office && m.office.file) found.push({ path: m.office.file });
      if (m.film && m.film.file) found.push({ path: m.film.file });
      for (const f of found) {
        const key = `${c.id}|${f.path}`;
        const prev = byPath.get(key);
        const item = { path: f.path, name: f.name || String(f.path).split(/[\\/]/).pop(), dir: !!f.dir, kind: LIB_KIND(f.path, f.dir), chatId: c.id, chatTitle: c.title || 'Chat', at: at + mi / 1000, versions: prev ? prev.versions + 1 : 1 };
        byPath.set(key, item);
      }
    });
  }
  return [...byPath.values()].map((x) => ({ ...x, version: x.versions })).sort((a, b) => b.at - a.at);
}

const LIB = { kind: 'all', q: '', info: new Map() };
const human = (n) => (n == null ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);

async function drawLibrary() {
  const root = $('library-root');
  const all = collectArtifacts(chats.list);
  const q = LIB.q.toLowerCase();
  const shown = all.filter((a) => (LIB.kind === 'all' || a.kind === LIB.kind) && (!q || `${a.name} ${a.chatTitle}`.toLowerCase().includes(q)));
  const counts = Object.fromEntries(Object.keys(KIND_LABEL).map((k) => [k, k === 'all' ? all.length : all.filter((a) => a.kind === k).length]));
  const search = el('input', { type: 'search', class: 'lib-search', placeholder: 'Search files…', value: LIB.q, 'aria-label': 'Search files' });
  search.addEventListener('input', () => {
    LIB.q = search.value;
    clearTimeout(drawLibrary.t);
    drawLibrary.t = setTimeout(() => drawLibrary().then(() => $('library-root').querySelector('.lib-search').focus()), 200);
  });
  const grid = el('div', { class: 'lib-grid' });
  root.replaceChildren(
    el('header', { class: 'wb-head' }, el('h1', { class: 'm0' }, 'Library'), el('p', { class: 'muted m0' }, 'Every file the AI made, across all chats. Each keeps the chat it came from, its version and a SHA-256 fingerprint.')),
    el('div', { class: 'row between lib-bar' }, el('div', { class: 'ag-filters' }, ...Object.entries(KIND_LABEL).map(([k, label]) => el('button', { class: `ag-filter${LIB.kind === k ? ' active' : ''}`, onclick: () => { LIB.kind = k; drawLibrary(); } }, `${label} ${counts[k] ? `· ${counts[k]}` : ''}`))), search),
    shown.length ? grid : el('div', { class: 'card empty-state' }, el('p', {}, all.length ? 'Nothing matches.' : 'Nothing made yet.'), el('p', { class: 'muted small' }, 'Files the AI makes in your chats (documents, pictures, videos, apps, zips) collect here.'))
  );
  const need = shown.slice(0, 200).map((a) => a.path).filter((p) => !LIB.info.has(p));
  for (const a of shown.slice(0, 200)) grid.append(libCard(a));
  if (need.length) {
    const info = await Promise.resolve(cc.filesInfo ? cc.filesInfo(need) : []).catch(() => []);
    for (const i of Array.isArray(info) ? info : []) if (i && i.path) LIB.info.set(i.path, i);
    grid.replaceChildren(...shown.slice(0, 200).map(libCard));
  }
}

function libCard(a) {
  const i = LIB.info.get(a.path);
  const gone = i && !i.exists;
  const thumb = a.kind === 'image' && !gone && typeof imgFor === 'function' ? el('div', { class: 'lib-thumb' }, imgFor(a.path, a.name)) : el('div', { class: 'lib-thumb ic' }, typeof fileIcon === 'function' ? (a.dir ? '📁' : fileIcon(a.name)) : '📄');
  return el('div', { class: `lib-card${gone ? ' gone' : ''}` },
    thumb,
    el('div', { class: 'lib-meta' },
      el('b', { title: a.path }, a.name),
      el('span', { class: 'muted tiny' }, [a.version > 1 ? `version ${a.version}` : '', i && i.size != null ? human(i.size) : '', i && i.dir ? `folder · ${i.files} item(s)` : '', new Date(a.at).toLocaleDateString()].filter(Boolean).join(' · ')),
      i && i.sha256 ? el('span', { class: 'muted tiny lib-hash', title: `SHA-256 ${i.sha256}` }, `SHA-256 ${i.sha256.slice(0, 12)}…`) : '',
      gone ? el('span', { class: 'pill err' }, 'moved or deleted') : '',
      el('button', { class: 'link tiny lib-chat', title: 'Open the chat it was made in', onclick: () => { openChat(a.chatId); showPage('chat'); } }, `💬 ${a.chatTitle}`)),
    el('div', { class: 'lib-acts' },
      gone ? '' : el('button', { class: 'btn small', onclick: () => cc.studioOpen(a.path, false) }, 'Open'),
      gone ? '' : el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(a.path, true) }, 'Show in folder')));
}

if (typeof PAGE_SHOW !== 'undefined') PAGE_SHOW.library = () => drawLibrary();
if (typeof document !== 'undefined' && document.getElementById('nav-search')) {
  document.getElementById('nav-search').onclick = () => openSearch();
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openSearch();
    }
  });
}

if (typeof module !== 'undefined') module.exports = { searchChats, collectArtifacts, snippetOf };
