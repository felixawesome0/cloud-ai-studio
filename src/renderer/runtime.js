'use strict';
// Loaded models (what is on each GPU right now: Kaggle live engines, Colab runtimes, the GPU pool and this PC),
// with load / unload and runtime settings; and the model picker for the chat (this PC · cloud GPUs).
// Shares globals with app.js: state, chat, el, $, cc, act, toast, showPage, renderChat, saveChats, chatModels.

const RT = { sel: null };

const gbText = (mb) => (mb == null ? '' : `${(mb / 1024).toFixed(1)} GB`);
const modelIdOfKey = (key) => {
  // "gguf:<repo>:<file>" → the model's name in the list
  const m = /^gguf:(.+):([^:]+)$/.exec(String(key || ''));
  const list = ((state.gateway && state.gateway.models) || []);
  const hit = m && list.find((x) => (x.hf === m[1] || x.repo === m[1]) && x.file === m[2]);
  return hit ? hit.id : m ? m[2].replace(/\.gguf$/i, '') : String(key || '');
};
const tagsOf = (m) => {
  const n = `${m.id} ${m.hf || ''} ${m.file || ''}`.toLowerCase();
  return [m.engine === 'gguf' ? 'GGUF' : 'Transformers', /qwen3|r1\b|deepseek-r|think|reason|qwq|gpt-oss|magistral/.test(n) && 'Reasoning', /vl\b|vision|llava|gemma-?3/.test(n) && 'Vision', /coder|code|starcoder|devstral/.test(n) && 'Code', /instruct|chat|-it\b/.test(n) && 'Chat'].filter(Boolean);
};

// ------------------------------------------------------------ Loaded models page
PAGE_SHOW.gpu = () => drawInstances();
function drawInstances() {
  const live = (state.live && state.live.engines) || [];
  const pool = state.pool && state.pool.current;
  const colab = (state.colabLoaded || []).filter((c) => c.current);
  const lm = state.lmstudio || {};
  const local = (lm.models || []).filter((x) => (lm.loadedLocal || []).includes(x.path));
  const rows = [];
  const row = ({ name, where, stateText, tone, meta, actions }) =>
    el('div', { class: 'inst-row' },
      el('div', { class: 'inst-ic' }, '◆'),
      el('div', { class: 'inst-main' }, el('b', {}, name), el('div', { class: 'muted tiny' }, where)),
      el('span', { class: `pill ${tone || ''}` }, stateText),
      el('div', { class: 'muted tiny inst-meta' }, meta || ''),
      el('div', { class: 'row' }, ...(actions || [])));
  // Kaggle accounts with no live engine: each can run a second copy of a model, so requests that come
  // together (agent team, tool crew, two chats) are answered side by side instead of one after another.
  const freeKaggle = (state.kaggle || []).filter((a) => !live.some((x) => x.username === a.username && ['starting', 'ready'].includes(x.state)) && !['exhausted', 'reconnect', 'no_gpu'].includes(a.health));
  for (const e of live) {
    const copies = live.filter((x) => x.model === e.model && ['starting', 'ready'].includes(x.state)).length;
    const other = freeKaggle[0];
    rows.push(row({
      name: modelIdOfKey(`gguf:${e.model.replace(/\/([^/]+)$/, ':$1')}`) || e.model,
      where: `Kaggle · ${e.username} · live engine (replies stream instantly)${copies > 1 ? ` · 1 of ${copies} accounts running it: requests are shared out` : ''}`,
      stateText: e.state === 'ready' ? (e.busy ? `Answering ${e.busy}` : 'Running') : e.state === 'starting' ? 'Starting' : e.state,
      tone: e.state === 'ready' ? 'ok' : e.state === 'starting' ? 'run' : e.state === 'error' ? 'err' : '',
      meta: `${e.served ? `${e.served} prompt${e.served === 1 ? '' : 's'} served without reloading · ` : ''}${e.stage || ''}${e.sessionHoursLeft != null && !e.retiring ? ` · about ${e.sessionHoursLeft} h of this Kaggle session left` : ''}${e.lastUsed ? ` · used ${typeof ago === 'function' ? ago(e.lastUsed) : ''}` : ''}${e.idleMin ? ` · stops after ${e.idleMin} min idle` : ''}`,
      actions: ['starting', 'ready'].includes(e.state) ? [
        e.state === 'ready' && e.modelId && other ? el('button', { class: 'btn small ghost', title: `Run a second copy on Kaggle · ${other.username}: agent teams and the tool crew then work on two GPUs at once (uses that account's GPU hours too)`, onclick: () => act(null, async () => { state = await cc.liveStart(other.username, e.modelId); toast(`Starting ${e.modelId} on ${other.username} too. Once it is ready, requests are shared between the accounts.`); drawInstances(); }) }, `＋ Also on ${other.username}`) : '',
        el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { await cc.liveStop(e.username); toast('Stopping the live engine.'); state = await cc.state(); drawInstances(); }) }, '■ Unload')].filter(Boolean) : [],
    }));
  }
  for (const c of colab) {
    const hb = ((state.accounts || []).find((a) => a.email === c.account) || {}).heartbeat || {};
    rows.push(row({
      name: modelIdOfKey(c.key),
      where: `Google Colab · ${c.account}`,
      stateText: hb.busy ? 'Busy' : 'Loaded',
      tone: hb.busy ? 'run' : 'ok',
      meta: `${hb.gpu || 'GPU'}${hb.gpu_mem_total_mb ? ` · ${gbText(hb.gpu_mem_used_mb)} of ${gbText(hb.gpu_mem_total_mb)} used` : ''}${hb.gpu_util != null ? ` · ${hb.gpu_util}% busy` : ''}`,
      actions: [el('button', { class: 'btn small ghost', title: 'Unload it (the runtime stays on)', onclick: () => act(null, async () => { await cc.gpuStop(c.account, 'release'); toast('Clearing the GPU memory.'); }) }, '■ Unload')],
    }));
  }
  if (pool && !['stopped', 'error'].includes(pool.state)) {
    rows.push(row({
      name: pool.model,
      where: `GPU pool · ${pool.nodes.length} machine(s) together · ${pool.totalGb || '?'} GB`,
      stateText: pool.state === 'ready' ? 'Running' : 'Starting',
      tone: pool.state === 'ready' ? 'ok' : 'run',
      meta: pool.stage || '',
      actions: [el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { await cc.poolStop(); toast('Stopping the pool.'); }) }, '■ Stop')],
    }));
  }
  for (const x of local) {
    rows.push(row({
      name: x.file ? x.file.replace(/\.gguf$/i, '') : x.path,
      where: `This PC · ${lm.productName || 'local server'}`,
      stateText: 'Loaded',
      tone: 'ok',
      meta: x.sizeBytes ? `${(x.sizeBytes / 1e9).toFixed(1)} GB` : '',
      actions: [el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { state = await cc.lmUseModel(x.path, false); drawInstances(); }) }, '■ Unload')],
    }));
  }
  const accounts = typeof allRuntimes === 'function' ? allRuntimes() : [];
  $('instances-root').replaceChildren(
    el('header', { class: 'wb-head row between' },
      el('div', {}, el('h1', { class: 'm0' }, 'GPU Cloud'), el('p', { class: 'muted m0' }, 'Where your models run: Colab and Kaggle GPUs (quota-limited sessions you start), and this PC.')),
      el('div', { class: 'row' }, el('button', { class: 'icon-btn', title: 'Refresh', onclick: () => act(null, async () => { state = await cc.state(); drawInstances(); }) }, '↻'), el('button', { class: 'btn ghost', onclick: () => showPage('start') }, 'Setup & engines'), el('button', { class: 'btn primary', onclick: () => act(null, loadModelDialog) }, '＋ Load model'))),
    providersCard(accounts, lm),
    el('h2', { class: 'ag-h' }, `Loaded models · ${rows.length} running`),
    rows.length ? el('div', { class: 'card inst-list' }, ...rows) : el('div', { class: 'card empty-state' }, el('p', {}, 'No model is loaded right now.'), el('p', { class: 'muted small' }, 'A model loads by itself with your first chat message, or load one now to have it ready.')),
    state.runtimeStats && state.runtimeStats.prompts ? runtimeStatsCard(state.runtimeStats) : '',
    (state.kaggle || []).length || (state.accounts || []).length ? gpuCheckCard() : '',
    (state.kaggle || []).length > 1 ? kagglePickCard() : '',
    el('div', { class: 'inst-grid one' },
      runtimeSettingsCard())
  );
}

/** Every compute provider with its health: Colab accounts, Kaggle accounts and this PC. */
function providersCard(accounts, lm) {
  const health = (a) => {
    const h = a.health;
    return h === 'ready' ? ['ok', 'Healthy'] : h === 'busy' ? ['run', 'Busy'] : h === 'exhausted' ? ['err', 'Quota used up'] : h === 'no_gpu' ? ['err', 'No GPU'] : h === 'reconnect' ? ['err', 'Needs reconnect'] : h === 'offline' ? ['', a.provider === 'google' ? 'Not started' : 'Idle'] : h === 'paused' ? ['warn', '⏸ Paused'] : h === 'disabled' ? ['', 'Switched off'] : ['', h || 'unknown'];
  };
  const tile = (icon, title, sub, pill, detail, actions) => el('div', { class: 'prov' },
    el('div', { class: 'row between' }, el('span', { class: 'prov-ic' }, icon), el('span', { class: `pill ${pill[0]}` }, pill[1])),
    el('b', {}, title), el('div', { class: 'muted tiny' }, sub), detail ? el('div', { class: 'muted tiny' }, detail) : '', el('div', { class: 'row' }, ...(actions || [])));
  const tiles = accounts.map((a) => {
    const hb = a.heartbeat || {};
    const q = a.quota && a.quota.remainingSec != null ? `${(a.quota.remainingSec / 3600).toFixed(1)} h of GPU left this week` : '';
    return tile(a.provider === 'kaggle' ? '🅺' : '🅶', a.label || a.id, a.provider === 'kaggle' ? 'Kaggle · 2 × T4 (30 GB) · starts by itself' : 'Google Colab · you start its notebook', health(a),
      [hb.gpu, hb.gpu_mem_total_mb ? `${gbText(hb.gpu_mem_used_mb)} / ${gbText(hb.gpu_mem_total_mb)} VRAM` : '', hb.ram_total_mb ? `${gbText(hb.ram_total_mb - hb.ram_avail_mb)} / ${gbText(hb.ram_total_mb)} RAM` : '', q].filter(Boolean).join(' · '),
      [a.provider === 'google' && a.bridge ? el('button', { class: 'btn small ghost', onclick: () => act(null, () => cc.openBridge(a.id)) }, 'Open notebook') : '', (hb.state === 'online' || a.provider === 'kaggle') ? el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { if (!confirm(`Stop all GPU work on ${a.label || a.id}?`)) return; const r = await cc.gpuStop(a.id, 'stop'); toast((r.steps || []).join(' ')); }) }, '■ Stop') : ''].filter(Boolean));
  });
  tiles.push(tile('💻', 'This PC', lm.productName ? `${lm.productName} local server` : 'Local models (Bionic / LM Studio)', lm.running ? ['ok', 'Running'] : ['', lm.lms || lm.installed ? 'Not running' : 'Not installed'], `${(lm.models || []).length} model(s) on this PC${(lm.loadedLocal || []).length ? ` · ${(lm.loadedLocal || []).length} loaded` : ''}`, [el('button', { class: 'btn small ghost', onclick: () => showPage('apps') }, 'Settings')]));
  return el('div', { class: 'card' },
    el('div', { class: 'row between' }, el('h2', { class: 'm0' }, 'Providers'), el('button', { class: 'link', onclick: () => showPage('account') }, 'Add or manage accounts')),
    el('div', { class: 'prov-grid' }, ...tiles),
    el('p', { class: 'muted tiny m0' }, 'Colab and Kaggle are free, quota-limited sessions, not always-on servers: when one stops, chats move to the next healthy provider (Automatic switching) and nothing you made is lost.'));
}

/** Context length and GPU offload of a model (used the next time it loads). */
/** Runtime efficiency (last 7 days): are prompts reusing a loaded model, or starting a GPU session each time? */
function runtimeStatsCard(s) {
  const cell = (n, label, title) => el('div', { class: 'rs-cell', title: title || '' }, el('b', {}, String(n)), el('span', { class: 'muted tiny' }, label));
  return el('div', { class: `card rs-card rs-${s.verdict.tone}` },
    el('div', { class: 'row between' }, el('h2', { class: 'm0' }, '⚡ Runtime efficiency'), el('span', { class: 'muted tiny' }, `last ${s.days} days`)),
    el('div', { class: 'rs-grid' },
      cell(s.prompts, 'prompts', 'Chat, agent and studio requests'),
      cell(s.livePrompts, 'kept loaded', 'Answered by a live engine: no new GPU session, no reload'),
      cell(s.batchPrompts, 'new session each', 'One-off Kaggle jobs: each started a GPU session and loaded the model'),
      cell(s.modelLoads, 'model loads'),
      cell(s.downloads, 'downloads', 'Model downloads (no saved copy on that account)'),
      cell(s.installs, 'installs', 'AI library installs'),
      cell(s.cacheHits, 'cache hits', 'Saved libraries / saved model copies / an already loaded model were reused')),
    el('p', { class: `small m0 rs-verdict` }, `${s.verdict.tone === 'ok' ? '✅' : s.verdict.tone === 'warn' ? '⚠' : 'ℹ'} ${s.verdict.text}`));
}

/**
 * Automatic GPU checks: every few minutes (also with the window closed, from the tray) every account is
 * scanned; busy or unavailable ones are paused and come back by themselves once they are free.
 */
function gpuCheckCard() {
  const g = state.gpuCheck || { on: true, minutes: 5, background: true, paused: {} };
  const t = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const label = (id) => (String(id).startsWith('kaggle:') ? `Kaggle · ${String(id).slice(7)}` : `Colab · ${id}`);
  const set = (patch) => act(null, async () => { state = await cc.gpusSetAuto(patch); drawInstances(); });
  const paused = Object.entries(g.paused || {});
  const mins = el('select', { 'aria-label': 'Check every', onchange: (e) => set({ minutes: Number(e.target.value) }) }, ...[5, 6, 7, 8, 10].map((n) => el('option', { value: String(n), ...(g.minutes === n ? { selected: '' } : {}) }, `${n} min`)));
  const chk = (key, on, text) => el('label', { class: 'check small' }, el('input', { type: 'checkbox', ...(on ? { checked: '' } : {}), onchange: (e) => set({ [key]: e.target.checked }) }), ` ${text}`);
  const last = g.last;
  return el('div', { class: 'card gpu-check' },
    el('div', { class: 'row between' },
      el('div', {}, el('h2', { class: 'm0' }, '🔍 Automatic GPU checks'),
        el('p', { class: 'muted small m0' }, g.running ? 'Checking every account now…'
          : last ? `${last.free} of ${last.total} free · last check ${t(last.at)}${g.on && last.nextAt ? ` · next about ${t(last.nextAt)}` : ''}${last.best ? ` · next Kaggle session on ${String(last.best).replace(/^kaggle:/, '')}` : ''}`
            : 'Not checked yet.')),
      Object.assign(el('button', { class: 'btn primary small', onclick: () => act(null, async () => { const r = await cc.gpusScan(); state = await cc.state(); toast(`Checked ${r.rows.length} account${r.rows.length === 1 ? '' : 's'}: ${r.rows.filter((x) => x.state === 'free' && !x.paused).length} free${r.changes.paused.length ? `, ${r.changes.paused.length} paused` : ''}${r.changes.resumed.length ? `, ${r.changes.resumed.length} back in use` : ''}.`); drawInstances(); }) }, g.running ? 'Checking…' : '↻ Check now'), { disabled: !!g.running })),
    paused.length
      ? el('div', {}, el('b', { class: 'small' }, `⏸ Paused (${paused.length}) — checked again every ${g.minutes} min, back in use as soon as they are free`),
        el('ul', { class: 'scan-list' }, ...paused.map(([id, p]) => el('li', { class: 'scan-row s-busy' }, el('span', { class: 'scan-main' }, el('b', {}, label(id)), el('small', { class: 'muted' }, `${p.reason} · since ${t(p.since)}`)),
          el('button', { class: 'btn small ghost', title: 'Use it anyway (until the next check finds it busy again)', onclick: () => act(null, async () => { state = await cc.gpusResume(id); drawInstances(); }) }, 'Use anyway')))))
      : el('p', { class: 'muted small m0' }, 'No account is paused.'),
    el('div', { class: 'row wrap gap-s' },
      chk('on', g.on, 'Check automatically every'), mins),
    chk('background', g.background, 'Keep checking when I close the window (Cloud AI Studio stays in the tray)'),
    chk('startWithWindows', g.startWithWindows, 'Start with Windows in the background'),
    el('p', { class: 'muted tiny m0' }, 'Busy means one of your own notebooks is using that GPU, or it has no quota left, needs signing in again or has no GPU. Paused accounts are only skipped: nothing running on them is stopped. A new Google account gets its Colab notebook set up automatically; Colab still needs you to click “Run all” once per session (Google’s rule).'));
}

/** Several Kaggle accounts: pick the best one for each new session, and hand over before the 12-hour limit. */
function kagglePickCard() {
  const s = state.scheduler || {};
  const sw = (key, on, title, desc) => el('label', { class: 'check small' },
    el('input', { type: 'checkbox', ...(on ? { checked: '' } : {}), onchange: (e) => act(null, async () => { state = await cc.setScheduler({ [key]: e.target.checked }); drawInstances(); }) }),
    el('span', {}, el('b', {}, title), el('span', { class: 'muted' }, ` ${desc}`)));
  return el('div', { class: 'card kg-pick' },
    el('h2', { class: 'm0' }, `⭐ Choosing between your ${(state.kaggle || []).length} Kaggle accounts`),
    sw('bestKaggle', s.bestKaggle !== false, 'Pick the best account automatically', 'Each new session starts where the model is already saved, the most GPU hours are left this week, and nothing else is running. Off: your account order is used.'),
    sw('handover', s.handover !== false, 'Hand over before the 12-hour limit', 'A Kaggle session lasts 12 hours at most. When a model you are using reaches 10 hours, it starts on the best other account; replies switch over once it is ready, so the chat never stops.'),
    el('p', { class: 'muted tiny m0' }, 'Each account has about 30 GPU hours a week. A handover uses the new account’s hours; the old session stops as soon as its last reply is done.'));
}

function runtimeSettingsCard() {
  const models = ((state.gateway && state.gateway.models) || []).filter((m) => m.type === 'chat' && m.engine === 'gguf');
  if (!models.length) return el('div', { class: 'card' }, el('h2', { class: 'm0' }, 'Runtime settings'), el('p', { class: 'muted small' }, 'Add a GGUF model on the Models page to set its context length and GPU offload.'));
  RT.sel = RT.sel && models.some((m) => m.id === RT.sel) ? RT.sel : (chat && models.some((m) => m.id === chat.model) ? chat.model : models[0].id);
  const m = { ...models.find((x) => x.id === RT.sel) };
  const ctx = el('select', { 'aria-label': 'Context length' }, ...[['', `Largest that fits${m.ctxNow && !m.n_ctx ? ` (${m.ctxNow.toLocaleString()})` : ''}`], ...[2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144].map((n) => [n, n.toLocaleString()])].map(([v, t]) => el('option', { value: String(v) }, t)));
  ctx.value = m.n_ctx ? String(m.n_ctx) : '';
  const off = el('input', { type: 'range', min: '0', max: '100', step: '5', value: String(m.gpu_layers == null ? 100 : Math.min(100, m.gpu_layers)), 'aria-label': 'GPU offload' });
  const offText = el('span', { class: 'muted small' });
  const sync = () => (offText.textContent = Number(off.value) >= 100 ? 'All layers on the GPU' : `${off.value} layers on the GPU, the rest on the CPU`);
  off.oninput = sync;
  sync();
  const fa = el('input', { type: 'checkbox', ...(m.flash_attn === false ? {} : { checked: '' }) });
  const pick = el('select', { 'aria-label': 'Model', onchange: (e) => { RT.sel = e.target.value; drawInstances(); } }, ...models.map((x) => el('option', { value: x.id, ...(x.id === RT.sel ? { selected: '' } : {}) }, x.id)));
  return el('div', { class: 'card' },
    el('h2', { class: 'm0' }, 'Runtime settings'),
    el('label', { class: 'small' }, 'Model', pick),
    el('label', { class: 'small' }, 'Context length', ctx),
    el('label', { class: 'small' }, 'GPU offload', off, offText),
    el('label', { class: 'check small' }, fa, ' Flash attention'),
    el('p', { class: 'muted tiny' }, '“Largest that fits” takes all the model was made for, as far as the GPU memory allows (Colab T4: 15 GB, Kaggle 2 × T4: 30 GB). The longer a conversation, the slower each reply starts. Changes apply the next time the model loads.'),
    el('button', { class: 'btn small primary', onclick: () => act(null, async () => {
      const all = JSON.parse(JSON.stringify((state.gateway && state.gateway.models) || []));
      const x = all.find((y) => y.id === RT.sel);
      x.n_ctx = ctx.value ? Number(ctx.value) : undefined;
      x.gpu_layers = Number(off.value) >= 100 ? undefined : Number(off.value);
      x.flash_attn = fa.checked ? undefined : false;
      state = await cc.setGateway({ models: all });
      if (typeof modelsDraft !== 'undefined') modelsDraft = null;
      toast(`Saved the settings of ${RT.sel}.`);
      drawInstances();
    }) }, 'Save'));
}

/** Load a model now: on a Kaggle account (live engine) or a Colab runtime. */
function loadModelDialog() {
  const models = ((state.gateway && state.gateway.models) || []).filter((m) => m.type === 'chat' && m.engine === 'gguf');
  if (!models.length) throw new Error('Add a GGUF chat model first (Models page).');
  const targets = [
    ...(state.kaggle || []).filter((k) => k.status !== 'invalid').map((k) => ({ value: `kaggle:${k.username}`, label: `Kaggle · ${k.username} (live engine, 2 × T4)` })),
    ...(state.accounts || []).filter((a) => (a.heartbeat || {}).state === 'online').map((a) => ({ value: `colab:${a.email}`, label: `Colab · ${a.email} (${(a.heartbeat || {}).gpu || 'GPU'})` })),
  ];
  if (!targets.length) throw new Error('No GPU is available to load on: add a Kaggle account, or start a Colab runtime.');
  const ms = el('select', {}, ...models.map((m) => el('option', { value: m.id, ...(chat && chat.model === m.id ? { selected: '' } : {}) }, m.id)));
  const ts = el('select', {}, ...targets.map((t) => el('option', { value: t.value }, t.label)));
  const dlg = el('dialog', { class: 'doc-view wb-dialog' },
    el('h3', { class: 'm0' }, 'Load a model'),
    el('label', { class: 'small' }, 'Model', ms),
    el('label', { class: 'small' }, 'Where', ts),
    el('p', { class: 'muted tiny m0' }, 'A Kaggle live engine starts a GPU machine (1–3 min) and keeps the model loaded until it is idle. On Colab, the model is loaded onto that runtime’s GPU.'),
    el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', { class: 'btn small ghost', onclick: () => dlg.close() }, 'Cancel'), el('button', { class: 'btn small primary', onclick: () => act(null, async () => {
      const [kind, who] = [ts.value.split(':')[0], ts.value.slice(ts.value.indexOf(':') + 1)];
      if (kind === 'kaggle') await cc.liveStart(who, ms.value);
      else await cc.runtimeLoadColab(who, ms.value);
      dlg.close();
      toast(`Loading ${ms.value}…`);
      state = await cc.state();
      drawInstances();
    }) }, 'Load')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ------------------------------------------------------------ model picker (chat)
function openModelPicker() {
  const all = typeof chatModels === 'function' ? chatModels() : [];
  let tab = all.some((m) => m.id === (chat && chat.model) && m.source === 'lmstudio') ? 'local' : 'cloud';
  let q = '';
  let sel = (chat && chat.model) || (all[0] && all[0].id);
  const listEl = el('div', { class: 'mp-list' });
  const detail = el('div', { class: 'mp-detail' });
  const search = el('input', { type: 'search', placeholder: 'Search models…', class: 'wide', oninput: (e) => { q = e.target.value.toLowerCase(); draw(); } });
  const tabsEl = el('div', { class: 'proj-tabs' });
  const shown = () => all.filter((m) => (tab === 'local' ? m.source === 'lmstudio' : m.source !== 'lmstudio') && (!q || `${m.id} ${m.hf || ''}`.toLowerCase().includes(q)));
  const draw = () => {
    tabsEl.replaceChildren(...[['local', 'This PC'], ['cloud', 'Cloud GPUs (Colab · Kaggle)']].map(([k, t]) => el('button', { class: `proj-tab${k === tab ? ' active' : ''}`, onclick: () => { tab = k; draw(); } }, t)));
    const list = shown();
    listEl.replaceChildren(...(list.length ? list.map((m) => el('button', { class: `mp-item${m.id === sel ? ' active' : ''}`, onclick: () => { sel = m.id; draw(); }, ondblclick: () => use() }, el('span', {}, m.id), el('span', { class: 'muted tiny' }, m.needGb ? `${m.needGb} GB` : ''))) : [el('p', { class: 'muted small' }, tab === 'local' ? 'No models on this PC. Bionic / LM Studio models appear here when it is installed.' : 'No cloud models match.')]));
    const m = all.find((x) => x.id === sel);
    detail.replaceChildren(...(m ? [
      el('h3', { class: 'm0' }, m.id),
      el('div', { class: 'row wrap' }, ...tagsOf(m).map((t) => el('span', { class: 'pill' }, t))),
      el('p', { class: 'muted small' }, m.hf ? `${m.hf}${m.file ? ` · ${m.file}` : ''}` : ''),
      el('div', { class: 'stat' }, el('span', { class: 'muted' }, 'Runs on'), el('span', {}, m.source === 'lmstudio' ? 'This PC (Bionic / LM Studio)' : 'Your Colab / Kaggle GPUs')),
      el('div', { class: 'stat' }, el('span', { class: 'muted' }, 'Memory needed'), el('span', {}, m.needGb ? `about ${m.needGb} GB` : '—')),
      el('div', { class: 'stat' }, el('span', { class: 'muted' }, 'Context'), el('span', {}, (m.n_ctx || m.ctxNow || 8192).toLocaleString())),
      el('button', { class: 'btn primary', onclick: () => use() }, 'Use this model'),
    ] : [el('p', { class: 'muted small' }, 'Pick a model.')]));
  };
  const use = () => {
    if (!sel) return;
    chat.model = sel;
    if (typeof pinModel === 'function') pinModel(sel); // a model you pick is pinned (Auto model off)
    saveChats();
    renderChat();
    dlg.close();
    toast(`Pinned ${sel}. Click “✦ Auto model” to let the app choose again.`);
  };
  const dlg = el('dialog', { class: 'doc-view mp-dialog' },
    el('div', { class: 'row between' }, el('h3', { class: 'm0' }, 'Select model'), el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '✕')),
    el('button', { class: `mp-auto${typeof autoModelOn === 'function' && autoModelOn() ? ' active' : ''}`, onclick: () => { if (typeof pinModel === 'function') pinModel(null); dlg.close(); toast('Auto model: each message goes to the best available model.'); } }, el('b', {}, '✦ Auto'), el('span', { class: 'muted tiny' }, ' — the best available model for each message (quality, what is loaded, speed, GPU quota)')),
    tabsEl, search,
    el('div', { class: 'mp-split' }, listEl, detail),
    el('div', { class: 'row' }, el('button', { class: 'link', onclick: () => { dlg.close(); showPage('models'); } }, 'Find more models…'), el('span', { class: 'grow' }), el('button', { class: 'link', onclick: () => { dlg.close(); showPage('gpu'); } }, 'Loaded models')));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  draw();
  dlg.showModal();
  search.focus();
}

(function initRuntime() {
  if (typeof document === 'undefined' || !document.getElementById('chat-model')) return;
  // the chat's model menu opens the picker (the list stays for keyboard users)
  const btn = el('button', { class: 'model-pick-btn', id: 'model-pick-btn', title: 'Select model', onclick: () => openModelPicker() }, el('span', { id: 'model-pick-name' }, 'Model'), ' ▾');
  $('chat-model').after(btn);
  const sync = () => {
    if (typeof drawSwitches === 'function') return drawSwitches(); // shows "✦ Auto · model" when Auto model is on
    const n = $('model-pick-name');
    if (n) n.textContent = (chat && chat.model) || 'Pick a model';
  };
  new MutationObserver(sync).observe($('chat-model'), { childList: true, attributes: true });
  $('chat-model').addEventListener('change', sync);
  setInterval(sync, 1500);
})();
