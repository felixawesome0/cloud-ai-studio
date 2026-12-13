'use strict';
/* global state, chat, el, $, cc, act, toast, render, renderChat, saveChats, allRuntimes, chatModels, pinModel, gpuSummary, renderGpuAccounts, placePopover */
// The GPU panel above the chat (the "GPU" button):
//   1. pick the GPU this chat uses — Auto (the best free one) or one account;
//   2. the models that fit that GPU appear (★ = already loaded there) and become the chat's model list;
//   3. start that GPU now with the chosen model, or end it — by hand, without sending a message.
// Kaggle: Start loads the model in a live engine (a GPU session that keeps it loaded); End stops the session.
// Colab: Google requires you to start the runtime yourself ("Run all"), so Start opens the notebook; End stops it.

const KAGGLE_GB = 29; // 2 × T4 (30 GB) minus the runtime
const GP_COLAB_GB = 14.5; // 1 × T4

/** The account picked for this chat, if it still exists. */
function chatGpu(c = chat) {
  const id = c && c.gpu;
  return id && allRuntimes().some((r) => r.id === id) ? id : null;
}

/** The chat models that fit a GPU account (all of them for Auto). Kaggle runs GGUF models in its live engine. */
function gpuModelsFor(c = chat) {
  const all = chatModels();
  const id = chatGpu(c);
  if (!id) return all;
  const kag = id.startsWith('kaggle:');
  const fits = all.filter((m) => (kag ? m.engine === 'gguf' && !(m.needGb > KAGGLE_GB) : !(m.needGb > GP_COLAB_GB)));
  return fits.length ? fits : all;
}

/** What is running on an account right now: {state, model, served, hoursLeft, label}. */
function gpuNow(r) {
  if (r.provider === 'kaggle') {
    const e = ((state.live && state.live.engines) || []).find((x) => x.username === r.username && ['starting', 'ready'].includes(x.state));
    const model = e ? String(e.model || '').split('/').pop().replace(/\.gguf$/i, '') : null;
    if (e && e.state === 'ready') return { state: 'on', model, modelPath: e.model, served: e.served || 0, label: `● Running ${model}${e.served ? ` · ${e.served} prompt${e.served === 1 ? '' : 's'}` : ''}${e.sessionHoursLeft != null ? ` · ~${e.sessionHoursLeft} h left` : ''}` };
    if (e && e.stopping) return { state: 'starting', model, modelPath: e.model, label: `◌ Ending ${model}: ${String(e.stage || 'ending').replace(/^Ending: /, '')}` };
    if (e) return { state: 'starting', model, modelPath: e.model, label: `◌ Starting ${model}: ${e.stage || 'starting'}` };
    const q = r.quota && r.quota.remainingSec != null ? ` · ${(r.quota.remainingSec / 3600).toFixed(1)} h GPU left this week` : '';
    if (r.health === 'paused') return { state: 'blocked', label: `⏸ Paused (busy or no quota)${q}` };
    if (r.health === 'exhausted') return { state: 'blocked', label: `Quota used up${q}` };
    if (r.health === 'disabled') return { state: 'off', label: `Switched off${q}` };
    const held = gpuSlotsHeld(r.username);
    if (held >= 2) return { state: 'blocked', label: `⏳ Both GPU slots taken by ${held} queued/running GPU runs${q}: cancel one under “Queued & running Kaggle sessions”` };
    return { state: 'off', label: `○ Off${q}` };
  }
  const hb = r.heartbeat || {};
  if (hb.state === 'online' && hb.gpu) return { state: 'on', label: `● Runtime on · ${hb.gpu}${hb.busy ? ' · busy' : ''}` };
  if (r.needsReconnect) return { state: 'blocked', label: 'Sign in again (Accounts)' };
  if (hb.state === 'online') return { state: 'blocked', label: 'Runtime on, but without a GPU (Colab GPU limit)' };
  return { state: 'off', label: '○ Off: start it with “Run all” in Colab' };
}

function gpuButtonText() {
  const id = chatGpu();
  if (!id) return `⚙ GPU: Auto (${gpuSummary()})`;
  const r = allRuntimes().find((x) => x.id === id);
  const now = gpuNow(r);
  return `⚙ GPU: ${r.provider === 'kaggle' ? r.username : r.email.split('@')[0]}${now.state === 'on' ? ' ●' : now.state === 'starting' ? ' ◌' : ''}`;
}

/** Sets the chat's GPU; the model list then shows what fits it, and a model that doesn't fit is replaced. */
function setChatGpu(id) {
  chat.gpu = id || null;
  const fit = gpuModelsFor(chat);
  if (chat.model && !fit.some((m) => m.id === chat.model) && fit[0]) chat.model = fit[0].id;
  saveChats();
}

async function startGpu(r, modelId) {
  if (r.provider === 'kaggle') {
    if (!modelId) throw new Error('Choose a model first.');
    state = await cc.liveStart(r.username, modelId);
    toast(`Starting ${modelId} on Kaggle · ${r.username}. The first start takes a few minutes; then replies stream at once and the model stays loaded.`);
  } else {
    await cc.openBridge(r.email);
    toast('Colab opened in your browser: click “Run all” there to start the GPU (Google requires this). It shows as running here within a minute.');
  }
}

/** What End did, in words. */
function endMessage(username, res) {
  const r = (res && res.stopResult) || {};
  if (r.already) return `Kaggle · ${username} has no GPU running.`;
  if (r.how === 'shutdown') return `GPU on Kaggle · ${username} ended: the model is unloaded and the session is closing. The app checks with Kaggle until it is released.`;
  if (r.how === 'cancel') return `GPU on Kaggle · ${username} ended: Kaggle cancelled the session.`;
  if (r.how === 'never-started') return `Stopped on Kaggle · ${username} (it had not started yet).`;
  if (r.pending && r.queued) return `Kaggle · ${username} is still waiting in Kaggle’s queue, and Kaggle doesn’t let the app cancel it (older kaggle.json key). The app ends it the moment it starts, so it uses almost no GPU time. Use ↺ Reset to also cancel its other queued runs, or cancel it on kaggle.com.`;
  if (r.pending) return `Ending on Kaggle · ${username}: the GPU did not answer, so it is stopped at its next sign of life, and ends by itself after its idle time at the latest. Use ↺ Reset to also cancel its queued runs.`;
  return `Ending the GPU session on Kaggle · ${username}.`;
}

async function endGpu(r) {
  if (r.provider === 'kaggle') {
    const res = await cc.liveStop(r.username);
    toast(endMessage(r.username, res));
  } else {
    await cc.gpuStop(r.id, 'stop');
    toast(`Stopping the Colab GPU of ${r.email}.`);
  }
  state = await cc.state();
}

/** Reset a Kaggle account: end its GPU, cancel the app's queued runs there and clear its errors. */
async function resetGpu(r) {
  if (!confirm(`Reset Kaggle · ${r.username}?

This ends its GPU (the model is unloaded), cancels the app’s queued and running runs on this account and clears its errors, so it starts clean. Your chats are kept.`)) return false;
  const out = await cc.kaggleReset(r.id);
  const parts = [`Kaggle · ${r.username} reset.`];
  const st = out.stop || {};
  if (st.ended) parts.push('Its GPU was ended.');
  else if (st.pending) parts.push('Its GPU is stopped at its next sign of life.');
  if (out.cancelled.length) parts.push(`Cancelled ${out.cancelled.length} queued run${out.cancelled.length > 1 ? 's' : ''}.`);
  if (out.left.length) parts.push(`${out.left.length} run${out.left.length > 1 ? 's' : ''} could not be cancelled by the app (older kaggle.json key): cancel ${out.left.length > 1 ? 'them' : 'it'} on kaggle.com from “Queued & running Kaggle sessions”, or add a new API token for one-click cancel.`);
  if (out.error) parts.push(`Could not list its runs: ${out.error}`);
  toast(parts.join(' '), !!out.left.length || !!out.error);
  state = await cc.state();
  if (typeof gpSessions !== 'undefined') gpSessionsAt = 0; // read the session list again
  return true;
}

// ------------------------------------------------------------------ queued & running Kaggle sessions
// Each Kaggle account runs at most 2 GPU sessions; a session stuck in Kaggle's queue holds one. The list shows
// them (the app's own and yours) with Cancel. When Kaggle doesn't let the app cancel, its page opens instead.
let gpSessions = null; // [{ account, username, sessions: [{slug, title, status, app, url}], error }] or 'loading'
let gpSessionsAt = 0; // when the list was last read (it is read again when the panel opens after 5 min)
let gpSessionsOpen = false;
const GP_SESSIONS_TTL = 5 * 60_000;
/** How many of an account's 2 Kaggle GPU slots are held (GPU runs queued or running), from the last session list. */
function gpuSlotsHeld(username) {
  if (!Array.isArray(gpSessions)) return 0;
  const a = gpSessions.find((x) => x.username && x.username.toLowerCase() === String(username).toLowerCase());
  // the app's download jobs (cc-libs-*, cc-model-*) run without a GPU, so they don't hold a GPU slot
  return a ? a.sessions.filter((s) => ['queued', 'running', 'cancel_requested'].includes(s.status) && !/^cc-(libs|model)-/.test(s.slug)).length : 0;
}
const GP_STATUS = { queued: 'queued at Kaggle', running: 'running', cancel_requested: 'cancelling' };

async function loadGpuSessions(redraw) {
  gpSessions = 'loading';
  redraw();
  try {
    gpSessions = await cc.kaggleSessions();
  } catch (e) {
    gpSessions = [{ account: '', username: '', sessions: [], error: e.message }];
  }
  gpSessionsAt = Date.now();
  redraw();
}

async function cancelGpuSession(account, s, redraw) {
  const r = await cc.kaggleCancelSession(account, s.slug);
  if (r.cancelled) toast(`Cancelled “${s.title}” at Kaggle: its GPU session is free again.`);
  else if (r.opened) toast(`Kaggle doesn't let the app cancel “${s.title}”, so its page is open in your browser: click Cancel run there.${/^cc-live-/.test(s.slug) ? ' If it starts first, the app ends it at once.' : ''}`);
  state = await cc.state();
  await loadGpuSessions(redraw);
}

function gpuSessionsBox(redraw) {
  const box = el('details', { class: 'gp-sessions', ...(gpSessionsOpen ? { open: '' } : {}) }, el('summary', { class: 'muted small' }, 'Queued & running Kaggle sessions'));
  box.addEventListener('toggle', () => {
    gpSessionsOpen = box.open;
    if (box.open && !gpSessions) loadGpuSessions(redraw);
  });
  if (gpSessions === 'loading') box.append(el('p', { class: 'muted tiny m0' }, 'Asking Kaggle…'));
  else if (Array.isArray(gpSessions)) {
    const all = gpSessions.flatMap((a) => a.sessions.map((s) => ({ ...s, account: a.account, username: a.username })));
    for (const a of gpSessions.filter((x) => x.error)) box.append(el('p', { class: 'note small m0' }, `${a.username ? `Kaggle · ${a.username}: ` : ''}${a.error}`));
    if (!all.length) box.append(el('p', { class: 'muted tiny m0' }, 'Nothing is queued or running on your Kaggle accounts.'));
    for (const s of all)
      box.append(el('div', { class: 'gp-session' },
        el('span', { class: 'gp-main' }, el('b', {}, s.title), el('span', { class: 'muted tiny' }, `Kaggle · ${s.username} · ${GP_STATUS[s.status] || s.status}${s.app ? ' · Cloud AI Studio' : ''}`)),
        el('button', { class: 'btn small ghost gp-end', title: s.status === 'queued' ? 'Take it out of Kaggle’s queue (frees one of the account’s 2 GPU sessions)' : 'Stop this session at Kaggle', onclick: (e) => act(e.currentTarget, () => cancelGpuSession(s.account, s, redraw)) }, s.status === 'queued' ? '✕ Cancel' : '■ Stop')));
    box.append(el('button', { class: 'link small', onclick: () => loadGpuSessions(redraw) }, '↻ Check again'));
  }
  return box;
}

function renderGpuPop() {
  const box = $('gpu-pop');
  const rts = allRuntimes();
  const picked = chatGpu();
  const redraw = () => {
    renderGpuPop();
    if (typeof render === 'function') render();
  };
  const radio = (id, label, sub, extra) =>
    el('label', { class: `gp-row${(picked || null) === (id || null) ? ' on' : ''}` },
      el('input', { type: 'radio', name: 'gp-pick', ...((picked || null) === (id || null) ? { checked: '' } : {}), onchange: () => { setChatGpu(id); redraw(); } }),
      el('span', { class: 'gp-main' }, el('b', {}, label), el('span', { class: 'muted tiny' }, sub)),
      extra || '');

  const rows = rts.map((r) => {
    const now = gpuNow(r);
    const btn = now.state === 'on' || now.state === 'starting'
      ? el('button', { class: 'btn small ghost gp-end', title: 'End this GPU session now (the model is unloaded)', onclick: (e) => { e.preventDefault(); act(e.currentTarget, async () => { await endGpu(r); redraw(); }); } }, '■ End')
      : now.state === 'off'
        ? el('button', { class: 'btn small gp-start', title: r.provider === 'kaggle' ? 'Start a GPU session now with the model chosen below' : 'Open Colab to start the runtime', onclick: (e) => { e.preventDefault(); act(e.currentTarget, async () => { const m = picked === r.id ? chat.model : (gpuModelsFor({ gpu: r.id })[0] || {}).id; await startGpu(r, m); redraw(); }); } }, '▶ Start')
        : '';
    const reset = r.provider === 'kaggle'
      ? el('button', { class: 'btn small ghost gp-reset', title: 'Reset: end this GPU, cancel the app’s queued runs on this account and clear its errors', onclick: (e) => { e.preventDefault(); act(e.currentTarget, async () => { await resetGpu(r); redraw(); }); } }, '↺ Reset')
      : '';
    return radio(r.id, r.provider === 'kaggle' ? `Kaggle · ${r.username}` : `Colab · ${r.email}`, now.label, reset ? el('span', { class: 'gp-btns' }, btn, reset) : btn);
  });

  // the models that fit the picked GPU
  let modelBox = '';
  if (picked) {
    const r = rts.find((x) => x.id === picked);
    const now = gpuNow(r);
    const fit = gpuModelsFor();
    const loaded = (m) => now.modelPath && now.modelPath === `${m.hf}/${m.file}`;
    const sel = el('select', { class: 'gp-model', 'aria-label': 'Model on this GPU', onchange: (e) => { if (typeof pinModel === 'function') pinModel(e.target.value); else chat.model = e.target.value; saveChats(); redraw(); } },
      ...fit.map((m) => el('option', { value: m.id, ...(m.id === chat.model ? { selected: '' } : {}) }, `${loaded(m) ? '★ ' : ''}${m.id}${m.needGb ? ` · ~${m.needGb} GB` : ''}`)));
    const running = now.state === 'on' && now.modelPath && !fit.some((m) => m.id === chat.model && loaded(m));
    modelBox = el('div', { class: 'gp-models' },
      el('div', { class: 'acct-name' }, `Model on ${r.provider === 'kaggle' ? `Kaggle · ${r.username}` : 'this Colab'}`),
      sel,
      el('p', { class: 'muted tiny m0' }, fit.length ? `${fit.length} model${fit.length === 1 ? '' : 's'} fit this GPU${r.provider === 'kaggle' ? ' (GGUF: stays loaded between messages)' : ''}. ★ = loaded there now.` : 'No model fits this GPU.'),
      running ? el('p', { class: 'note small m0' }, `It is running ${now.model}. Your next message switches it to ${chat.model} (a few minutes), or `, el('button', { class: 'link', onclick: () => { const m = fit.find((x) => loaded(x)); if (m) { if (typeof pinModel === 'function') pinModel(m.id); else chat.model = m.id; saveChats(); redraw(); } } }, `use ${now.model}`), '.') : '',
      r.provider === 'kaggle' && now.state === 'off' ? el('button', { class: 'btn small primary', onclick: (e) => act(e.currentTarget, async () => { await startGpu(r, chat.model); redraw(); }) }, `▶ Start ${chat.model || 'the model'} now`) : '');
  }

  // read which runs hold each account's GPU slots, so a full account doesn't look free
  if (rts.some((r) => r.provider === 'kaggle') && gpSessions !== 'loading' && Date.now() - gpSessionsAt > GP_SESSIONS_TTL) setTimeout(() => loadGpuSessions(redraw), 0);
  const accountsBox = el('details', { class: 'gp-accounts' }, el('summary', { class: 'muted small' }, 'Which accounts may Auto use?'), el('div', { id: 'gp-accounts-body' }));
  accountsBox.addEventListener('toggle', () => { if (accountsBox.open && typeof renderGpuAccounts === 'function') renderGpuAccounts($('gp-accounts-body')); });

  box.replaceChildren(
    el('div', { class: 'acct-name' }, 'GPU for this chat'),
    radio(null, 'Auto', 'The best free GPU for each message (switches by itself)'),
    rts.length ? el('div', { class: 'gp-list' }, ...rows) : el('p', { class: 'muted small' }, 'No GPU accounts yet: add them on the Accounts page.'),
    modelBox,
    rts.length && typeof wizardOpen === 'function' ? el('button', { class: 'btn small', onclick: () => { box.classList.add('hidden'); wizardOpen({ gpus: true }); } }, '🔍 Test GPUs and start a free one…') : '',
    rts.some((r) => r.provider === 'kaggle') ? gpuSessionsBox(redraw) : '',
    accountsBox,
    el('p', { class: 'muted tiny m0' }, 'Start keeps a model loaded so replies begin at once; End frees the GPU (and its quota). Kaggle sessions end by themselves after being idle (GPU Cloud settings).'));
}

if (typeof module !== 'undefined') module.exports = { gpuModelsFor, KAGGLE_GB, GP_COLAB_GB, gpuSlotsHeld, _setGpSessions: (v) => (gpSessions = v) };

// ------------------------------------------------------------------ keep the GPU warm while you type
// Clicking in the message box or typing starts the chat's model on its GPU (if it isn't loaded yet), so the
// first reply doesn't wait for a GPU to start after you press Send, and later replies are instant.
let warmAt = 0;
function warmGpuSoon() {
  if (typeof cc === 'undefined' || !cc.liveWarm || !chat || !chat.model) return;
  if (typeof chatMode !== 'undefined' && !['chat', 'agent'].includes(chatMode)) return;
  if (Date.now() - warmAt < 30_000) return;
  warmAt = Date.now();
  cc.liveWarm(chat.model, chatGpu() || null)
    .then((r) => {
      if (r && r.warm === 'starting') {
        state.live = state.live || {};
        if (typeof render === 'function') render();
      }
    })
    .catch(() => {});
}
if (typeof document !== 'undefined' && document.getElementById('chat-text')) {
  const box = document.getElementById('chat-text');
  box.addEventListener('focus', warmGpuSoon);
  box.addEventListener('input', warmGpuSoon);
}
