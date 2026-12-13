'use strict';
/* global cc, $, el, toast, act */
// Timelines: every tool keeps its steps (your prompt + a snapshot of the result) in sessions. The drawer
// lists them; "Rewind" goes back to a step (later steps are removed), "Continue" reopens an old session.
//
// A tool registers a provider:
//   stored tools (images, video, writing, design, dev): tlStoreProvider(tool, { title, restore, drop, onSwitch })
//   chat: its own provider over the saved chats (see app.js)

const TL = { data: {}, providers: {}, open: null, timers: {} };

const tlId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function tlData(tool) {
  if (!TL.data[tool]) {
    try {
      TL.data[tool] = await cc.timelineLoad(tool);
    } catch (_) {
      TL.data[tool] = { sessions: [], current: null };
    }
  }
  return TL.data[tool];
}

function tlSave(tool) {
  clearTimeout(TL.timers[tool]);
  TL.timers[tool] = setTimeout(() => cc.timelineSave(tool, TL.data[tool]).catch((e) => toast(`Could not save the timeline: ${e.message}`, true)), 400);
}

/** The open session of a tool (made if there is none). `key` ties a session to something, e.g. a project folder. */
async function tlSession(tool, { key = null, title = '', create = true } = {}) {
  const d = await tlData(tool);
  let s = key ? d.sessions.find((x) => x.key === key) : d.sessions.find((x) => x.id === d.current);
  if (!s && create) {
    s = { id: tlId(), key, title: title || 'New session', created: Date.now(), updated: Date.now(), entries: [] };
    d.sessions.unshift(s);
  }
  if (s) d.current = s.id;
  return s;
}

/** Adds a step to the open session. Returns the entry. */
async function tlRecord(tool, { prompt = '', kind = '', snap = null, reply = '', key = null, title = '' } = {}) {
  const s = await tlSession(tool, { key, title });
  if (prompt && (!s.title || /^New session$/.test(s.title))) s.title = String(prompt).replace(/\s+/g, ' ').slice(0, 60);
  const e = { id: tlId(), time: Date.now(), prompt: String(prompt).slice(0, 4000), kind, reply: String(reply || '').slice(0, 1500), snap };
  s.entries.push(e);
  s.updated = Date.now();
  tlSave(tool);
  tlRefresh(tool);
  return e;
}

/** Updates the snapshot of the newest step (e.g. after a render finished). */
async function tlUpdateLast(tool, patch) {
  const s = await tlSession(tool, { create: false });
  const e = s && s.entries[s.entries.length - 1];
  if (!e) return;
  Object.assign(e, patch);
  s.updated = Date.now();
  tlSave(tool);
  tlRefresh(tool);
}

async function tlNewSession(tool, { key = null, title = 'New session' } = {}) {
  const d = await tlData(tool);
  const s = { id: tlId(), key, title, created: Date.now(), updated: Date.now(), entries: [] };
  d.sessions.unshift(s);
  d.current = s.id;
  tlSave(tool);
  tlRefresh(tool);
  return s;
}

/** A provider for a tool whose steps are stored here. */
function tlStoreProvider(tool, o) {
  const p = {
    title: o.title,
    rewindLabel: o.rewindLabel || '↺ Back to this step',
    rewindHint: o.rewindHint || 'Go back to this step: its result comes back and the later steps are removed.',
    async list() {
      const d = await tlData(tool);
      const s = d.sessions.find((x) => x.id === d.current);
      return { sessions: d.sessions.map((x) => ({ id: x.id, title: x.title, updated: x.updated, n: x.entries.length })), current: d.current, entries: s ? s.entries : [] };
    },
    async switchTo(id) {
      const d = await tlData(tool);
      const s = d.sessions.find((x) => x.id === id);
      if (!s) return;
      d.current = id;
      tlSave(tool);
      if (o.onSwitch) await o.onSwitch(s);
      else if (s.entries.length) await o.restore(s.entries[s.entries.length - 1], s);
    },
    async newSession() {
      const s = await tlNewSession(tool, o.newKey ? { key: await o.newKey() } : {});
      if (o.onNew) await o.onNew(s);
    },
    async rewind(entryId) {
      const d = await tlData(tool);
      const s = d.sessions.find((x) => x.id === d.current);
      const i = s ? s.entries.findIndex((e) => e.id === entryId) : -1;
      if (i < 0) return;
      const later = s.entries.length - 1 - i;
      if (later && !confirm(`Go back to step ${i + 1}? The ${later} later step${later === 1 ? '' : 's'} will be removed from this session.`)) return;
      if (!s.entries[i].snap) throw new Error('This old step was trimmed to save space; its result can no longer be restored.');
      await o.restore(s.entries[i], s, s.entries.slice(i + 1));
      const removed = s.entries.splice(i + 1);
      if (o.drop && removed.length) await o.drop(removed, s);
      s.updated = Date.now();
      tlSave(tool);
      toast(`Back at step ${i + 1}.`);
    },
    async remove(id) {
      const d = await tlData(tool);
      const s = d.sessions.find((x) => x.id === id);
      if (!s || !confirm(`Delete the session "${s.title}" from the timeline? The files it made stay on your PC.`)) return;
      if (o.drop) await o.drop(s.entries, s, true);
      d.sessions = d.sessions.filter((x) => x.id !== id);
      if (d.current === id) d.current = d.sessions[0] ? d.sessions[0].id : null;
      tlSave(tool);
    },
  };
  TL.providers[tool] = p;
  return p;
}

// ------------------------------------------------------------------ drawer
const KIND_ICON = { generate: '🎨', edit: '🪄', 'auto-edit': '🪄', restyle: '🖌', inpaint: '🖌', remove: '🧽', outpaint: '↔', upscale: '🔍', bgremove: '✂', adjust: '🎚', open: '📂', plag: '🔎', project: '🎓', deck: '📊', create: '✨', revise: '✏', build: '🛠', agent: '🤖', start: '🏁', board: '🎬', chat: '💬', story: '📖', render: '🎞', shots: '🎬', user: '💬', import: '📋' };

function tlTime(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

async function tlOpen(tool) {
  const p = TL.providers[tool];
  if (!p) return toast('No timeline here yet.', true);
  TL.open = tool;
  $('tl-drawer').classList.remove('hidden');
  await tlRender();
}

function tlClose() {
  TL.open = null;
  $('tl-drawer').classList.add('hidden');
}

function tlRefresh(tool) {
  if (TL.open === tool) tlRender();
}

async function tlRender() {
  const tool = TL.open;
  const p = TL.providers[tool];
  if (!p) return;
  const l = await p.list();
  $('tl-title').textContent = `Timeline · ${p.title}`;
  const sel = $('tl-session');
  sel.replaceChildren(...(l.sessions.length ? l.sessions.map((s) => el('option', { value: s.id }, `${s.title || 'Untitled'} · ${s.n} step${s.n === 1 ? '' : 's'} · ${tlTime(s.updated)}`)) : [el('option', { value: '' }, 'No sessions yet')]));
  sel.value = l.current || '';
  sel.disabled = !l.sessions.length;
  $('tl-del').disabled = !l.current;
  const list = $('tl-list');
  if (!l.entries.length) {
    list.replaceChildren(el('p', { class: 'muted small tl-empty' }, 'Nothing here yet. Every prompt you run in this tool becomes a step you can come back to.'));
    return;
  }
  list.replaceChildren(...l.entries.map((e, i) => {
    const last = i === l.entries.length - 1;
    return el('div', { class: `tl-step${last && !p.beforeMode ? ' current' : ''}` },
      el('div', { class: 'tl-n' }, String(i + 1)),
      el('div', { class: 'tl-body' },
        el('div', { class: 'tl-prompt' }, `${KIND_ICON[e.kind] || '•'} ${e.prompt || '(no prompt)'}`),
        e.reply ? el('div', { class: 'tl-reply muted small' }, e.reply) : '',
        el('div', { class: 'tl-meta muted tiny' }, tlTime(e.time), e.trimmed ? ' · result no longer kept' : '')),
      last && !p.beforeMode
        ? el('span', { class: 'pill tl-now' }, 'Now')
        : el('button', { class: 'btn small tl-rewind', title: p.rewindHint, ...(e.trimmed ? { disabled: '' } : {}), onclick: (ev) => act(ev.currentTarget, async () => { await p.rewind(e.id); await tlRender(); }) }, p.rewindLabel));
  }));
  list.scrollTop = list.scrollHeight;
}

function tlWire() {
  $('tl-close').onclick = tlClose;
  $('tl-session').onchange = () => act(null, async () => {
    const p = TL.providers[TL.open];
    await p.switchTo($('tl-session').value);
    await tlRender();
  });
  $('tl-new').onclick = () => act(null, async () => {
    await TL.providers[TL.open].newSession();
    await tlRender();
  });
  $('tl-del').onclick = () => act(null, async () => {
    await TL.providers[TL.open].remove($('tl-session').value);
    await tlRender();
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-tl]');
    if (b) tlOpen(b.dataset.tl);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && TL.open) tlClose();
  });
}

if (typeof chatTimelineProvider === 'function') TL.providers.chat = chatTimelineProvider();

if (window.ccReady) tlWire();
else window.addEventListener('cc-ready', () => tlWire(), { once: true });
