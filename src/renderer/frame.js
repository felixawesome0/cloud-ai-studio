'use strict';
/* global cc, $, el, act, chat, state, chatModels, showPage, mainPage, webMode, cloudStatus, openWorkspacePanel, DV, CD, codeModel, codeEngine, devOpenFile, devTab, codeBrowserPlace */
// The frame around every page: the bar at the top (menu, back, forward), and the panel on the right with the
// environment (project, model, GPU) and how full the conversation is.

const FR = { past: [], next: [], page: null, going: false, notes: null };
const ENV_WIDE = 1500; // from here the environment fits next to the browser of Code

const FI = {
  pc: 'M5 6.5h14v9H5zM3 18.5h18',
  folder: 'M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z',
  note: 'M5.5 4.5h13v10l-5 5h-8zM13.5 19.5v-5h5',
  model: 'M12 4.5l7 4v7l-7 4-7-4v-7zM5 8.5l7 4 7-4M12 12.5v7',
  cloud: 'M7 18.5h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 6.9 9.2 4.7 4.7 0 0 0 7 18.5z',
  hand: 'M5 12.5l4.5 4.5L19 7.5',
  web: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c-5 5-5 12 0 17M12 3.5c5 5 5 12 0 17',
  think: 'M9 18.5h6M10 21h4M8.5 15a6 6 0 1 1 7 0v1.5h-7z',
};
function frameIcon(name) {
  const make = (tag, attrs) => {
    const x = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) x.setAttribute(k, v);
    return x;
  };
  const s = make('svg', { viewBox: '0 0 24 24', class: 'ico' });
  s.append(make('path', { d: FI[name] }));
  return s;
}
const frameKeep = (key, value) => {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch (_) {
    /* private storage */
  }
  return value;
};

// ------------------------------------------------------------ back, forward, menus
/** Called by syncAppPart for every main page. */
function frameVisit(page) {
  if (!FR.going && FR.page && FR.page !== page) {
    FR.past.push(FR.page);
    if (FR.past.length > 50) FR.past.shift();
    FR.next = [];
  }
  FR.page = page;
  $('tb-back').disabled = !FR.past.length;
  $('tb-forward').disabled = !FR.next.length;
  const nav = document.querySelector(`.nav[data-page="${page}"]`);
  $('tb-title').textContent = page === 'chat' || page === 'dev' ? '' : nav ? nav.textContent.trim() : page === 'project' ? 'Project' : '';
  frameMenus();
  if (page === 'chat' || page === 'dev') envReturn();
  renderEnv();
}
function frameGo(from, to) {
  const page = from.pop();
  if (!page) return;
  to.push(FR.page);
  FR.going = true;
  try {
    showPage(page);
  } finally {
    FR.going = false;
  }
}
/** Opens one menu under its button, or closes all. */
function frameMenus(menu = null, button = null) {
  for (const m of [$('app-menu'), $('more-menu')]) m.classList.toggle('hidden', m !== menu);
  $('tb-menu').setAttribute('aria-expanded', String(menu === $('app-menu')));
  if (menu && button) {
    const r = button.getBoundingClientRect();
    menu.style.left = `${Math.max(6, Math.min(r.left, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${r.bottom + 6}px`;
  }
  codeBrowserPlace(); // the web page of Code would be in front of the menu
}
/** A small menu. Each item: [label, what it does, does it delete something] */
function frameMore(button, items) {
  $('more-menu').replaceChildren(...items.map(([label, go, danger]) => el('button', { class: `nav-like${danger ? ' danger' : ''}`, role: 'menuitem', onclick: () => { frameMenus(); go(); } }, label)));
  frameMenus($('more-menu'), button);
}

// ------------------------------------------------------------ the panel on the right
const envOpen = () => !$('env-panel').classList.contains('hidden');

function envSet(open, keep = true) {
  if (keep) frameKeep('cc.env', open ? '1' : '0');
  if (open && innerWidth < ENV_WIDE) {
    if (mainPage === 'dev') $('dv-project').classList.add('side-closed'); // one panel at a time
    else if (mainPage === 'chat') openWorkspacePanel(false);
  }
  $('env-panel').classList.toggle('hidden', !open);
  renderEnv();
  codeBrowserPlace();
}
/** The browser, files or terminal of Code need the room. */
function envMakeRoom() {
  if (innerWidth < ENV_WIDE && envOpen()) envSet(false, false);
}

/** ...and it comes back when they are closed, if you had it open. */
const envWanted = () => (frameKeep('cc.env') || (innerWidth >= 1100 ? '1' : '0')) === '1';
const envBusy = () => (mainPage === 'dev' ? !$('dv-project').classList.contains('side-closed') : ['ws-panel', 'activity-panel', 'computer-panel'].some((id) => !$(id).classList.contains('hidden')));
function envReturn() {
  if (envBusy()) envMakeRoom();
  else if (envWanted() && !envOpen()) envSet(true, false);
}

const envRow = (icon, name, value, go, title = '') =>
  el(go ? 'button' : 'div', { class: 'env-row', title, ...(go ? { onclick: go } : {}) }, frameIcon(icon), el('span', { class: 'env-name' }, name), value ? el('span', { class: 'env-val' }, value) : '');
const envSwitch = (icon, name, on, set, note) =>
  el('div', {}, el('div', { class: 'env-row' }, frameIcon(icon), el('span', { class: 'env-name' }, name),
    el('button', { class: `env-switch${on ? ' on' : ''}`, role: 'switch', 'aria-checked': String(on), 'aria-label': name, onclick: () => { set(!on); renderEnv(); } }, el('i', {}))),
  note ? el('p', { class: 'env-note' }, note) : '');

const kilo = (n) => (n < 1000 ? String(Math.round(n)) : `${(n / 1000).toFixed(n < 99_950 ? 1 : 0)}K`);

/** How full the conversation is: {used, total, parts: [name, tokens, colour][]}, or null before the first reply. */
function contextNow() {
  if (mainPage === 'dev') {
    const u = CD.session && codeEngine() === 'openhands' && CD.session.usage;
    if (!u) return null;
    const base = Math.min(u.base, u.used);
    return { used: u.used, total: u.total, parts: [['Instructions and tools', base, 'blue'], ['Conversation', u.used - base, 'purple'], ['Kept for the reply', Math.min(u.reserve, Math.max(0, u.total - u.used)), 'grey']] };
  }
  if (!chat || !(chat.messages || []).length) return null;
  const m = chatModels().find((x) => x.id === chat.model);
  const size = (reply) => Math.round(chat.messages.filter((x) => (x.role === 'assistant') === reply).reduce((n, x) => n + String(x.content || '').length, 0) / 4);
  const mine = size(false);
  const its = size(true);
  return { used: mine + its, total: (m && (Number(m.n_ctx) || m.ctxNow)) || 8192, about: true, parts: [['Your messages', mine, 'blue'], ['Replies', its, 'purple']] };
}

function renderRings(c) {
  const share = c ? Math.min(100, Math.round((100 * c.used) / c.total)) : 0;
  for (const id of ['cd-ring', 'chat-ring']) {
    $(id).style.setProperty('--p', `${share}%`);
    $(id).title = c ? `Context: ${c.about ? 'about ' : ''}${share}% used` : 'Context: nothing used yet';
  }
}

async function envInstructions(root) {
  const r = await cc.codeInstructions(root, true);
  FR.notes = { root, exists: true };
  devTab('files');
  await devOpenFile(r.path);
}

function envCode() {
  const root = DV.root;
  if (!root) return [envRow('folder', 'No project open', '', null)];
  return [
    envRow('pc', root.split(/[\\/]/).pop(), 'Permissions', () => showPage('agent'), 'What the AI may do on this PC'),
    envRow('folder', 'Folder', root, () => act(null, () => cc.studioOpen(root, false)), `Open ${root}`),
    envRow('note', 'Instructions', FR.notes && FR.notes.root === root && FR.notes.exists ? 'Edit' : 'Add', () => act(null, () => envInstructions(root)), 'AGENTS.md: how the AI should work in this project. It is read when a session starts.'),
    envRow('model', 'Model', codeModel() || 'Add a model', () => showPage('models')),
    envRow('cloud', 'GPU', cloudStatus(state).text, () => showPage('gpu'), cloudStatus(state).title),
    codeEngine() === 'openhands'
      ? envSwitch('hand', 'Work without asking', $('cd-mode').value === 'auto', (on) => { $('cd-mode').value = on ? 'auto' : 'edits'; $('cd-mode').onchange(); }, 'From your next message on, commands run without your OK. Risky commands, files outside the project and other websites still ask.')
      : '',
  ];
}
function envChat() {
  return [
    envRow('folder', 'Files of this chat', '', () => openWorkspacePanel(true)),
    envRow('model', 'Model', (chat && chat.model) || 'Auto', () => showPage('models')),
    envRow('cloud', 'GPU', cloudStatus(state).text, () => showPage('gpu'), cloudStatus(state).title),
    envRow('web', 'Internet', { auto: 'When needed', on: 'Always', off: 'Off' }[webMode], () => { $('web-toggle').click(); renderEnv(); }, 'Click to change'),
    envSwitch('think', 'Show thinking', $('chat-thinking').checked, () => $('chat-thinking').click()),
  ];
}
function envContext(c) {
  if (!c) return [el('p', { class: 'env-note flat' }, 'Shown after the first reply.')];
  const pct = (n) => (100 * n) / c.total;
  const free = Math.max(0, c.total - c.parts.reduce((n, p) => n + p[1], 0));
  const part = ([name, n, colour]) => el('div', { class: 'env-part' }, el('i', { class: colour }), el('span', { class: 'env-name' }, name), el('span', { class: 'env-val' }, kilo(n)), el('span', {}, `${pct(n).toFixed(1)}%`));
  return [
    el('div', { class: 'env-used' }, el('span', { class: pct(c.used) > 75 ? 'warn' : '' }, `${c.about ? 'About ' : ''}${Math.min(100, Math.round(pct(c.used)))}% used`), el('span', { class: 'env-val' }, `${kilo(c.used)} / ${kilo(c.total)}`)),
    el('div', { class: 'env-bar' }, ...c.parts.map(([, n, colour]) => el('i', { class: colour, style: `width:${Math.min(100, pct(n))}%` }))),
    ...[...c.parts, ['Free', free, 'none']].map(part),
    el('p', { class: 'env-note flat' }, `${c.about ? 'An estimate. ' : ''}There is no limit to the conversation: when this gets full, the older part is summed up.`),
  ];
}

function renderEnv() {
  if (!state || typeof cloudStatus !== 'function') return;
  const here = mainPage === 'dev' || mainPage === 'chat';
  const c = here ? contextNow() : null;
  renderRings(c);
  const shown = here && envOpen() && !(mainPage === 'chat' && $('page-chat').classList.contains('empty'));
  document.body.classList.toggle('env-off', !shown);
  document.querySelectorAll('.env-btn:not(.ctx-ring)').forEach((b) => b.classList.toggle('on', shown));
  if (!shown) return;
  if (mainPage === 'dev' && DV.root && (!FR.notes || FR.notes.root !== DV.root)) {
    const notes = (FR.notes = { root: DV.root, exists: false });
    cc.codeInstructions(DV.root, false).then((r) => { notes.exists = r.exists; renderEnv(); }).catch(() => {});
  }
  $('env-panel').replaceChildren(
    el('h4', {}, 'Environment'), ...(mainPage === 'dev' ? envCode() : envChat()), el('hr', {}),
    el('h4', {}, 'Context'), ...envContext(c));
}

// ------------------------------------------------------------ start
/** The window's own buttons (minimise, close) take the colours of the bar. */
function frameColors() {
  const hex = (v) => `#${(v.match(/\d+(\.\d+)?/g) || ['0', '0', '0']).slice(0, 3).map((n) => Math.round(Number(n)).toString(16).padStart(2, '0')).join('')}`;
  const s = getComputedStyle($('titlebar'));
  cc.frameColors({ color: hex(s.backgroundColor), symbolColor: hex(s.color) }).catch(() => {});
}
function frameWire() {
  $('tb-back').onclick = () => frameGo(FR.past, FR.next);
  $('tb-forward').onclick = () => frameGo(FR.next, FR.past);
  $('tb-menu').onclick = () => ($('app-menu').classList.contains('hidden') ? frameMenus($('app-menu'), $('tb-menu')) : frameMenus());
  $('app-menu').addEventListener('click', () => frameMenus());
  document.addEventListener('mousedown', (e) => {
    const open = document.querySelector('.app-menu:not(.hidden)');
    if (open && !e.target.closest('.app-menu, #tb-menu, #cd-more')) frameMenus();
  });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && frameMenus());
  document.querySelectorAll('.env-btn').forEach((b) => (b.onclick = () => envSet(!envOpen())));
  for (const id of ['ws-btn', 'activity-btn']) $(id).addEventListener('click', () => ($(id === 'ws-btn' ? 'ws-panel' : 'activity-panel').classList.contains('hidden') ? envReturn() : envMakeRoom()));
  for (const id of ['ws-close', 'activity-close']) $(id).addEventListener('click', envReturn);
  const open = envWanted();
  $('env-panel').classList.toggle('hidden', !open);
  if (open && innerWidth < ENV_WIDE) $('dv-project').classList.add('side-closed');
  new MutationObserver(frameColors).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-cas-mode'] });
  frameColors();
  frameVisit(mainPage);
}
if (typeof window !== 'undefined') {
  if (window.ccReady) frameWire();
  else window.addEventListener('cc-ready', () => frameWire(), { once: true });
}
