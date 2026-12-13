'use strict';
/* global cc */

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'style') n.style.cssText = v; // CSSOM: allowed by the page's security policy (style attributes are not)
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return n;
};

let state = null;
let templates = [];
let inputs = []; // {path, name, size}
let currentJobId = null;

// ------------------------------------------------------------ helpers
function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast${isErr ? ' err' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), isErr ? 7000 : 3500);
}
async function act(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}
const fmtBytes = (n) =>
  n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
const fmtDur = (ms) => {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
const timeFormat = new Intl.DateTimeFormat([], { dateStyle: 'short', timeStyle: 'short' }); // made once: creating it is slow
const fmtTime = (t) => (t ? timeFormat.format(new Date(t)) : '—');
const STATUS_PILL = { queued: 'warn', running: 'run', done: 'ok', error: 'err', cancelled: '' };

// Setup and configuration live in the Settings window; everything else is a main page.
const SETTINGS_PAGES = new Set(['start', 'account', 'runtime', 'switching', 'apps', 'permissions', 'settings']);
let mainPage = 'chat';
let settingsPage = null;
function closeSettings() {
  if (!settingsPage) return;
  settingsPage = null;
  $('settings').classList.add('hidden');
  document.querySelectorAll('#settings .page').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.snav').forEach((b) => b.classList.remove('active'));
}
function showPage(name) {
  if (SETTINGS_PAGES.has(name)) {
    settingsPage = name;
    $('settings').classList.remove('hidden');
    if (typeof codeBrowserPlace === 'function') codeBrowserPlace(); // the browser of Code makes room
    document.querySelectorAll('.snav').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
    document.querySelectorAll('#settings .page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
    $('settings-content').scrollTop = 0;
    if (name === 'apps') renderApps();
    if (name === 'permissions') renderPermissions();
    return;
  }
  closeSettings();
  mainPage = name;
  if (typeof syncAppPart === 'function') syncAppPart(name); // Chat or Code
  document.querySelectorAll('.nav:not(.snav)').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  // a page from the Tools group: show the group open
  const toolBtn = document.querySelector(`#side-tools .nav[data-page="${name}"]`);
  if (toolBtn) $('side-tools').open = true;
  document.querySelectorAll('main > .page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (name === 'history') renderHistory();
  if (name === 'design' && typeof designShow === 'function') designShow();
  if (name === 'images' && typeof imagesShow === 'function') imagesShow();
  if (name === 'writing' && typeof writingShow === 'function') writingShow();
  if (name === 'video' && typeof videoShow === 'function') videoShow();
  if (name === 'dev' && typeof devShow === 'function') devShow();
  if (name === 'apps') renderApps();
  if (name === 'models' && !document.querySelector('.hub-card')) hubSearch();
  if (name === 'agent') {
    renderTasks();
    renderPermissions();
  }
  if (name === 'chat') {
    renderChat();
    $('chat-text').focus();
  }
  // the workbench pages (Home, Projects, Loaded models, Canvas, Connected apps) draw themselves
  if (typeof PAGE_SHOW !== 'undefined' && PAGE_SHOW[name]) PAGE_SHOW[name]();
}

// ------------------------------------------------------------ accounts
function avatar(a) {
  const initial = el('div', { class: 'avatar fallback' }, (a.name || a.email || '?')[0].toUpperCase());
  if (!(a.picture && /^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//.test(a.picture))) return initial;
  const img = el('img', { class: 'avatar', alt: '', src: a.picture });
  img.onerror = () => img.replaceWith(initial);
  return img;
}

function runtimeBadge(a) {
  const hb = a.heartbeat || {};
  if (a.needsReconnect) return el('span', { class: 'pill err' }, 'Needs reconnect');
  if (!a.bridge) return el('span', { class: 'pill' }, 'Runtime not set up');
  if (hb.state === 'online') return el('span', { class: 'pill ok' }, `Runtime online${hb.gpu ? ` · ${hb.gpu}` : ' · CPU'}${hb.busy ? ' · busy' : ''}`);
  if (hb.state === 'never') return el('span', { class: 'pill warn' }, 'Waiting for Colab');
  return el('span', { class: 'pill' }, 'Runtime offline');
}

function connectAccount(email) {
  return act(null, async () => {
    const p = cc.connect(email);
    state.connecting = true;
    renderAccount();
    const acct = await p;
    toast(acct.added ? `Added ${acct.email}. It is now the active account.` : `Reconnected ${acct.email}.`);
    if (acct.added) showPage('runtime');
  });
}

async function switchAccount(email) {
  if (!email || email === state.activeEmail) return;
  await act(null, async () => {
    state = await cc.setActiveAccount(email);
    render();
    toast(`Active account: ${email}`);
  });
}

const AUTO = '__auto__';
const HEALTH_TAG = { ready: 'ready', busy: 'busy', no_gpu: 'no GPU', offline: 'offline', exhausted: 'exhausted', reconnect: 'reconnect', not_setup: 'not set up', disabled: 'switched off' };
let runTarget = null; // null = follow the auto-switch setting

/** Every runtime (Google accounts and Kaggle accounts) in priority order. */
function allRuntimes() {
  const g = (state.accounts || []).map((a) => ({ ...a, id: a.email, provider: 'google', label: a.email }));
  const k = (state.kaggle || []).map((a) => ({ ...a, provider: 'kaggle', label: `Kaggle · ${a.username}` }));
  return [...g, ...k].sort((x, y) => (x.priority || 99) - (y.priority || 99));
}

function currentRunTarget() {
  if (runTarget && runTarget !== AUTO && allRuntimes().some((r) => r.id === runTarget)) return runTarget;
  if (runTarget === AUTO || (runTarget === null && state.scheduler && state.scheduler.autoSwitch && allRuntimes().length > 1)) return AUTO;
  return state.activeEmail;
}

function renderAccountSelects() {
  const list = state.accounts || [];
  const runtimes = allRuntimes();
  document.querySelectorAll('select.acct-select').forEach((sel) => {
    const isRun = sel.dataset.auto === '1';
    const src = isRun ? runtimes : list.map((a) => ({ ...a, id: a.email, label: a.email }));
    const opts = src.map((a) => el('option', { value: a.id }, a.label + (sel.id === 'foot-switch' ? '' : ` — ${HEALTH_TAG[a.health] || a.health || ''}`)));
    if (isRun && runtimes.length > 1) opts.unshift(el('option', { value: AUTO }, 'Auto — best available account'));
    sel.replaceChildren(...opts);
    sel.value = isRun ? currentRunTarget() || '' : state.activeEmail || '';
    sel.disabled = src.length < 2 && !(isRun && runtimes.length > 1);
  });
  $('foot-switch').classList.toggle('hidden', list.length < 2);
  document.querySelectorAll('.acct-pick').forEach((l) => l.classList.toggle('hidden', (l.querySelector('[data-auto]') ? runtimes : list).length === 0));
}

const hrs = (sec) => (sec == null ? '—' : sec < 3600 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`);

/** A labelled usage bar. ratio 0..1; tone ok/warn/err by how full it is. */
function meter(label, used, total, text) {
  const ratio = total > 0 ? Math.min(1, used / total) : 0;
  const tone = ratio >= 0.9 ? 'err' : ratio >= 0.7 ? 'warn' : 'ok';
  return el(
    'div',
    { class: 'meter' },
    el('div', { class: 'meter-head' }, el('span', {}, label), el('span', { class: 'muted' }, text)),
    el('div', { class: 'meter-track', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(ratio * 100)) }, el('div', { class: `meter-fill ${tone}`, style: `width:${(ratio * 100).toFixed(1)}%` }))
  );
}

function statLine(k, v) {
  return el('div', { class: 'stat' }, el('span', { class: 'muted' }, k), el('span', {}, v));
}

function healthPill(x) {
  const map = {
    ready: ['ok', 'Ready'],
    busy: ['run', 'Running a job'],
    offline: ['', x.provider === 'google' ? 'Runtime offline' : 'Offline'],
    no_gpu: ['err', 'No GPU'],
    exhausted: ['err', 'GPU exhausted'],
    reconnect: ['err', x.provider === 'kaggle' ? 'Token invalid' : 'Needs reconnect'],
    disabled: ['', 'Switched off (GPU selector)'],
    not_setup: ['', 'Runtime not set up'],
  };
  const [tone, text] = map[x.health] || ['', x.health || 'unknown'];
  return el('span', { class: `pill ${tone}` }, text);
}

function prioControls(x, i, n) {
  return el(
    'div',
    { class: 'prio', title: 'Priority for automatic switching' },
    el('button', { class: 'icon-btn', 'aria-label': `Move ${x.label} up`, onclick: () => moveAccount(x.id, -1), ...(i === 0 ? { disabled: '' } : {}) }, '▲'),
    el('span', {}, String(i + 1)),
    el('button', { class: 'icon-btn', 'aria-label': `Move ${x.label} down`, onclick: () => moveAccount(x.id, 1), ...(i === n - 1 ? { disabled: '' } : {}) }, '▼')
  );
}

function exhaustedNote(x) {
  if (!x.exhausted) return '';
  return el(
    'div',
    { class: 'dash-alert' },
    el('b', {}, 'Skipped by automatic switching: '),
    `${x.exhausted.reason} Usable again ${fmtTime(x.exhausted.until)}${x.provider === 'google' ? ' or as soon as its runtime comes back with a GPU' : ''}. `,
    el('button', { class: 'link', onclick: () => act(null, async () => { state = await cc.clearExhausted(x.id); render(); }) }, 'Use it now')
  );
}

function googleCard(x, i, n) {
  const hb = x.heartbeat || {};
  const online = hb.state === 'online';
  const u = x.usage || {};
  const body = [];
  if (!x.bridge) body.push(el('p', { class: 'muted small' }, 'No Colab runtime yet. Make this account active and create its bridge notebook on the Colab runtime page.'));
  else if (!online) body.push(el('p', { class: 'muted small' }, hb.state === 'never' ? 'Waiting for its Colab notebook to be run (Runtime → Run all).' : 'Runtime offline. Open its notebook in Colab and run it to use this account.'));
  if (online) {
    body.push(statLine('GPU', hb.gpu || 'None (CPU runtime)'));
    if (hb.gpu_mem_total_mb) body.push(meter('GPU memory', hb.gpu_mem_used_mb || 0, hb.gpu_mem_total_mb, `${((hb.gpu_mem_used_mb || 0) / 1024).toFixed(1)} / ${(hb.gpu_mem_total_mb / 1024).toFixed(1)} GB`));
    if (hb.ram_total_mb) body.push(meter('RAM', hb.ram_total_mb - hb.ram_avail_mb, hb.ram_total_mb, `${((hb.ram_total_mb - hb.ram_avail_mb) / 1024).toFixed(1)} / ${(hb.ram_total_mb / 1024).toFixed(1)} GB`));
    if (hb.disk_free_gb != null) body.push(statLine('Disk free', `${hb.disk_free_gb} GB`));
    if (hb.started_at) body.push(statLine('Session uptime', fmtDur(Date.now() - hb.started_at * 1000)));
  }
  if (online && hb.started_at) {
    const budget = ((state.scheduler && state.scheduler.colabSessionHours) || 4) * 3600;
    const used = Date.now() / 1000 - hb.started_at;
    body.push(meter('Estimated session time used', used, budget, `${hrs(used)} of ~${hrs(budget)} · next account gets ready at ${Math.round(((state.scheduler && state.scheduler.prepareAt) || 0.9) * 100)}%`));
  }
  body.push(statLine('GPU time used by this app', `${hrs(u.todaySec)} today · ${hrs(u.weekSec)} last 7 days · ${u.jobsToday || 0} job(s) today`));
  body.push(el('p', { class: 'muted tiny' }, 'Colab does not publish remaining quota; the app switches away when Colab stops giving this account a GPU.'));
  return el(
    'div',
    { class: `dash-card${x.active ? ' is-active' : ''}` },
    el(
      'div',
      { class: 'dash-head' },
      prioControls(x, i, n),
      avatar(x),
      el('div', { class: 'who' }, el('div', { class: 'acct-name' }, x.name || x.email), el('div', { class: 'muted small' }, `Google Colab · ${x.email}`)),
      el('div', { class: 'badges' }, ...(x.active ? [el('span', { class: 'pill run' }, 'Active')] : []), healthPill(x))
    ),
    exhaustedNote(x),
    gpuGuardNote(x),
    el('div', { class: 'dash-body' }, ...body),
    el(
      'div',
      { class: 'dash-actions' },
      ...gpuStopButtons(x),
      ...(x.needsReconnect ? [el('button', { class: 'btn small primary', onclick: () => connectAccount(x.email) }, 'Reconnect')] : []),
      ...(x.active ? [] : [el('button', { class: 'btn small', onclick: () => switchAccount(x.email) }, 'Make active')]),
      ...(x.bridge ? [el('button', { class: 'btn small ghost', onclick: () => act(null, () => cc.openBridge(x.email)) }, 'Open notebook')] : []),
      el(
        'button',
        {
          class: 'btn small danger',
          onclick: () =>
            act(null, async () => {
              if (!confirm(`Disconnect ${x.email} and revoke Cloud AI Studio’s access to it?\n\nIts unfinished jobs will stop updating.`)) return;
              await cc.disconnect(x.email);
              toast(`Disconnected ${x.email}.`);
            }),
        },
        'Disconnect'
      )
    )
  );
}

function kaggleCard(x, i, n) {
  const q = x.quota;
  const u = x.usage || {};
  const body = [];
  if (x.status === 'invalid') body.push(el('p', { class: 'error-text small' }, `Kaggle rejected this token: ${x.error || ''} Create a new token and add the account again.`));
  else if (x.status === 'error') body.push(el('p', { class: 'error-text small' }, `Could not read quota: ${x.error || ''}`));
  if (x.phoneIssue) body.push(el('p', { class: 'error-text small' }, 'This account needs phone verification on kaggle.com before it can use GPU and internet.'));
  if (q && q.gpu && q.gpu.allowedSec) {
    body.push(meter('GPU quota this week', q.gpu.usedSec + q.gpu.reservedSec, q.gpu.allowedSec, `${hrs(q.gpu.usedSec)} used of ${hrs(q.gpu.allowedSec)} · ${hrs(q.remainingSec)} left`));
    if (q.refreshAt) body.push(statLine('Quota refreshes', fmtTime(q.refreshAt)));
  } else if (x.status === 'ok') body.push(statLine('GPU quota', 'not reported yet'));
  if (q && q.tpu && q.tpu.allowedSec) body.push(statLine('TPU quota', `${hrs(q.tpu.usedSec)} used of ${hrs(q.tpu.allowedSec)}`));
  body.push(statLine('GPU', x.lastGpu ? `${x.lastGpu} (last session)` : x.machineLabel));
  body.push(statLine('Now', x.busy ? `running job ${x.busy}` : x.queued ? `${x.queued} job(s) waiting` : 'idle (a session starts automatically for the next job)'));
  body.push(statLine('GPU time used by this app', `${hrs(u.todaySec)} today · ${hrs(u.weekSec)} last 7 days`));
  if (x.rateLimitedFor > 0) {
    const t = x.rateLimitedFor >= 3600 ? `${Math.floor(x.rateLimitedFor / 3600)} h ${Math.round((x.rateLimitedFor % 3600) / 60)} min` : x.rateLimitedFor >= 90 ? `${Math.round(x.rateLimitedFor / 60)} min` : `${x.rateLimitedFor} s`;
    body.push(el('div', { class: x.rateLimitedFor >= 300 ? 'note warn-note' : 'muted tiny' }, `⏸ Kaggle has paused API access for this account (too many requests). The app waits and continues by itself in about ${t}.`));
  }
  if (x.caches && x.caches.length) body.push(el('div', { class: 'cache-list' }, el('div', { class: 'muted small' }, 'Saved on Kaggle (no download or install per chat)'), ...[...x.caches].sort((p, q) => (p.kind === 'libs' ? -1 : 0) - (q.kind === 'libs' ? -1 : 0)).map(cacheRow)));
  if (q && q.checkedAt) body.push(el('p', { class: 'muted tiny' }, `Quota from Kaggle, checked ${fmtTime(q.checkedAt)}. Each job starts a fresh Kaggle session (about 1–3 min) and loads its model again.`));
  const machine = el('select', { 'aria-label': 'Kaggle machine', onchange: (e) => act(null, () => cc.kaggleSetMachine(x.id, e.target.value)) }, ...(state.kaggleMachines || []).map((m) => el('option', { value: m.id }, m.label)));
  machine.value = x.machineShape;
  return el(
    'div',
    { class: 'dash-card kaggle' },
    el(
      'div',
      { class: 'dash-head' },
      prioControls(x, i, n),
      el('div', { class: 'avatar fallback kaggle-logo' }, 'k'),
      el('div', { class: 'who' }, el('div', { class: 'acct-name' }, x.username), el('div', { class: 'muted small' }, `Kaggle · ${x.tokenType}`)),
      el('div', { class: 'badges' }, healthPill(x))
    ),
    exhaustedNote(x),
    gpuGuardNote(x),
    el('div', { class: 'dash-body' }, ...body),
    el(
      'div',
      { class: 'dash-actions' },
      ...gpuStopButtons(x),
      el('label', { class: 'inline small' }, 'Machine', machine),
      el(
        'button',
        {
          class: 'btn small danger',
          onclick: () =>
            act(null, async () => {
              if (!confirm(`Remove Kaggle account ${x.username}? Its token is deleted from this PC. (Revoke it on kaggle.com → Settings → API too.)`)) return;
              await cc.kaggleRemove(x.id);
              toast(`Removed ${x.username}.`);
            }),
        },
        'Remove'
      )
    )
  );
}

/** One model cache on a Kaggle account: name, state and a live download bar. */
function cacheRow(c) {
  const name = c.label || String(c.file || c.model || '').split('/').pop().replace(/\.gguf$/i, '');
  const p = c.progress;
  const gbs = (b) => `${(b / 1e9).toFixed(1)} GB`;
  let status;
  if (c.status === 'ready') status = el('span', { class: 'pill ok' }, '✓ ready');
  else if (c.status === 'failed') status = el('span', { class: 'pill err', title: c.error || '' }, '✗ failed');
  else if (c.status === 'queued') status = el('span', { class: 'pill' }, 'waiting its turn');
  else status = el('span', { class: 'pill run' }, p && p.percent != null ? `${p.percent}%` : 'starting…');
  const row = el('div', { class: 'cache-row' }, el('div', { class: 'row between' }, el('span', { class: 'cache-name' }, name), status));
  if (c.status === 'building') {
    const pct = p && p.percent != null ? p.percent : 0;
    row.append(
      el('div', { class: `meter-track${p ? '' : ' indeterminate'}`, role: 'progressbar', 'aria-label': `Downloading ${name}`, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, el('div', { class: 'meter-fill ok', style: `width:${p ? pct : 30}%` })),
      el('div', { class: 'muted tiny' }, c.kind === 'libs' ? 'Installing llama.cpp once on a free Kaggle CPU session (about 1–3 min), so chats start without installing it.' : p ? `${gbs(p.done)} of ${gbs(p.total)}${p.bps ? ` · ${Math.round(p.bps / 1e6)} MB/s` : ''}${p.bps && p.total > p.done ? ` · about ${Math.max(1, Math.round((p.total - p.done) / p.bps / 60))} min left` : ''} · checked ${fmtDur(Date.now() - p.at)} ago` : `Kaggle is starting a free CPU session to download it${c.startedAt ? ` (started ${fmtDur(Date.now() - c.startedAt)} ago)` : ''}…`)
    );
  }
  if (c.status === 'queued') row.append(el('div', { class: 'muted tiny' }, 'Starts when no chat is running and the previous download has finished (Kaggle limits sessions running at once).'));
  if (c.status === 'failed' && c.error) row.append(el('div', { class: 'muted tiny' }, `${c.error} The model downloads at the start of each job instead.`));
  return row;
}

// ------------------------------------------------------------ Stop GPU (per account / all) + watchdog
const guardOf = (id) => ((state.gpuGuard && state.gpuGuard.accounts) || {})[id] || {};

function showStopResult(r) {
  const list = Array.isArray(r) ? r : [r];
  if (!list.length) return toast('Nothing is running on your GPUs.');
  toast(list.map((x) => `${String(x.account).replace(/^kaggle:/, 'Kaggle ')}: ${(x.steps || []).join(' ')}`).join('\n'));
}

function stopGpu(x, mode = 'stop', btn = null) {
  const name = x.label || x.id;
  const ask = mode === 'release'
    ? `Clear the GPU memory of ${name}?\n\nRunning jobs on it are stopped and loaded models are unloaded. The runtime stays connected.`
    : `Stop all GPU activity on ${name}?\n\nRunning jobs are stopped${x.provider === 'google' ? ' and the Colab runtime is shut down (you start it again from its notebook)' : ', and live engines / render workers on it are shut down'}.`;
  if (!confirm(ask)) return;
  return act(btn, async () => showStopResult(await cc.gpuStop(x.id, mode)));
}

/** "Idle 12 min" / "Looks stuck" note and the Stop buttons of one account card. */
function gpuGuardNote(x) {
  const g = guardOf(x.id);
  const cfg = state.gpuGuard || {};
  if (g.stopping) return el('div', { class: 'note' }, 'Stopping the GPU work…');
  if (g.stuck) return el('div', { class: 'note warn-note' }, el('b', {}, 'The GPU looks stuck: '), `a job is running but there has been no GPU activity or new output for ${fmtDur(g.quietMs)}. `, el('button', { class: 'link', onclick: () => stopGpu(x, 'release') }, 'Stop the job and clear GPU memory'));
  if (g.idleMs >= 5 * 60_000) return el('div', { class: 'muted tiny' }, `GPU idle for ${fmtDur(g.idleMs)}${cfg.autoStopIdle ? ` · shuts down automatically after ${cfg.idleMin} min idle` : ' · it still uses your Colab GPU time: Stop GPU gives it back'}.`);
  if (g.lastStop && Date.now() - g.lastStop.at < 10 * 60_000) return el('div', { class: 'muted tiny' }, `Stopped ${fmtDur(Date.now() - g.lastStop.at)} ago${g.lastStop.reason === 'idle' ? ' (idle)' : g.lastStop.reason === 'stuck' ? ' (stuck)' : ''}.`);
  return '';
}

function gpuStopButtons(x) {
  const g = guardOf(x.id);
  if (!g.work) return [];
  const out = [el('button', { class: 'btn small danger', title: 'Stops running jobs, live engines and render workers on this account and gives the GPU back', onclick: (e) => stopGpu(x, 'stop', e.currentTarget), ...(g.stopping ? { disabled: '' } : {}) }, '■ Stop GPU')];
  if (x.provider === 'google' && (x.heartbeat || {}).state === 'online') out.push(el('button', { class: 'btn small ghost', title: 'Stops running jobs and unloads models; the runtime stays connected', onclick: (e) => stopGpu(x, 'release', e.currentTarget), ...(g.stopping ? { disabled: '' } : {}) }, 'Free GPU memory'));
  return out;
}

function renderGpuGuard(runtimes) {
  const box = $('gpu-guard');
  if (!box) return;
  const cfg = state.gpuGuard;
  if (!cfg || !runtimes.length) return box.replaceChildren();
  const working = runtimes.filter((r) => guardOf(r.id).work);
  const stuck = runtimes.filter((r) => guardOf(r.id).stuck);
  const set = (patch) => act(null, async () => { state = await cc.gpuGuard(patch); render(); });
  const num = (key, lo, hi) => el('input', { type: 'number', min: String(lo), max: String(hi), value: String(cfg[key]), class: 'num-mini', 'aria-label': key === 'idleMin' ? 'Idle minutes' : 'Stuck minutes', onchange: (e) => set({ [key]: Number(e.target.value) }) });
  const check = (key, label, ...extra) => el('label', { class: 'inline small' }, el('input', { type: 'checkbox', ...(cfg[key] ? { checked: '' } : {}), onchange: (e) => set({ [key]: e.target.checked }) }), ' ', label, ...extra);
  box.replaceChildren(
    el(
      'div',
      { class: 'row between wrap' },
      el('div', {}, el('b', {}, 'GPU activity'), el('span', { class: 'muted small' }, working.length ? ` · ${working.length} account(s) using a GPU${stuck.length ? ` · ${stuck.length} look stuck` : ''}` : ' · nothing running')),
      el('button', { class: 'btn small danger', ...(working.length ? {} : { disabled: '' }), onclick: (e) => { if (confirm(`Stop all GPU activity on ${working.length} account(s)?\n\nRunning jobs, live engines, render workers and the GPU pool are stopped, and Colab runtimes are shut down.`)) act(e.currentTarget, async () => showStopResult(await cc.gpuStopAll())); } }, '■ Stop all GPUs')
    ),
    el(
      'div',
      { class: 'row wrap gap' },
      check('autoStopIdle', 'Shut down Colab runtimes idle for', ' ', num('idleMin', 5, 240), ' min'),
      check('watchStuck', 'Warn when a GPU looks stuck for', ' ', num('stuckMin', 5, 240), ' min'),
      check('autoStopStuck', 'and stop it automatically')
    ),
    el('p', { class: 'muted tiny' }, 'Stuck = a job is running but the GPU shows no activity and no new output. Downloads of very large models can look quiet, so automatic stopping of stuck jobs is off unless you tick it.')
  );
}

function renderDashSummary(runtimes) {
  const ready = runtimes.filter((r) => r.health === 'ready' || r.health === 'busy');
  const kaggleLeft = (state.kaggle || []).reduce((s, k) => s + ((k.quota && k.quota.remainingSec) || 0), 0);
  const exhausted = runtimes.filter((r) => r.exhausted).length;
  $('dash-summary').replaceChildren(
    el('div', { class: 'sum' }, el('b', {}, String(runtimes.length)), el('span', {}, 'accounts')),
    el('div', { class: 'sum' }, el('b', {}, String(ready.length)), el('span', {}, 'ready now')),
    el('div', { class: 'sum' }, el('b', {}, String(exhausted)), el('span', {}, 'exhausted')),
    (state.kaggle || []).length ? el('div', { class: 'sum' }, el('b', {}, hrs(kaggleLeft)), el('span', {}, 'Kaggle GPU left')) : ''
  );
  renderGpuGuard(runtimes);
}

function renderAccount() {
  const list = state.accounts || [];
  const runtimes = allRuntimes();
  const a = state.account;
  $('no-client').classList.toggle('hidden', state.client.configured);
  $('btn-connect').disabled = !state.client.configured || state.connecting;
  $('btn-add-account').disabled = !state.client.configured || state.connecting;
  $('acct-waiting').classList.toggle('hidden', !state.connecting);
  $('acct-disconnected').classList.toggle('hidden', list.length > 0 || state.connecting);
  $('acct-kaggle-only').classList.toggle('hidden', (state.kaggle || []).length > 0 || state.connecting);
  $('acct-wizard-cta').classList.toggle('hidden', !!(state.setup && state.setup.done));
  $('acct-list-card').classList.toggle('hidden', runtimes.length === 0);

  $('nav-account-dot').className = `dot ${runtimes.length ? (runtimes.some((x) => x.health === 'reconnect') ? 'err' : 'ok') : ''}`;
  const kg = state.kaggle || [];
  $('foot-status').textContent = a ? a.name || a.email : kg.length ? `Kaggle · ${kg[0].username}` : 'Not connected';
  $('foot-avatar').textContent = ((a && (a.name || a.email)) || (kg[0] && kg[0].username) || '?')[0].toUpperCase();
  const ready = runtimes.filter((x) => x.health === 'ready' || x.health === 'busy').length;
  $('foot-sub').textContent = !runtimes.length ? 'Set up GPUs in Settings' : `${runtimes.length} GPU account${runtimes.length > 1 ? 's' : ''} · ${ready ? `${ready} ready` : 'engines off'}`;
  renderAccountSelects();
  renderDashSummary(runtimes);
  $('acct-list').replaceChildren(...runtimes.map((x, i) => (x.provider === 'kaggle' ? kaggleCard(x, i, runtimes.length) : googleCard(x, i, runtimes.length))));
}

async function moveAccount(email, dir) {
  await act(null, async () => {
    state = await cc.moveAccount(email, dir);
    render();
  });
}

// ------------------------------------------------------------ automatic switching
function describeEvent(e) {
  switch (e.kind) {
    case 'switch':
      return `Switched ${e.job ? `job “${e.title || e.job}” ` : ''}from ${e.from} to ${e.to}${e.switchedActive ? ' (now active)' : ''}. ${e.reason || ''}`;
    case 'exhausted':
      return `${e.email}: GPU exhausted. ${e.reason || ''}`;
    case 'recovered':
      return `${e.email} is usable again. ${e.reason || ''}`;
    default:
      return e.message || `${e.email || ''} ${e.reason || ''}`;
  }
}

function renderAutoSwitch() {
  const s = state.scheduler || {};
  const multi = allRuntimes().length > 1;
  $('auto-card').classList.toggle('hidden', !allRuntimes().length);
  $('as-enabled').checked = !!s.autoSwitch;
  $('as-gpu').checked = !!s.requireGpu;
  $('as-open').checked = !!s.openNotebookOnSwitch;
  if (document.activeElement !== $('as-cooldown')) $('as-cooldown').value = s.cooldownHours ?? 12;
  if (document.activeElement !== $('as-queue')) $('as-queue').value = s.queueMoveSeconds ?? 45;
  $('as-warm').checked = s.autoWarm !== false;
  if (document.activeElement !== $('as-prepare')) $('as-prepare').value = Math.round((s.prepareAt ?? 0.9) * 100);
  if (document.activeElement !== $('as-colab-hours')) $('as-colab-hours').value = s.colabSessionHours ?? 4;
  $('as-single').classList.toggle('hidden', multi);
  const log = state.switchLog || [];
  $('as-log').replaceChildren(
    ...log.slice(0, 25).map((e) =>
      el('li', { class: `log-${e.kind}` }, el('span', { class: 'muted small' }, new Date(e.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })), ' ', describeEvent(e))
    )
  );
  $('as-log-empty').classList.toggle('hidden', log.length > 0);
}

// ------------------------------------------------------------ chat (LM Studio-style studio)
const CHATS_KEY = 'cc.chats.v2';
let chats = { list: [], current: null };
let chat = null; // the open conversation
let chatBusy = false;
let chatMode = 'chat';
let pendingAttachments = []; // [{name, path, size, kind, text?, note?}]
const mediaCache = {}; // file path -> data URL (this session only; not stored)

try {
  // chat history: the file in your data folder (Settings → General); the browser copy is a backup,
  // used when it is newer (or the first time, to move older history into the file)
  let fromFile = null;
  try {
    const raw = typeof cc !== 'undefined' && cc.chatsLoadSync ? cc.chatsLoadSync() : null;
    fromFile = raw ? JSON.parse(raw) : null;
  } catch (_) {
    fromFile = null;
  }
  let fromBrowser = null;
  try {
    fromBrowser = JSON.parse(localStorage.getItem(CHATS_KEY) || 'null');
  } catch (_) {
    fromBrowser = null;
  }
  const ok = (s) => s && Array.isArray(s.list);
  const saved = ok(fromFile) && (!ok(fromBrowser) || (fromFile.savedAt || 0) >= (fromBrowser.savedAt || 0)) ? fromFile : ok(fromBrowser) ? fromBrowser : null;
  if (saved) chats = saved;
  else {
    const old = JSON.parse(localStorage.getItem('cc.chat.v1') || 'null'); // migrate the single chat of earlier versions
    if (old && Array.isArray(old.messages) && old.messages.length) chats.list.push({ id: `c${Date.now()}`, title: (old.messages[0].content || 'Chat').slice(0, 40), model: old.model, messages: old.messages, updated: Date.now() });
  }
} catch (_) {
  /* storage unavailable */
}
let chatsFileTimer = null;
let chatsFileDirty = false;
const chatsJson = () => JSON.stringify(chats);
/** Writes the chat history file now (also when the window closes). */
function flushChatsFile(sync = false) {
  if (!chatsFileDirty || typeof cc === 'undefined' || !cc.chatsSave) return;
  chatsFileDirty = false;
  clearTimeout(chatsFileTimer);
  const json = chatsJson();
  if (sync) cc.chatsSaveSync(json);
  else
    cc.chatsSave(json).catch((e) => {
      chatsFileDirty = true;
      toast(`Couldn't save the chat history to your data folder: ${e.message}`, true);
    });
}
const saveChats = () => {
  chats.list = chats.list.slice(0, 80);
  chats.savedAt = Date.now();
  try {
    localStorage.setItem(CHATS_KEY, chatsJson());
  } catch (_) {
    /* the browser copy is only a backup (it can be full) */
  }
  chatsFileDirty = true;
  clearTimeout(chatsFileTimer);
  chatsFileTimer = setTimeout(() => flushChatsFile(), 800);
};
window.addEventListener('beforeunload', () => flushChatsFile(true));
const saveChat = saveChats;

// ------------------------------------------------------------ data folder (Settings → General)
const gb = (n) => (n == null ? '' : n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
function renderDataDir() {
  const d = state && state.data;
  if (!d || !$('data-dir')) return;
  $('data-dir').textContent = d.dir;
  $('data-free').textContent = `${d.free != null ? `${gb(d.free)} free on ${d.dir.slice(0, 3)}` : ''}${d.isDefault ? ' · default location' : ''}`;
  $('data-missing').classList.toggle('hidden', !d.missing);
  if (d.missing) $('data-missing').textContent = `Your data folder ${d.missing} can't be reached (is the drive connected?). Until it is, chats and files are kept in ${d.dir}. Connect the drive and restart the app, or pick a folder with “Change…”.`;
}

/** Replaces old folder paths in the chat history after the data folder moved. */
function rebaseChats(from, to, subs) {
  const norm = (p) => p.replace(/\//g, '\\').toLowerCase();
  const pairs = subs.map((s) => [`${from}\\${s}`, `${to}\\${s}`]);
  const fix = (v) => {
    if (typeof v === 'string') {
      for (const [a, b] of pairs) if (norm(v) === norm(a) || norm(v).startsWith(`${norm(a)}\\`)) return b + v.slice(a.length);
      return v;
    }
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) v[k] = fix(v[k]);
      return v;
    }
    return v;
  };
  fix(chats.list);
}

/** The installer picked a different data folder than the one in use: ask once what to do. */
async function offerInstallerDataDir() {
  const d = state && state.data;
  if (!d || !d.installerChoice || offerInstallerDataDir.asked) return;
  offerInstallerDataDir.asked = true;
  const to = d.installerChoice;
  if (confirm(`During installation you chose\n${to}\nfor your chats and files. They are now in\n${d.dir}\n\nMove them to the new folder now?\n\nOK = move them · Cancel = other choices`)) return act(null, () => changeDataDir(to, true));
  if (confirm(`Use ${to} for new chats and files, and leave the existing ones where they are?\n\nCancel = keep using ${d.dir}`)) return act(null, () => changeDataDir(to, false));
  await cc.dataInstallerSeen();
  toast(`Keeping your files in ${d.dir}. You can change it in Settings → General → Data folder.`);
}

async function changeDataDir(chosen, decided) {
  const to = typeof chosen === 'string' ? chosen : await cc.dataPick();
  if (!to) return;
  if (typeof decided === 'boolean') return doChangeDataDir(to, decided);
  const cur = state.data.dir;
  let move = confirm(`Move your chats and files to:\n${to}\n\nEverything Cloud AI Studio keeps in\n${cur}\nis copied there, checked, and then removed from the old place.\n\nOK = move them · Cancel = other choices`);
  if (!move && !confirm(`Start using ${to} without moving anything?\n\nYour existing files stay in ${cur} (chats you already have keep pointing there). New chats and files go to the new folder.`)) return;
  return doChangeDataDir(to, move);
}

async function doChangeDataDir(to, move) {
  flushChatsFile(true);
  toast(move ? 'Moving your files… (large folders take a while)' : 'Switching the data folder…');
  const r = await cc.dataChange(to, move);
  if (r.rebased) rebaseChats(r.from, r.dir, ['Chats', 'Workspaces', 'Projects', 'Designs', 'Images', 'Videos', 'Writing', 'Office', 'Job outputs']);
  saveChats();
  flushChatsFile(true);
  state = await cc.state();
  render();
  toast(move ? `Moved ${r.moved.toLocaleString()} file(s) (${gb(r.bytes)}) to ${r.dir}.` : `Now using ${r.dir}.`);
}

function newChat() {
  const c = { id: `c${Date.now()}${Math.random().toString(36).slice(2, 6)}`, title: 'New chat', model: chat && chat.model, messages: [], updated: Date.now() };
  chats.list.unshift(c);
  chats.current = c.id;
  chat = c;
  saveChats();
  return c;
}
function openChat(id) {
  chat = chats.list.find((c) => c.id === id) || chats.list[0] || newChat();
  chats.current = chat.id;
  saveChats();
}
openChat(chats.current);

/** Renders text with ``` fenced code blocks; everything else stays plain text. */
/** A reply as formatted text (headings, lists, bold, tables, code) built from its Markdown — DOM only, no HTML strings. */
function richText(text, sources = null) {
  const frag = document.createDocumentFragment();
  if (typeof parseMarkdown !== 'function') {
    frag.append(String(text));
    return frag;
  }
  // [1] [2] in a web-backed answer: small clickable source numbers
  const cites = (s) => {
    if (!sources || !sources.length || !/\[\d{1,2}\]/.test(s)) return [document.createTextNode(s)];
    return s.split(/(\[\d{1,2}\])/).map((piece) => {
      const m = /^\[(\d{1,2})\]$/.exec(piece);
      const src = m && sources.find((x) => x.n === Number(m[1]));
      return src ? el('a', { href: '#', class: 'cite', title: `${src.title}\n${src.url}`, onclick: (e) => { e.preventDefault(); cc.openExternal(src.url); } }, m[1]) : document.createTextNode(piece);
    });
  };
  const inl = (parts) =>
    parts.flatMap((p) => {
      if (p.t === 'text') return cites(p.v);
      if (p.t === 'b') return el('strong', {}, p.v);
      if (p.t === 'i') return el('em', {}, p.v);
      if (p.t === 'bi') return el('strong', {}, el('em', {}, p.v));
      if (p.t === 'code') return el('code', {}, p.v);
      if (p.t === 'link') return el('a', { href: '#', title: p.href, onclick: (e) => { e.preventDefault(); cc.openExternal(p.href); } }, p.v);
      return document.createTextNode(p.v);
    });
  const block = (b) => {
    switch (b.type) {
      case 'h':
        return el(`h${Math.min(6, b.level + 1)}`, { class: 'md-h' }, ...inl(b.inl));
      case 'p':
        return el('p', {}, ...inl(b.inl));
      case 'hr':
        return el('hr');
      case 'quote':
        return el('blockquote', {}, ...b.blocks.map(block));
      case 'ul':
      case 'ol':
        return el(b.type, b.type === 'ol' && b.start !== 1 ? { start: String(b.start) } : {}, ...b.items.map((it) => el('li', {}, ...inl(it.inl), ...it.sub.map(block))));
      case 'table':
        return el('div', { class: 'md-table' }, el('table', {}, el('thead', {}, el('tr', {}, ...b.head.map((c) => el('th', {}, ...inl(c))))), el('tbody', {}, ...b.rows.map((r) => el('tr', {}, ...r.map((c) => el('td', {}, ...inl(c))))))));
      case 'code': {
        const copy = el('button', { class: 'code-copy', onclick: () => navigator.clipboard.writeText(b.text).then(() => { copy.textContent = 'Copied'; setTimeout(() => (copy.textContent = 'Copy'), 1500); }) }, 'Copy');
        return el('div', { class: 'md-code' }, el('div', { class: 'md-code-bar' }, el('span', {}, b.lang || 'code'), copy), el('pre', {}, el('code', {}, b.text)));
      }
      default:
        return document.createTextNode('');
    }
  };
  for (const b of parseMarkdown(text)) frag.append(block(b));
  return frag;
}

function chatModels() {
  return ((state.gateway && state.gateway.models) || []).filter((m) => m.type === 'chat');
}

/** Top bar: "Cloud AI Studio / Auto" (or the chat's title / mode) and the live cloud light. */
function renderTopBar() {
  if (typeof cloudStatus !== 'function' || !$('cloud-status')) return;
  const cs = cloudStatus(state);
  $('cloud-status').className = `cloud-status cs-${cs.tone}`;
  $('cloud-status-text').textContent = cs.text;
  $('cloud-status').title = `${cs.title}\nClick for GPU Cloud.`;
  const mode = chatMode === 'chat' ? CAS_MODES[casMode()].label : { image: 'Image', edit: 'Edit image', video: 'Video', app: 'App', agent: 'Agent' }[chatMode] || 'Auto';
  const empty = $('page-chat').classList.contains('empty');
  if (typeof renderEnv === 'function') renderEnv();
  $('chat-head-title').replaceChildren(el('span', { class: 'crumb-root' }, empty || !chat ? 'Cloud AI Studio' : chat.title || 'New chat'), el('span', { class: 'crumb-sep' }, ' / '), el('span', { class: 'crumb-mode' }, mode));
}

function renderChatRoute() {
  renderTopBar();
  $('gpu-btn').textContent = typeof gpuButtonText === 'function' ? gpuButtonText() : `⚙ GPUs: ${gpuSummary()}`;
  const lm = state.lmstudio || {};
  const ready = allRuntimes().filter((a) => a.health === 'ready' || a.health === 'busy');
  const colabReady = ready.filter((a) => a.provider === 'google');
  const kaggleReady = ready.filter((a) => a.provider === 'kaggle');
  const local = lm.config && lm.config.fallback && lm.installed ? `${lm.productName} on this PC` : null;
  const lv = state.live || {};
  const m = chat && chatModels().find((x) => x.id === chat.model);
  // the engine on the chat's picked GPU first (another account may be warming the same model for Auto)
  const pickedUser = chat && chat.gpu && /^kaggle:/.test(chat.gpu) ? chat.gpu.slice(7) : null;
  const engs = (lv.engines || []).filter((e) => (e.state === 'ready' || e.state === 'starting') && m && e.model === `${m.hf}/${m.file}`);
  const eng = (pickedUser ? engs.find((e) => e.username === pickedUser) : null) || (pickedUser ? null : engs.find((e) => e.state === 'ready') || engs[0]);
  const where = [
    colabReady.length ? `Colab GPU (${colabReady.map((a) => (a.heartbeat && a.heartbeat.gpu) || 'GPU').join(', ')})` : null,
    kaggleReady.length && !(eng && eng.state === 'ready') ? (lv.enabled ? `Kaggle (live engine: first reply ~2–4 min, then instant)` :`Kaggle (${kaggleReady.length} account${kaggleReady.length > 1 ? 's' : ''}, ~2–4 min per reply)`) : null,
  ].filter(Boolean);
  $('chat-route').replaceChildren(
    eng ? el('span', { class: eng.state === 'ready' ? 'live-on' : '' }, eng.state === 'ready' ? '⚡ Live engine ready on ' : '⏳ Live engine starting on ', el('b', {}, `Kaggle · ${eng.username}`), eng.state === 'ready' ? ' (instant replies) ' : ` (${eng.stage}) · `) : '',
    where.length ? el('span', {}, 'Runs on ', el('b', {}, where.join(' → '))) : eng && eng.state === 'ready' ? '' : el('span', {}, el('b', {}, 'No GPU engine running'), ' — ', el('button', { class: 'link', onclick: () => showPage('start') }, 'Start engines')),
    local && chatMode === 'chat' ? el('span', {}, ' · fallback: ', el('b', {}, local)) : '',
    !colabReady.length && kaggleReady.length && (state.accounts || []).length ? el('span', {}, ' · ', el('button', { class: 'link', onclick: () => showPage('start') }, '⚡ Start Colab for replies in seconds')) : '',
    chatMode === 'chat' || chatMode === 'agent' ? modelFitWarning(colabReady) : ''
  );
}

const COLAB_GB = 14.5;
const fmtWait = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 90 ? `${Math.round(s / 60)} min` : `${s} s`);
/** The chosen model only fits Kaggle, but no Kaggle account can run it now: say so and offer a Colab-sized model. */
function modelFitWarning(colabReady) {
  const m = chat && chatModels().find((x) => x.id === chat.model);
  if (!m || !(Number(m.needGb) > COLAB_GB)) return '';
  const kag = allRuntimes().filter((a) => a.provider === 'kaggle' && a.health !== 'disabled');
  if (kag.some((a) => (a.health === 'ready' || a.health === 'busy') && !(a.rateLimitedFor > 0))) return '';
  const paused = kag.find((a) => a.rateLimitedFor > 0);
  const why = paused ? `Kaggle has paused this account for about ${fmtWait(paused.rateLimitedFor)} (too many requests earlier)` : kag.length ? 'no Kaggle account is available right now' : 'no Kaggle account is ticked in the GPU selector';
  const alt = chatModels().filter((x) => x.engine === 'gguf' && Number(x.needGb) > 0 && Number(x.needGb) <= COLAB_GB).sort((a, b) => b.needGb - a.needGb)[0];
  return el('div', { class: 'fit-warn' },
    `⚠ ${m.id} needs about ${m.needGb} GB of GPU memory, which only Kaggle has, and ${why}. `,
    alt && colabReady.length
      ? el('button', { class: 'btn small primary', onclick: () => { chat.model = alt.id; saveChats && saveChats(); renderChat(); toast(`Now chatting with ${alt.id} on your Colab GPU.`); } }, `Use ${alt.id} on Colab now`)
      : colabReady.length ? el('button', { class: 'link', onclick: () => showPage('models') }, 'Get a model that fits Colab') : '');
}

const MODE_HINT = {
  chat: 'Just ask: “build me a … app”, “make an Excel sheet for…”, “a Word document / PowerPoint about…”, attach a .docx/.xlsx/.pptx and say what to change, “make a picture of…”,“a 1 minute explainer video about…”, “create a presentation / Word document / poster / website / logo…”, “write my final year project on…”, “check this for plagiarism”, or “download and build github.com/…”. Then keep talking to change what was made. Type /help for every command.',
  app: 'Describe the app or game to build: it is written, built and shown here with a live preview. Then keep asking for changes (“add a login page”), say “run it”, or “deploy it to Netlify”.',
  image: 'Describe the picture you want. It is generated on your GPU account (Stable Diffusion).',
  edit: 'Attach a picture (📎 or drag it in) and say what to change, e.g. “make the sky a sunset”, “remove the car”, or “turn it into a watercolor painting”. Without a new picture, the last image in this chat is edited again.',
  video: 'Describe a short video clip. Generated with Wan 2.1 on your GPU account — takes several minutes.',
  agent: 'Give the AI a task on this PC. It plans steps and uses the tools you allowed on the Permissions page, asking you first by default.',
};

function setMode(m) {
  chatMode = m;
  document.querySelectorAll('.mode-tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  // the menu shows the chat's mode (Auto, Instant, Thinking, Deep Research, Swarm, Creative) for normal messages
  const sv = m === 'chat' && typeof casMode === 'function' ? `m:${casMode()}` : m;
  if ($('mode-select') && $('mode-select').value !== sv) $('mode-select').value = sv;
  $('mode-hint').textContent = MODE_HINT[m];
  $('chat-text').placeholder = { chat: typeof CAS_MODES !== 'undefined' ? CAS_MODES[casMode()].hint : 'How can I help you today?', image: 'Describe a picture, e.g. a cozy cabin in a snowy forest at night…', edit: 'What should change? e.g. “make it night time with stars”', video: 'Describe a short clip, e.g. a paper boat sailing down a rainy street…', agent: 'Give it a task, e.g. “List the 10 biggest files in my Downloads folder”', app: 'Describe an app, e.g. “a budget tracker with charts and dark mode”' }[m];
  $('chat-model').classList.toggle('hidden', m === 'image' || m === 'video');
  renderChatRoute();
}

/** The sidebar of Chat: a group for each project, then by day. [name, chats][] */
function chatGroups(list, now = Date.now()) {
  const day = new Date(now).setHours(0, 0, 0, 0);
  const when = (t) => (t >= day ? 'Today' : t >= day - 864e5 ? 'Yesterday' : t >= day - 7 * 864e5 ? 'Last 7 days' : 'Older');
  const projects = typeof WB !== 'undefined' ? WB.projects || [] : [];
  const groups = new Map();
  const dated = new Map(['Today', 'Yesterday', 'Last 7 days', 'Older'].map((n) => [n, []]));
  for (const c of list) {
    const p = c.projectId && projects.find((x) => x.id === c.projectId);
    if (!p) dated.get(when(Number(new Date(c.updated || 0)))).push(c);
    else if (groups.has(p.id)) groups.get(p.id)[1].push(c);
    else groups.set(p.id, [p.name || 'Project', [c]]);
  }
  return [...groups.values(), ...dated].filter((g) => g[1].length);
}

function renderChatList() {
  const row = (c) =>
      el(
        'div',
        { class: `studio-item${c.id === chat.id && mainPage === 'chat' ? ' active' : ''}`, title: new Date(c.updated).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }), onclick: () => { if (!chatBusy) { openChat(c.id); if (mainPage !== 'chat') showPage('chat'); else renderChat(); } } },
        el('div', { class: 'title' }, c.title || 'Chat'),
        el('button', { class: 'icon-btn del', title: 'Delete chat', onclick: (e) => { e.stopPropagation(); if (chatBusy) return; chats.list = chats.list.filter((x) => x.id !== c.id); if (chat.id === c.id) openChat(chats.list[0] ? chats.list[0].id : null); saveChats(); renderChat(); } }, '✕')
      );
  $('chat-list').replaceChildren(...chatGroups(chats.list).map(([name, list]) => el('details', { class: 'side-group', open: '' }, el('summary', {}, name), ...list.map(row))));
}

function mediaEl(f) {
  const src = f.dataUrl || mediaCache[f.path];
  if (f.dataUrl) mediaCache[f.path] = f.dataUrl;
  const isImg = (f.mime || '').startsWith('image/');
  const canPreview = typeof openComputerFile === 'function' && /\.(docx|xlsx|xlsm|pptx|html?)$/i.test(f.path || f.name || '');
  const open = el('div', { class: 'media-actions' },
    canPreview ? el('button', { class: 'btn small primary', title: 'Preview it in the panel on the right', onclick: () => openComputerFile(f) }, '👁 Preview') : '',
    isImg ? el('button', { class: 'btn small primary', onclick: () => editThisImage(f) }, '🪄 Edit this') : '',
    isImg ? el('button', { class: 'btn small', onclick: () => act(null, () => imagesEdit(f.path)) }, '🎨 Open in Image studio') : '',
    el('button', { class: 'btn small', onclick: () => act(null, async () => { const to = await cc.studioSaveAs(f.path); if (to) toast(`Saved to ${to}`); }) }, '💾 Save as…'),
    el('button', { class: 'link', onclick: () => cc.studioOpen(f.path, false) }, 'Open'), ' · ',
    el('button', { class: 'link', onclick: () => cc.studioOpen(f.path, true) }, 'Show in folder'),
    ...(isImg || (f.mime || '').startsWith('video/')
      ? [' · ', el('button', { class: 'link', onclick: () => openWith('canva', f.path) }, 'Edit in Canva'), ' · ', el('button', { class: 'link', onclick: () => openWith('capcut', f.path) }, 'Open in CapCut')]
      : []));
  if (isImg) return el('div', { class: 'media' }, imgFor(f.path, f.name, src), open);
  if (src && (f.mime || '').startsWith('video/')) return el('div', { class: 'media' }, el('video', { src, controls: '', loop: '' }), open);
  if ((f.mime || '').startsWith('audio/')) {
    const player = el('audio', { controls: '' });
    cc.comfyRead(f.path).then((d) => d && (player.src = d)).catch(() => {});
    return el('div', { class: 'media' }, player, open);
  }
  return el('div', { class: 'media' }, el('div', { class: 'chip' }, `📄 ${f.name}`), open);
}
/** An <img> for a file on this PC: shown from the cache, or loaded as a thumbnail when needed. */
function imgFor(p, alt, src) {
  const img = el('img', { alt: alt || '' });
  if (src || mediaCache[p]) img.src = src || mediaCache[p];
  else {
    img.classList.add('loading-img');
    cc.studioThumb(p, 900)
      .then((d) => {
        if (d) {
          mediaCache[p] = d;
          img.src = d;
        } else img.replaceWith(el('div', { class: 'chip' }, `🖼 ${alt} (file moved or deleted)`));
      })
      .catch(() => {})
      .finally(() => img.classList.remove('loading-img'));
  }
  return img;
}

/** Roughly how tall a message will be, in px (only used until it has been on screen). */
function messageHeight(m) {
  const reply = m.role === 'assistant';
  const perLine = reply ? 95 : 75;
  let h = reply ? 75 : 70;
  let code = false;
  for (const line of String(m.content || '').split('\n')) {
    if (line.startsWith('```')) {
      code = !code;
      h += 30;
    } else if (code) h += 19;
    else if (line.trim()) h += Math.ceil(line.length / perLine) * (reply ? 28 : 25);
    else h += 12;
  }
  return h;
}
function renderChat() {
  if (!chat) openChat(null);
  renderChatList();
  if (typeof tlRefresh === 'function') tlRefresh('chat');
  const sel = $('chat-model');
  const models = typeof gpuModelsFor === 'function' ? gpuModelsFor(chat) : chatModels();
  sel.replaceChildren(...models.map((m) => el('option', { value: m.id }, `${m.id}${m.engine === 'gguf' ? (m.source === 'lmstudio' ? ' · from Bionic' : m.source === 'hub' ? ' · from Hugging Face' : '') : ''}`)));
  if (!chat.model || !models.some((m) => m.id === chat.model)) {
    const lm = state.lmstudio || {};
    const loaded = (lm.models || []).filter((x) => (lm.loadedLocal || []).includes(x.path));
    const loadedEntry = models.find((m) => loaded.some((x) => m.engine === 'gguf' && m.hf === x.hfRepo && m.file === x.file));
    const fromSetup = state.setup && state.setup.model && models.find((m) => m.id === state.setup.model);
    // the app's default (shared / pinned / already loaded / best GGUF), not just the first model in the list
    const appDefault = state.defaultModel && models.find((m) => m.id === state.defaultModel);
    chat.model = (fromSetup || appDefault || loadedEntry || models.find((m) => m.source === 'lmstudio' || m.source === 'hub') || models[0] || {}).id || null;
  }
  sel.value = chat.model || '';
  // each chat keeps its mode: switching chats shows (and uses) that chat's mode
  if (typeof casMode === 'function' && $('mode-select')) {
    if (casMode() === 'agent' && chatMode === 'chat') setMode('agent');
    else if (casMode() !== 'agent' && chatMode === 'agent') setMode('chat');
    else if (chatMode === 'chat' && $('mode-select').value !== `m:${casMode()}`) setMode('chat');
  }
  renderChatRoute();

  const items = chat.messages.map((m, mi) =>
    el(
      'div',
      { class: `msg ${m.error ? 'error' : m.role}` },
      m.role === 'user' ? el('button', { class: 'msg-rewind', title: 'Rewind: go back to just before this message and edit it', 'aria-label': 'Rewind to this message', onclick: () => act(null, () => chatRewindTo(mi)) }, '↺ Rewind') : '',
      m.attachments && m.attachments.length ? el('div', { class: 'chips' }, ...m.attachments.filter((a) => !(a.kind === 'image' && a.path)).map((a) => el('span', { class: 'chip', title: a.loader || '' }, `${a.kind === 'other' ? '⚠' : '📄'} ${a.name}`))) : '',
      ...(m.attachments || []).filter((a) => a.kind === 'image' && a.path).map((a) => el('div', { class: 'media user-img' }, imgFor(a.path, a.name))),
      m.uploads && m.uploads.length && typeof uploadChips === 'function' ? uploadChips(m) : '',
      typeof thinkingEl === 'function' ? thinkingEl(m) : '',
      activeRequest && m === activeRequest.msg && m.content
        ? el('div', { class: 'bubble md streaming', id: 'live-bubble' }, richText(typeof hideScratch === 'function' ? hideScratch(m.content) : m.content)) // updated in place by the typewriter
        : m.content
          ? m.role === 'assistant' && !m.error
            ? el('div', { class: 'bubble md' }, richText(m.content, m.sources))
            : el('div', { class: 'bubble' }, m.content)
          : typeof isInterrupted === 'function' && isInterrupted(m) && !chatBusy
            ? interruptedEl(mi)
            : '',
      m.error && typeof errorActions === 'function' ? errorActions(m, mi) : '',
      ...(m.files || []).filter((f) => !(m.office && f.path === m.office.file)).map(mediaEl),
      m.design && !m.office ? designCard(m.design) : '',
      m.office && typeof officeCard === 'function' ? officeCard(m) : '',
      m.app && typeof appCard === 'function' ? appCard(m) : '',
      m.crew && typeof crewCard === 'function' ? crewCard(m) : '',
      m.film && typeof filmCard === 'function' ? filmCard(m) : '',
      m.choices && m.choices.length && typeof choicesEl === 'function' ? choicesEl(m.choices) : '',
      m.sources && m.sources.length
        ? el('div', { class: 'sources' }, el('div', { class: 'sources-h' }, 'Sources'),
          ...m.sources.map((s) => el('a', { href: '#', class: 'source', title: s.url, onclick: (e) => { e.preventDefault(); cc.openExternal(s.url); } }, el('span', { class: 'source-n' }, String(s.n)), el('span', { class: 'source-t' }, s.title), el('span', { class: 'source-d' }, (() => { try { return new URL(s.url).hostname.replace(/^www\./, ''); } catch (_) { return ''; } })()))))
        : '',
      m.role === 'user' && m.intent ? el('div', { class: 'intent-tag' }, String(m.intent).replace(/^(\S+) The (.+?) is working$/, '$1 Sent to the $2')) : '',
      m.steps && m.steps.length ? el('details', { class: 'agent-steps', ...(m.steps.some((s) => s.kind === 'running' || s.kind === 'pending' || s.kind === 'waiting') || m.wsPending ? { open: '' } : {}) }, el('summary', {}, `${m.steps.some((s) => s.kind === 'running') ? '⏳ Working' : 'Steps'} (${m.steps.length})`, typeof openComputerSteps === 'function' ? el('button', { class: 'link steps-view', title: 'Show the steps in the panel on the right', onclick: (e) => { e.preventDefault(); openComputerSteps(m); } }, 'View ⤢') : ''), ...m.steps.map((s) => el('div', { class: `agent-step ${s.kind}` }, el('b', {}, s.title), s.detail ? el('pre', {}, s.detail) : ''))) : '',
      m.meta ? el('div', { class: 'meta', ...(activeRequest && m === activeRequest.msg ? { id: 'live-meta' } : {}) }, m.meta) : '',
      !m.error && typeof msgActions === 'function' ? msgActions(m, mi) : ''
    )
  );
  if (typeof renderChatDocs === 'function') renderChatDocs();
  if (typeof refreshWorkspace === 'function') refreshWorkspace();
  if (typeof renderChatProjectBar === 'function') renderChatProjectBar();
  if (chatBusy && !(activeRequest && activeRequest.msg.content)) {
    // the model is still being prepared on the GPU: show what happens there (never 'writing' before it starts)
    if (activeRequest && activeRequest.init && !activeRequest.init.generating && !['READY', 'RUNNING'].includes(activeRequest.init.state) && typeof prepCard === 'function') items.push(prepCard(activeRequest));
    else items.push(el('div', { class: 'msg assistant' }, el('div', { class: 'typing' }, el('div', { class: 'spinner' }), el('span', { id: 'chat-wait' }, 'Working…'))));
  }
  if (!$('chat-text').value) $('chat-text').style.height = '';
  const empty = !items.length;
  $('page-chat').classList.toggle('empty', empty);
  renderTopBar(); // "Cloud AI Studio / Auto" on the home screen, "<chat title> / <mode>" in a chat
  if (empty) {
    const first = ((state && state.account && state.account.name) || '').trim().split(/\s+/)[0];
    const h = new Date().getHours();
    $('chat-welcome-text').textContent = first ? `${h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'}, ${first}` : 'What can I help with?';
    // Cloud AI Studio home: a sparkle, the question, one line, and six task cards; each card starts the message
    // (the assistant then routes it by itself: crew, research, image, video, documents, data)
    const svg = (d) => {
      const s = el('span', { class: 'task-ic', 'aria-hidden': 'true' });
      s.innerHTML = `<svg viewBox="0 0 24 24" class="ico">${d}</svg>`; // fixed icon markup, no user text
      return s;
    };
    const hero = el('div', { class: 'chat-hero' }, svg('<path d="M10 3.5l1.6 4.4 4.4 1.6-4.4 1.6L10 15.5l-1.6-4.4L4 9.5l4.4-1.6zM17.5 13.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8zM17 3.5l.5 1.4 1.5.6-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.6z"/>'), el('h1', { class: 'hero-title' }, 'What shall we create?'), el('p', { class: 'hero-sub muted' }, 'One workspace. Multiple AI agents.'));
    hero.firstChild.classList.add('hero-mark');
    items.push(
      hero,
      el(
        'div',
        { class: 'chat-empty' },
        ...[
          ['<path d="M8.5 8l-4 4 4 4M15.5 8l4 4-4 4M13.5 5.5l-3 13"/>', 'Build software', 'Apps, websites, plugins', 'Build me a '],
          ['<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>', 'Deep research', 'Sourced, in-depth answers', 'Research '],
          ['<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17.5l5-4.5 3.5 3 3-2.5 4.5 4"/>', 'Create images', 'Pictures, logos, edits', 'Make a picture of '],
          ['<rect x="3.5" y="6.5" width="12.5" height="11" rx="2.5"/><path d="M16 10.5l4.5-2.5v8L16 13.5z"/>', 'Generate video', 'Clips and explainers', 'Make a short video about '],
          ['<path d="M7 3.5h7l4 4v13H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5z"/><path d="M14 3.5v4h4M9 12.5h6M9 16h6"/>', 'Create documents', 'Word, PDF, slides, sheets', 'Create a Word document about '],
          ['<path d="M4.5 19.5h15M7 16V11M11 16V6.5M15 16v-6M19 16V8.5"/>', 'Analyze data', 'Tables, charts, insights', 'Analyze this data and '],
        ].map(([icon, t, sub, start]) =>
          el('button', { class: 'suggest task-card', title: sub, onclick: (e) => { document.querySelectorAll('.task-card').forEach((b) => b.classList.remove('picked')); e.currentTarget.classList.add('picked'); setMode('chat'); $('chat-text').value = start; $('chat-text').focus(); $('chat-text').setSelectionRange(start.length, start.length); $('chat-text').dispatchEvent(new Event('input')); } }, svg(icon), el('b', {}, t), el('span', { class: 'muted tiny task-sub' }, sub)))
      )
    );
  }
  // Older messages are laid out only when you scroll to them (styles.css). They get their last known height, or an
  // estimate from their text, so the scrollbar is right and your place in the chat stays the same.
  const known = renderChat.shown === chat.id ? [...$('chat-log').children].map((n) => n.offsetHeight) : [];
  chat.messages.forEach((m, i) => items[i] && (items[i].style.containIntrinsicBlockSize = `auto ${known[i] || messageHeight(m)}px`));
  $('chat-log').replaceChildren(...items);
  // another chat opened: start at its newest message; otherwise the chat follows new messages only while
  // you are at the bottom (chatLab.js), so reading older messages isn't interrupted
  if (typeof chatFollowEnd !== 'function') $('chat-log').scrollTop = $('chat-log').scrollHeight;
  else if (renderChat.shown !== chat.id) chatFollowEnd();
  renderChat.shown = chat.id;
  if (typeof computerRefresh === 'function') computerRefresh(); // the panel on the right and the progress pill
  $('chat-attachments').replaceChildren(...pendingAttachments.map((a, i) => el('span', { class: `chip ${a.kind === 'other' ? 'warn' : ''}`, title: a.note || [a.loader, a.pages ? `${a.pages} pages` : '', a.chars ? `${a.chars.toLocaleString()} characters, read in full` : '', a.path].filter(Boolean).join(' · ') }, `${a.kind === 'image' ? '🖼' : a.kind === 'text' ? '📄' : '⚠'} ${a.name}${a.docId && a.loader ? ` · ${a.loader}` : a.truncated ? ' (long, trimmed)' : ''}`, el('button', { 'aria-label': `Remove ${a.name}`, onclick: () => { pendingAttachments.splice(i, 1); renderChat(); } }, '×'))));
  // While a chat reply is being written, Send becomes Stop.
  // a reply still being written in another chat: Send waits here (it never stops that other reply)
  const canStop = chatBusy && !!activeRequest && (!activeRequest.chatId || activeRequest.chatId === chat.id);
  const elsewhere = chatBusy && !canStop;
  $('chat-send').textContent = canStop ? '■' : '↑';
  $('chat-send').title = canStop ? 'Stop' : elsewhere ? 'Another chat is still getting its reply: send when it is done (or stop it there)' : 'Send (Enter)';
  $('chat-send').setAttribute('aria-label', canStop ? 'Stop' : 'Send');
  $('chat-send').classList.toggle('danger', canStop);
  $('chat-send').classList.toggle('primary', !canStop);
  $('chat-send').disabled = canStop ? false : chatBusy || (chatMode === 'chat' && !models.length && !pendingAttachments.some((a) => a.kind === 'image'));
}

async function attachFiles(paths) {
  // in the chat, files go into the chat's workspace and are processed there (steps shown in the chat)
  if (typeof workspaceTakeIn === 'function' && chat) return workspaceTakeIn(paths);
  if (paths && paths.length) toast(`Reading ${paths.length} file(s)…`);
  const items = paths ? await cc.studioAttachPaths(paths) : await cc.studioAttach();
  for (const a of items) {
    if (a.kind === 'other') toast(`${a.name}: ${a.note}`, true);
    pendingAttachments.push(a);
  }
  renderChat();
}

function startWaitTicker(label) {
  const started = Date.now();
  return setInterval(() => {
    const w = document.getElementById('chat-wait');
    // show the backend stage (from the Activity feed) when we know it
    if (w) w.textContent = `${(activeRequest && activeRequest.stage) || (typeof DOCS !== 'undefined' && DOCS.stage) || (typeof CS !== 'undefined' && CS.stage) || designStage || webStage || label} · ${Math.round((Date.now() - started) / 1000)}s`;
  }, 1000);
}

let activeRequest = null; // { id, msg, stopped, t0 } for the reply being written

// ---- smooth "typewriter" for streamed replies: text arrives in bursts, it's shown at an even pace
let typingFrame = null;
function startTyping() {
  if (!typingFrame) typingFrame = requestAnimationFrame(typeStep);
}
/** Shows `frag` in `box`, keeping the blocks at the start that didn't change (a long reply only grows at its end). */
function patchBlocks(box, frag) {
  const next = [...frag.childNodes];
  let i = 0;
  while (i < next.length && box.childNodes[i] && box.childNodes[i].isEqualNode(next[i])) i++;
  while (box.childNodes.length > i) box.lastChild.remove();
  box.append(...next.slice(i));
}
function typeStep() {
  typingFrame = null;
  const req = activeRequest;
  if (!req || req.stopped) return;
  const m = req.msg;
  const target = m.target || '';
  const cur = m.content || '';
  if (cur.length >= target.length) return;
  // reveal faster when far behind, so it never lags more than ~1/3 s behind what arrived
  const behind = target.length - cur.length;
  m.content = target.slice(0, cur.length + Math.max(1, Math.ceil(behind / 18)));
  const bubble = document.getElementById('live-bubble');
  const log = $('chat-log');
  if (bubble && log) {
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    // formatted while it streams (re-drawn at most ~12 times a second, less often when a very long reply takes longer)
    if (Date.now() - (typeStep.drawn || 0) > (typeStep.gap || 80) || m.content.length >= target.length) {
      const t = performance.now();
      patchBlocks(bubble, richText(typeof hideScratch === 'function' ? hideScratch(m.content) : m.content));
      typeStep.drawn = Date.now();
      typeStep.gap = Math.min(400, Math.max(80, (performance.now() - t) * 8));
    }
    const meta = document.getElementById('live-meta');
    if (meta) meta.textContent = m.meta || '';
    if (atBottom) log.scrollTop = log.scrollHeight;
  } else if (document.querySelector('#page-chat.active')) {
    renderChat();
  }
  typingFrame = requestAnimationFrame(typeStep);
}

// ---- GPU provider picker ("use only these accounts")
function gpuSummary() {
  const rts = allRuntimes();
  const on = rts.filter((r) => r.health !== 'disabled');
  if (!rts.length) return 'none';
  if (on.length === rts.length) return `All (${rts.length})`;
  if (!on.length) return 'None selected!';
  const g = on.filter((r) => r.provider === 'google').length;
  const k = on.length - g;
  return g && k ? `${on.length} of ${rts.length}` : g ? `Colab only (${g})` : `Kaggle only (${k})`;
}

/** Places a popover under its button, always fully inside the window (whatever the layout or window size). */
function placePopover(pop, btn) {
  const r = btn.getBoundingClientRect();
  const w = Math.min(380, window.innerWidth - 24);
  pop.style.position = 'fixed';
  pop.style.width = `${w}px`;
  pop.style.left = `${Math.max(12, Math.min(r.left, window.innerWidth - w - 12))}px`;
  const below = window.innerHeight - r.bottom - 18;
  pop.style.top = `${r.bottom + 6}px`;
  pop.style.maxHeight = `${Math.max(200, below)}px`;
  pop.style.right = 'auto';
}

/** "Which accounts may Auto use?" (inside the GPU panel). */
function renderGpuAccounts(box) {
  const rts = allRuntimes();
  const row = (r) => {
    const cb = el('input', { type: 'checkbox', 'data-id': r.id });
    cb.checked = r.health !== 'disabled';
    const status = r.health === 'disabled' ? 'off' : r.rateLimitedFor > 0 ? `paused by Kaggle (${fmtWait(r.rateLimitedFor)})` : HEALTH_TAG[r.health] || r.health;
    return el('label', { class: 'check' }, cb, el('span', {}, `${r.provider === 'kaggle' ? r.username : r.email}`, el('span', { class: 'muted small' }, ` — ${status}`)));
  };
  const setAll = (pred) => box.querySelectorAll('input[data-id]').forEach((cb) => (cb.checked = pred(cb.dataset.id)));
  const google = rts.filter((r) => r.provider === 'google');
  const kag = rts.filter((r) => r.provider === 'kaggle');
  box.replaceChildren(
    el('div', { class: 'presets row' },
      el('button', { class: 'btn small', onclick: () => setAll(() => true) }, 'All'),
      el('button', { class: 'btn small', onclick: () => setAll((id) => !id.startsWith('kaggle:')) }, 'Only Colab'),
      el('button', { class: 'btn small', onclick: () => setAll((id) => id.startsWith('kaggle:')) }, 'Only Kaggle')),
    google.length ? el('h4', {}, `Google Colab (${google.length})`) : '',
    ...google.map(row),
    kag.length ? el('h4', {}, `Kaggle (${kag.length})`) : '',
    ...kag.map(row),
    !rts.length ? el('p', { class: 'muted small' }, 'No accounts yet — add them on the Accounts page.') : '',
    el('p', { class: 'muted tiny' }, 'Colab answers in seconds once its runtime is on. Kaggle starts a new machine per request (about 1–4 min). Automatic switching only moves between ticked accounts.'),
    el('div', { class: 'row between' },
      el('button', {
        class: 'btn small primary',
        onclick: () =>
          act(null, async () => {
            const ids = [...box.querySelectorAll('input[data-id]')].filter((cb) => cb.checked).map((cb) => cb.dataset.id);
            if (!ids.length && !confirm('No GPU account is ticked, so chats can’t run. Save anyway?')) return;
            state = await cc.setEnabledAccounts(ids);
            render();
            toast(`GPUs saved: ${gpuSummary()}`);
          }),
      }, 'Save'))
  );
}

// ---- Activity panel: what the backend is doing for each request
const activity = {}; // job id -> latest activity
let activityOpen = false;
try {
  activityOpen = localStorage.getItem('cc.activity') === '1';
} catch (_) {
  /* ignore */
}

function renderActivity() {
  $('activity-panel').classList.toggle('hidden', !activityOpen);
  $('activity-btn').classList.toggle('primary', activityOpen);
  if (!activityOpen) return;
  const items = Object.values(activity).sort((a, b) => (b.created || 0) - (a.created || 0));
  const active = items.filter((a) => ['queued', 'running'].includes(a.status));
  const recent = items.filter((a) => !['queued', 'running'].includes(a.status)).slice(0, 6);
  const card = (a) =>
    el(
      'div',
      { class: `act-item${activeRequest && a.requestId === activeRequest.id ? ' current' : ''}` },
      el('div', { class: 'row between' }, el('b', {}, (a.title || 'Job').replace(/^API chat · Colab Connect chat$/, 'Chat reply')), el('span', { class: `pill ${{ queued: 'warn', running: 'run', done: 'ok', error: 'err', cancelled: '' }[a.status] || ''}` }, a.status)),
      el('div', { class: 'muted tiny' }, `${(a.account || '').replace(/^kaggle:/, 'Kaggle · ')}${a.elapsed != null ? ` · ${a.elapsed}s` : ''}`),
      el('div', { class: 'act-stage' }, a.stage),
      a.detail ? el('div', { class: 'muted small' }, a.detail) : '',
      a.progress != null ? el('div', { class: 'meter-track', style: 'margin-top:6px' }, el('div', { class: 'meter-fill ok', style: `width:${a.progress}%` })) : '',
      ['queued', 'running'].includes(a.status)
        ? el('ul', { class: 'act-steps' }, ...a.steps.map((s, i) => el('li', { class: i < a.step ? 'done' : i === a.step ? 'now' : 'todo' }, s)))
        : '',
      a.tail && a.tail.length ? el('details', {}, el('summary', { class: 'muted tiny' }, 'Log'), el('pre', {}, a.tail.join('\n'))) : ''
    );
  $('activity-list').replaceChildren(
    ...(active.length ? active.map(card) : [el('p', { class: 'muted small' }, 'Nothing running right now.')]),
    recent.length ? el('h4', { class: 'muted tiny', style: 'margin:8px 0 0' }, 'RECENT') : '',
    ...recent.map(card)
  );
}

function onActivity(a) {
  activity[a.jobId] = a;
  if (activeRequest && !activeRequest.stopped && a.requestId === activeRequest.id && ['queued', 'running'].includes(a.status)) {
    activeRequest.stage = a.stage;
    activeRequest.account = a.account;
    activeRequest.tail = a.tail || [];
    if (a.init) {
      const wasPrep = !!document.getElementById('prep-card');
      activeRequest.init = a.init;
      const prep = !a.init.generating && !['READY', 'RUNNING'].includes(a.init.state);
      if (!activeRequest.msg.content && (prep !== wasPrep || !(typeof drawPrep === 'function' && drawPrep()))) renderChat();
    }
    if (!activeRequest.msg.content) {
      activeRequest.msg.meta = `${chat.model} · ${a.account.replace(/^kaggle:/, 'Kaggle · ')} · ${a.stage}`;
      const w = document.getElementById('chat-wait');
      if (w) w.textContent = `${a.stage}${a.detail ? ` — ${a.detail}` : ''}`;
    }
  }
  renderActivity();
}

async function stopChat() {
  const req = activeRequest;
  if (!req || req.stopped) return;
  req.stopped = true;
  const r = await cc.chatStop(req.id).catch(() => ({ text: '' }));
  req.msg.content = req.msg.target || req.msg.content || (r && r.text) || ''; // everything received, not just what was typed out
  req.msg.meta = `${chat.model} · stopped after ${((Date.now() - req.t0) / 1000).toFixed(0)}s`;
  if (!req.msg.content) req.msg.content = '(stopped before the reply started)';
  activeRequest = null;
  chatBusy = false;
  chat.updated = Date.now();
  saveChats();
  renderChat();
}

/** Is this an instruction to change the attached picture (rather than a question about it)? */
function looksLikeEdit(text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t || /\?\s*$/.test(t)) return false;
  if (/^(what|who|where|when|why|how|which|whose|is|are|was|were|does|do|did|can you (tell|describe|explain|read|identify|see)|could you (tell|describe|explain)|describe|explain|summari[sz]e|read|identify|count|translate|caption|analy[sz]e|tell me)\b/.test(t)) return false;
  return /^(please\s+|can you\s+|could you\s+)?(make|change|turn|convert|remove|erase|delete|add|put|replace|swap|edit|transform|give|apply|colou?r|recolou?r|paint|redraw|re-?imagine|restyle|style|brighten|darken|blur|sharpen|enhance|fix|clean|set|use|show|place|insert|get rid of)\b/.test(t) || /\b(in the style of|into an? \w+ (painting|drawing|sketch|cartoon|style))\b/.test(t);
}
/** The most recent picture in the conversation (a result or an upload) — "edit it again". */
function lastChatImage(fromIndex) {
  for (let i = fromIndex; i >= 0; i--) {
    const m = chat.messages[i];
    const f = (m.files || []).filter((x) => (x.mime || '').startsWith('image/')).pop();
    if (f) return f.path;
    const a = (m.attachments || []).filter((x) => x.kind === 'image' && x.path).pop();
    if (a) return a.path;
  }
  return null;
}
/**
 * Rewind: back to just before message `index` (a prompt you sent). That prompt and everything after it are
 * removed; its text and attachments return to the message box so you can change them and send again.
 */
async function chatRewindTo(index) {
  if (chatBusy) throw new Error('Wait for the reply to finish (or stop it) first.');
  const m = chat.messages[index];
  if (!m || m.role !== 'user') return;
  const later = chat.messages.length - index - 1;
  if (!confirm(`Rewind to this message? It${later ? ` and the ${later} message${later === 1 ? '' : 's'} after it` : ''} will be removed, and its text goes back in the box so you can edit and resend it.`)) return;
  chat.messages = chat.messages.slice(0, index);
  chat.updated = Date.now();
  $('chat-text').value = m.content || '';
  const atts = m.attachments || [];
  const docs = atts.filter((a) => a.kind !== 'image' && a.path);
  const reread = docs.length ? await cc.studioAttachPaths(docs.map((a) => a.path)).catch(() => []) : [];
  pendingAttachments = [...atts.filter((a) => a.kind === 'image' && a.path), ...reread];
  saveChats();
  if (mainPage !== 'chat') showPage('chat');
  renderChat();
  $('chat-text').focus();
  toast('Rewound. Edit the message and send it again.');
  if (typeof tlRefresh === 'function') tlRefresh('chat');
}

/** The chat's timeline: your chats are the sessions, your prompts the steps. */
function chatTimelineProvider() {
  return {
    title: 'Chat',
    beforeMode: true,
    rewindLabel: '↺ Rewind to here',
    rewindHint: 'Go back to just before this prompt: it and everything after it are removed, and its text returns to the message box.',
    list() {
      const entries = [];
      chat.messages.forEach((m, i) => {
        if (m.role !== 'user') return;
        const reply = chat.messages.slice(i + 1).find((x) => x.role === 'assistant');
        entries.push({ id: String(i), prompt: m.content || (m.attachments || []).map((a) => a.name).join(', ') || '(attachment)', time: m.time || chat.updated, kind: 'chat', reply: reply && reply.content ? reply.content.replace(/\s+/g, ' ').slice(0, 160) : '' });
      });
      return { sessions: chats.list.map((c) => ({ id: c.id, title: c.title, updated: c.updated, n: c.messages.filter((m) => m.role === 'user').length })), current: chat.id, entries };
    },
    switchTo(id) {
      if (chatBusy) throw new Error('Wait for the reply to finish first.');
      openChat(id);
      if (mainPage !== 'chat') showPage('chat');
      renderChat();
    },
    newSession() {
      if (chatBusy) throw new Error('Wait for the reply to finish first.');
      newChat();
      if (mainPage !== 'chat') showPage('chat');
      renderChat();
    },
    rewind: (id) => chatRewindTo(Number(id)),
    remove(id) {
      const c = chats.list.find((x) => x.id === id);
      if (!c || chatBusy || !confirm(`Delete the chat "${c.title}"?`)) return;
      chats.list = chats.list.filter((x) => x.id !== id);
      if (chat.id === id) openChat(chats.list[0] ? chats.list[0].id : null);
      saveChats();
      renderChat();
    },
  };
}

/** "🪄 Edit this": attach a result and switch to Edit mode so the next message changes it. */
function editThisImage(f) {
  pendingAttachments = [{ name: f.name || 'image.png', kind: 'image', path: f.path }];
  setMode('edit');
  renderChat();
  $('chat-text').focus();
  toast('Now say what to change in this picture.');
}

/** A picture in the last few messages (so "make it night time" changes it). */
function recentImage() {
  const from = chat.messages.length - 1;
  for (let i = from; i >= Math.max(0, from - 4); i--) {
    const m = chat.messages[i];
    if ((m.files || []).some((x) => (x.mime || '').startsWith('image/')) || (m.attachments || []).some((x) => x.kind === 'image' && x.path)) return true;
  }
  return false;
}

const INTENT_LABEL = { image: '🖼 Making a picture', edit: '🪄 Editing the picture', video: '🎬 Making a video', agent: '🤖 Doing it on this PC', vision: '👁 Looking at the picture', bgremove: '✂️ Removing the background', upscale: '🔍 Upscaling the picture', outpaint: '↔️ Expanding the picture' };
const DESIGN_LABEL = { deck: 'presentation', doc: 'Word document', graphic: 'graphic', site: 'website', logo: 'logo' };
let designStage = null; // progress text of a design made from the chat
let webStage = null; // progress text of a web search for the chat
let webMode = (() => {
  try {
    return localStorage.getItem('cc.web') || 'auto';
  } catch (_) {
    return 'auto';
  }
})(); // auto | on | off

/** How replies should read (sent as the system prompt unless you write your own under Options). */
const WRITING_STYLE = `You are a helpful, knowledgeable assistant. Write like a careful professional editor.
- Start with the direct answer in the first sentence. No preamble ("Sure!", "Great question", "As an AI…") and no closing filler ("I hope this helps", "Let me know if…").
- Use correct spelling, grammar, capitalisation and punctuation. Write complete sentences.
- Organise the answer: short paragraphs of 2–4 sentences, one idea each, in a logical order.
- Use Markdown only where it helps: "##" headings for longer answers with several parts, numbered lists for steps, bullet lists for items, a table for comparisons, **bold** for a few key terms. Do not format a short answer.
- Put code in fenced code blocks with the language name.
- Be concise and specific. Do not repeat yourself, pad the answer, or invent facts; say so if you are unsure.
- Match the length to the question, and reply in the user's language.`;

async function sendChat() {
  const text = $('chat-text').value.trim();
  const atts = pendingAttachments.slice();
  if (!text && !atts.length) return;
  if (chatBusy) {
    if (activeRequest && activeRequest.chatId && activeRequest.chatId !== chat.id) toast('Another chat is still getting its reply. Send this when it is done, or open that chat and stop it.');
    return;
  }
  const attImages = atts.filter((a) => a.kind === 'image');
  // Auto: work out from the message what to do (picture, edit, video, document, task on this PC, chat).
  let mode = chatMode;
  let intent = null;
  const last = typeof chatLast === 'function' ? chatLast() : null;
  // "continue" / "try again" right after a tool crew run that failed: run the crew again (its files are kept)
  const crewRetry = (() => {
    if (!/^\s*(continue|go on|keep going|resume|retry|try again|again|finish( it)?|carry on|do it again|proceed)\b[\s.!]*$/i.test(text) || attImages.length) return null;
    for (let i = chat.messages.length - 1; i >= Math.max(0, chat.messages.length - 4); i--) {
      const m = chat.messages[i];
      if (m.crewRetry) return m.crewRetry;
      if (m.role === 'assistant' && !m.error) return null;
    }
    return null;
  })();
  if (crewRetry && chatMode === 'chat' && typeof STUDIO_KINDS !== 'undefined') {
    intent = { kind: 'crew', crew: crewRetry.kind === 'email' ? 'email' : 'software', retryGoal: crewRetry.goal, reason: 'continue the crew run that stopped' };
    mode = 'studio';
  } else if (chatMode === 'chat' && typeof detectIntent === 'function') {
    intent = detectIntent(text, { attachedImages: attImages.length, recentImage: recentImage(), attachedDocs: atts.filter((a) => a.kind === 'text').length, attachedOffice: atts.some((a) => a.office && a.path), last, workspaceFiles: !!(chat.wsCount || atts.some((a) => a.workspacePath)) });
    mode = { image: 'image', edit: 'edit', video: 'video', agent: 'agent', design: 'design' }[intent.kind] || (typeof STUDIO_KINDS !== 'undefined' && STUDIO_KINDS.has(intent.kind) ? 'studio' : 'chat');
  } else if (chatMode === 'app' && typeof appTemplate === 'function') {
    // App tab: a new app, or a change to the one this chat built
    intent = /^\s*\//.test(text) ? detectIntent(text, { last }) : last === 'app' ? detectIntent(text, { last }) : { kind: 'app', template: appTemplate(text), name: appName(text) };
    if (last === 'app' && !['app-run', 'app-deploy', 'app'].includes(intent.kind) && !/^\s*\//.test(text)) intent = { kind: 'app-change' };
    mode = STUDIO_KINDS.has(intent.kind) ? 'studio' : 'chat';
  }
  // Auto agents: a big goal with several kinds of result goes to an agent team (supervisor + agents)
  if (chatMode === 'chat' && intent && !intent.command && typeof autoAgentsOn === 'function' && autoAgentsOn() && ['chat', 'design', 'sheet', 'app', 'writing', 'crew', 'agent'].includes(intent.kind) && typeof teamGoal === 'function' && teamGoal(text)) {
    intent = { kind: 'team', reason: 'auto agents' };
    mode = 'studio';
  }
  // the chat's mode: Swarm → agent team, Deep Research → web research (Thinking / Creative change the request below)
  if (chatMode === 'chat' && typeof applyCasMode === 'function') {
    const cm = applyCasMode(intent);
    intent = cm.intent;
    if (cm.studio) mode = 'studio';
  }
  // Auto model: the best available model for this request (unless you pinned one)
  if (typeof autoPickModel === 'function') await autoPickModel(text, atts).catch(() => null);
  // "/image a fox": the command picks the studio, the rest is the request
  const prompt = intent && intent.command ? intent.text || '' : text;
  const forceWeb = !!(intent && intent.web);
  $('chat-text').value = '';
  pendingAttachments = [];
  chat.messages.push({ role: 'user', time: Date.now(), content: text, attachments: atts.map((a) => ({ name: a.name, kind: a.kind, path: a.path, ...(a.loader ? { loader: a.loader } : {}) })), mode, ...(intent && intent.kind !== 'chat' ? { intent: intent.kind === 'design' ? `📄 Making a ${DESIGN_LABEL[intent.design]}${intent.options && intent.options.research ? ' (researched on the web)' : ''}` : INTENT_LABEL[intent.tool || intent.kind] || (typeof STUDIO_LABEL !== 'undefined' && STUDIO_LABEL[intent.kind]) } : {}) });
  if (chat.title === 'New chat' || !chat.title) chat.title = (text || atts[0].name).slice(0, 48);
  chat.updated = Date.now();
  chatBusy = true;
  saveChats();
  renderChat();
  if (typeof chatFollowEnd === 'function') chatFollowEnd(); // you sent something: follow the reply
  const doEdit = mode === 'edit';
  const label = doEdit ? 'Editing the image…' : mode === 'design' ? `Making your ${DESIGN_LABEL[intent.design]}…` : mode === 'studio' ? `${STUDIO_LABEL[intent.kind]}…` : { chat: 'Waiting for the model…', image: 'Generating image…', video: 'Generating video (several minutes)…', agent: 'Agent working…' }[mode];
  const tick = startWaitTicker(label);
  try {
    if (mode === 'studio') {
      await runStudioInChat(intent, prompt, atts);
    } else if (mode === 'design') {
      if (intent.options && intent.options.research && intent.design === 'deck') await runResearchDeckInChat(prompt, intent);
      else await runDesignInChat(prompt, intent, atts);
    } else if (doEdit) {
      const target = (attImages[0] && attImages[0].path) || lastChatImage(chat.messages.length - 1);
      if (!target) throw new Error('Attach the picture you want to edit (📎 or drag it into the chat), then say what to change.');
      if (!prompt) throw new Error('Say what to change in the picture, e.g. “make the background a beach”.');
      if (intent && intent.tool) {
        // cut-out / upscale / expand: the Image studio engines
        const r = await cc.imagesRun({ op: intent.tool, image: target, scale: intent.scale || 4 });
        const what = { bgremove: 'Background removed (transparent PNG)', upscale: `Upscaled ×${intent.scale || 4}`, outpaint: 'Expanded on all sides' }[intent.tool];
        chat.messages.push({ role: 'assistant', content: '', files: r.files, meta: `${what} · ${String(r.account || '').replace(/^kaggle:/, 'Kaggle · ')} · ${(r.ms / 1000).toFixed(0)}s · 🎨 Open in Image studio for more` });
        return;
      }
      const pick = $('edit-mode').value;
      const r = await cc.studioEditImage({ image: target, prompt, mode: pick === 'auto' ? undefined : pick, strength: Number($('edit-strength').value), n: Number($('edit-n').value) });
      chat.messages.push({ role: 'assistant', content: '', files: r.files.map((f) => ({ ...f, dataUrl: undefined })), meta: `${r.mode === 'edit' ? 'Precise edit (InstructPix2Pix)' : 'Re-imagined (SDXL-Turbo)'} · ${r.account} · ${(r.ms / 1000).toFixed(0)}s · 🪄 Edit this to keep changing it` });
      r.files.forEach((f) => (mediaCache[f.path] = f.dataUrl));
    } else if (mode === 'image') {
      const r = await cc.studioImage({ prompt, size: $('img-size').value });
      chat.messages.push({ role: 'assistant', content: '', files: r.files.map((f) => ({ ...f, dataUrl: undefined })), meta: `${r.model} · ${r.account} · ${(r.ms / 1000).toFixed(0)}s` });
      r.files.forEach((f) => (mediaCache[f.path] = f.dataUrl));
    } else if (mode === 'video') {
      const r = await cc.studioVideo({ prompt, seconds: Number($('vid-secs').value), image: attImages[0] && attImages[0].path });
      chat.messages.push({ role: 'assistant', content: '', files: r.files.map((f) => ({ ...f, dataUrl: undefined })), meta: `${r.model} · ${r.account} · ${(r.ms / 1000).toFixed(0)}s` });
      r.files.forEach((f) => (mediaCache[f.path] = f.dataUrl));
    } else if (mode === 'agent') {
      await runAgentInChat(prompt, atts);
    } else {
      const images = atts.filter((a) => a.kind === 'image');
      if (intent && intent.reason && /^(unknown command|nothing to (change|deploy))/.test(intent.reason) && !images.length) {
        chat.messages.push({ role: 'assistant', content: /^unknown/.test(intent.reason) ? `I don't know the command “/${intent.command}”. Type /help to see every command, or just say what you want.` : `There is nothing in this chat to ${/deploy/.test(intent.reason) ? 'deploy' : 'change'} yet. Make something first, e.g. “build me a todo app” or “create a presentation about …”.`, meta: 'Help' });
        return;
      }
      if (images.length) {
        // Images go to a vision model; it answers the question about them directly.
        const r = await cc.studioVision({ images: images.map((a) => a.path), question: text || 'Describe this image in detail.' });
        chat.messages.push({ role: 'assistant', content: r.text || '(no answer)', meta: `Qwen2.5-VL (vision) · ${r.account} · ${(r.ms / 1000).toFixed(0)}s` });
      } else {
        // Files stay with the chat (read in full by the document store); each question gets the full text of
        // short files, or the passages of long files that answer it, or (for "summarize") section summaries.
        if (typeof keepChatDocs === 'function') keepChatDocs(atts);
        const lastMsg = chat.messages[chat.messages.length - 1];
        const fileOnly = !prompt && atts.some((a) => a.docId);
        const question = prompt || (fileOnly ? 'Summarize the attached file(s): what they are, and their main points.' : '');
        let docsCtx = null;
        if (typeof chatDocsContext === 'function') {
          try {
            docsCtx = await chatDocsContext(question);
          } catch (e) {
            toast(`Could not read the chat's files: ${e.message}`, true);
          }
        }
        const sys = [$('chat-system').value.trim() || WRITING_STYLE, docsCtx && docsCtx.context ? `${DOCS_RULES}\n\n${docsCtx.context}` : ''].filter(Boolean).join('\n\n');
        const history = chat.messages
          .filter((m) => !m.error && (m.role === 'user' || m.role === 'assistant') && (m.content || m.attachments))
          .map((m) => {
            // files not kept in the store (older chats): sent with the message, as before
            const loose = (m === lastMsg ? atts : []).filter((a) => a.kind === 'text' && a.text && !a.docId).map((d) => `<<FILE "${d.name}">>\n${d.text}\n<<END OF FILE>>`).join('\n\n');
            const body = m === lastMsg ? question : m.content;
            return { role: m.role, content: loose ? `${loose}\n\n${body || 'Summarize the attached file(s).'}` : body || '' };
          })
          .filter((m) => m.content);
        // The reply streams into this message while it's written; Stop keeps what's there.
        const requestId = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        // Internet: fresh facts for questions that need them (or always / never, per the 🌐 Web switch)
        let sources = null;
        let sysWithWeb = sys;
        const lastUser = history.length ? history[history.length - 1].content : text;
        if (forceWeb || webMode === 'on' || (webMode === 'auto' && typeof needsWeb === 'function' && needsWeb(prompt))) {
          webStage = 'Searching the web';
          try {
            const w = await cc.webResearch(prompt || lastUser, requestId);
            if (w.sources.length) {
              sources = w.sources;
              sysWithWeb = `${sys}\n\n${w.context}`;
            } else webStage = 'No web results; answering from the model';
          } catch (_) {
            webStage = 'The web search failed; answering from the model';
          }
        }
        const live = { role: 'assistant', content: '', requestId, meta: `${chat.model} · waiting for the GPU…`, ...(sources ? { sources } : {}) };
        chat.messages.push(live);
        activeRequest = { id: requestId, msg: live, stopped: false, t0: Date.now(), chatId: chat.id };
        renderChat();
        let r;
        try {
          // Thinking / Creative / Instant: the mode adjusts the request (thinking, temperature, top-p)
          const cm = typeof applyCasMode === 'function' ? applyCasMode({ kind: 'chat' }, { temperature: Number($('chat-temp').value), sampling: typeof chatSampling === 'function' ? chatSampling() : {} }) : { temperature: Number($('chat-temp').value), sampling: typeof chatSampling === 'function' ? chatSampling() : {} };
          r = await cc.chatSend({ model: chat.model, messages: [{ role: 'system', content: sysWithWeb }, ...history], temperature: cm.temperature, limit: Number($('chat-max').value) || 0, requestId, sampling: cm.sampling, ...(chat.gpu && typeof chatGpu === 'function' && chatGpu() ? { account: chat.gpu } : {}), ...(typeof takeSendOpts === 'function' ? takeSendOpts() : {}) });
        } catch (e) {
          if (activeRequest && activeRequest.stopped) return; // Stop already finished this message
          chat.messages.splice(chat.messages.indexOf(live), 1);
          throw e;
        }
        if (!activeRequest || activeRequest.stopped) return;
        const where = r.servedBy === 'lmstudio' ? `this PC (${r.localApp || 'Bionic / LM Studio'})` : r.account || 'GPU';
        live.content = (typeof hideScratch === 'function' ? hideScratch(r.content) : r.content) || '(empty reply)';
        if (r.reasoning) live.reasoning = r.reasoning;
        const speed = typeof statsText === 'function' ? statsText(r) : r.usage ? `${r.usage.completion_tokens} tokens` : '';
        live.meta = `${typeof autoModelOn === 'function' && autoModelOn() ? '✦ ' : ''}${chat.model} · ${where}${docsCtx && docsCtx.note ? ` · 📚 ${docsCtx.note}` : ''}${sources ? ` · 🌐 ${sources.length} web sources` : ''} · ${(r.ms / 1000).toFixed(1)}s${speed ? ` · ${speed}` : ''}${r.continued ? ` · continued ${r.continued}× automatically` : ''}${r.looped ? ' · ended: the model kept repeating itself' : ''}${r.finishReason === 'length' ? (r.continueError ? ` · stopped early (${r.continueError.slice(0, 80)})` : ' · reached your reply limit (Options)') : ''}`;
      }
    }
  } catch (e) {
    chat.messages.push({ role: 'assistant', error: true, content: e.message });
  } finally {
    activeRequest = null;
    designStage = null;
    webStage = null;
    clearInterval(tick);
    chatBusy = false;
    chat.updated = Date.now();
    saveChats();
    renderChat();
  }
}

/** "Make a presentation about…" in the chat: the Design studio makes it, saves the file, and shows it here. */
async function runDesignInChat(text, intent, atts) {
  const kind = intent.design;
  const t0 = Date.now();
  const source = atts.filter((a) => a.kind === 'text' && a.text).map((a) => `${a.name}:\n${a.text}`).join('\n\n').slice(0, 20000);
  designStage = `Writing your ${DESIGN_LABEL[kind]} with ${chat.model || 'the AI'}`;
  const project = await cc.designGenerate({ kind, brief: text, source, mode: 'ai', options: { ...(intent.options || {}), model: chat.model || undefined } });
  designStage = 'Saving the file';
  const format = { deck: 'pptx', doc: 'docx', graphic: 'png', site: 'html', logo: 'png' }[kind];
  const file = await cc.designExport(project, format, kind === 'logo' ? { index: 0 } : {});
  const title = project.spec && (project.spec.title || project.spec.headline || project.spec.name || project.spec.brand);
  const count = kind === 'deck' && project.spec && project.spec.slides ? `${project.spec.slides.length} slides` : kind === 'logo' && project.logos ? `${project.logos.length} logo ideas` : '';
  const name = String(file).split(/[\\/]/).pop();
  const office = typeof officeFromDesign === 'function' ? await officeFromDesign(file, project.id, title) : null;
  chat.messages.push({
    ...(office ? { office } : {}),
    role: 'assistant',
    content: `Here is your ${DESIGN_LABEL[kind]}${title ? `: “${title}”` : ''}${count ? ` (${count})` : ''}. It's saved as ${name}. Open it below, or open it in the Design studio to change colours, wording or layout.`,
    files: [{ path: file, name, mime: { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', png: 'image/png', html: 'text/html' }[format] }],
    design: { id: project.id, kind },
    meta: `Design studio · ${chat.model || ''} · ${Math.round((Date.now() - t0) / 1000)}s`,
  });
  if (typeof designRecent === 'function') designRecent().catch(() => {});
}

/** Preview of a design made in the chat (first slide / page), loaded when shown. */
const designThumbs = {};
function designCard(d) {
  const box = el('div', { class: 'design-card' });
  const open = el('button', { class: 'btn small', onclick: () => act(null, async () => {
    const p = await cc.designLoad(d.id);
    showPage('design');
    if (typeof designLoadPreview === 'function') await designLoadPreview(p);
  }) }, '🎨 Open in Design studio');
  const show = (src) => {
    if (src) box.prepend(el('img', { src, alt: 'Preview', class: `design-thumb ${d.kind}` }));
  };
  if (d.kind !== 'doc' && d.kind !== 'graphic' && d.kind !== 'logo') {
    if (designThumbs[d.id] !== undefined) show(designThumbs[d.id]);
    else {
      designThumbs[d.id] = null;
      cc.designLoad(d.id)
        .then((p) => cc.designPreview(p))
        .then((r) => {
          designThumbs[d.id] = (r.pages && r.pages[0]) || null;
          show(designThumbs[d.id]);
        })
        .catch(() => {});
    }
  }
  box.append(el('div', { class: 'media-actions' }, open));
  return box;
}

// ------------------------------------------------------------ agent
const TOOL_LABEL = {
  list_dir: ['📂 List folders', 'See which files and folders exist'],
  read_file: ['📖 Read files', 'Read text, PDF and Word files in allowed folders'],
  web_fetch: ['🌐 Read web pages', 'Download a web page and read its text'],
  generate_image: ['🖼 Make images', 'Generate images on your GPU account'],
  write_file: ['✏️ Write files', 'Create or overwrite files in allowed folders'],
  run_command: ['⌨️ Run commands', 'Run PowerShell commands on this PC'],
  open_url: ['🔗 Open websites', 'Open pages in your browser'],
  open_app: ['🚀 Open apps & files', 'Start programs or open files'],
  clone_repo: ['⬇️ Download repositories', 'Download a GitHub / GitLab project into Documents\\Colab Connect\\Projects'],
  inspect_project: ['🔍 Inspect projects', 'Work out how a project is built and run, and which tools it needs'],
  install_tool: ['🧰 Install developer tools', 'Install Git, Node.js, Python, .NET, Rust, Go, Java, CMake, FFmpeg, 7-Zip, Pandoc… with winget'],
  install_package: ['📦 Install libraries & programs', 'Install Python libraries (pip), Node packages (npm) or any Windows program (winget)'],
  search_software: ['🔍 Find programs', 'Look up a Windows program’s winget id'],
  run_script: ['📜 Run scripts', 'Write and run Python, Node.js or PowerShell scripts to do a task (convert files, analyse data, automate…)'],
  build_project: ['🏗 Build projects', 'Install a project’s dependencies and build it (runs the project’s own scripts)'],
  run_project: ['▶️ Run projects', 'Start a project’s app or dev server in the background'],
  stop_project: ['⏹ Stop projects', 'Stop an app the agent started'],
  web_search: ['🔎 Search the web', 'Search the internet (DuckDuckGo / Bing)'],
  extract_archive: ['🗜 Unpack archives', 'Unzip .zip / .tar / .7z files (in a chat workspace this needs no approval)'],
  create_archive: ['🗜 Make archives', 'Compress files and folders into a .zip or .tar.gz'],
  github_repos: ['🐙 GitHub: list repositories', 'See your repositories (Connected apps)'],
  github_read: ['🐙 GitHub: read files', 'Read files in your repositories'],
  github_issue: ['🐙 GitHub: open issues', 'Create issues in your repositories'],
  notion_search: ['📝 Notion: search', 'Find pages shared with Colab Connect'],
  notion_page: ['📝 Notion: create pages', 'Write new pages in your Notion workspace'],
  slack_channels: ['💬 Slack: list channels', 'See your Slack channels'],
  slack_post: ['💬 Slack: post messages', 'Send messages to Slack channels'],
  drive_upload: ['☁️ Google Drive: upload', 'Upload files to your Google Drive'],
};
const agentTasks = {};
const agentWaiters = {}; // task id -> resolve when finished
const approvalQueue = [];

function openWith(target, file) {
  act(null, async () => toast(await cc.openWith(target, file)));
}

async function runAgentInChat(goal, atts) {
  const context = atts.filter((a) => a.kind === 'text' && a.text).map((d) => `<<FILE "${d.name}">>\n${d.text}\n<<END OF FILE>>`).join('\n\n');
  // the task works in this chat's workspace folder (its uploads are there; new files go there)
  const t0 = Date.now();
  const forChat = chat;
  // in a project: a checkpoint first, so the changes can be reviewed (Code → Review AI changes) or undone
  const projRoot = typeof projectRootOf === 'function' ? projectRootOf(chat) : null;
  if (projRoot) await cc.devCheckpoint(projRoot).catch(() => null);
  const id = await cc.agentStart({ goal, model: chat.model, context, files: atts.filter((a) => a.path && !a.workspacePath).map((a) => a.path), chatId: chat.id, title: chat.title });
  const msg = { role: 'assistant', content: '', steps: [], taskId: id, meta: `Workspace task · ${chat.model}` };
  chat.messages.push(msg);
  renderChat();
  if (typeof wsTaskStarted === 'function') wsTaskStarted(forChat, { id, title: goal, kind: 'agent' });
  const t = await new Promise((resolve) => (agentWaiters[id] = resolve));
  msg.steps = t.steps;
  msg.content = t.result || '';
  if (t.status === 'error') msg.error = true;
  // files the task made or changed in the workspace: shown under its answer
  const made = await cc.workspaceChanged(forChat.id, t0).catch(() => []);
  if (made.length) msg.files = made.slice(0, 12).map((f) => ({ path: f.full, name: f.path, mime: typeof mimeOf === 'function' ? mimeOf(f.path) : '' }));
  msg.meta = `Workspace task · ${chat.model} · ${t.steps.length} step(s) · ${t.status}${made.length ? ` · ${made.length} file(s) made or changed` : ''}`;
  if (typeof wsTaskFinished === 'function') wsTaskFinished(forChat, id, t.status);
}

function onAgentEvent(evt) {
  if (evt.type === 'task') {
    const t = evt.task;
    agentTasks[t.id] = t;
    const msg = chat && chat.messages.find((m) => m.taskId === t.id);
    if (msg) {
      msg.steps = t.steps;
      if (document.querySelector('#page-chat.active')) renderChat();
    }
    if (['done', 'error', 'stopped'].includes(t.status) && agentWaiters[t.id]) {
      agentWaiters[t.id](t);
      delete agentWaiters[t.id];
    }
    renderTasks();
  } else if (evt.type === 'approval') {
    approvalQueue.push(evt);
    if (approvalQueue.length === 1) showApproval();
  }
}

function showApproval() {
  const evt = approvalQueue[0];
  if (!evt) return $('approval').classList.add('hidden');
  const a = evt.approval;
  const [label, desc] = TOOL_LABEL[a.tool] || [a.tool, ''];
  $('approval-goal').textContent = `Task: ${evt.goal}`;
  $('approval-tool').textContent = `${label} — ${desc}`;
  $('approval-args').textContent = a.tool === 'run_command' ? a.args.command : a.tool === 'write_file' ? `${a.args.path}\n\n${String(a.args.content || '').slice(0, 1500)}` : JSON.stringify(a.args, null, 2);
  $('approval-why').textContent = a.why ? `Why: ${a.why}` : '';
  const danger = a.tool === 'run_command' && /remove-item|\brm\b|\bdel\b|\bformat-volume\b|\bformat(\.com)?\s+[a-z]:|shutdown|restart-computer|stop-computer|reg(\.exe)?\s+(delete|add)|diskpart|bcdedit|taskkill|stop-process/i.test(a.args.command || '');
  $('approval-danger').classList.toggle('hidden', !danger);
  $('approval-always').classList.toggle('hidden', danger);
  $('approval').classList.remove('hidden');
  $('approval-allow').focus();
}

function answerApproval(decision) {
  const evt = approvalQueue.shift();
  if (evt) cc.agentAnswer(evt.approval.id, decision);
  showApproval();
}

function renderTasks() {
  const list = Object.values(agentTasks).sort((a, b) => b.created - a.created);
  const running = list.filter((t) => t.status === 'running' || t.status === 'waiting');
  $('nav-agent-dot').className = `dot ${running.some((t) => t.status === 'waiting') ? 'warn' : running.length ? 'ok' : 'hidden'}`;
  $('task-model').textContent = (chat && chat.model) || 'no model';
  $('task-list').replaceChildren(
    ...(list.length
      ? list.map((t) =>
          el(
            'details',
            { class: `task ${t.status}`, ...(t.status === 'running' || t.status === 'waiting' ? { open: '' } : {}) },
            el(
              'summary',
              {},
              el('span', { class: `pill ${{ running: 'run', waiting: 'warn', done: 'ok', error: 'err', stopped: '' }[t.status]}` }, t.status === 'waiting' ? 'needs your OK' : t.status),
              ' ',
              el('span', { class: 'task-goal' }, t.goal),
              el('span', { class: 'muted tiny' }, ` · ${t.steps.length} step(s) · ${new Date(t.created).toLocaleTimeString()}`),
              t.status === 'running' || t.status === 'waiting' ? el('button', { class: 'btn small danger', style: 'margin-left:8px', onclick: (e) => { e.preventDefault(); cc.agentStop(t.id); } }, 'Stop') : ''
            ),
            ...t.steps.map((s) => el('div', { class: `agent-step ${s.kind}` }, el('b', {}, s.title), s.detail ? el('pre', {}, s.detail) : '')),
            t.result ? el('div', { class: 'bubble task-result' }, richText(t.result)) : ''
          )
        )
      : [el('p', { class: 'muted small' }, 'No tasks yet.')])
  );
}

async function renderPermissions() {
  const p = await cc.agentPermissions();
  $('perm-body').replaceChildren(
    ...Object.entries(TOOL_LABEL).map(([tool, [label, desc]]) => {
      const sel = el('select', { 'aria-label': label, onchange: (e) => act(null, async () => { await cc.agentSetPermissions({ tools: { [tool]: e.target.value } }); toast(`${label}: ${e.target.value}`); }) }, el('option', { value: 'ask' }, 'Ask'), el('option', { value: 'allow' }, 'Allow'), el('option', { value: 'deny' }, 'Deny'));
      sel.value = p.tools[tool] || 'ask';
      return el('tr', {}, el('td', {}, el('div', {}, label), el('div', { class: 'muted small' }, desc)), el('td', { class: 'actions' }, sel));
    })
  );
  $('perm-folders').replaceChildren(
    ...p.folders.map((f) => el('span', { class: 'chip', title: f }, `📁 ${f}`, el('button', { 'aria-label': `Remove ${f}`, onclick: () => act(null, async () => { await cc.agentSetPermissions({ folders: p.folders.filter((x) => x !== f) }); renderPermissions(); }) }, '×')))
  );
  if (document.activeElement !== $('perm-steps')) $('perm-steps').value = p.maxSteps;
  $('perm-autoinstall').checked = p.autoInstall !== false;
  $('perm-workspace').checked = p.workspaceAuto !== false;
}

// ------------------------------------------------------------ start page
function renderStart() {
  const rts = allRuntimes();
  const ready = rts.filter((r) => r.health === 'ready' || r.health === 'busy');
  const models = chatModels();
  const step = (done, text, sub) => el('li', { class: done ? 'done' : '' }, el('span', { class: 'tick' }, done ? '✓' : '•'), el('div', {}, el('div', {}, text), sub ? el('div', { class: 'muted small' }, sub) : ''));
  $('start-checklist').replaceChildren(
    step(state.client.configured, 'Google sign-in ready', state.client.configured ? 'Your key is imported' : 'Import your Google key on the Accounts page'),
    step(rts.length > 0, `Accounts connected: ${rts.length}`, rts.length ? rts.map((r) => r.label).join(', ') : 'Add a Google or Kaggle account on the Accounts page'),
    step(ready.length > 0, `Engines ready: ${ready.length} of ${rts.length}`, rts.map((r) => `${r.label}: ${HEALTH_TAG[r.health] || r.health}`).join(' · ')),
    step(models.length > 0, `Chat models available: ${models.length}`, models.slice(0, 4).map((m) => m.id).join(', '))
  );
  $('start-title').textContent = ready.length ? `${ready.length} engine${ready.length > 1 ? 's' : ''} running` : 'Start your AI engines';
  $('nav-start-dot').className = `dot ${ready.length ? 'ok' : rts.length ? 'warn' : ''}`;
}

async function startEngines() {
  await act($('btn-start-engines'), async () => {
    $('start-results').replaceChildren(el('div', { class: 'typing' }, el('div', { class: 'spinner' }), 'Starting engines…'));
    const steps = await cc.startEngines();
    const icon = { ok: '✅', action: '👉', error: '⚠️' };
    $('start-results').replaceChildren(...steps.map((s) => el('div', { class: `start-row ${s.status}` }, el('span', {}, icon[s.status] || '•'), el('b', {}, s.account ? `${s.account.replace(/^kaggle:/, 'Kaggle · ')}:` : ''), ' ', s.text)));
  });
}

// ------------------------------------------------------------ models (Hugging Face)
const hubDownloads = {}; // id -> progress
let hubOpen = null; // repo whose files are shown

const FIT_PILL = { colab: ['ok', 'Colab'], kaggle: ['warn', 'Kaggle only'], none: ['err', 'Too big'], unknown: ['', 'Size ?'] };
const ARCH_PILL = { tested: ['run', 'Tested'], supported: ['', 'Supported'], vision: ['', 'Vision'], unknown: ['err', 'Unknown type'] };
const fmtNum = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

async function hubSearch() {
  const box = $('hub-results');
  box.replaceChildren(el('div', { class: 'typing' }, el('div', { class: 'spinner' }), 'Searching Hugging Face…'));
  try {
    const list = await cc.hubSearch({ query: $('hub-q').value, sort: $('hub-sort').value, compatibleOnly: $('hub-compat').checked });
    if (!list.length) return box.replaceChildren(el('p', { class: 'muted' }, 'No matching models. Try another search, or untick “Only show models that run on my GPUs”.'));
    box.replaceChildren(...list.map(hubCard));
  } catch (e) {
    box.replaceChildren(el('p', { class: 'error-text' }, `Search failed: ${e.message}`));
  }
}

function hubCard(m) {
  const [ft, fl] = FIT_PILL[m.fit] || FIT_PILL.unknown;
  const [at, al] = ARCH_PILL[m.archStatus] || ARCH_PILL.unknown;
  const filesBox = el('div', { class: 'hub-files hidden' });
  const card = el(
    'div',
    { class: 'hub-card' },
    el(
      'div',
      { class: 'hub-head', onclick: () => toggleFiles(m.id, filesBox) },
      el('div', { class: 'hub-score', title: 'Compatibility with your GPUs (0–100)' }, String(m.score)),
      el('div', { class: 'who' }, el('div', { class: 'acct-name' }, m.id), el('div', { class: 'muted small' }, `${m.paramsLabel} parameters · ${m.arch || 'unknown type'} · ↓ ${fmtNum(m.downloads)} · ♥ ${fmtNum(m.likes)}${m.contextLength ? ` · ${fmtNum(m.contextLength)} context` : ''}`)),
      el('div', { class: 'badges' }, el('span', { class: `pill ${ft}`, title: m.fitLabel }, fl), el('span', { class: `pill ${at}` }, al)),
      el('button', { class: 'btn small' }, 'Files ▾')
    ),
    filesBox
  );
  return card;
}

const hubFilesCache = {};
async function toggleFiles(repo, box, { keepOpen = false } = {}) {
  if (!keepOpen && !box.classList.contains('hidden')) return box.classList.add('hidden');
  box.classList.remove('hidden');
  hubOpen = repo;
  if (!hubFilesCache[repo]) box.replaceChildren(el('div', { class: 'typing' }, el('div', { class: 'spinner' }), 'Loading files…'));
  try {
    const files = hubFilesCache[repo] || (hubFilesCache[repo] = await cc.hubFiles(repo));
    if (!files.length) return box.replaceChildren(el('p', { class: 'muted small' }, 'No GGUF model files in this repository.'));
    box.replaceChildren(
      el('p', { class: 'muted small' }, '★ = best choice for your GPUs. “Run on my GPUs” needs no download on this PC: Colab/Kaggle fetch the file themselves. “Download to PC” saves it into Bionic / LM Studio’s models folder.'),
      ...files.map((f) => hubFileRow(repo, f))
    );
  } catch (e) {
    box.replaceChildren(el('p', { class: 'error-text small' }, e.message));
  }
}

function hubFileRow(repo, f) {
  const [ft, fl] = FIT_PILL[f.fit] || FIT_PILL.unknown;
  const id = `${repo}/${f.file}`;
  const served = ((state.gateway && state.gateway.models) || []).some((x) => x.engine === 'gguf' && x.hf === repo && x.file === f.file);
  const dl = hubDownloads[id];
  const prog = dl && dl.status === 'downloading' ? el('div', { class: 'meter-track', style: 'width:140px' }, el('div', { class: 'meter-fill ok', style: `width:${dl.total ? Math.min(100, (dl.received / dl.total) * 100).toFixed(1) : 5}%` })) : '';
  return el(
    'div',
    { class: 'hub-file', id: `hubf-${btoa(unescape(encodeURIComponent(id))).replace(/[^a-z0-9]/gi, '')}` },
    el('div', { class: 'who' }, el('div', {}, `${f.recommended ? '★ ' : ''}${f.quant || f.name}`), el('div', { class: 'muted small' }, `${f.name} · ${fmtBytes(f.size)}${f.parts > 1 ? ` · ${f.parts} parts` : ''} · needs ~${f.needGb} GB GPU`)),
    el('span', { class: `pill ${ft}` }, fl),
    served
      ? el('span', { class: 'pill ok' }, 'Ready in Chat')
      : el(
          'button',
          {
            class: `btn small ${f.recommended ? 'primary' : ''}`,
            ...(f.fit === 'none' ? { disabled: '' } : {}),
            onclick: () =>
              act(null, async () => {
                const r = await cc.hubRun(repo, f.file);
                toast(`"${r.id}" added. It runs on ${r.where}. Pick it in Chat.`);
                rerenderHubFiles();
              }),
          },
          'Run on my GPUs'
        ),
    dl && dl.status === 'downloading'
      ? el('span', { class: 'row' }, prog, el('span', { class: 'muted small' }, dl.total ? `${Math.round((dl.received / dl.total) * 100)}%` : fmtBytes(dl.received)), el('button', { class: 'btn small ghost', onclick: () => cc.hubCancel(id) }, 'Cancel'))
      : dl && dl.status === 'done'
        ? el('span', { class: 'pill ok' }, 'On this PC')
        : el(
            'button',
            {
              class: 'btn small ghost',
              title: 'Save into Bionic / LM Studio’s models folder',
              onclick: () =>
                act(null, async () => {
                  if (!confirm(`Download ${f.name} (${fmtBytes(f.size)}) from Hugging Face into your Bionic / LM Studio models folder?${f.size > 6e9 ? '\n\nNote: this PC has 8 GB of memory, so Bionic itself may not be able to run a file this big. “Run on my GPUs” works without downloading.' : ''}`)) return;
                  await cc.hubDownload(repo, f.file, f.size);
                }),
            },
            'Download to PC'
          )
  );
}

function rerenderHubFiles() {
  // re-open the visible file list so buttons reflect the new state
  document.querySelectorAll('.hub-files:not(.hidden)').forEach((box) => {
    const repo = box.parentElement.querySelector('.acct-name').textContent;
    toggleFiles(repo, box, { keepOpen: true }); // uses the cached file list
  });
}

// ------------------------------------------------------------ Windows apps & local API
let appsCache = [];
let modelsDraft = null;

function maskKey(k) {
  return k ? `${k.slice(0, 6)}…${k.slice(-4)}` : '';
}

function renderLmStudio() {
  const lm = state.lmstudio;
  if (!lm) return;
  const s = lm.server || {};
  $('lm-title').textContent = lm.apps && lm.apps.length ? lm.productName : 'Bionic / LM Studio';
  const pill = $('lm-pill');
  if (!lm.installed) {
    pill.textContent = 'Not found';
    pill.className = 'pill';
  } else if (s.running) {
    pill.textContent = `Server running · ${(s.models || []).length} model(s)`;
    pill.className = 'pill ok';
  } else {
    pill.textContent = s.shadowed ? 'Port served by Colab Connect' : 'Installed · server off';
    pill.className = 'pill warn';
  }
  $('lm-locate').classList.toggle('hidden', !!(lm.apps && lm.apps.length));

  const hw = $('lm-hw');
  const gpus = lm.gpus || [];
  hw.classList.toggle('hidden', !gpus.length);
  if (gpus.length) {
    const ded = gpus.filter((g) => g.dedicated);
    hw.className = `lm-hw ${ded.length ? 'gpu' : 'no-gpu'}`;
    hw.replaceChildren(
      ded.length
        ? el('span', {}, el('b', {}, 'This PC: '), `${ded.map((g) => g.name).join(', ')}. Local models can use it; Colab adds a second GPU.`)
        : el('span', {}, el('b', {}, 'This PC has no dedicated GPU '), `(${gpus.map((g) => g.name).join(', ')}). Bionic would run your models slowly on the CPU here, so click `, el('b', {}, 'Run on Colab'), ' below and chat on the ', el('b', {}, 'Chat'), ' page to use the Colab GPU instead.')
    );
  }

  const dl = $('lm-details');
  dl.replaceChildren();
  const add = (k, ...v) => dl.append(el('dt', {}, k), el('dd', {}, ...v));
  if (lm.apps && lm.apps.length) {
    for (const a of lm.apps) {
      add(
        a.name,
        `${a.exe}${a.version ? ` · v${a.version}` : ''}`,
        a.running ? el('span', { class: 'pill ok' }, 'running') : '',
        el('button', { class: 'btn small', onclick: () => act(null, () => cc.lmOpen(a.id)) }, `Open ${a.name}`)
      );
    }
  } else {
    add('App', 'Not found. Install Bionic or LM Studio, or use “Locate app…”.');
  }
  add('Data folder', lm.home || '—');
  add('Models folder', (lm.modelDirs || []).join('; ') || '—');
  add(
    'Server',
    s.running ? `${s.url} — loaded: ${(s.models || []).join(', ') || 'none'}` : `${s.url} — not running `,
    !s.running && lm.lms ? el('button', { class: 'btn small', onclick: () => act(null, async () => { toast('Starting the local server…'); state = await cc.lmStartServer(); render(); toast('The Bionic / LM Studio server is running.'); }) }, 'Start server') : ''
  );
  add('CLI (lms)', lm.lms || 'not found (start the server from the app’s Developer tab instead)');

  const c = lm.config || {};
  $('lm-autoadd').checked = c.autoAdd !== false;
  $('lm-preload').checked = c.preload !== false;
  $('lm-fallback').checked = !!c.fallback;
  $('lm-compat').checked = !!c.compatPort;
  if (document.activeElement !== $('lm-compat-port')) $('lm-compat-port').value = c.compatPortNumber || 1234;
  const compat = lm.compat || {};
  $('lm-compat-error').textContent = compat.error || (c.compatPort && compat.running ? `Serving Colab on http://127.0.0.1:${compat.port}/v1` : '');
  $('lm-compat-error').className = `small ${compat.error ? 'error-text' : 'ok-text'}`;

  const served = new Set(((state.gateway && state.gateway.models) || []).filter((m) => m.engine === 'gguf').map((m) => `${m.hf}::${m.file}`));
  const models = lm.models || [];
  $('lm-model-count').textContent = models.length ? `${models.length} found · ${models.filter((m) => served.has(`${m.hfRepo}::${m.file}`)).length} on Colab` : '';
  $('lm-models').replaceChildren(
    ...(models.length
      ? models.map((m) => {
          const on = served.has(`${m.hfRepo}::${m.file}`);
          const fitTone = m.fit ? { colab: 'ok', kaggle: 'warn', none: 'err' }[m.fit.fit] : '';
          return el(
            'div',
            { class: `lm-model${on ? ' on' : ''}` },
            el(
              'div',
              { class: 'who' },
              el('div', { class: 'acct-name' }, m.id),
              el('div', { class: 'muted small' }, `${m.hfRepo} · ${fmtBytes(m.size)}${m.split ? ' · split file' : ''}${m.arch ? ` · ${m.arch}` : ''}`),
              m.helper ? el('div', { class: 'error-text small' }, `⚠ ${m.helper}`) : m.fit ? el('div', { class: 'small' }, el('span', { class: `pill ${fitTone}` }, m.fit.label), ` needs ~${m.fit.needGb.toFixed(1)} GB GPU memory`) : ''
            ),
            (lm.loadedLocal || []).includes(m.path) ? el('span', { class: 'pill run' }, `Loaded in ${lm.productName || 'Bionic'}`) : '',
            on ? el('span', { class: 'pill ok' }, 'On Colab') : '',
            m.helper && !on ? el('span', { class: 'pill err' }, 'Not a chat model') : '',
            m.helper && !on ? '' : el(
              'button',
              {
                class: `btn small ${on ? 'ghost' : 'primary'}`,
                onclick: () =>
                  act(null, async () => {
                    const r = await cc.lmUseModel(m.path, !on);
                    state = r.state;
                    modelsDraft = null;
                    render();
                    renderApps();
                    if (r.warning) toast(r.warning, true);
                    else toast(on ? `${m.id} removed from Colab.` : `${m.id} is now served on Colab. Apps can request model "${m.id}".`);
                  }),
              },
              on ? 'Remove' : 'Run on Colab'
            )
          );
        })
      : [el('p', { class: 'muted small' }, lm.installed ? 'No GGUF models found in LM Studio’s models folder yet. Download one in LM Studio, then click Refresh.' : 'LM Studio is not installed on this PC.')])
  );
}

// ------------------------------------------------------------ Craft Anything connector (Windows apps page)
function renderCraft(s) {
  if (!s) return;
  const pill = $('craft-pill');
  pill.className = `pill ${s.connected ? 'ok' : s.installed ? '' : 'warn'}`;
  pill.textContent = !s.installed ? 'Not installed' : s.connected ? `Connected${s.isBuilder ? ' · builds apps' : ''}` : 'Not connected';
  const sel = $('craft-model');
  const cur = sel.value;
  sel.replaceChildren(...(s.models || []).map((m) => el('option', { value: m }, m)));
  sel.value = s.model && (s.models || []).includes(s.model) ? s.model : cur || (s.models || [])[0] || '';
  $('craft-builder').checked = !!s.isBuilder;
  $('craft-controls').classList.toggle('hidden', !s.installed);
  $('craft-disconnect').classList.toggle('hidden', !s.connected);
  $('craft-connect').textContent = s.connected ? 'Update' : 'Connect';
  const others = (s.backends || []).filter((b) => b.name !== 'Colab Connect').map((b) => b.name).join(', ');
  $('craft-note').textContent = !s.installed
    ? 'Craft Anything is not installed on this PC.'
    : !s.configured
      ? 'Open Craft Anything once (to create its settings), then connect.'
      : `${s.connected ? `Craft Anything uses “${s.model}” through ${s.baseUrl}. ` : ''}Its other AIs: ${others || 'none'}${s.builder ? ` · builder: ${s.builder}` : ''}. ${s.running ? '⚠ Craft Anything is open: close and reopen it after connecting so it sees the change.' : 'Open Craft Anything and pick “Colab Connect” in its AI settings.'} Your settings file is backed up before each change.`;
}
async function refreshCraft() {
  try {
    renderCraft(await cc.craftStatus());
  } catch (e) {
    $('craft-note').textContent = e.message;
  }
}

async function renderApps() {
  refreshCraft();
  renderLmStudio();
  const g = state.gateway || {};
  const pill = $('gw-pill');
  pill.textContent = g.running ? `Running · ${g.inFlight ? `${g.inFlight} request(s) in progress` : 'idle'}` : g.enabled ? 'Not running' : 'Off';
  pill.className = `pill ${g.running ? 'ok' : g.error ? 'err' : ''}`;
  $('gw-url').textContent = g.baseUrl || '';
  $('gw-error').textContent = g.error || '';
  $('gw-enabled').checked = !!g.enabled;
  if (document.activeElement !== $('gw-port')) $('gw-port').value = g.port || 8765;
  $('gw-models-list').textContent = (g.models || []).map((m) => m.id).join(', ');

  appsCache = await cc.listApps();
  $('apps-empty').classList.toggle('hidden', appsCache.length > 0);
  $('apps-list').replaceChildren(
    ...appsCache.map((a) =>
      el(
        'div',
        { class: `app-row${a.disabled ? ' is-disabled' : ''}` },
        a.icon ? el('img', { class: 'app-icon', src: a.icon, alt: '' }) : el('div', { class: 'app-icon fallback' }, a.path ? '▣' : '⚿'),
        el(
          'div',
          { class: 'who' },
          el('input', {
            class: 'app-name',
            value: a.name,
            'aria-label': 'App name',
            onchange: (e) => act(null, () => cc.updateApp(a.id, { name: e.target.value })),
          }),
          el('div', { class: 'muted small path', title: a.path || '' }, a.path || 'Key-only client — paste the URL and key into the program’s settings'),
          el(
            'div',
            { class: 'muted small' },
            `Key ${maskKey(a.key)} · ${a.requests || 0} request${a.requests === 1 ? '' : 's'}${a.lastUsed ? ` · last used ${fmtTime(a.lastUsed)}` : ''}`
          ),
          a.path
            ? el('input', {
                class: 'app-args',
                placeholder: 'Command-line arguments (optional)',
                value: a.args || '',
                onchange: (e) => act(null, () => cc.updateApp(a.id, { args: e.target.value })),
              })
            : ''
        ),
        el(
          'div',
          { class: 'acts wrap' },
          ...(a.path ? [el('button', { class: 'btn small primary', onclick: () => act(null, async () => { await cc.launchApp(a.id); toast(`Started ${a.name} with your Colab API settings.`); }) }, '▶ Launch')] : []),
          el('button', { class: 'btn small', onclick: () => act(null, async () => { await cc.copyApp(a.id, 'url'); toast('API URL copied.'); }) }, 'Copy URL'),
          el('button', { class: 'btn small', onclick: () => act(null, async () => { await cc.copyApp(a.id, 'key'); toast('API key copied.'); }) }, 'Copy key'),
          el('button', { class: 'btn small ghost', title: 'Copy as "set NAME=value" lines for a .bat file', onclick: () => act(null, async () => { await cc.copyApp(a.id, 'env'); toast('Environment variables copied.'); }) }, 'Copy env'),
          el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { const m = await cc.testApp(a.id); toast(`Works. Models: ${m.join(', ')}`); }) }, 'Test'),
          el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { await cc.updateApp(a.id, { disabled: !a.disabled }); }) }, a.disabled ? 'Enable' : 'Disable'),
          el('button', { class: 'btn small ghost', title: 'Create a new key (the old one stops working)', onclick: () => act(null, async () => { if (confirm(`Create a new key for ${a.name}? The old key stops working.`)) await cc.regenerateAppKey(a.id); }) }, 'New key'),
          el('button', { class: 'btn small danger', onclick: () => act(null, async () => { if (confirm(`Remove ${a.name}? Its key stops working.`)) await cc.removeApp(a.id); }) }, 'Remove')
        )
      )
    )
  );
  renderModels();
}

/** A GGUF chat model's load settings and default sampling (like LM Studio's per-model settings). */
function modelSettingsEl(m) {
  m.defaults = m.defaults || {};
  const numIn = (key, label, step, min, max, hint) =>
    el('label', { class: 'inline small', title: hint }, label, el('input', { type: 'number', class: 'num', step: String(step), min: String(min), max: String(max), value: m.defaults[key] ?? '', placeholder: 'auto', oninput: (e) => (m.defaults[key] = e.target.value === '' ? undefined : Number(e.target.value)) }));
  const ctx = el('select', { 'aria-label': 'Context length', onchange: (e) => (m.n_ctx = Number(e.target.value) || undefined) }, ...[['', `Largest that fits${m.ctxNow && !m.n_ctx ? ` (${m.ctxNow.toLocaleString()})` : ''}`], ...[2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144].map((n) => [n, n.toLocaleString()])].map(([v, t]) => el('option', { value: String(v) }, t)));
  ctx.value = m.n_ctx ? String(m.n_ctx) : '';
  return el(
    'details',
    { class: 'model-settings' },
    el('summary', { class: 'muted small' }, `⚙ Settings${m.n_ctx ? ` · ${m.n_ctx.toLocaleString()} ctx` : ''}${Object.values(m.defaults).some((v) => v != null) ? ' · custom sampling' : ''}`),
    el('div', { class: 'row wrap' },
      el('label', { class: 'inline small', title: 'How much text (tokens) the model can see at once. Bigger needs more GPU memory: a free Colab T4 has 15 GB, Kaggle 2 × T4 has 30 GB.' }, 'Context length', ctx),
      el('label', { class: 'check small', title: 'Faster and uses less memory on most models. Turn off if replies come out garbled.' }, el('input', { type: 'checkbox', ...(m.flash_attn === false ? {} : { checked: '' }), onchange: (e) => (m.flash_attn = e.target.checked ? undefined : false) }), ' Flash attention')),
    el('div', { class: 'row wrap' },
      el('span', { class: 'muted tiny' }, 'Defaults for this model (empty = the chat’s / the app’s setting):'),
      numIn('temperature', 'Temperature', 0.05, 0, 2, 'Higher = more varied, lower = more focused'),
      numIn('top_p', 'Top P', 0.05, 0.01, 1, 'Only pick from the most likely words adding up to this share'),
      numIn('top_k', 'Top K', 1, 0, 500, 'Only pick from this many most likely words (0 = off)'),
      numIn('min_p', 'Min P', 0.01, 0, 1, 'Drop words less likely than this share of the top word'),
      numIn('repeat_penalty', 'Repeat penalty', 0.05, 0.5, 2.5, 'Above 1 discourages repeating itself'))
  );
}

function renderModels() {
  if (!modelsDraft) modelsDraft = JSON.parse(JSON.stringify((state.gateway && state.gateway.models) || []));
  $('models-body').replaceChildren(
    ...modelsDraft.map((m, i) =>
      el(
        'tr',
        {},
        el('td', {}, el('input', { value: m.id, 'aria-label': 'Model name', oninput: (e) => (m.id = e.target.value) })),
        el(
          'td',
          {},
          (() => {
            const s = el('select', { 'aria-label': 'Type', onchange: (e) => { m.type = e.target.value; } }, el('option', { value: 'chat' }, 'Chat / text'), el('option', { value: 'image' }, 'Image'), el('option', { value: 'stt' }, 'Speech to text'));
            s.value = m.type;
            return s;
          })()
        ),
        el(
          'td',
          {},
          el('input', { value: m.hf, class: 'wide', 'aria-label': 'Hugging Face model', oninput: (e) => (m.hf = e.target.value) }),
          m.engine === 'gguf' ? el('div', { class: 'muted small' }, `GGUF · ${m.file}${m.source === 'lmstudio' ? ' · from LM Studio' : ''}`) : '',
          m.engine === 'gguf' && m.type === 'chat' ? modelSettingsEl(m) : ''
        ),
        el('td', {}, m.type === 'image' ? el('input', { value: m.steps ?? '', class: 'num', 'aria-label': 'Steps', oninput: (e) => (m.steps = e.target.value) }) : ''),
        el('td', {}, el('button', { class: 'icon-btn', 'aria-label': `Remove ${m.id}`, onclick: () => { modelsDraft.splice(i, 1); renderModels(); } }, '✕'))
      )
    )
  );
}

// ------------------------------------------------------------ runtime
function renderRuntime() {
  const b = state.bridge;
  const connected = !!state.account && !state.account.needsReconnect;
  $('btn-setup').disabled = !connected;
  $('btn-setup').textContent = b ? 'Bridge notebook created ✓' : 'Create bridge notebook';
  if (b) $('btn-setup').disabled = true;
  $('btn-open-colab').disabled = !b;
  $('btn-open-folder').disabled = !b;
  $('btn-recreate').disabled = !b || !connected;
  $('nb-help').classList.toggle('hidden', !b);
  $('nb-help-email').textContent = (state.account && state.account.email) || 'this account';
  $('bridge-outdated').textContent = b && b.outdated ? 'A newer bridge is available — click “Re-create notebook”, then restart it in Colab.' : '';
  renderHeartbeat(state.heartbeat);
}

function renderHeartbeats(map) {
  for (const a of state.accounts || []) if (map[a.email]) a.heartbeat = map[a.email];
  renderAccount();
  renderHeartbeat((state.activeEmail && map[state.activeEmail]) || state.heartbeat);
}

function renderHeartbeat(hb) {
  hb = hb || { state: 'unknown' };
  state.heartbeat = hb;
  const box = $('hb-state');
  const label = $('hb-label');
  const hint = $('hb-hint');
  const dl = $('hb-details');
  dl.replaceChildren();
  let cls = '';
  let text = 'Not set up';
  let hintText = '';
  if (!state.account) {
    text = 'No account';
    hintText = 'Connect your Google account first.';
  } else if (!state.bridge) {
    text = 'Not set up';
    hintText = 'Create the bridge notebook to get started.';
  } else if (hb.state === 'online') {
    cls = 'ok';
    text = hb.busy ? 'Online — running a job' : 'Online — ready';
  } else if (hb.state === 'never') {
    cls = 'warn';
    text = 'Waiting for Colab';
    hintText = 'Open the notebook in Colab and click Runtime → Run all. If Colab says “Failed to assign a backend… No backend with GPU available”, Google has no free GPU for this account right now: click Cancel there (a runtime without a GPU can’t run the models) and try again later, or use a Kaggle GPU.';
  } else if (hb.state === 'offline' || hb.state === 'stopped') {
    cls = 'err';
    text = 'Offline';
    hintText = 'The Colab runtime stopped or disconnected. Open the notebook and run it again.';
  } else if (hb.state === 'error') {
    cls = 'err';
    text = 'Cannot check status';
    hintText = hb.error || '';
  } else {
    text = 'Checking…';
  }
  box.className = `status-big ${cls}`;
  label.textContent = text;
  hint.textContent = hintText;

  const add = (k, v) => v != null && v !== '' && dl.append(el('dt', {}, k), el('dd', {}, v));
  if (hb.ts) {
    add('GPU', hb.gpu ? `${hb.gpu}${hb.gpu_mem_total_mb ? ` · ${(hb.gpu_mem_used_mb / 1024).toFixed(1)} / ${(hb.gpu_mem_total_mb / 1024).toFixed(1)} GB` : ''}` : 'None (CPU runtime)');
    if (hb.ram_total_mb) add('RAM', `${((hb.ram_total_mb - hb.ram_avail_mb) / 1024).toFixed(1)} / ${(hb.ram_total_mb / 1024).toFixed(1)} GB`);
    add('Disk free', hb.disk_free_gb != null ? `${hb.disk_free_gb} GB` : null);
    add('Python', hb.python);
    add('Last seen', hb.ageMs != null ? `${fmtDur(hb.ageMs)} ago` : null);
    add('Session', hb.session);
  }

  const online = hb.state === 'online';
  $('nav-runtime-dot').className = `dot ${online ? 'ok' : state.bridge && state.account ? (hb.state === 'never' ? 'warn' : 'err') : ''}`;
  const pill = $('run-runtime-pill');
  pill.textContent = online ? `Runtime online${hb.gpu ? ` · ${hb.gpu}` : ' · CPU'}` : 'Runtime offline — jobs will wait in the queue';
  pill.className = `pill ${online ? 'ok' : 'warn'}`;
}

// ------------------------------------------------------------ run
function renderTemplates() {
  const sel = $('tpl');
  sel.replaceChildren(...templates.map((t) => el('option', { value: t.id }, t.name)));
  loadTemplate(templates[0].id);
}
function loadTemplate(id) {
  const t = templates.find((x) => x.id === id);
  if (!t) return;
  $('tpl').value = id;
  $('tpl-desc').textContent = t.description;
  $('code').value = t.code;
  $('reqs').value = (t.requirements || []).join(' ');
  $('job-title').value = t.name;
}
function renderInputs() {
  $('inputs').replaceChildren(
    ...inputs.map((f, i) =>
      el('span', { class: 'chip', title: f.path }, `${f.name} · ${fmtBytes(f.size)}`, el('button', { 'aria-label': `Remove ${f.name}`, onclick: () => { inputs.splice(i, 1); renderInputs(); } }, '×'))
    )
  );
}

function renderJob(job) {
  if (!job || job.id !== currentJobId) return;
  const pill = $('job-pill');
  pill.textContent = job.status;
  pill.className = `pill ${STATUS_PILL[job.status] ?? ''}`;
  const active = job.status === 'queued' || job.status === 'running';
  $('btn-cancel-job').classList.toggle('hidden', !active);
  $('btn-run').disabled = false;
  const start = job.startedAt;
  const when = start ? fmtDur((job.finishedAt || Date.now()) - start) : job.status === 'queued' ? 'waiting for runtime…' : '';
  $('job-time').textContent = [when, job.account && (state.accounts || []).length > 1 ? `on ${job.account}` : ''].filter(Boolean).join(' · ');

  const log = $('log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  log.textContent = job.log || (job.status === 'queued' ? 'Queued. The job starts as soon as your Colab bridge picks it up.' : job.status === 'running' ? 'Running…' : '');
  if (atBottom) log.scrollTop = log.scrollHeight;

  $('job-error').classList.toggle('hidden', !job.error);
  $('job-error').textContent = job.error || '';

  const done = !active;
  $('btn-open-outputs').classList.toggle('hidden', !(done && job.outputDir));
  if (job.previews) {
    $('previews').replaceChildren(...job.previews.map((p) => el('img', { src: p.dataUrl, alt: p.name, title: p.name, onclick: () => cc.openOutputFile(job.id, p.name) })));
  } else if (active) {
    $('previews').replaceChildren();
  }
  const files = (job.outputs || []).map((o) => el('span', { class: 'chip link', title: 'Show in folder', onclick: () => cc.openOutputFile(job.id, o.name) }, `📄 ${o.name} · ${fmtBytes(o.size)}`));
  for (const s of job.outputsSkipped || []) files.push(el('span', { class: 'chip', title: 'Too large to transfer automatically' }, `⚠ ${s.name} (${fmtBytes(s.size)}, too large — kept in Colab)`));
  $('outfiles').replaceChildren(...files);
}

async function runJob() {
  const spec = {
    title: $('job-title').value.trim() || 'Untitled job',
    code: $('code').value,
    requirements: $('reqs').value.split(/\s+/).filter(Boolean),
    inputs: inputs.map((f) => f.path),
    fresh: $('fresh').checked,
    template: $('tpl').value,
    account: currentRunTarget(),
  };
  await act($('btn-run'), async () => {
    $('previews').replaceChildren();
    $('outfiles').replaceChildren();
    const job = await cc.submitJob(spec);
    currentJobId = job.id;
    $('fresh').checked = false;
    renderJob(job);
    const target = (state.accounts || []).find((a) => a.email === job.account);
    if (target && !['ready', 'busy'].includes(target.health)) toast(`Job queued on ${job.account}. It starts when that Colab runtime is online.`);
    else if (spec.account === AUTO && (state.accounts || []).length > 1) toast(`Running on ${job.account}.`);
  });
}

// ------------------------------------------------------------ history
async function renderHistory() {
  const list = await cc.listJobs();
  $('history-empty').classList.toggle('hidden', list.length > 0);
  $('history-body').replaceChildren(
    ...list.map((j) =>
      el(
        'tr',
        {},
        el('td', {}, el('div', {}, j.title), el('div', { class: 'muted small' }, j.id)),
        el(
          'td',
          { class: 'small', title: (j.attempts || []).map((a) => `${a.account}: ${a.reason}`).join('\n') },
          j.account || '—',
          j.attempts && j.attempts.length ? el('div', { class: 'muted' }, `switched ${j.attempts.length}×`) : '',
          j.source && j.source.type === 'api' ? el('div', { class: 'muted' }, `via ${j.source.app}`) : ''
        ),
        el('td', {}, el('span', { class: `pill ${STATUS_PILL[j.status] ?? ''}` }, j.status)),
        el('td', {}, fmtTime(j.startedAt || j.createdAt)),
        el('td', {}, j.startedAt && j.finishedAt ? fmtDur(j.finishedAt - j.startedAt) : '—'),
        el('td', {}, String((j.outputs || []).length)),
        el(
          'td',
          { class: 'actions' },
          el('button', { class: 'btn small', onclick: () => viewJob(j.id) }, 'View'),
          ' ',
          el('button', { class: 'btn small ghost', onclick: () => cc.openOutputs(j.id), ...(j.outputDir ? {} : { disabled: '' }) }, 'Folder'),
          ' ',
          el('button', { class: 'btn small ghost', title: 'Remove from history (files on disk are kept)', onclick: async () => { await cc.removeJob(j.id); renderHistory(); } }, '✕')
        )
      )
    )
  );
}

async function viewJob(id) {
  const job = await cc.getJob(id);
  if (!job) return;
  currentJobId = id;
  if (job.code) $('code').value = job.code;
  $('job-title').value = job.title;
  $('reqs').value = (job.requirements || []).join(' ');
  showPage('run');
  renderJob(job);
}

// ------------------------------------------------------------ your own Google key
const importGoogleKey = () => act(null, async () => { if (await cc.importClient()) toast('Google key imported. You can add your Google account now.'); });

/** How to get a Google key (shown on the Accounts page and in the setup wizard). */
function googleKeySteps() {
  const link = (text, url) => el('button', { class: 'linklike', type: 'button', onclick: () => cc.openExternal(url) }, text);
  return el('ol', { class: 'key-steps small' },
    el('li', {}, 'In the ', link('Google Cloud console', 'https://console.cloud.google.com/projectcreate'), ' create a project (free, no card needed).'),
    el('li', {}, 'Switch on the ', link('Google Drive API', 'https://console.cloud.google.com/apis/library/drive.googleapis.com'), ' for it.'),
    el('li', {}, 'Fill in the ', link('consent screen', 'https://console.cloud.google.com/auth/overview'), ': choose “External”. Then click “Publish app” under Audience, or Google ends your sign-in every 7 days.'),
    el('li', {}, 'Under ', link('Clients', 'https://console.cloud.google.com/auth/clients'), ' create a client of type “Desktop app” and download its JSON file.'),
    el('li', {}, 'Import that file here. It stays on this PC.'));
}

// ------------------------------------------------------------ settings
function renderSettings() {
  const c = state.client;
  $('client-status').textContent = c.configured
    ? `Your Google key${c.source === 'env' ? ' (from environment variables)' : ''}: ${c.clientId}`
    : 'No Google key yet. Import yours to use Google Colab; the Accounts page shows how to get one. Kaggle works without it.';
  $('btn-remove-client').disabled = c.source !== 'imported';
  $('out-dir').textContent = state.settings.outputDir;
  renderDataDir();
  $('del-drive').checked = !!state.settings.deleteDriveFiles;
  $('about').textContent = `Cloud AI Studio ${state.version}. Requests only the Google “drive.file” permission: the app can see nothing in your Drive except the files it creates.`;
}

/** Settings → Setup & engines: the Kaggle live engine switch and the running engines. */
// ------------------------------------------------------------------ GPU pool (several accounts → one big model)
const POOL = { accounts: null, loadedAt: 0, sel: null, model: null };
const POOL_OVERHEAD_GB = 1.5;

function poolSelLoad() {
  if (POOL.sel) return POOL.sel;
  try {
    POOL.sel = new Set(JSON.parse(localStorage.getItem('poolSel') || '[]'));
  } catch (_) {
    POOL.sel = new Set();
  }
  return POOL.sel;
}

function poolSelSave() {
  try {
    localStorage.setItem('poolSel', JSON.stringify([...POOL.sel]));
  } catch (_) {}
}

/** Accounts that can join a pool (Google accounts with a Colab notebook, Kaggle accounts). Refreshed every minute. */
function poolAccountsRefresh(force) {
  if (!force && POOL.accounts && Date.now() - POOL.loadedAt < 60_000) return;
  POOL.loadedAt = Date.now();
  cc.poolAccounts()
    .then((list) => {
      POOL.accounts = list;
      renderPool();
    })
    .catch(() => {});
}

function renderPool() {
  if (!$('pool-card')) return;
  poolAccountsRefresh();
  const pl = state.pool || {};
  const cur = pl.current;
  const running = cur && ['starting', 'waiting', 'ready'].includes(cur.state);
  if (document.activeElement !== $('pool-idle')) $('pool-idle').value = pl.idleMin || 30;
  // models: GGUF chat models, biggest first (the ones that need a pool)
  const models = chatModels().filter((m) => m.engine === 'gguf').sort((a, b) => (Number(b.needGb) || 0) - (Number(a.needGb) || 0));
  const sel = $('pool-model');
  const want = POOL.model || (cur && models.find((m) => m.hf === cur.hf && m.file === cur.file) || {}).id || (models[0] || {}).id || '';
  const opts = models.map((m) => `${m.id}|${m.needGb || ''}`).join(',');
  if (sel.dataset.opts !== opts) {
    sel.dataset.opts = opts;
    sel.replaceChildren(...(models.length ? models.map((m) => el('option', { value: m.id }, `${m.id}${m.needGb ? ` · needs ${m.needGb} GB` : ''}`)) : [el('option', { value: '' }, 'Add a GGUF chat model first (Models page)')]));
  }
  if (document.activeElement !== sel) sel.value = want;
  const model = models.find((m) => m.id === sel.value);
  // account checkboxes
  const chosen = poolSelLoad();
  const accts = POOL.accounts || [];
  const ticks = accts.map((a) => {
    const node = cur && running && cur.nodes.find((n) => n.account === a.id);
    const box = el('input', { type: 'checkbox' });
    box.checked = chosen.has(a.id);
    box.disabled = !!running;
    box.onchange = () => {
      if (box.checked) chosen.add(a.id);
      else chosen.delete(a.id);
      poolSelSave();
      renderPool();
    };
    return el('label', { class: `pool-acct${node ? ' on' : ''}` }, box, el('span', { class: 'grow' }, el('b', {}, a.label), el('span', { class: 'muted tiny' }, ` · about ${a.gpuGb} GB GPU${a.provider === 'kaggle' ? ' (2 × T4)' : ''}${a.gpuLeftH != null ? ` · ${a.gpuLeftH} h left this week` : ''}`)));
  });
  $('pool-accts').replaceChildren(...(ticks.length ? ticks : [el('p', { class: 'muted small m0' }, 'Add Kaggle or Google accounts (Accounts page) to combine their GPUs.')]));
  // what the chosen accounts give together
  const picked = accts.filter((a) => chosen.has(a.id));
  const total = Math.round(picked.reduce((n, a) => n + Math.max(0, a.gpuGb - POOL_OVERHEAD_GB), 0) * 10) / 10;
  const need = model ? Number(model.needGb) || 0 : 0;
  const plan = $('pool-plan');
  plan.className = 'pool-plan';
  if (picked.length < 2) plan.textContent = 'Tick at least two accounts to combine.';
  else if (need && total < need) {
    plan.textContent = `Together: about ${total} GB of GPU memory, but ${model.id} needs about ${need} GB. Tick more accounts or pick a smaller model.`;
    plan.classList.add('warn');
  } else {
    plan.textContent = `Together: about ${total} GB of GPU memory on ${picked.length} machines${need ? ` — enough for ${model.id} (${need} GB)` : ''}. ${(picked.find((a) => a.provider === 'kaggle') || picked[0]).label} runs the model; the others lend their GPUs.`;
    plan.classList.add('ok');
  }
  $('pool-start').disabled = running || picked.length < 2 || !model || (need && total < need);
  $('pool-stop').disabled = !running;
  // status of the running (or last) pool
  const rows = [];
  if (cur) {
    const head = cur.state === 'ready' ? `⚡ Ready · ${cur.model} on ${cur.nodes.length} machines (about ${cur.totalGb} GB)` : cur.state === 'error' ? `⚠ ${cur.error}` : ['starting', 'waiting'].includes(cur.state) ? `⏳ ${cur.stage}` : `Stopped · ${cur.stage}`;
    rows.push(el('div', { class: 'live-row' }, el('div', { class: 'grow' }, el('b', {}, `Pool · ${cur.model}`), el('div', { class: `small ${cur.state === 'ready' ? 'live-on' : 'muted'}` }, head))));
    for (const n of cur.nodes) {
      const s = n.state === 'error' ? `⚠ ${n.error || 'failed'}` : n.state === 'ready' ? `✓ ${n.stage}` : n.state === 'stopped' ? 'Stopped' : `⏳ ${n.stage}`;
      rows.push(el('div', { class: 'live-row pool-node' }, el('div', { class: 'grow' }, el('span', {}, `${n.role === 'head' ? '🧠 Runs the model' : '🔗 Lends GPU memory'} · ${n.label}`), el('div', { class: 'muted small' }, s))));
    }
  }
  $('pool-status').replaceChildren(...rows);
}

function renderLive() {
  const lv = state.live || { enabled: false, engines: [] };
  $('live-enabled').checked = !!lv.enabled;
  if ($('live-warm')) $('live-warm').checked = lv.warm !== false;
  if ($('live-p100')) $('live-p100').checked = lv.p100 !== false;
  if (document.activeElement !== $('live-idle')) $('live-idle').value = lv.idleMin || 30;
  const kag = state.kaggle || [];
  $('live-card').classList.toggle('hidden', !kag.length);
  const chatModel = chat && chatModels().find((x) => x.id === chat.model && x.engine === 'gguf');
  const rows = kag.map((k) => {
    const e = (lv.engines || []).find((x) => x.username === k.username);
    const on = e && (e.state === 'ready' || e.state === 'starting');
    const label = !e ? 'Off' : e.state === 'ready' ? `⚡ Ready · ${e.model.split('/').pop()}` : e.state === 'starting' ? `⏳ ${e.stage}` : e.state === 'error' ? `⚠ ${e.error}` : 'Off (stopped)';
    const btn = on
      ? el('button', { class: 'btn small', onclick: () => act(null, async () => { state = await cc.liveStop(k.username); render(); toast('Live engine stopped.'); }) }, 'Stop')
      : el('button', { class: 'btn small', title: chatModel ? `Load ${chatModel.id} now` : 'Pick a GGUF model in Chat first', onclick: () => act(null, async () => { state = await cc.liveStart(k.username, chatModel.id); render(); toast(`Starting the live engine with ${chatModel.id}. The first reply is ready in a few minutes; after that replies are instant.`); }) }, chatModel ? `Start now (${chatModel.id})` : 'Start now');
    if (!on) btn.disabled = !lv.enabled || !chatModel;
    return el('div', { class: 'live-row' }, el('div', { class: 'grow' }, el('b', {}, `Kaggle · ${k.username}`), el('div', { class: 'muted small' }, label)), btn);
  });
  $('live-list').replaceChildren(...rows);
}

function render() {
  renderLive();
  renderPool();
  renderStart();
  renderAccount();
  renderAutoSwitch();
  renderRuntime();
  renderSettings();
  const g = state.gateway || {};
  $('nav-apps-dot').className = `dot ${g.running ? 'ok' : g.error ? 'err' : ''}`;
  if (document.querySelector('#page-apps.active')) renderApps();
  if (document.querySelector('#page-chat.active')) renderChatRoute();
}

// ------------------------------------------------------------ wiring
function wire() {
  document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page)));

  $('btn-connect').onclick = () => connectAccount();
  $('btn-add-account').onclick = () => connectAccount();
  $('btn-cancel-connect').onclick = () => cc.cancelConnect();
  document.querySelectorAll('select.acct-select').forEach((sel) =>
    sel.addEventListener('change', (e) => {
      const v = e.target.value;
      if (sel.dataset.auto === '1') {
        runTarget = v;
        if (v === AUTO || v.startsWith('kaggle:')) return renderAccountSelects();
      }
      switchAccount(v);
    })
  );

  // Kaggle accounts
  const kgForm = (show) => {
    $('kaggle-form').classList.toggle('hidden', !show);
    if (show) $('kaggle-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('btn-add-kaggle').onclick = () => kgForm(true);
  $('kg-close').onclick = () => kgForm(false);
  const kgDone = (a) => {
    if (!a) return;
    $('kg-token').value = '';
    $('kg-user').value = '';
    kgForm(false);
    const q = a.quota && a.quota.gpu ? ` GPU quota: ${(a.quota.remainingSec / 3600).toFixed(1)} h left this week.` : '';
    toast(`Kaggle account ${a.username} added.${q}`);
  };
  // several kaggle.json files (or one file of "username:key" lines) at once
  const kgMany = (r) => {
    if (!r) return;
    if (r.added.length === 1 && !r.failed.length) return kgDone(r.added[0]);
    if (r.added.length) {
      kgForm(false);
      toast(`Added ${r.added.length} Kaggle accounts: ${r.added.map((a) => a.username).join(', ')}.`);
    }
    if (r.failed.length) toast(`Not added: ${r.failed.map((f) => `${f.label} (${f.error})`).join('; ')}`, true);
    else if (!r.added.length) toast('No Kaggle credentials found.', true);
  };
  $('kg-import').onclick = () => act($('kg-import'), async () => kgMany(await cc.kaggleImportMany()));
  $('btn-kaggle-only').onclick = () => act($('btn-kaggle-only'), async () => kgMany(await cc.kaggleImportMany()));
  $('btn-kaggle-paste').onclick = () => {
    kgForm(true);
    $('kg-user').focus();
  };
  // Drop a kaggle.json anywhere on the window to add the account.
  document.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer.items || [])].some((i) => i.kind === 'file')) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    const fs = [...(e.dataTransfer.files || [])].filter((x) => /\.json$/i.test(x.name) && x.size < 1024 * 1024);
    if (!fs.length || e.target.closest('#page-chat, #composer, #wizard')) return;
    e.preventDefault();
    act(null, async () => {
      const texts = (await Promise.all(fs.map((f) => f.text()))).filter((t) => /"(username|key)"/.test(t));
      if (!texts.length) throw new Error(`${fs[0].name} doesn't look like a kaggle.json file.`);
      kgMany(await cc.kaggleAddMany(texts));
      state = await cc.state();
      render();
    });
  });
  document.querySelectorAll('[data-wizard]').forEach((b) => b.addEventListener('click', () => typeof wizardOpen === 'function' && wizardOpen()));
  $('kg-add').onclick = () => act($('kg-add'), async () => kgDone(await cc.kaggleAdd($('kg-token').value, $('kg-user').value)));
  $('btn-dash-refresh').onclick = () =>
    act($('btn-dash-refresh'), async () => {
      await cc.refreshHeartbeat();
      state = await cc.kaggleRefresh();
      render();
      toast('Dashboards refreshed.');
    });
  // the account selector at the top of the Colab runtime page and the sidebar only list Google accounts

  // automatic switching
  const sched =(patch) => act(null, async () => { state = await cc.setScheduler(patch); render(); });
  $('as-enabled').onchange = (e) => sched({ autoSwitch: e.target.checked });
  $('as-gpu').onchange = (e) => sched({ requireGpu: e.target.checked });
  $('as-open').onchange = (e) => sched({ openNotebookOnSwitch: e.target.checked });
  $('as-cooldown').onchange = (e) => sched({ cooldownHours: e.target.value });
  $('as-queue').onchange = (e) => sched({ queueMoveSeconds: e.target.value });
  $('as-warm').onchange = (e) => sched({ autoWarm: e.target.checked });
  $('as-prepare').onchange = (e) => sched({ prepareAt: Number(e.target.value) / 100 });
  $('as-colab-hours').onchange = (e) => sched({ colabSessionHours: Number(e.target.value) });
  $('as-log-clear').onclick = () => act(null, async () => { state = await cc.clearSwitchLog(); render(); });
  $('as-terms').onclick = () => cc.openExternal('https://research.google.com/colaboratory/faq.html');

  // Windows apps & local API
  $('btn-add-app').onclick = () => act(null, async () => { const a = await cc.addApp(false); if (a) toast(`Added ${a.name}. Click Launch to start it with your Colab API settings.`); });
  $('craft-connect').onclick = () => act($('craft-connect'), async () => {
    const s = await cc.craftConnect({ model: $('craft-model').value, asBuilder: $('craft-builder').checked });
    renderCraft(s);
    toast(s.running ? 'Connected. Close and reopen Craft Anything so it sees Colab Connect.' : 'Connected. Open Craft Anything and choose “Colab Connect”.');
  });
  $('craft-disconnect').onclick = () => act($('craft-disconnect'), async () => {
    if (!confirm('Remove Colab Connect from Craft Anything?')) return;
    renderCraft(await cc.craftDisconnect());
    toast('Removed from Craft Anything.');
  });
  $('btn-add-client').onclick =() => act(null, async () => { await cc.addApp(true); toast('Key created. Copy the URL and key into your program’s settings.'); });
  $('gw-enabled').onchange = (e) => act(null, async () => { state = await cc.setGateway({ enabled: e.target.checked }); render(); });
  $('gw-port-save').onclick = () => act($('gw-port-save'), async () => { state = await cc.setGateway({ port: Number($('gw-port').value) }); render(); toast(`Local API on port ${state.gateway.port}.`); });
  $('gw-copy-url').onclick = () => { navigator.clipboard.writeText(state.gateway.baseUrl).then(() => toast('API URL copied.')); };
  // Agent & tasks
  cc.onAgent(onAgentEvent);
  $('approval-allow').onclick = () => answerApproval('allow');
  $('approval-always').onclick = () => answerApproval('always');
  $('approval-deny').onclick = () => answerApproval('deny');
  $('task-run').onclick = () =>
    act($('task-run'), async () => {
      const goal = $('task-goal').value.trim();
      if (!goal) return;
      await cc.agentStart({ goal, model: chat && chat.model });
      $('task-goal').value = '';
      toast('Task started. It runs in the background; you’ll be asked before any action that needs your OK.');
    });
  $('task-goal').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('task-run').click(); });
  $('perm-add-folder').onclick = () => act(null, async () => { await cc.agentAddFolder(); renderPermissions(); });
  $('perm-steps').onchange = (e) => act(null, () => cc.agentSetPermissions({ maxSteps: Number(e.target.value) }));
  $('perm-workspace').onchange = (e) => act(null, async () => {
    await cc.agentSetPermissions({ workspaceAuto: e.target.checked });
    toast(e.target.checked ? 'Tasks inside a chat workspace run without asking.' : 'Tasks will ask before writing files or running scripts in chat workspaces too.');
  });
  $('perm-autoinstall').onchange = (e) => act(null, async () => {
    await cc.agentSetPermissions({ autoInstall: e.target.checked });
    toast(e.target.checked ? 'Missing programs and libraries will be installed automatically.' : 'The agent will ask before installing anything.');
  });
  cc.agentList().then((l) => { l.forEach((t) => (agentTasks[t.id] = t)); renderTasks(); }).catch(() => {});

  // Start
  $('btn-start-engines').onclick = startEngines;
  document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.goto)));

  // Models
  $('hub-go').onclick = hubSearch;
  $('hub-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') hubSearch(); });
  $('hub-sort').onchange = hubSearch;
  $('hub-compat').onchange = hubSearch;
  cc.onHubDownload((d) => {
    hubDownloads[d.id] = d;
    if (d.status === 'done') toast(`Downloaded ${d.file}.`);
    if (d.status === 'error') toast(`Download failed: ${d.error}`, true);
    rerenderHubFiles();
  });

  // Chat
  $('chat-send').onclick = () => (chatBusy && activeRequest && (!activeRequest.chatId || activeRequest.chatId === chat.id) ? stopChat() : sendChat());
  // GPU picker + Activity panel
  $('gpu-btn').onclick = (e) => {
    e.stopPropagation();
    const pop = $('gpu-pop');
    if (pop.classList.contains('hidden')) renderGpuPop();
    pop.classList.toggle('hidden');
    if (!pop.classList.contains('hidden')) placePopover(pop, $('gpu-btn'));
  };
  window.addEventListener('resize', () => {
    const pop = $('gpu-pop');
    if (!pop.classList.contains('hidden')) placePopover(pop, $('gpu-btn'));
  });
  document.addEventListener('click', (e) => {
    const pop = $('gpu-pop');
    // composedPath: a click on something inside the panel that redraws it (pick a GPU) still counts as inside
    const inside = e.composedPath().includes(pop) || pop.contains(e.target);
    if (!pop.classList.contains('hidden') && !inside && e.target !== $('gpu-btn')) pop.classList.add('hidden');
  });
  const toggleActivity = (open) => {
    activityOpen = open;
    try {
      localStorage.setItem('cc.activity', open ? '1' : '0');
    } catch (_) {
      /* ignore */
    }
    renderActivity();
  };
  $('activity-btn').onclick = () => toggleActivity(!activityOpen);
  $('activity-close').onclick = () => toggleActivity(false);
  cc.onActivity(onActivity);
  cc.onWebProgress((p) => {
    if (webStage && p && p.text) webStage = `🌐 ${p.text}`;
  });
  const showWeb = () => {
    $('web-toggle').textContent = `🌐 ${{ auto: 'Auto', on: 'On', off: 'Off' }[webMode]}`;
    $('web-toggle').classList.toggle('on', webMode === 'on');
    $('web-toggle').classList.toggle('off', webMode === 'off');
    $('web-toggle').title = { auto: 'Uses the internet when a question needs fresh information (news, prices, “latest…”, links). Click to change.', on: 'Every chat message is answered with a web search. Click to change.', off: 'Never uses the internet. Click to change.' }[webMode];
  };
  $('web-toggle').onclick = () => {
    webMode = { auto: 'on', on: 'off', off: 'auto' }[webMode];
    try {
      localStorage.setItem('cc.web', webMode);
    } catch (_) {
      /* ignore */
    }
    showWeb();
    toast({ auto: 'Web: Auto — searches when a question needs current information.', on: 'Web: On — every message is answered with a web search.', off: 'Web: Off — answers come only from the model.' }[webMode]);
  };
  showWeb();
  cc.onDesignProgress((p) => {
    if (designStage && p && p.text) designStage = p.text; // a design made from the chat: show its progress there
  });
  renderActivity();
  cc.onChatStream((evt) => {
    if (!activeRequest || activeRequest.stopped || evt.requestId !== activeRequest.id) return;
    const m = activeRequest.msg;
    const first = !m.content && !m.target;
    m.target = evt.text; // the typewriter catches up to this smoothly
    const secs = (Date.now() - activeRequest.t0) / 1000;
    m.meta = `${chat.model} · writing on ${String(evt.account || '').replace(/^kaggle:/, 'Kaggle · ')} · ${secs.toFixed(0)}s`;
    if (first && document.querySelector('#page-chat.active')) renderChat(); // create the live bubble once
    startTyping();
  });
  $('chat-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChat();
    }
  });
  $('chat-model').onchange = (e) => {
    chat.model = e.target.value;
    saveChat();
    renderChatRoute();
  };
  $('chat-new').onclick = () => {
    if (chatBusy) return showPage('chat');
    newChat();
    pendingAttachments = [];
    if (mainPage !== 'chat') showPage('chat');
    else renderChat();
    $('chat-text').focus();
  };
  // composer grows with the text (up to a limit)
  const grow = () => {
    const t = $('chat-text');
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, 260)}px`;
  };
  $('chat-text').addEventListener('input', grow);
  // Settings window + sidebar
  $('open-settings').onclick = () => showPage(settingsPage || 'start');
  if ($('nav-settings')) $('nav-settings').onclick = () => showPage(settingsPage || 'settings');
  if ($('cloud-status')) $('cloud-status').onclick = () => showPage('gpu');
  $('foot-user').onclick = () => showPage('account');
  $('settings-close').onclick = closeSettings;
  $('settings').addEventListener('mousedown', (e) => { if (e.target === $('settings')) closeSettings(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && settingsPage && $('wizard').classList.contains('hidden') && $('approval').classList.contains('hidden')) closeSettings();
  });
  const setSide = (hidden) => {
    document.body.classList.toggle('side-hidden', hidden);
    $('side-open').classList.toggle('hidden', !hidden);
    try { localStorage.setItem('cc.side', hidden ? '0' : '1'); } catch (_) { /* ignore */ }
  };
  $('side-close').onclick = () => setSide(true);
  $('side-open').onclick = () => setSide(false);
  try { if (localStorage.getItem('cc.side') === '0') setSide(true); } catch (_) { /* ignore */ }
  // narrow windows / phones: the sidebar is a drawer over the page; it starts closed and closes after a choice
  const narrow = matchMedia('(max-width: 768px)');
  const drawer = (hidden) => {
    document.body.classList.toggle('side-hidden', hidden);
    $('side-open').classList.toggle('hidden', !hidden);
  };
  if (narrow.matches) drawer(true);
  narrow.addEventListener('change', (e) => {
    let saved = '1';
    try { saved = localStorage.getItem('cc.side') || '1'; } catch (_) { /* ignore */ }
    drawer(e.matches || saved === '0');
  });
  $('sidebar').addEventListener('click', (e) => { if (narrow.matches && e.target.closest('.nav[data-page], #nav-settings, #chat-new, .studio-list button, .studio-list .chat-item')) drawer(true); });
  document.addEventListener('mousedown', (e) => { if (narrow.matches && !document.body.classList.contains('side-hidden') && !e.target.closest('#sidebar, #side-open')) drawer(true); });
  // Theme: Studio (the dark workbench look) / System / Light / Dark, plus accent colour and text size
  // Cloud AI Studio: "cas" follows Windows (light / dark), "cas-dark" and "cas-light" are fixed; all three share one look
  const casMql = matchMedia('(prefers-color-scheme: dark)');
  const casThemeMode = (t) => (t === 'cas-dark' || (t === 'cas' && casMql.matches) ? 'dark' : 'light');
  const applyTheme = (t) => {
    const cas = t === 'cas' || t === 'cas-dark' || t === 'cas-light';
    if (cas) {
      document.documentElement.dataset.theme = 'cas';
      document.documentElement.dataset.casMode = casThemeMode(t);
    } else {
      delete document.documentElement.dataset.casMode;
      if (t === 'light' || t === 'dark' || t === 'studio' || t === 'clean') document.documentElement.dataset.theme = t;
      else delete document.documentElement.dataset.theme;
    }
    applyTheme.current = t;
    document.querySelectorAll('[data-theme-opt]').forEach((b) => b.classList.toggle('active', b.dataset.themeOpt === (t || 'system')));
    try { localStorage.setItem('cc.theme', t || 'system'); } catch (_) { /* ignore */ }
  };
  const applyAccent = (a) => {
    document.documentElement.dataset.accent = a || 'violet';
    document.querySelectorAll('[data-accent-opt]').forEach((b) => b.classList.toggle('active', b.dataset.accentOpt === (a || 'violet')));
    try { localStorage.setItem('cc.accent', a || 'violet'); } catch (_) { /* ignore */ }
  };
  const applyFont = (f) => {
    document.documentElement.dataset.fontsize = f || 'medium';
    if ($('font-size')) $('font-size').value = f || 'medium';
    try { localStorage.setItem('cc.fontsize', f || 'medium'); } catch (_) { /* ignore */ }
  };
  document.querySelectorAll('[data-theme-opt]').forEach((b) => b.addEventListener('click', () => applyTheme(b.dataset.themeOpt)));
  document.querySelectorAll('[data-accent-opt]').forEach((b) => b.addEventListener('click', () => applyAccent(b.dataset.accentOpt)));
  if ($('font-size')) $('font-size').onchange = (e) => applyFont(e.target.value);
  let savedTheme = 'cas';
  try {
    // the Cloud AI Studio look is the default; it is applied once to earlier installs too
    // (Settings → General → Appearance switches back to Clean, Studio, Light or Dark)
    if (!localStorage.getItem('cc.theme.v5')) {
      for (const k of ['cc.theme.v5', 'cc.theme.v4', 'cc.theme.v3']) localStorage.setItem(k, '1');
      localStorage.setItem('cc.theme', 'cas');
    }
    savedTheme = localStorage.getItem('cc.theme') || 'cas';
  } catch (_) { /* ignore */ }
  applyTheme(savedTheme);
  // "follow Windows": switch light / dark live when Windows changes
  casMql.addEventListener('change', () => { if (applyTheme.current === 'cas') applyTheme('cas'); });
  let savedAccent = 'violet';
  let savedFont = 'medium';
  try { savedAccent = localStorage.getItem('cc.accent') || 'violet'; savedFont = localStorage.getItem('cc.fontsize') || 'medium'; } catch (_) { /* ignore */ }
  applyAccent(savedAccent);
  applyFont(savedFont);
  document.querySelectorAll('.mode-tab').forEach((b) => b.addEventListener('click', () => { setMode(b.dataset.mode); renderChat(); }));
  if ($('mode-select'))
    $('mode-select').onchange = (e) => {
      const v = e.target.value;
      // "m:thinking" etc. = a mode for normal messages; Agent is a mode too (tasks on this PC); the rest make things
      if (v.startsWith('m:')) {
        setCasMode(v.slice(2));
        setMode('chat');
      } else {
        if (v === 'agent') setCasMode('agent');
        setMode(v);
      }
      renderChat();
    };
  $('chat-attach').onclick = () => act(null, () => attachFiles());
  $('chat-goto-models').onclick = () => showPage('models');
  // Drag files from Explorer onto the chat to attach them.
  const composer = $('page-chat');
  composer.addEventListener('dragover', (e) => { e.preventDefault(); composer.classList.add('dropping'); });
  composer.addEventListener('dragleave', (e) => { if (e.target === composer) composer.classList.remove('dropping'); });
  composer.addEventListener('drop', (e) => {
    e.preventDefault();
    composer.classList.remove('dropping');
    const paths = [...(e.dataTransfer.files || [])].map((f) => cc.pathForFile(f)).filter(Boolean);
    if (paths.length) act(null, () => attachFiles(paths));
  });

  // LM Studio
  const lmSet =(patch) => act(null, async () => { state = await cc.lmSet(patch); render(); });
  $('lm-refresh').onclick = () => act($('lm-refresh'), async () => { state = await cc.lmRefresh(); render(); toast('LM Studio checked.'); });
  $('lm-locate').onclick = () => act(null, async () => { state = await cc.lmLocate(); render(); });
  $('lm-fallback').onchange = (e) => lmSet({ fallback: e.target.checked });
  $('lm-autoadd').onchange = (e) => lmSet({ autoAdd: e.target.checked });
  $('lm-preload').onchange = (e) => lmSet({ preload: e.target.checked });
  cc.onLmLoaded(({ id }) => {
    // You loaded a model in Bionic / LM Studio: chat with the same model on the GPU accounts.
    chat.model = id;
    chat.userPicked = false;
    saveChat();
    if (document.querySelector('#page-chat.active')) renderChat();
    toast(`"${id}" was loaded in ${(state.lmstudio && state.lmstudio.productName) || 'Bionic'} — it’s now selected in Chat and loading on your GPU account.`);
  });
  $('lm-compat').onchange = (e) => lmSet({ compatPort: e.target.checked });
  $('lm-compat-port').onchange = (e) => lmSet({ compatPortNumber: Number(e.target.value) });
  $('models-add').onclick = () => { modelsDraft.push({ id: '', type: 'chat', hf: '' }); renderModels(); };
  $('models-save').onclick = () => act($('models-save'), async () => { state = await cc.setGateway({ models: modelsDraft }); modelsDraft = null; render(); renderModels(); toast('Models saved.'); });
  $('models-reset').onclick = () => act(null, async () => { if (!confirm('Restore the default model list?')) return; state = await cc.setGateway({ resetModels: true }); modelsDraft = null; render(); renderModels(); });

  $('google-key-steps').replaceChildren(googleKeySteps());
  $('btn-import-client').onclick = importGoogleKey;
  $('btn-import-client-2').onclick = importGoogleKey;
  $('btn-remove-client').onclick = () => act(null, () => cc.removeClient());
  $('btn-gcp').onclick = () => cc.openExternal('https://console.cloud.google.com/apis/credentials');

  $('btn-setup').onclick = () => act($('btn-setup'), async () => { await cc.setupBridge(); toast('Bridge notebook created in Drive → “Colab Connect”.'); });
  $('btn-recreate').onclick = () => act($('btn-recreate'), async () => { await cc.setupBridge(); toast('Notebook updated. Restart it in Colab.'); });
  $('btn-open-colab').onclick = () => act(null, () => cc.openBridge());
  $('btn-open-folder').onclick = () => act(null, () => cc.openBridgeFolder());
  $('btn-open-via-drive').onclick = () => act(null, () => cc.openBridgeViaDrive());
  $('btn-refresh-hb').onclick = () => act($('btn-refresh-hb'), async () => renderHeartbeats(await cc.refreshHeartbeat()));

  $('tpl').onchange = (e) => loadTemplate(e.target.value);
  $('btn-add-inputs').onclick = () => act(null, async () => { inputs.push(...(await cc.pickInputs())); renderInputs(); });
  $('btn-run').onclick = runJob;
  $('btn-cancel-job').onclick = () => act($('btn-cancel-job'), () => cc.cancelJob(currentJobId));
  $('btn-open-outputs').onclick = () => cc.openOutputs(currentJobId);

  // Tab key indents in the editor; Ctrl+Enter runs.
  $('code').addEventListener('keydown', (e) => {
    const ta = e.target;
    if (e.key === 'Tab') {
      e.preventDefault();
      const { selectionStart: s, selectionEnd: en } = ta;
      ta.setRangeText('    ', s, en, 'end');
    } else if (e.key === 'Enter' && e.ctrlKey) {
      e.preventDefault();
      runJob();
    }
  });

  $('btn-out-dir').onclick = () => act(null, () => cc.chooseOutputDir());
  $('btn-data-open').onclick = () => act(null, () => cc.dataOpen());
  $('btn-data-dir').onclick = () => act($('btn-data-dir'), changeDataDir);
  cc.onDataStage((s) => {
    $('data-stage').classList.toggle('hidden', !s);
    $('data-stage').textContent = s ? `${s}…` : '';
  });
  $('del-drive').onchange = (e) => act(null, () => cc.setSettings({ deleteDriveFiles: e.target.checked }));
  $('live-enabled').onchange = (e) => act(null, async () => { state = await cc.liveSet({ enabled: e.target.checked }); render(); });
  if ($('live-warm')) $('live-warm').onchange = (e) => act(null, async () => { state = await cc.liveSet({ warm: e.target.checked }); render(); });
  if ($('live-p100')) $('live-p100').onchange = (e) => act(null, async () => { state = await cc.liveSet({ p100: e.target.checked }); render(); });
  $('live-idle').onchange = (e) => act(null, async () => { state = await cc.liveSet({ idleMin: Number(e.target.value) }); render(); });
  $('pool-model').onchange = (e) => {
    POOL.model = e.target.value;
    renderPool();
  };
  $('pool-idle').onchange = (e) => act(null, async () => { state = await cc.poolSet({ idleMin: Number(e.target.value) }); render(); });
  $('pool-start').onclick = () => act($('pool-start'), async () => {
    state = await cc.poolStart({ modelId: $('pool-model').value, accounts: [...poolSelLoad()] });
    render();
    toast('Starting the GPU pool. The helper machines start first; the first load takes 20–60 minutes. Chat with this model waits for it.');
  });
  $('pool-stop').onclick = () => act(null, async () => { state = await cc.poolStop(); render(); toast('GPU pool stopped.'); });

  cc.onState((s) => {
    state = s;
    render();
    // the installer's folder choice is read after the window is up
    if (s.data && s.data.installerChoice && !offerInstallerDataDir.asked) setTimeout(() => offerInstallerDataDir().catch((e) => toast(e.message, true)), 1500);
  });
  cc.onHeartbeats((map) => renderHeartbeats(map));
  cc.onNotice((e) => {
    if (e.kind === 'switch' || e.kind === 'exhausted' || e.kind === 'error') toast(describeEvent(e), e.kind !== 'switch');
    else if (e.kind === 'info' || e.kind === 'gpuStop') toast(e.message);
    else if (e.kind === 'gpuStuck') toast(e.message, true);
  });
  cc.onJob((job) => {
    if (!currentJobId) currentJobId = job.id;
    renderJob(job);
    if (document.querySelector('#page-history.active')) renderHistory();
  });
  setInterval(() => {
    // keep the elapsed timer ticking
    if (currentJobId && $('job-pill').textContent === 'running') cc.getJob(currentJobId).then(renderJob).catch(() => {});
  }, 5000);
}

(async function init() {
  wire();
  [state, templates] = await Promise.all([cc.state(), cc.templates()]);
  render();
  // reinstalled with a different data folder picked in the installer: ask what to do with the files
  setTimeout(() => offerInstallerDataDir().catch((e) => toast(e.message, true)), 1500);
  renderTemplates();
  // Open on Home (recent projects, chats and GPUs); when no engine is running yet, show Setup & engines on top.
  const anyReady = allRuntimes().some((r) => r.health === 'ready' || r.health === 'busy');
  // the start screen is an empty chat (the prompt box, Auto model / Auto agents and the shortcuts)
  {
    const empty = chats.list.find((c) => !c.projectId && !(c.messages || []).length);
    if (empty) openChat(empty.id);
    else newChat();
  }
  showPage('chat');
  if (!(anyReady && chatModels().length) && allRuntimes().length) showPage('start');
  window.ccReady = true;
  window.dispatchEvent(new Event('cc-ready'));
})();
