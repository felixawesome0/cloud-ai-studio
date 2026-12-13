'use strict';
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, Menu, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');

const { AccountManager, TokenStore } = require('./auth');
const { Drive } = require('./drive');
const { Bridge, migrateBridgeSettings, saveOutputs, TERMINAL } = require('./bridge');
const { loadClient, parseClientJson, JsonStore } = require('./config');
const { TEMPLATES } = require('./templates');
const { DRIVE_FILE_SCOPE } = require('./oauth');
const { Scheduler, classifyFailure } = require('./scheduler');
const { Gateway } = require('./gateway');
const { AppRegistry } = require('./apps');
const { DEFAULT_MODELS, streamedText, ggufChatCode, imageCode, videoCode, visionCode, visionBatchCode, VIDEO_MODEL, VIDEO_REQUIREMENTS, VISION_MODEL } = require('./apiJobs');
const docs = require('./docs');
const { DesignService } = require('./designService');
const { jobStage } = require('./activity');
const { AgentManager } = require('./agent');
const { LmStudio, toGatewayModel, checkOnHuggingFace } = require('./lmstudio');
const { KaggleManager, KaggleStore, MACHINES: KAGGLE_MACHINES, isKaggleId, kname, kid, MAX_INPUT_BYTES: KAGGLE_MAX_INPUT } = require('./kaggle');

const KAGGLE_QUOTA_POLL_MS = 5 * 60_000;
const hub = require('./hub');
const downloads = new Map(); // "repo/file" -> AbortController

const JOB_POLL_MS = 2500;
const JOB_POLL_FAST_MS = 300; // while someone is waiting for an answer (live text)
const HEARTBEAT_POLL_MS = 10_000;
const HISTORY_LOG_CHARS = 20_000;
const PREVIEW_MAX_BYTES = 6 * 1024 * 1024;
const RUNNING_LOST_MS = 90_000; // runtime offline this long while "running" -> job is lost
const API_JOB_TIMEOUT_MS = 30 * 60_000; // to get started; a running job may take up to API_JOB_MAX_MS
const API_JOB_MAX_MS = 6 * 3600_000;
const AGENT_REPLY_TOKENS = 200_000; // one reply inside an agent's work, where nobody is watching (the chat has no limit)
const AUTO = '__auto__';
const INTERNAL_KEY = `cc-internal-${require('crypto').randomBytes(24).toString('hex')}`; // Chat page → local API, never leaves this process

// The app is now called Cloud AI Studio, but its settings, accounts and tokens stay where they always were
// (%APPDATA%\Colab Connect): without this, the new name would start with an empty profile.
if (!process.argv.some((a) => a.startsWith('--user-data-dir'))) app.setPath('userData', path.join(app.getPath('appData'), 'Colab Connect'));
if (!app.requestSingleInstanceLock()) app.quit();

let win;
let codeBrowser = null; // Code: the built-in browser
let openhands = null; // Code: the coding engine
let settings;
let history;
let accounts;
let scheduler;
let appsReg;
let gateway;
let compatGateway; // Colab served on LM Studio's port (optional)
let lmstudio;
let compatError = null;
let kaggle;
let live; // Kaggle live engines (model kept loaded, replies streamed directly)
let connStore; // SSH / FTP connections and deploy tokens (encrypted)
let videoFarm = null; // video render workers on the GPU accounts
let gpuPool = null; // several GPU accounts combined to run one chat model too big for any of them
let gpuGuard = null; // Stop GPU buttons + watchdog for idle / stuck GPUs
let workspaces = null; // each chat's working folder (uploads, files the AI makes, background tasks)
let dataDir = null; // the folder (any drive) for chats and every file the app works with
let agent;
const { LiveEngines, LIVE_SLUG } = require('./live');
const { Web, browserTools, contextFor } = require('./web');
let web = null; // internet search + page reading (hidden browser window), created when first used
function webTools() {
  if (!web) web = new Web({ browser: browserTools(require('electron')) });
  return web;
}
const drives = new Map(); // email -> Drive
const heartbeats = {}; // email -> last heartbeat
const liveLogs = new Map(); // job id -> full log while running
const waiters = new Map(); // job id -> resolve(record) for API requests
const notebookOpened = new Map(); // email -> time we last opened its notebook automatically

const userDir = () => app.getPath('userData');
const getClient = () => loadClient({ userDir: userDir() });

function driveFor(email) {
  if (!drives.has(email)) drives.set(email, new Drive((force) => accounts.getAccessToken(email, force)));
  return drives.get(email);
}
function bridgeFor(email) {
  return new Bridge(driveFor(email), settings, email);
}
function usable(email) {
  if (isKaggleId(email)) {
    const k = kaggle.accounts().find((a) => a.id === email);
    return !!k && k.status !== 'invalid';
  }
  const a = email && accounts.get(email);
  return !!a && !a.needsReconnect;
}

/** Another job of this Kaggle account is already pushed and not finished (one session per account). */
function kaggleBusy(id, exceptJobId) {
  return jobs().some((j) => j.account === id && j.id !== exceptJobId && j.kaggle && j.kaggle.phase === 'pushed' && !TERMINAL.has(j.status));
}

/** Same interface for both runtimes: submit(spec, id), poll(rec), cancel(rec), cleanup(rec). */
function backendFor(id) {
  if (!isKaggleId(id)) return bridgeFor(id);
  return {
    submit: async (spec, jobId) => kaggle.submit(spec, jobId || require('./bridge').newJobId(), kname(id)),
    poll: (rec) => kaggle.poll(rec, { busyElsewhere: kaggleBusy(id, rec.id) || (live && live.holds(kname(id))) || (videoFarm && videoFarm.holds(kname(id))) || (gpuPool && gpuPool.holds(kname(id))), requireGpu: scheduler.config.requireGpu }),
    cancel: async (rec) => {
      const r = await kaggle.cancel(rec);
      if (r.denied) notice({ kind: 'info', message: `Stopped here, but Kaggle did not let the app cancel the job. It can still use GPU hours: cancel it at ${r.url}` });
    },
    cleanup: async () => {},
  };
}

function allHeartbeats() {
  const out = { ...heartbeats };
  for (const a of kaggle.accounts()) out[a.id] = kaggle.heartbeat(a.username);
  return out;
}

/** GPU time per account from the job history (what this app ran; Colab doesn't publish quota). */
function usageFor(id) {
  const now = Date.now();
  const dayStart = new Date().setHours(0, 0, 0, 0);
  let todaySec = 0;
  let weekSec = 0;
  let jobsToday = 0;
  for (const j of jobs()) {
    if (j.account !== id || !j.startedAt) continue;
    const end = j.finishedAt || (TERMINAL.has(j.status) ? j.startedAt : now);
    const dur = Math.max(0, end - j.startedAt) / 1000;
    if (j.startedAt >= now - 7 * 86400_000) weekSec += dur;
    if (j.startedAt >= dayStart) {
      todaySec += dur;
      jobsToday++;
    }
  }
  return { todaySec, weekSec, jobsToday };
}

/** Marks Kaggle accounts exhausted from their real quota, until Kaggle's refresh time. */
function applyKaggleQuota() {
  for (const a of kaggle.accounts()) {
    const mark = scheduler.exhausted(a.id);
    if (kaggle.quotaExhausted(a.username)) {
      if (!mark) {
        const reason = 'Kaggle weekly GPU quota is used up.';
        const m = scheduler.markExhausted(a.id, reason, `kaggle-${a.username}`, a.quota && a.quota.refreshAt);
        notice({ kind: 'exhausted', email: a.id, reason, until: m.until });
      }
    } else if (mark && a.quota && a.quota.remainingSec >= 600 && /Kaggle weekly GPU quota/.test(mark.reason)) {
      scheduler.clearExhausted(a.id);
      notice({ kind: 'recovered', email: a.id, reason: 'Kaggle GPU quota is available again.' });
    }
  }
}
/** The account an IPC call targets: the one given, else the active account. */
function pick(email) {
  const e = email && email !== AUTO ? email : accounts.activeEmail;
  if (!e || !accounts.get(e)) {
    const err = new Error('Connect a Google account first.');
    err.code = 'not_connected';
    throw err;
  }
  return e;
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const ctxSize = require('./contextSize');
/** What a model can remember at once: your setting, else what its last start on a GPU got. */
const contextOf = (m) => ctxSize.contextOf(m, settings.get('contextSeen') || {});
function contextSeen(entry, n) {
  if (!entry || !entry.hf || entry.n_ctx || !(Number(n) >= 512)) return;
  const seen = settings.get('contextSeen') || {};
  if (seen[ctxSize.contextKey(entry)] === Number(n)) return;
  settings.set({ contextSeen: { ...seen, [ctxSize.contextKey(entry)]: Number(n) } });
  pushState();
}
function gatewayConfig() {
  const g = settings.get('gateway') || {};
  return { enabled: g.enabled !== false, port: Number(g.port) || 8765, models: Array.isArray(g.models) && g.models.length ? g.models : DEFAULT_MODELS };
}

function publicState() {
  const client = getClient();
  const active = accounts.activeEmail;
  const order = scheduler.order();
  const list = accounts.accounts
    .map((a) => ({
      ...a,
      active: a.email === active,
      bridge: bridgeFor(a.email).info,
      heartbeat: heartbeats[a.email] || { state: 'unknown' },
      health: scheduler.health(a.email),
      exhausted: scheduler.exhausted(a.email),
      priority: order.indexOf(a.email) + 1,
      usage: usageFor(a.email),
      provider: 'google',
    }))
    .sort((x, y) => x.priority - y.priority);
  const cur = list.find((a) => a.active) || null;
  const kaggleList = kaggle.accounts().map((k) => ({
    ...k,
    heartbeat: kaggle.heartbeat(k.username),
    health: scheduler.health(k.id),
    exhausted: scheduler.exhausted(k.id),
    priority: order.indexOf(k.id) + 1,
    usage: usageFor(k.id),
    queued: jobs().filter((j) => j.account === k.id && !TERMINAL.has(j.status)).length,
  }));
  return {
    client: client ? { configured: true, source: client.source, clientId: client.clientId } : { configured: false },
    accounts: list,
    kaggle: kaggleList,
    kaggleMachines: KAGGLE_MACHINES,
    order,
    activeEmail: active,
    account: cur,
    connecting: accounts.connecting,
    bridge: cur ? cur.bridge : null,
    heartbeat: cur ? cur.heartbeat : { state: 'not_setup' },
    scheduler: scheduler.config,
    switchLog: settings.get('switchLog') || [],
    gateway: { ...gatewayConfig(), ...gateway.status(), models: gatewayConfig().models.map((m) => (m.type === 'chat' ? { ...m, ctxNow: contextOf(m) } : m)) },
    lmstudio: { ...lmstudio.status(), compat: { running: compatGateway.running, port: compatGateway.port || lmstudio.config.compatPortNumber, error: compatError } },
    apps: appsReg.list(),
    settings: { deleteDriveFiles: settings.get('deleteDriveFiles'), outputDir: settings.get('outputDir') },
    data: dataDir ? dataDir.info() : null,
    // what each Colab runtime has loaded on its GPU (Loaded models page)
    colabLoaded: [...lastModelOn.entries()].map(([account, v]) => ({ account, key: v.key, session: v.session, current: !!(heartbeats[account] && heartbeats[account].session === v.session && heartbeats[account].state === 'online') })),
    requiredScope: DRIVE_FILE_SCOPE,
    version: app.getVersion(),
    setup: { ...(settings.get('setup') || {}), running: !!(setupRunner && setupRunner.running) },
    live: live ? { ...live.config, engines: live.list() } : { enabled: false, engines: [] },
    pool: gpuPool ? { ...gpuPool.config, current: gpuPool.list() } : null,
    defaultModel: (() => {
      try {
        return defaultChatModel();
      } catch (_) {
        return null;
      }
    })(),
    runtimeStats: runtimeStatsView(),
    // automatic GPU checks: settings, paused accounts and the last result
    gpuCheck: (() => {
      const last = settings.get('lastGpuCheck');
      let startWithWindows = false;
      try {
        startWithWindows = app.getLoginItemSettings({ args: ['--background'] }).openAtLogin;
      } catch (_) {
        /* ignore */
      }
      return { ...autoCheckCfg(), startWithWindows, running: !!gpuCheckRunning, paused: scheduler.paused(), last: last ? { at: last.at, nextAt: last.nextAt, best: last.best, reason: last.reason, free: last.rows.filter((r) => r.state === 'free' && !r.paused).length, total: last.rows.length } : null };
    })(),
    gpuGuard: gpuGuard ? { ...gpuGuard.config, accounts: Object.fromEntries([...list.map((a) => a.email), ...kaggleList.map((k) => k.id)].map((id) => [id, gpuGuard.status(id)])) } : null,
  };
}

// ------------------------------------------------------------------ live engines (instant replies)
/**
 * The Kaggle account a GGUF chat should get a live engine on, or null when the request goes elsewhere:
 * a ready Colab runtime already keeps the model loaded between messages, so it answers itself.
 */
/** Running notebooks per Kaggle username from the last GPU check (used to avoid accounts whose GPU is taken). */
const lastOtherSessions = new Map();

// ------------------------------------------------------------------ GPU checks (scan, pause, resume)
const autoCheckCfg = () => {
  const c = settings.get('autoCheck') || {};
  return { on: c.on !== false, minutes: require('./autoCheck').clampMin(c.minutes), background: c.background !== false };
};

/** Scans every Google and Kaggle account: free, not started, busy or unavailable, with the reason. */
async function scanGpus() {
  await pollHeartbeats().catch(() => {});
  await kaggle.refreshAll().catch(() => {});
  applyKaggleQuota();
  const st = publicState();
  const open = jobs().filter((j) => !TERMINAL.has(j.status));
  const own = (id) => open.filter((j) => j.account === id).length;
  const engines = live ? live.list() : [];
  const scan = require('./gpuScan');
  const rows = st.accounts.map((a) => scan.colabRow(a, { ownJobs: own(a.email) }));
  const krows = await Promise.all(st.kaggle.map(async (k) => {
    let sessions = null;
    let sessionsError = null;
    if (k.status !== 'invalid' && !(k.rateLimitedFor > 0)) {
      try {
        sessions = await kaggle.client(k.username).otherSessions();
      } catch (e) {
        sessionsError = e.message;
      }
    }
    if (sessions) lastOtherSessions.set(k.username, sessions);
    const engine = engines.find((e) => e.username === k.username && e.state !== 'stopped' && e.state !== 'error') || null;
    return scan.kaggleRow(k, { ownJobs: own(k.id), engine, sessions, sessionsError });
  }));
  return { rows, krows };
}

let gpuCheckRunning = null;
/**
 * Scans, then pauses busy / unavailable accounts and resumes the ones that are free again, picks the best
 * Kaggle account for the next session and the best Colab runtime as the active account. Saved as
 * lastGpuCheck. `reason`: 'manual' | 'timer' | 'import' | 'start'.
 */
function runGpuCheck(reason = 'timer') {
  if (gpuCheckRunning) return gpuCheckRunning;
  gpuCheckRunning = (async () => {
    const AC = require('./autoCheck');
    const scan = require('./gpuScan');
    // Colab: a Google account without its notebook yet gets it set up (the app's own file in your Drive)
    for (const a of accounts.accounts) {
      if (!a.needsReconnect && !bridgeFor(a.email).info && !(settings.get('bridgeSetupTried') || {})[a.email]) {
        settings.set({ bridgeSetupTried: { ...(settings.get('bridgeSetupTried') || {}), [a.email]: Date.now() } });
        await bridgeFor(a.email).setup().catch((e) => notice({ kind: 'error', message: `Could not set up Colab for ${a.email}: ${e.message}` }));
      }
    }
    const { rows, krows } = await scanGpus();
    const all = [...rows, ...krows];
    const changes = { paused: [], resumed: [] };
    if (autoCheckCfg().on || reason === 'manual' || reason === 'import') {
      const d = AC.decide(all, { manualOff: scheduler.disabled(), paused: scheduler.paused() });
      for (const p of d.pause) {
        scheduler.pause(p.id, p.reason);
        changes.paused.push(p.id);
      }
      for (const id of d.resume) {
        scheduler.resume(id);
        changes.resumed.push(id);
      }
      // accounts that were removed don't stay paused
      const ids = new Set(all.map((r) => r.id));
      for (const id of Object.keys(scheduler.paused())) if (!ids.has(id)) scheduler.resume(id);
      // Colab: make the best free runtime the active account
      const bestG = AC.bestColab(rows.filter((r) => !scheduler.disabled().has(r.id) && !scheduler.paused()[r.id]), accounts.activeEmail);
      if (bestG && bestG !== accounts.activeEmail && accounts.get(bestG)) accounts.setActive(bestG);
    }
    // the account the next Kaggle session will start on (for the chat model)
    const chatEntry = gatewayConfig().models.find((m) => m.id === (sharedModelId() || '')) || gatewayConfig().models.find((m) => m.type === 'chat' && m.engine === 'gguf');
    const best = rankKaggleFor(chatEntry || null)[0] || null;
    const paused = scheduler.paused();
    for (const r of all) {
      r.enabled = !scheduler.disabled().has(r.id);
      r.paused = paused[r.id] ? { ...paused[r.id] } : null;
      if (best && r.id === best.id) Object.assign(r, { best: true, bestWhy: best.reasons.join(', ') });
    }
    const out = { at: Date.now(), reason, rows: scan.sortRows(all), best: best && best.id, activeColab: accounts.activeEmail || null, changes, nextAt: autoCheckCfg().on ? Date.now() + autoCheckCfg().minutes * 60_000 : null };
    settings.set({ lastGpuCheck: out });
    if (changes.resumed.length) {
      const names = changes.resumed.map((id) => (isKaggleId(id) ? kname(id) : id));
      notice({ kind: 'recovered', email: changes.resumed[0], reason: `Free again and back in use: ${names.join(', ')}.` });
      notifyDesktop('GPU free again', `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} free and back in use.`);
    }
    if (changes.paused.length) notice({ kind: 'exhausted', email: changes.paused[0], reason: `Paused (busy or unavailable), checked again every ${autoCheckCfg().minutes} min: ${changes.paused.map((id) => (isKaggleId(id) ? kname(id) : id)).join(', ')}.` });
    updateTray();
    pushState();
    rebalance().catch(() => {});
    return out;
  })().finally(() => {
    gpuCheckRunning = null;
  });
  return gpuCheckRunning;
}

let gpuCheckTimer = null;
function scheduleGpuChecks() {
  clearInterval(gpuCheckTimer);
  const c = autoCheckCfg();
  if (!c.on) return;
  gpuCheckTimer = setInterval(() => {
    if (allAccountIds().length) runGpuCheck('timer').catch(() => {});
  }, c.minutes * 60_000);
}
let importCheckTimer = null;
/** A check a few seconds after accounts were added (several imports in a row give one check). */
function checkSoon(reason = 'import') {
  clearTimeout(importCheckTimer);
  importCheckTimer = setTimeout(() => {
    runGpuCheck(reason).catch(() => {});
    prepareCaches(); // a new account gets the libraries and models saved too
  }, 3000);
}

// ------------------------------------------------------------------ tray (keeps checking while the window is closed)
let tray = null;
let quitting = false;
function notifyDesktop(title, body) {
  try {
    if (win && win.isVisible() && win.isFocused()) return; // the app shows it already
    const { Notification } = require('electron');
    if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
  } catch (_) {
    /* notifications are optional */
  }
}
function showWindow() {
  if (!win) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}
function setStartWithWindows(on) {
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, args: ['--background'] });
  } catch (_) {
    /* not available in this environment */
  }
}
function trayStatus() {
  const last = settings.get('lastGpuCheck');
  if (!last) return 'GPU check: not run yet';
  const free = last.rows.filter((r) => r.state === 'free' && !r.paused && r.enabled).length;
  const paused = last.rows.filter((r) => r.paused).length;
  return `${free} GPU${free === 1 ? '' : 's'} free · ${paused} paused · checked ${new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}
function updateTray() {
  const c = autoCheckCfg();
  if (!c.background) {
    if (tray) {
      tray.destroy();
      tray = null;
    }
    return;
  }
  try {
    const { Tray, nativeImage } = require('electron');
    if (!tray) {
      const icon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'build', 'icon.png'));
      tray = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 16, height: 16 }));
      tray.setToolTip('Cloud AI Studio');
      tray.on('click', showWindow);
    }
    let loginOn = false;
    try {
      loginOn = app.getLoginItemSettings({ args: ['--background'] }).openAtLogin;
    } catch (_) {
      /* ignore */
    }
    tray.setToolTip(`Cloud AI Studio · ${trayStatus()}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Cloud AI Studio', click: showWindow },
      { label: trayStatus(), enabled: false },
      { label: 'Check GPUs now', click: () => runGpuCheck('manual').catch(() => {}) },
      { type: 'separator' },
      { label: `Check automatically every ${c.minutes} min`, type: 'checkbox', checked: c.on, click: (m) => { settings.set({ autoCheck: { ...autoCheckCfg(), on: m.checked } }); scheduleGpuChecks(); updateTray(); pushState(); } },
      { label: 'Start with Windows (in the background)', type: 'checkbox', checked: loginOn, click: (m) => { setStartWithWindows(m.checked); updateTray(); } },
      { type: 'separator' },
      { label: 'Quit Cloud AI Studio', click: () => { quitting = true; app.quit(); } },
    ]));
  } catch (_) {
    /* no tray in this environment */
  }
}
/**
 * Kaggle accounts ranked best first for a job (or a model), with reasons: model saved there, GPU hours
 * left, not busy, no notebook of yours running, no recent failure. See accountPicker.js.
 */
function rankKaggleFor(entry, { needHours } = {}) {
  const open = jobs().filter((j) => !TERMINAL.has(j.status));
  const list = kaggle.accounts().map((k) => ({ ...k, health: scheduler.health(k.id) }));
  return require('./accountPicker').rankKaggle(list, {
    model: entry ? `${entry.hf}/${entry.file}` : null,
    needHours,
    modelCached: (u) => !!(entry && entry.hf && kaggle.cacheState(u, { hf: entry.hf, file: entry.file }).status === 'ready'),
    libsCached: (u) => kaggle.cacheState(u, { kind: 'libs' }).status === 'ready',
    ownJobs: (id) => open.filter((j) => j.account === id).length,
    engine: (u) => {
      const e = live && live.engineFor(u);
      return e ? { state: e.state, busy: e.busy || 0, model: `${e.entry.hf}/${e.entry.file}`, failedAt: e.state === 'error' ? e.failedAt || e.startedAt : null } : null;
    },
    otherSessions: (u) => lastOtherSessions.get(u) || null,
  });
}

function liveTarget(entry, allowFailover = false) {
  const inel = ineligibleFor({ needGb: entry.needGb, allowFailover });
  const google = accounts.accounts.map((a) => a.email);
  const colab = scheduler.pick({ preferred: accounts.activeEmail, exclude: [...inel, ...kaggle.accounts().map((k) => k.id)] });
  if (colab && !colab.waiting) return null;
  if (scheduler.config.bestKaggle) {
    // the best Kaggle account for this model: saved there, most GPU hours left, free
    const best = rankKaggleFor(entry, { needHours: 1 }).find((r) => !inel.includes(r.id) && ['ready', 'busy', 'offline'].includes(scheduler.health(r.id)));
    if (best) return best.username;
  }
  const k = scheduler.pick({ preferred: scheduler.order().find(isKaggleId), exclude: [...inel, ...google] });
  if (!k || !isKaggleId(k.email)) return null;
  const username = kname(k.email);
  if (kaggle.quotaExhausted(username) || ['exhausted', 'reconnect', 'disabled', 'paused'].includes(scheduler.health(k.email))) return null;
  return username;
}

const liveWaits = new Map(); // chat request id -> AbortController while its engine is starting
const liveText = new Map(); // chat request id -> text streamed so far
const streamPrefix = new Map(); // chat request id -> text of earlier rounds (a reply that was continued automatically)
let comfy = null; // ComfyService: pictures and video
let studio = null; // StudioService: the Studio's apps
const stoppedRequests = new Set(); // replies you stopped: never continued
/** The text shown while a reply streams: earlier rounds + the round being written. */
const withPrefix = (requestId, text) => (streamPrefix.has(requestId) ? require('./continueReply').join(streamPrefix.get(requestId), text) : text);

function liveActivity(requestId, username, status, stage, detail = '', t0 = Date.now()) {
  if (!requestId) return;
  const steps = ['Starting a Kaggle GPU machine', 'Loading the model', 'Ready', 'Writing the answer'];
  const step = status === 'done' ? steps.length : /Writing/.test(stage) ? 3 : /Ready/.test(stage) ? 2 : /model|librar|llama|connection/i.test(stage) ? 1 : 0;
  const e = live && live.engineFor(username);
  const IS = require('./initStages');
  // the 8-stage setup view: the engine's own events while it starts; all done once it answers
  const init = /Writing/.test(stage) ? { ...IS.initState('', { provider: 'kaggle', warm: true }), state: 'RUNNING', label: 'Writing the answer', generating: true } : IS.initState(e ? e.log : '', { provider: 'kaggle', status: status === 'done' ? 'running' : status, warm: !!(e && e.state === 'ready'), waiting: e && !e.log ? stage : null });
  const tail = String((e && e.log) || '').split('\n').filter((l) => l.trim() && !/^@@/.test(l.trim())).slice(-12).map((l) => l.slice(0, 220));
  send('activity', { jobId: `live-${requestId}`, requestId, title: 'Chat · live engine', account: `kaggle:${username}`, status, created: t0, steps, step, stage, detail, progress: init.download && init.download.percent != null ? init.download.percent : null, tokens: 0, elapsed: Math.round((Date.now() - t0) / 1000), tail, init });
}

/**
 * Keep the GPU warm: called as soon as you click in or type in the message box. If the chat's model is not
 * loaded (or starting) on a Kaggle GPU yet, its live engine starts now, so by the time you press Send the model
 * is loading or ready — and every later message is instant while it stays loaded. The GPU you picked for the
 * chat is used; otherwise the best free account. At most one start per model every 2 minutes.
 */
const warmTried = new Map(); // "model|account" -> when a warm start was last asked for
async function warmUp({ modelId, account } = {}) {
  if (!live || !live.config.enabled || !live.config.warm) return { warm: 'off' };
  const entry = gatewayConfig().models.find((m) => m.id === (modelId || defaultChatModel()) && m.type === 'chat');
  if (!entry || entry.engine !== 'gguf') return { warm: 'not-gguf' };
  if (account && !isKaggleId(account)) return { warm: 'colab' }; // a Colab runtime keeps its model loaded itself
  const same = (e) => e && ['ready', 'starting'].includes(e.state) && !e.stopWhenReady && !e.retiring && e.entry.hf === entry.hf && e.entry.file === entry.file;
  // a chat can still have an account picked that was switched off since: warm on Auto instead
  const picked = account && !['disabled', 'paused'].includes(scheduler.health(account)) ? kname(account) : null;
  if (picked ? same(live.engineFor(picked)) : live.list().some((e) => same(live.engineFor(e.username)))) return { warm: 'already' };
  const key = `${entry.id}|${picked || ''}`;
  if (Date.now() - (warmTried.get(key) || 0) < 120_000) return { warm: 'recent' };
  warmTried.set(key, Date.now());
  const username = picked || liveTarget(entry, false);
  if (!username) return { warm: 'no-gpu' };
  // never take a GPU away from a reply in progress
  const cur = live.engineFor(username);
  if (cur && ['ready', 'starting'].includes(cur.state) && cur.busy > 0) return { warm: 'busy' };
  await live.start(username, entry);
  pushState();
  return { warm: 'starting', account: `kaggle:${username}` };
}

/**
 * Libraries and models saved on Kaggle ahead of time (CPU-only notebooks: no GPU quota), so a GPU session
 * skips installing and downloading: the AI libraries, the default chat model, the shared model and every
 * agent's pinned model, on each switched-on Kaggle account. They wait their turn (one at a time per account).
 */
function prepareCaches() {
  const models = gatewayConfig().models;
  const ids = new Set([defaultChatModel(), sharedModelId(), ...Object.values((modelPinsRef && modelPinsRef.pins()) || {}).map((p) => p && p.primary && p.primary.id)].filter(Boolean));
  const entries = [...ids].map((id) => models.find((m) => m.id === id && m.engine === 'gguf')).filter(Boolean);
  for (const k of kaggle.accounts()) {
    if (k.status === 'invalid' || scheduler.disabled().has(k.id)) continue;
    for (const m of entries) kaggle.ensureCache(k.username, { hf: m.hf, file: m.file, needGb: m.needGb }, { defer: true }).catch(() => {});
  }
}

/** Gateway hook: answers a GGUF chat through a live engine, starting one first if needed. null = not handled. */
async function liveChat({ entry, payload, requestId, allowFailover = false, account = null }) {
  // a Colab account picked for this chat: no live engine (the Colab runtime keeps the model loaded itself)
  if (account && !isKaggleId(account)) return null;
  if (!account && gpuPool && live && gpuPool.activeFor(entry)) return poolChat({ entry, payload, requestId });
  if (!live || !live.config.enabled) return null;
  // the Kaggle GPU you picked: its engine (started now if needed); otherwise the least busy engine with this model
  const picked = account ? kname(account) : null;
  if (picked && !kaggle.store.get(picked)) throw Object.assign(new Error(`The GPU you picked (Kaggle · ${picked}) is no longer added.`), { status: 400 });
  let e = picked ? (() => { const x = live.engineFor(picked); return x && x.state === 'ready' && x.url && x.entry.hf === entry.hf && x.entry.file === entry.file ? x : null; })() : live.endpointFor(entry);
  const t0 = Date.now();
  if (!e) {
    const username = picked || liveTarget(entry, allowFailover);
    if (!username) return null;
    const ctrl = new AbortController();
    if (requestId) liveWaits.set(requestId, ctrl);
    try {
      await live.start(username, entry);
      liveActivity(requestId, username, 'queued', 'Starting a Kaggle GPU machine', 'First message only: the model stays loaded afterwards, so the next replies start right away.', t0);
      e = await live.waitReady(username, {
        signal: ctrl.signal,
        onStage: (s) => liveActivity(requestId, username, 'running', s, 'Only this first message waits; later replies stream instantly.', t0),
      });
    } finally {
      liveWaits.delete(requestId);
    }
  }
  liveActivity(requestId, e.username, 'running', 'Writing the answer', 'Streaming straight from the GPU (live engine).', t0);
  try {
    return await live.complete(e, payload, {
      requestId,
      onText: (text) => {
        if (requestId) {
          liveText.set(requestId, withPrefix(requestId, text));
          send('chatStream', { requestId, text: withPrefix(requestId, text), account: `kaggle:${e.username}` });
        }
      },
    });
  } finally {
    liveActivity(requestId, e.username, 'done', 'Done', '', t0);
    setTimeout(() => liveText.delete(requestId), 60_000);
    pushState();
  }
}

/** Chat through the GPU pool (one model spread over several accounts' GPUs); waits while it starts. */
async function poolChat({ entry, payload, requestId }) {
  const t0 = Date.now();
  const show = (status, stage, detail = '') => {
    if (!requestId) return;
    send('activity', { jobId: `pool-${requestId}`, requestId, title: 'Chat · GPU pool', account: 'GPU pool', status, created: t0, steps: ['Starting the pooled GPUs', 'Loading the model across them', 'Writing the answer'], step: status === 'done' ? 3 : /Writing/.test(stage) ? 2 : /Load|Main machine|Ready/.test(stage) ? 1 : 0, stage, detail, progress: null, tokens: 0, elapsed: Math.round((Date.now() - t0) / 1000), tail: [] });
  };
  let e = gpuPool.endpointFor(entry);
  if (!e) {
    const ctrl = new AbortController();
    if (requestId) liveWaits.set(requestId, ctrl);
    try {
      e = await gpuPool.waitReady(entry, { signal: ctrl.signal, onStage: (s) => show('running', s, 'The model is spread over several GPU accounts; the first load takes a while.') });
    } finally {
      liveWaits.delete(requestId);
    }
  }
  show('running', 'Writing the answer', 'Streaming from the GPU pool (slower per word than one machine).');
  try {
    const out = await live.complete(e, payload, {
      requestId,
      onText: (text) => {
        if (requestId) {
          liveText.set(requestId, withPrefix(requestId, text));
          send('chatStream', { requestId, text: withPrefix(requestId, text), account: 'GPU pool' });
        }
      },
    });
    return { ...out, account: 'GPU pool' };
  } finally {
    show('done', 'Done');
    setTimeout(() => liveText.delete(requestId), 60_000);
    pushState();
  }
}

/** Adds a GGUF model to the chat models (or returns the id it already has). */
function addGatewayModel(entry) {
  const g = { ...(settings.get('gateway') || {}) };
  const models = Array.isArray(g.models) && g.models.length ? g.models : DEFAULT_MODELS;
  const have = models.find((x) => x.engine === 'gguf' && x.hf === entry.hf && x.file === entry.file);
  const pinned = { ...(entry.revision ? { revision: entry.revision } : {}), ...(entry.sha256 ? { sha256: entry.sha256 } : {}), ...(entry.license ? { license: entry.license } : {}) };
  if (have) {
    // a pinned revision / hash is recorded on the existing entry
    if (Object.keys(pinned).some((k) => have[k] !== pinned[k])) {
      g.models = models.map((x) => (x === have ? { ...x, ...pinned } : x));
      settings.set({ gateway: g });
      pushState();
    }
    return have.id;
  }
  const base = String(entry.id || require('path').basename(entry.file).replace(/-\d{5}-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, ''));
  let id = base;
  for (let i = 2; models.some((x) => x.id === id); i++) id = `${base}-${i}`;
  g.models = [{ id, type: 'chat', engine: 'gguf', hf: entry.hf, file: entry.file, source: entry.source || 'hub', needGb: entry.needGb || null, ...pinned }, ...models];
  settings.set({ gateway: g });
  pushState();
  return id;
}
let setupRunner = null;
let modelPinsRef = null; // the model registry (pinned models per agent, measured speeds)
const oomModels = new Map(); // model id -> when it last ran out of GPU memory (Auto picks a smaller one for 6 h)
/**
 * "All agents share one model": the chat model every text agent uses (one download, one loaded engine).
 * The model chosen on the Agents page, else the General assistant's pinned model. null = switched off.
 */
/**
 * The model to use when nothing more specific is chosen (a chat with no model yet, studios, documents,
 * designs). It used to be "the first chat model in the list" — the small built-in Transformers model —
 * which can't stay loaded, so every message started a new GPU session and reloaded it. Now, in order:
 * the shared model → the General assistant's pinned model → a model already loaded on a GPU → the setup's
 * model → the best GGUF model that fits (GGUF models stay loaded in the live engine) → the first chat model.
 */
function defaultChatModel() {
  const chat = gatewayConfig().models.filter((m) => m.type === 'chat');
  const has = (id) => id && chat.some((m) => m.id === id);
  const shared = sharedModelId();
  if (shared) return shared;
  const gen = modelPinsRef && modelPinsRef.get('general');
  if (gen && gen.primary && has(gen.primary.id)) return gen.primary.id;
  const ready = (live ? live.list() : []).find((e) => e.state === 'ready');
  const loaded = ready && chat.find((m) => `${m.hf}/${m.file}` === ready.model);
  if (loaded) return loaded.id;
  const setupModel = (settings.get('setup') || {}).model;
  if (has(setupModel)) return setupModel;
  const R = require('./modelRouter');
  const gguf = chat.filter((m) => m.engine === 'gguf' && R.paramsOf(m) >= 3);
  const best = gguf.length ? R.rank(gguf, { contextOf, kaggleReady: 1, kaggleGb: 30, colabReady: 1, colabGb: COLAB_GPU_GB, measured: (m) => (m.hf && modelPinsRef ? modelPinsRef.measured(m.hf, m.file) : null) }, { task: 'chat' }).pick : null;
  return (best && best.id) || (chat[0] || {}).id || null;
}

/** Runtime efficiency over the last 7 days (prompts, GPU sessions, model loads, downloads, cache hits). */
let runtimeStatsCache = { at: 0, value: null };
function runtimeStatsView() {
  if (Date.now() - runtimeStatsCache.at < 60_000) return runtimeStatsCache.value; // the window asks often; logs change slowly
  try {
    runtimeStatsCache = { at: Date.now(), value: require('./runtimeStats').summarize(jobs(), (settings && settings.get('liveCounters')) || {}, { isKaggle: isKaggleId }) };
  } catch (_) {
    runtimeStatsCache = { at: Date.now(), value: null };
  }
  return runtimeStatsCache.value;
}

function sharedModelId() {
  const s = settings.get('sharedModel') || {};
  if (!s.on) return null;
  const chat = gatewayConfig().models.filter((m) => m.type === 'chat');
  const gen = modelPinsRef && modelPinsRef.get('general');
  for (const id of [s.model, gen && gen.primary && gen.primary.id]) if (id && chat.some((m) => m.id === id)) return id;
  return null;
}
const pushState = () => send('state', publicState());

function notice(evt) {
  const e = { at: Date.now(), ...evt };
  const log = [e, ...(settings.get('switchLog') || [])].slice(0, 60);
  settings.set({ switchLog: log });
  send('notice', e);
}

// ------------------------------------------------------------------ jobs
function jobs() {
  return history.get('jobs');
}
function upsertJob(rec) {
  const list = jobs();
  const i = list.findIndex((j) => j.id === rec.id);
  if (i >= 0) list[i] = rec;
  else list.unshift(rec);
  if (list.length > 500) list.length = 500;
  history.flushSoon(); // a running job changes every few seconds: the whole file isn't rewritten each time
}
function findJob(id) {
  return jobs().find((j) => j.id === id);
}
async function cancelJobRecord(rec) {
  if (!rec || TERMINAL.has(rec.status)) return;
  await backendFor(jobAccount(rec)).cancel(rec);
  if (rec.kaggle) upsertJob(rec);
  schedulePoll(300);
}
/** Jobs from v1.0 have no `account`; they belong to whoever owned the single bridge. */
function jobAccount(rec) {
  if (rec.account) return rec.account;
  const owner = Object.entries(settings.get('bridges') || {}).find(([, b]) => b && b.jobsFolderId)?.[0];
  return owner || accounts.activeEmail;
}

function previewsFor(rec) {
  return (rec.outputs || [])
    .filter((o) => /^image\/(png|jpeg|gif|webp)$/.test(o.mime || '') && o.size <= PREVIEW_MAX_BYTES && fs.existsSync(o.path))
    .slice(0, 8)
    .map((o) => ({ name: o.name, dataUrl: `data:${o.mime};base64,${fs.readFileSync(o.path).toString('base64')}` }));
}

function forRenderer(rec, withPreviews = false) {
  const out = { ...rec, account: jobAccount(rec), log: liveLogs.get(rec.id) ?? rec.log ?? '' };
  if (withPreviews) out.previews = previewsFor(rec);
  return out;
}

/**
 * Opens a Google page as a specific account. Going through Google's account chooser first means
 * the browser is signed in to *that* account before Colab/Drive loads; opening the Colab URL directly
 * fails with "invalid authentication credentials" when the account isn't signed in to the browser.
 */
function asAccountUrl(email, url) {
  const target = `${url}${url.includes('?') ? '&' : '?'}authuser=${encodeURIComponent(email)}`;
  return `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(email)}&continue=${encodeURIComponent(target)}`;
}

function maybeOpenNotebook(email) {
  if (isKaggleId(email)) return; // Kaggle sessions start by themselves
  if (!scheduler.config.openNotebookOnSwitch) return;
  const h = scheduler.health(email);
  if (h === 'ready' || h === 'busy') return;
  const last = notebookOpened.get(email) || 0;
  if (Date.now() - last < 10 * 60_000) return;
  const info = bridgeFor(email).info;
  if (!info) return;
  notebookOpened.set(email, Date.now());
  shell.openExternal(asAccountUrl(email, info.notebookUrl)).catch(() => {});
  notice({ kind: 'info', email, message: `Opened the Colab notebook of ${email}. Click Runtime → Run all there to bring it online.` });
}

/** Chooses the account for a new job. */
const COLAB_GPU_GB = 14.5; // usable memory of a free Colab T4
const KAGGLE_GPU_GB = 29; // Kaggle T4 ×2

/**
 * Accounts a job can't run on: Kaggle jobs carry input files inside the script (≤ 8 MB), and a model
 * needing more GPU memory than one Colab T4 has only fits Kaggle's two T4s.
 */
/**
 * The provider chosen in setup (Colab or Kaggle) is the one used. The other provider's accounts are used
 * only with your consent: "switch automatically" in setup, or "allow for this message" (spec.allowFailover).
 */
function providerExcluded(spec = {}) {
  const s = settings.get('setup') || {};
  if (!s.provider || s.failover === 'auto' || spec.allowFailover) return [];
  return s.provider === 'kaggle' ? accounts.accounts.map((a) => a.email) : kaggle.accounts().map((a) => a.id);
}
const PROVIDER_NAME = { kaggle: 'Kaggle', colab: 'Colab' };

function ineligibleFor(spec) {
  const out = [...providerExcluded(spec)];
  const size = (spec.inputs || []).reduce((n, p) => n + (fs.existsSync(p) ? fs.statSync(p).size : 0), 0);
  if (size > KAGGLE_MAX_INPUT) out.push(...kaggle.accounts().map((a) => a.id));
  const need = Number(spec.needGb) || 0;
  if (need > COLAB_GPU_GB) out.push(...accounts.accounts.map((a) => a.email));
  if (need > KAGGLE_GPU_GB) out.push(...kaggle.accounts().map((a) => a.id));
  return [...new Set(out)];
}

function chooseAccount(requested, exclude = []) {
  if (requested && requested !== AUTO) {
    if (isKaggleId(requested) ? !kaggle.accounts().some((a) => a.id === requested) : !accounts.get(requested)) throw new Error(`${requested} is not connected.`);
    return requested;
  }
  const p = scheduler.pick({ preferred: accounts.activeEmail || scheduler.order()[0], exclude });
  if (!p) {
    // nothing on your provider: say so and ask, instead of switching to the other one by itself
    const blocked = providerExcluded();
    if (blocked.length) {
      const other = scheduler.pick({ preferred: scheduler.order()[0], exclude: exclude.filter((x) => !blocked.includes(x)) });
      const s = settings.get('setup') || {};
      const mine = PROVIDER_NAME[s.provider] || 'Your provider';
      const alt = s.provider === 'kaggle' ? 'Colab' : 'Kaggle';
      throw new Error(`${mine} is not available right now: every ${mine} account is busy, out of GPU quota or not set up. Your message is kept. Retry later${other ? `, or allow ${alt} for this message` : ''}.`);
    }
    const anyOn = allAccountIds().some((id) => !scheduler.disabled().has(id));
    const pausedN = Object.keys(scheduler.paused()).length;
    if (anyOn && pausedN) throw new Error(`No GPU is free right now: ${pausedN} account${pausedN > 1 ? 's are' : ' is'} busy or unavailable and checked again every few minutes. Your message is kept; retry soon, or open GPU Cloud to see why.`);
    throw new Error(anyOn ?'No account can run this job right now: every selected account is exhausted, needs reconnecting, or has no runtime set up.' : 'No GPU provider is selected. Click the GPU selector above the chat and tick at least one account.');
  }
  return p.email;
}

function allAccountIds() {
  return [...accounts.accounts.map((a) => a.email), ...kaggle.accounts().map((a) => a.id)];
}

/** Sends the Activity panel what a job is doing (stage, progress, last log lines). */
function emitActivity(rec, r, email) {
  const isK = isKaggleId(email);
  const status = (r && r.status) || rec.status;
  const st = jobStage({
    status,
    kaggle: isK,
    kagglePhase: rec.kaggle && rec.kaggle.phase,
    kaggleCached: !!(rec.kaggle && rec.kaggle.cached),
    kaggleNote: isK ? kagglePauseNote(email) : '',
    kaggleWait: isK && rec.kaggle ? rec.kaggle.note || null : null,
    log: (r && r.log) || liveLogs.get(rec.id) || '',
    startedAt: rec.startedAt || (r && r.started_at ? r.started_at * 1000 : null) || (status === 'queued' ? rec.createdAt : null),
  });
  const hb = !isK ? heartbeats[email] || {} : {};
  const init = require('./initStages').initState((r && r.log) || liveLogs.get(rec.id) || '', {
    provider: isK ? 'kaggle' : 'colab',
    status,
    authRequired: !isK && status === 'queued' && hb.state !== 'online', // Colab: a person has to start the notebook
    waiting: status === 'queued' ? st.stage : null,
    error: status === 'error' ? st.detail || rec.error || null : null,
  });
  send('activity', { jobId: rec.id, requestId: rec.requestId || null, title: rec.title, account: email, status, created: rec.createdAt, ...st, init });
  const hook = activityHooks.get(rec.id);
  if (hook) hook(st);
}
const activityHooks = new Map(); // job id -> callback(stage) (setup wizard shows the live stage)
function kagglePauseNote(id) {
  const k = kaggle.accounts().find((a) => a.id === id);
  return k && k.rateLimitedFor > 0 ? `Kaggle has paused API access; ${k.rateLimitedFor} s` : '';
}

const lastModelOn = new Map(); // Colab account -> { key, session } of the model its GPU process holds
const chatRequests = new Map(); // chat request id -> job id (live text + Stop)
const streamSent = new Map(); // job id -> length of streamed text already sent to the window

async function submitJob(spec) {
  const email = chooseAccount(spec.account, ineligibleFor(spec));
  if (!usable(email)) throw new Error(`Reconnect ${email} first.`);
  const s = {
    title: String(spec.title || '').slice(0, 200),
    code: String(spec.code || ''),
    requirements: (spec.requirements || []).map(String).filter((x) => x.trim()).slice(0, 50),
    inputs: (spec.inputs || []).map(String).filter((p) => fs.existsSync(p)),
    fresh: !!spec.fresh,
    template: spec.template ? String(spec.template) : null,
    source: spec.source || { type: 'user' },
    ggufModel: spec.ggufModel || null,
  };
  // Colab keeps one Python process per runtime; GPU memory of a previous model isn't always released
  // inside it. Switching to a different model therefore starts a fresh process (frees the whole GPU).
  if (spec.modelKey && !isKaggleId(email)) {
    const hb = heartbeats[email] || {};
    const last = lastModelOn.get(email);
    if (last && last.session === hb.session && last.key !== spec.modelKey) s.fresh = true;
  }
  const rec = await backendFor(email).submit(s);
  rec.auto = !spec.account || spec.account === AUTO;
  if (Number(spec.needGb) > 0) rec.needGb = Number(spec.needGb);
  if (spec.modelKey) rec.modelKey = spec.modelKey;
  if (spec.ggufModel && !rec.gguf) rec.ggufModel = spec.ggufModel;
  if (spec.requestId) {
    rec.requestId = spec.requestId;
    chatRequests.set(spec.requestId, rec.id);
  }
  rec.attempts = [];
  upsertJob(rec);
  send('job', forRenderer(rec));
  emitActivity(rec, null, email);
  if (scheduler.health(email) !== 'ready' && scheduler.health(email) !== 'busy') maybeOpenNotebook(email);
  schedulePoll(400);
  return rec;
}

/** Re-sends a job to another account (same local job id, new Drive files). */
async function moveJob(rec, to, reason) {
  const from = jobAccount(rec);
  const old = { ...rec, drive: rec.drive ? { ...rec.drive } : null, kaggle: rec.kaggle ? { ...rec.kaggle } : undefined };
  const spec = { title: rec.title, code: rec.code, requirements: rec.requirements, inputs: (rec.inputPaths || []).filter((p) => fs.existsSync(p)), fresh: rec.fresh, template: rec.template, source: rec.source, ggufModel: rec.gguf || rec.ggufModel || null };
  const fresh = await backendFor(to).submit(spec, rec.id);
  Object.assign(rec, { account: to, backend: fresh.backend || 'colab', drive: fresh.drive || null, kaggle: fresh.kaggle, status: 'queued', startedAt: null, error: null, queuedAt: Date.now() });
  if (!fresh.kaggle) delete rec.kaggle;
  rec.attempts = [...(rec.attempts || []), { account: from, reason, at: Date.now() }];
  liveLogs.delete(rec.id);
  upsertJob(rec);
  // Withdraw and tidy the old attempt (best effort; the old runtime may already be gone).
  if (!isKaggleId(from) && old.drive) {
    bridgeFor(from)
      .cancel({ ...old, status: 'queued' })
      .catch(() => {})
      .finally(() => bridgeFor(from).cleanup(old).catch(() => {}));
  }
  const switched = accounts.activeEmail === from && from !== to && !isKaggleId(to);
  if (switched) accounts.setActive(to);
  notice({ kind: 'switch', from, to, job: rec.id, title: rec.title, reason, switchedActive: switched });
  maybeOpenNotebook(to);
  send('job', forRenderer(rec));
  pushState();
}

/** After a failure: try the next account. Returns true if the job was moved. */
async function failover(rec, failure) {
  const cfg = scheduler.config;
  if (!cfg.autoSwitch) return false;
  const from = jobAccount(rec);
  if (failure.kind === 'no_gpu' || failure.kind === 'lost') {
    const hb = allHeartbeats()[from] || {};
    const kq = isKaggleId(from) ? (kaggle.accounts().find((a) => a.id === from) || {}).quota : null;
    const m = scheduler.markExhausted(from, failure.reason, hb.session, kq && kaggle.quotaExhausted(kname(from)) ? kq.refreshAt : undefined);
    notice({ kind: 'exhausted', email: from, reason: failure.reason, until: m.until });
  }
  const tried = [...new Set([...(rec.attempts || []).map((a) => a.account), from])];
  if (tried.length >= allAccountIds().length) return false;
  const next = scheduler.pick({ preferred: from, exclude: [...tried, ...ineligibleFor({ inputs: rec.inputPaths, needGb: rec.needGb })] });
  if (!next) return false;
  await moveJob(rec, next.email, failure.reason);
  return true;
}

let polling = false;
let pollTimer = null;
function schedulePoll(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollJobs, ms);
}

async function pollJobs() {
  if (polling) return;
  polling = true;
  try {
    for (const rec of jobs().filter((j) => !TERMINAL.has(j.status))) {
      const email = jobAccount(rec);
      if (!usable(email)) continue; // account removed or needs reconnect: rebalance() moves queued jobs
      const bridge = backendFor(email);
      let r;
      try {
        r = await bridge.poll(rec);
      } catch (e) {
        if (e.status === 404) {
          await finalize(rec, { status: 'error', error: 'The job files were deleted from Google Drive.' }, bridge);
          send('job', forRenderer(rec));
        }
        continue;
      }
      if (r.log !== undefined) liveLogs.set(rec.id, r.log);
      emitActivity(rec, r, email);
      if (rec.requestId && r.log) {
        // Show the reply as it is written.
        const text = streamedText(r.log, streamPrefix.has(rec.requestId));
        if (text.length !== (streamSent.get(rec.id) || 0)) {
          streamSent.set(rec.id, text.length);
          send('chatStream', { requestId: rec.requestId, text: withPrefix(rec.requestId, text), account: email });
        }
      }
      if (r.status === 'running' && !rec.startedAt) rec.startedAt = r.started_at ? r.started_at * 1000 : Date.now();

      if (rec.kaggle) upsertJob(rec); // persist Kaggle phase changes (pushed, started…)
      const hb = allHeartbeats()[email] || {};
      if (r.status === 'running' && !isKaggleId(email)) {
        // Same account's runtime came back in a new session -> the job died with the old one.
        if (hb.online && hb.session && r.session && hb.session !== r.session) {
          Object.assign(r, { status: 'error', error: 'The Colab runtime restarted while this job was running.' });
        } else if ((hb.state === 'offline' || hb.state === 'stopped') && hb.ageMs > RUNNING_LOST_MS) {
          Object.assign(r, { status: 'error', error: 'The Colab runtime disconnected while this job was running.' });
        }
      }

      if (r.status === 'error' && r.status !== rec.status) {
        const failure = classifyFailure(r);
        if (failure) {
          try {
            if (await failover(rec, failure)) continue;
          } catch (e) {
            r.error = `${r.error || ''}\nAutomatic switch failed: ${e.message}`;
          }
          if (scheduler.config.autoSwitch) r.error = `${r.error || failure.reason}\nNo other account was available to retry on.`;
        }
      }

      if (TERMINAL.has(r.status)) {
        await finalize(rec, r, bridge);
      } else if (r.status !== rec.status) {
        rec.status = r.status;
        upsertJob(rec);
      }
      send('job', forRenderer(rec, TERMINAL.has(rec.status)));
    }
  } finally {
    polling = false;
    schedulePoll(waiters.size ? JOB_POLL_FAST_MS : JOB_POLL_MS);
  }
}

async function finalize(rec, r, bridge) {
  const acct = jobAccount(rec);
  if (!isKaggleId(acct)) {
    // Remember what the Colab GPU process now holds (any job may have loaded a model there).
    const session = (heartbeats[acct] || {}).session;
    if (rec.modelKey) lastModelOn.set(acct, { key: rec.modelKey, session });
    else if (rec.fresh) lastModelOn.delete(acct);
  }
  const dir = path.join(settings.get('outputDir'), rec.id);
  let outputs = [];
  try {
    outputs = saveOutputs(dir, r, rec);
  } catch (e) {
    r.error = `${r.error ? `${r.error}\n` : ''}Could not save outputs: ${e.message}`;
  }
  const log = r.log || '';
  if (r.status === 'error' && !r.error) {
    // The bridge only records Python's traceback in the log: surface its last line ("RuntimeError: …").
    const lines = log.split('\n').map((l) => l.trim()).filter(Boolean);
    const last = [...lines].reverse().find((l) => /^[\w.]+(Error|Exception|Exit)\b.*?:/.test(l)) || lines[lines.length - 1];
    r.error = last ? last.slice(0, 500) : 'The job failed without an error message.';
  }
  Object.assign(rec, {
    account: jobAccount(rec),
    status: r.status,
    error: r.error || null,
    startedAt: rec.startedAt || (r.started_at ? r.started_at * 1000 : null),
    finishedAt: r.finished_at ? r.finished_at * 1000 : Date.now(),
    log: log.length > HISTORY_LOG_CHARS ? `…(full log in _log.txt)\n${log.slice(-HISTORY_LOG_CHARS)}` : log,
    outputs,
    outputsSkipped: r.outputs_skipped || [],
    outputDir: dir,
  });
  emitActivity(rec, { status: rec.status, log }, rec.account);
  liveLogs.delete(rec.id);
  upsertJob(rec);
  const w = waiters.get(rec.id);
  if (w) {
    waiters.delete(rec.id);
    w(rec);
  }
  if (settings.get('deleteDriveFiles')) bridge.cleanup(rec).catch(() => {});
}

/** Moves queued jobs off accounts whose runtime is exhausted/offline when another account is ready. */
async function rebalance() {
  const cfg = scheduler.config;
  if (!cfg.autoSwitch) return;
  for (const rec of jobs().filter((j) => j.status === 'queued')) {
    if (rec.kaggle && rec.kaggle.phase === 'pushed') continue; // already started on Kaggle
    const email = jobAccount(rec);
    if (!scheduler.shouldLeave(email)) continue;
    const waited = Date.now() - (rec.queuedAt || rec.createdAt);
    const health = scheduler.health(email);
    const hard = ['exhausted', 'no_gpu', 'reconnect', 'missing', 'not_setup', 'disabled', 'paused'].includes(health);
    if (!hard && waited < cfg.queueMoveSeconds * 1000) continue;
    const tried = [...new Set([...(rec.attempts || []).map((a) => a.account), email])];
    const next = scheduler.pick({ preferred: email, exclude: [...tried, ...ineligibleFor({ inputs: rec.inputPaths, needGb: rec.needGb })] });
    if (!next || next.waiting) continue; // only move to a runtime that is actually online
    if (usable(email) && !isKaggleId(email)) {
      try {
        const r = await bridgeFor(email).poll(rec);
        if (r.status !== 'queued') continue; // picked up meanwhile
      } catch (_) {
        /* old account unreachable: move anyway */
      }
    }
    try {
      const why = { exhausted: 'GPU exhausted', no_gpu: 'runtime has no GPU', reconnect: 'account needs reconnecting', offline: 'runtime offline' }[health] || health;
      await moveJob(rec, next.email, `Moved from a queue that was not moving (${why}).`);
    } catch (e) {
      notice({ kind: 'error', message: `Could not move job ${rec.id}: ${e.message}` });
    }
  }
}

/** Checks the Colab runtime of every connected account (each account can run its own runtime). */
async function pollHeartbeats() {
  for (const email of Object.keys(heartbeats)) if (!accounts.get(email)) delete heartbeats[email];
  await Promise.all(
    accounts.accounts.map(async (a) => {
      const bridge = bridgeFor(a.email);
      if (!bridge.info) heartbeats[a.email] = { state: 'not_setup' };
      else if (a.needsReconnect) heartbeats[a.email] = { state: 'unknown' };
      else {
        try {
          heartbeats[a.email] = await bridge.heartbeat();
        } catch (e) {
          heartbeats[a.email] = { state: 'error', error: e.message };
        }
      }
    })
  );
  applyKaggleQuota();
  for (const ev of scheduler.refresh()) notice({ kind: ev.type, email: ev.email, reason: ev.reason });
  // If the active account just became unusable, make the best available account active.
  const act = accounts.activeEmail;
  if (act && scheduler.config.autoSwitch && ['exhausted', 'no_gpu'].includes(scheduler.health(act))) {
    // Only a Google account can be the "active" one (Kaggle accounts take jobs automatically anyway).
    const next = scheduler.pick({ preferred: act, exclude: [act, ...kaggle.accounts().map((k) => k.id)] });
    if (next && !next.waiting && !isKaggleId(next.email)) {
      accounts.setActive(next.email);
      notice({ kind: 'switch', from: act, to: next.email, reason: scheduler.exhausted(act)?.reason || 'GPU exhausted', switchedActive: true });
    }
  }
  send('heartbeats', { ...heartbeats });
  pushState();
  rebalance().catch(() => {});
  try {
    manageStandby();
  } catch (_) {
    /* best effort */
  }
  if (gpuGuard) gpuGuard.check().then((acted) => acted.length && pushState()).catch(() => {});
}

// ------------------------------------------------------------------ local API for Windows apps
function runApiJob(spec) {
  return new Promise((resolve, reject) => {
    submitJob({ ...spec, account: AUTO })
      .then((rec) => {
        let timer = null;
        const started = Date.now();
        const check = () => {
          // a job that is running is never cut off (long replies); lost runtimes end their jobs themselves
          const cur = findJob(rec.id);
          if (cur && cur.status === 'running' && Date.now() - started < API_JOB_MAX_MS) return (timer = setTimeout(check, 60_000));
          waiters.delete(rec.id);
          const e = new Error('Timed out waiting for Colab (30 min). Is a Colab runtime online?');
          e.status = 504;
          reject(e);
        };
        timer = setTimeout(check, API_JOB_TIMEOUT_MS);
        waiters.set(rec.id, (done) => {
          clearTimeout(timer);
          resolve(done);
        });
        schedulePoll(300);
      })
      .catch((e) => {
        e.status = e.status || 503;
        reject(e);
      });
  });
}

function outputFile(rec, name) {
  const o = (rec.outputs || []).find((x) => x.name === name);
  return o && fs.existsSync(o.path) ? o.path : null;
}

/** Is there a Colab runtime that can take a job right now? (otherwise the LM Studio fallback answers) */
function colabAvailable() {
  const p = scheduler.pick({ preferred: accounts.activeEmail });
  return !!p && !p.waiting;
}

async function applyGateway() {
  const cfg = gatewayConfig();
  if (gateway.running && (!cfg.enabled || gateway.port !== cfg.port)) await gateway.stop();
  if (cfg.enabled && !gateway.running) await gateway.start();
  // Another program (for example another AI app) has the port: move to the next free one and remember it,
  // so chat keeps working without the user picking a port.
  if (cfg.enabled && !gateway.running && gateway.lastErrorCode === 'EADDRINUSE') {
    const from = cfg.port;
    for (let p = from + 1; p <= from + 20 && !gateway.running; p++) {
      settings.set({ gateway: { ...(settings.get('gateway') || {}), port: p } });
      await gateway.start();
      if (gateway.running) console.log(`[gateway] port ${from} is used by another program; using ${p}`);
      else if (gateway.lastErrorCode !== 'EADDRINUSE') break;
    }
  }
  await applyCompat();
  pushState();
}

/** Serves Colab on LM Studio's port, but only while LM Studio's own server is not using it. */
async function applyCompat() {
  const lc = lmstudio.config;
  const want = gatewayConfig().enabled && lc.compatPort;
  const lmPort = Number(new URL(lc.serverUrl).port || 1234);
  if (compatGateway.running && (!want || compatGateway.port !== lc.compatPortNumber)) await compatGateway.stop();
  compatError = null;
  if (!want) return;
  if (lc.compatPortNumber === gatewayConfig().port) {
    compatError = 'The LM Studio-compatible port must differ from the main API port.';
    return;
  }
  if (!compatGateway.running) {
    if (lmPort === lc.compatPortNumber && lmstudio.server.running) {
      compatError = `LM Studio’s own server is running on port ${lmPort}, so apps there already reach LM Studio. Stop LM Studio’s server or pick another port to serve Colab on it.`;
      return;
    }
    const st = await compatGateway.start();
    if (!st.running) compatError = st.error;
  }
}

/** The gateway's model entry for a local Bionic / LM Studio file, if it is offered. */
function servedEntryFor(m) {
  return gatewayConfig().models.find((x) => x.engine === 'gguf' && x.hf === m.hfRepo && x.file === m.file) || null;
}

/**
 * Offers a downloaded Bionic / LM Studio model on Colab/Kaggle. With strict (a click), problems throw;
 * otherwise (automatic) they're returned as {skipped}.
 */
async function serveLocalModel(m, { strict = false } = {}) {
  const fail = (msg) => {
    if (strict) throw new Error(msg);
    return { skipped: msg };
  };
  if (m.helper) return fail(`${m.id}: ${m.helper}`);
  if (m.fit && m.fit.fit === 'none') return fail(`${m.id} needs about ${Math.round(m.fit.needGb)} GB of GPU memory, more than free Colab or Kaggle GPUs have. Pick a smaller quantization (e.g. Q4_K_M or IQ3) in Bionic / LM Studio.`);
  const existing = servedEntryFor(m);
  if (existing) return { entry: existing, warning: null };
  const hf = await checkOnHuggingFace(m);
  if (!hf.ok && !strict) return { skipped: `${m.id}: ${hf.reason}` };
  const g = { ...(settings.get('gateway') || {}) };
  const models = Array.isArray(g.models) && g.models.length ? g.models : DEFAULT_MODELS;
  const base = toGatewayModel(m);
  let id = base.id;
  for (let i = 2; models.some((x) => x.id === id); i++) id = `${base.id}-${i}`;
  const entry = { ...base, id };
  g.models = [entry, ...models];
  settings.set({ gateway: g });
  return { entry, warning: hf.ok ? null : `${m.id}: ${hf.reason}. It was added, but the GPU runtime may not be able to download it.` };
}

function unserveLocalModel(m) {
  const g = { ...(settings.get('gateway') || {}) };
  g.models = (Array.isArray(g.models) && g.models.length ? g.models : DEFAULT_MODELS).filter((x) => !(x.engine === 'gguf' && x.hf === m.hfRepo && x.file === m.file));
  settings.set({ gateway: g });
}

const preloaded = new Set(); // `${account}|${session}|${model}` already warmed up
const pendingPreload = new Map(); // model id -> entry, waiting for a ready Colab runtime
let lastLoaded = new Set();
let syncing = false;

/**
 * Keeps Colab Connect in step with Bionic / LM Studio:
 *  - every newly downloaded model is offered on Colab/Kaggle automatically (autoAdd);
 *  - a model you load in Bionic / LM Studio is offered too, and preloaded on a ready Colab GPU (preload),
 *    so your first message to it doesn't wait for the download.
 */
async function syncLocalModels() {
  if (syncing) return;
  syncing = true;
  try {
    const lc = lmstudio.config;
    const models = lmstudio.status().models || [];
    const seen = new Set(lc.seen || []);
    let changed = false;
    for (const m of models) {
      if (seen.has(m.path)) continue;
      seen.add(m.path);
      changed = true;
      if (!lc.autoAdd) continue;
      const r = await serveLocalModel(m);
      if (r.entry && !r.warning) notice({ kind: 'info', message: `New model from ${lmstudio.status().productName}: "${r.entry.id}" is ready to run on your GPU accounts (Chat page).` });
      else if (r.skipped && !m.helper) notice({ kind: 'info', message: `Not added automatically — ${r.skipped}` });
    }
    if (changed) lmstudio.setConfig({ seen: [...seen] });

    const loaded = lmstudio.loadedLocalModels();
    const nowLoaded = new Set(loaded.map((m) => m.path));
    for (const m of loaded) {
      if (lastLoaded.has(m.path)) continue; // only react when a model gets loaded
      const r = await serveLocalModel(m);
      if (!r.entry) continue;
      send('lmLoaded', { id: r.entry.id });
      if (lc.preload) preloadOnColab(r.entry);
    }
    lastLoaded = nowLoaded;
    if (lc.preload) for (const e of [...pendingPreload.values()]) if (loaded.some((m) => servedEntryFor(m) && servedEntryFor(m).id === e.id)) preloadOnColab(e);
  } catch (_) {
    /* best effort; next poll retries */
  } finally {
    syncing = false;
  }
}

/** Loads a GGUF model on a ready Colab runtime (tiny 1-token job) so the first real message is fast. */
function preloadOnColab(entry) {
  const ready = accounts.accounts.filter((a) => scheduler.health(a.email) === 'ready');
  const target = ready.find((a) => a.email === accounts.activeEmail) || ready[0];
  if (!target) {
    pendingPreload.set(entry.id, entry); // retried when a Colab runtime is ready
    return;
  }
  pendingPreload.delete(entry.id);
  warmColab(target.email, entry, `so it's ready when you chat`);
}

/**
 * Loads a GGUF model onto a Colab account's GPU with a 1-token job, once per runtime session,
 * unless that runtime already holds it or is working on something.
 */
function warmColab(email, entry, why = '') {
  if (!entry || entry.engine !== 'gguf' || isKaggleId(email)) return false;
  if (scheduler.health(email) !== 'ready') return false;
  const hb = heartbeats[email] || {};
  const modelKey = `gguf:${entry.hf}:${entry.file}`;
  const key = `${email}|${hb.session || ''}|${entry.id}`;
  if (preloaded.has(key)) return false;
  const last = lastModelOn.get(email);
  if (last && last.session === hb.session && last.key === modelKey) {
    preloaded.add(key); // already loaded there
    return false;
  }
  if (jobs().some((j) => j.account === email && !TERMINAL.has(j.status))) return false; // busy: try again later
  if (Number(entry.needGb) > COLAB_GPU_GB) return false; // doesn't fit a Colab T4
  preloaded.add(key);
  submitJob({
    title: `Warm up ${entry.id}`,
    modelKey,
    needGb: entry.needGb,
    ggufModel: { hf: entry.hf, file: entry.file, needGb: entry.needGb },
    account: email,
    code: ggufChatCode({ hf_model: entry.hf, gguf_file: entry.file, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, temperature: 0, stop: [] }),
    source: { type: 'preload', app: 'Colab Connect' },
  })
    .then(() => notice({ kind: 'info', message: `Loading "${entry.id}" onto the Colab GPU of ${email}${why ? ` ${why}` : ''}.` }))
    .catch(() => preloaded.delete(key));
  return true;
}

let lastChatModelId = null; // the model the user chats with (what we warm up / prepare)
function defaultChatEntry() {
  const ms = gatewayConfig().models.filter((m) => m.type === 'chat');
  return ms.find((m) => m.id === lastChatModelId) || ms.find((m) => m.engine === 'gguf') || ms[0] || null;
}

/** How much of an account's budget is used: Kaggle's real weekly quota, or Colab session time vs. the estimate. */
function usageRatio(id) {
  if (isKaggleId(id)) {
    const k = kaggle.accounts().find((a) => a.id === id);
    const q = k && k.quota && k.quota.gpu;
    return q && q.allowedSec ? (q.usedSec + q.reservedSec) / q.allowedSec : 0;
  }
  const hb = heartbeats[id] || {};
  if (hb.state !== 'online' || !hb.started_at) return 0;
  return (Date.now() / 1000 - hb.started_at) / (scheduler.config.colabSessionHours * 3600);
}

const standbyNotified = new Set(); // "current->next" pairs already announced
const standbyOpened = new Map(); // Colab account -> when we opened its notebook for standby

/**
 * Runs after every status check:
 *  - auto-warm: a runtime that just came online gets the default model loaded (no clicks needed);
 *  - standby: when the account serving you has used ~90% of its budget, the next account is made
 *    ready — Kaggle: the model gets cached there; Colab: its runtime is started (one click, Google's rule)
 *    and the model is loaded onto its GPU — so the switch is seamless.
 */
function manageStandby() {
  const cfg = scheduler.config;
  if (!cfg.autoSwitch && !cfg.autoWarm) return;
  const entry = defaultChatEntry();
  if (!entry) return;
  const pick = scheduler.pick({ preferred: accounts.activeEmail || scheduler.order()[0], exclude: ineligibleFor({ needGb: entry.needGb }) });
  const cur = pick && !pick.waiting ? pick.email : null;
  if (!cur) return;
  if (cfg.autoWarm) warmColab(cur, entry, 'automatically, so your first message is fast');
  if (!cfg.autoSwitch) return;

  const ratio = usageRatio(cur);
  if (ratio < cfg.prepareAt) return;
  const next = scheduler.pick({ preferred: cur, exclude: [cur, ...ineligibleFor({ needGb: entry.needGb })] });
  const pct = Math.round(ratio * 100);
  const pair = `${cur}->${next ? next.email : 'none'}`;
  const announce = (message) => {
    if (standbyNotified.has(pair)) return;
    standbyNotified.add(pair);
    notice({ kind: 'info', message });
  };
  const curName = cur.replace(/^kaggle:/, 'Kaggle ');
  if (!next) return announce(`${curName} has used about ${pct}% of its ${isKaggleId(cur) ? 'weekly GPU quota' : 'estimated session time'}, and no other selected account is available to take over. Add or tick another account (GPU selector).`);
  const nextName = next.email.replace(/^kaggle:/, 'Kaggle ');
  if (isKaggleId(next.email)) {
    if (entry.engine === 'gguf') kaggle.ensureCache(kname(next.email), { hf: entry.hf, file: entry.file, needGb: entry.needGb }).catch(() => {});
    return announce(`${curName} is at about ${pct}%: getting ${nextName} ready (caching "${entry.id}" there) for a seamless switch.`);
  }
  if (next.waiting) {
    // An offline Colab account: only a person can start its runtime. Open it once, early enough.
    const opened = standbyOpened.get(next.email) || 0;
    if (Date.now() - opened > 30 * 60_000 && bridgeFor(next.email).info) {
      standbyOpened.set(next.email, Date.now());
      shell.openExternal(asAccountUrl(next.email, bridgeFor(next.email).info.notebookUrl)).catch(() => {});
      notice({ kind: 'info', message: `${curName} is at about ${pct}% of its estimated Colab time. Opened the notebook of ${nextName}: click Runtime → Run all there once — Colab Connect then loads "${entry.id}" on it so the switch is seamless.` });
    }
    return;
  }
  if (warmColab(next.email, entry, `as the standby for ${curName} (${pct}% used)`)) announce(`Standby ready: "${entry.id}" is loading on ${nextName}, so it can take over from ${curName} without waiting.`);
}

async function pollLmStudio(rescan = false, system = false) {
  // While we serve LM Studio's port ourselves, pinging that port would only reach us.
  const lc = lmstudio.config;
  const lmPort = Number(new URL(lc.serverUrl).port || 1234);
  if (compatGateway.running && lmPort === compatGateway.port) {
    if (rescan) await lmstudio.refresh({ rescan: true, system });
    lmstudio.server = { running: false, shadowed: true };
  } else {
    await lmstudio.refresh({ rescan, system });
  }
  await applyCompat();
  await syncLocalModels();
  pushState();
}

/** One chat completion through the local API (Colab/Kaggle with automatic switching, Bionic fallback). */
/** The active Google account's Drive, for Connected apps (null when none is connected). */
function activeGoogle() {
  const email = accounts && accounts.activeEmail;
  const a = email && accounts.get(email);
  if (!a || a.needsReconnect) return null;
  return { email, drive: driveFor(email), folderId: (bridgeFor(email).info || {}).folderId || null };
}
let connectedAppsInst = null;
function connectedApps() {
  if (!connectedAppsInst) connectedAppsInst = new (require('./connectedApps').ConnectedApps)({ store: connStore, google: activeGoogle });
  return connectedAppsInst;
}

/** A model's saved default sampling settings, numbers only. */
function cleanDefaults(d) {
  const out = {};
  const lim = { temperature: [0, 2], top_p: [0.01, 1], top_k: [0, 500], min_p: [0, 1], repeat_penalty: [0.5, 2.5] };
  for (const [k, [lo, hi]] of Object.entries(lim)) {
    if (d[k] === '' || d[k] == null) continue;
    const n = Number(d[k]);
    if (Number.isFinite(n)) out[k] = Math.max(lo, Math.min(hi, n));
  }
  return out;
}

/** The chat's sampling settings, in the request's own (OpenAI / LM Studio) names. */
function pickSampling(s) {
  const out = {};
  for (const k of ['top_p', 'top_k', 'min_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty', 'seed']) if (s[k] !== '' && s[k] != null && Number.isFinite(Number(s[k]))) out[k] = Number(s[k]);
  if (Array.isArray(s.stop) && s.stop.length) out.stop = s.stop.map(String).slice(0, 4);
  if (s.json_schema) out.response_format = { type: 'json_schema', json_schema: { name: 'reply', schema: s.json_schema } };
  else if (s.json_mode) out.response_format = { type: 'json_object' };
  if (s.thinking) out.cc_thinking = true;
  return out;
}

/**
 * POST to this app's own local gateway with no reply time limit (the gateway has its own limits per job).
 * Returns a fetch-like { ok, status, headers.get, json() }.
 */
function postLocal(url, { headers = {}, body = '' } = {}, maxMs = 8 * 3600_000) {
  const http = require('http');
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(String(body));
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { ...headers, 'Content-Length': data.length } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: (k) => { const v = res.headers[String(k).toLowerCase()]; return v == null ? null : String(v); } },
          json: async () => JSON.parse(text),
          text: async () => text,
        });
      });
    });
    req.setTimeout(maxMs, () => req.destroy(new Error(`The model did not answer within ${Math.round(maxMs / 60_000)} minutes.`)));
    req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? new Error('The Local AI API stopped. Turn it on again on the Windows apps page.') : e));
    req.end(data);
  });
}

/**
 * A chat reply of any length: when a part stops at the model's memory limit, or the connection breaks, the next part
 * goes on from there (continueReply.js), until the model is done or you press Stop.
 *  - limit (Chat page): tokens for the whole reply, 0 = no limit
 *  - maxTokens (agents, studios): tokens per part; under 256 it is a real limit (short labels, yes/no…)
 * JSON output is written in one part: it can't be joined.
 */
async function chatComplete(req) {
  const CR = require('./continueReply');
  const rid = req.requestId ? String(req.requestId) : null;
  const tStart = Date.now();
  let ctx = 8192;
  try {
    ctx = contextOf(require('./apiJobs').resolveModel(gatewayConfig().models, req.model, 'chat'));
  } catch (_) {
    /* the request itself reports an unknown model */
  }
  const chat = req.limit !== undefined;
  const limit = chat ? Math.max(0, Math.floor(Number(req.limit)) || 0) : 0;
  const part = chat ? 0 : Number(req.maxTokens) || 1024;
  const s = req.sampling || {};
  if (req.autoContinue === false || s.json_schema || s.json_mode || (!chat && part < 256)) return chatCompleteOnce({ ...req, maxTokens: limit || part || CR.partSize(req.messages, ctx) });
  const stopped = () => !!rid && stoppedRequests.has(rid);
  // longer than the model can remember: its older part is summed up first
  let messages = req.messages;
  if (chat) {
    const short = async (list, maxTokens) => (await chatCompleteOnce({ model: req.model, messages: list, maxTokens, temperature: 0.2, account: req.account, allowFailover: req.allowFailover, sampling: { thinking: false } })).content;
    messages = await longChats().fit({ messages, ctx, ask: short, stopped }).catch(() => req.messages); // the GPU then leaves out the oldest messages
    if (stopped()) return { content: '', finishReason: 'cancelled', ms: Date.now() - tStart };
  }
  try {
    const r = await CR.writeAll({
      messages,
      ctx,
      part,
      limit: chat ? limit : AGENT_REPLY_TOKENS,
      stopped,
      onPart: (text) => rid && streamPrefix.set(rid, text),
      once: (p) => chatCompleteOnce({ ...req, messages: p.messages, maxTokens: p.maxTokens, continuing: p.continuing, sampling: p.noThinking ? { ...s, thinking: false } : req.sampling }),
    });
    return { ...r, ms: Date.now() - tStart };
  } finally {
    if (rid) setTimeout(() => streamPrefix.delete(rid), 60_000);
  }
}

let longChatsRef = null;
function longChats() {
  if (!longChatsRef) {
    const f = path.join(userDir(), 'chat-summaries.json');
    longChatsRef = new (require('./longChat').LongChat)({ load: () => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}), save: (all) => fs.writeFileSync(f, JSON.stringify(all)) });
  }
  return longChatsRef;
}

async function chatCompleteOnce(req) {
  if (req.model) lastChatModelId = String(req.model); // the model to keep warm and prepare on standby accounts
  if (!gateway.running) await applyGateway();
  if (!gateway.running) throw new Error(gateway.status().error || 'Turn on the Local AI API (Windows apps page) to use chat.');
  const messages = (Array.isArray(req.messages) ? req.messages : [])
    .filter((m) => m && ['system', 'user', 'assistant'].includes(m.role))
    .map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 4_000_000) }));
  if (!messages.length) throw new Error('Type a message first.');
  const t0 = Date.now();
  // Node's http, not fetch: fetch gives up when a reply takes more than 5 minutes ("fetch failed"), and a big
  // model on a free GPU often needs longer than that for a long answer (a whole mock-up or source file).
  const res = await postLocal(`${gateway.baseUrl}/chat/completions`, {
    headers: { Authorization: `Bearer ${INTERNAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: req.model ? String(req.model) : undefined,
      messages,
      max_tokens: Math.max(1, Number(req.maxTokens) || 1024),
      cc_part: true, // one part: chatComplete continues it
      ...(req.continuing ? { cc_continue: true } : {}),
      temperature: req.temperature == null ? 0.7 : Number(req.temperature),
      ...(req.requestId ? { cc_request_id: String(req.requestId) } : {}),
      ...(req.allowFailover ? { cc_allow_failover: true } : {}), // you allowed the other provider for this message
      ...(req.account ? { cc_account: String(req.account) } : {}), // the GPU you picked for this chat
      // the rest of the chat's settings (top-k, min-p, repeat penalty, seed, JSON schema, thinking…)
      ...(req.sampling && typeof req.sampling === 'object' ? pickSampling(req.sampling) : {}),
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (j.error && j.error.message) || `Request failed (HTTP ${res.status}).`;
    // out of GPU memory: Auto model skips this model for a while, so trying again picks a smaller one
    if (req.model && require('./modelRouter').OOM_RX.test(msg)) {
      oomModels.set(String(req.model), Date.now());
      throw new Error(`${msg}\n${req.model} did not fit in the GPU's memory. Auto model will use a smaller model: press Retry.`);
    }
    throw Object.assign(new Error(msg), { partial: (j.error && j.error.partial) || '' }); // what was written before the connection broke
  }
  const servedBy = res.headers.get('x-served-by') || 'colab';
  const last = jobs().find((x) => x.source && x.source.app === 'Colab Connect chat');
  // measured speed on your GPU replaces the estimate when models are ranked
  const tps = j.stats && j.stats.tokens_per_second;
  if (tps > 0 && modelPinsRef && servedBy !== 'lmstudio') {
    const m = gatewayConfig().models.find((x) => x.id === (req.model || j.model));
    const old = m && m.hf ? modelPinsRef.measured(m.hf, m.file) : null;
    if (m && m.hf && (!old || Math.abs(old.tps - tps) / old.tps > 0.1 || Date.now() - old.at > 86400_000)) modelPinsRef.record(m.hf, m.file, { tps, account: res.headers.get('x-served-account') || servedBy });
  }
  return {
    content: (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '',
    reasoning: (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.reasoning_content) || '',
    stats: j.stats || null,
    prefilled: !!(j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.cc_prefilled),
    finishReason: j.choices && j.choices[0] && j.choices[0].finish_reason,
    usage: j.usage || null,
    servedBy,
    account: servedBy === 'live' ? `${String(res.headers.get('x-served-account') || '').replace(/^kaggle:/, 'Kaggle · ')} (live engine)` : servedBy === 'colab' && last ? jobAccount(last) : null,
    localApp: servedBy === 'lmstudio' ? lmstudio.status().productName : null,
    ms: Date.now() - t0,
  };
}

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ColabConnect' } });
    const type = res.headers.get('content-type') || '';
    const body = await res.text();
    if (!/html|xml/.test(type)) return `HTTP ${res.status}\n${body}`;
    return `HTTP ${res.status}\n${body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ')}`;
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ IPC
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e.message || String(e), code: e.code };
    }
  });
}

const iconCache = new Map();
async function iconFor(p) {
  if (!p) return null;
  if (!iconCache.has(p)) {
    try {
      iconCache.set(p, (await app.getFileIcon(p, { size: 'normal' })).toDataURL());
    } catch (_) {
      iconCache.set(p, null);
    }
  }
  return iconCache.get(p);
}

/** Chat history file in the data folder (written whole, via a temporary file, so a crash can't half-write it). */
const chatsFile = () => path.join(dataDir.sub('chats'), 'chats.json');
function writeChats(json) {
  const f = chatsFile();
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, json, 'utf8');
  if (fs.existsSync(f)) fs.copyFileSync(f, `${f}.bak`); // the previous version, just in case
  fs.renameSync(tmp, f);
}

function registerIpc() {
  // ---- chat history and data folder
  ipcMain.on('chats:loadSync', (e) => {
    try {
      const f = chatsFile();
      e.returnValue = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : fs.existsSync(`${f}.bak`) ? fs.readFileSync(`${f}.bak`, 'utf8') : null;
    } catch (_) {
      e.returnValue = null;
    }
  });
  ipcMain.on('chats:saveSync', (e, json) => {
    try {
      if (typeof json === 'string' && json.length < 200 * 1024 * 1024) writeChats(json);
      e.returnValue = true;
    } catch (_) {
      e.returnValue = false;
    }
  });
  handle('chats:save', (json) => {
    if (typeof json !== 'string' || json.length > 200 * 1024 * 1024) throw new Error('Chat history too large.');
    writeChats(json);
    return true;
  });
  handle('data:info', () => dataDir.info());
  handle('data:pick', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Where should Cloud AI Studio keep your chats and files?', defaultPath: dataDir.root, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  handle('data:change', async (to, move) => {
    const DD = require('./dataDir');
    const from = dataDir.root;
    const r = await dataDir.change(String(to || ''), { move: move !== false, onStage: (stage) => send('data:stage', stage) });
    // everything that keeps paths into the data folder follows it
    require('./projects').setProjectsDir(dataDir.sub('projects'));
    design.outDir = dataDir.sub('designs');
    office.outDir = dataDir.sub('office');
    docStore.dir = dataDir.sub('documents');
    workspaces.root = dataDir.sub('workspaces');
    const out = settings.get('outputDir');
    if (!out || [from, DD.defaultDir()].some((d) => path.resolve(out).toLowerCase() === path.resolve(d).toLowerCase())) settings.set({ outputDir: dataDir.sub('outputs') });
    if (move !== false) {
      const moved = Object.values(DD.SUBS).map((s) => s.split(path.sep)[0]);
      const re = (v) => moved.reduce((acc, n) => DD.rebase(acc, path.join(from, n), path.join(r.dir, n)), v);
      settings.set({ workspaces: re(settings.get('workspaces') || {}), devOpened: re(settings.get('devOpened') || []) });
      const list = jobs();
      for (let i = 0; i < list.length; i++) list[i] = re(list[i]);
      history.flush();
      docStore.cache.clear();
      r.rebased = true;
    }
    pushState();
    return { ...r, info: dataDir.info(), from };
  });
  handle('data:open', () => shell.openPath(dataDir.root));
  handle('data:installerSeen', () => {
    dataDir.installerSeen();
    pushState();
  });
  handle('state', () => publicState());
  handle('templates', () => TEMPLATES);

  // ---- accounts
  handle('auth:connect', async (email) => {
    const account = await accounts.connect({ loginHint: email || undefined });
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    pollHeartbeats();
    checkSoon(); // set up its Colab notebook if needed, then check its GPU
    return account;
  });
  handle('auth:cancel', () => accounts.cancelConnect());
  handle('auth:disconnect', async (email) => {
    const e = pick(email);
    await accounts.disconnect(e);
    drives.delete(e);
    delete heartbeats[e];
    scheduler.clearExhausted(e);
    pushState();
  });
  handle('accounts:setActive', (email) => {
    accounts.setActive(String(email));
    return publicState();
  });
  handle('accounts:move', (email, dir) => {
    const order = scheduler.order();
    const i = order.indexOf(email);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= order.length) return publicState();
    [order[i], order[j]] = [order[j], order[i]];
    scheduler.setOrder(order);
    return publicState();
  });
  /** "Use only these GPU providers": the ids (Google emails / kaggle:<user>) to keep switched on. */
  handle('accounts:setEnabled', (ids) => {
    scheduler.setEnabled((ids || []).map(String));
    pushState();
    rebalance().catch(() => {});
    return publicState();
  });
  handle('accounts:clearExhausted', (email) => {
    scheduler.clearExhausted(String(email));
    return publicState();
  });

  // ---- Kaggle accounts
  handle('kaggle:add', async (input, username) => {
    const a = await kaggle.add(String(input || ''), username ? String(username) : '');
    pushState();
    checkSoon(); // scan it and pick the best free GPU
    return a;
  });
  handle('kaggle:importJson', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Select kaggle.json (Kaggle → Settings → API → Create New Token)', filters: [{ name: 'kaggle.json', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const a = await kaggle.add(fs.readFileSync(r.filePaths[0], 'utf8'));
    pushState();
    checkSoon();
    return a;
  });
  /** Several Kaggle accounts at once: pick many kaggle.json files, or one file listing many "username:key" lines. */
  handle('kaggle:importMany', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Select one or more kaggle.json files (Ctrl+A or Ctrl/Shift+click picks several), or a .txt / .csv with one "username:key" per line', defaultPath: app.getPath('downloads'), filters: [{ name: 'Kaggle credentials', extensions: ['json', 'txt', 'csv'] }], properties: ['openFile', 'multiSelections'] });
    if (r.canceled || !r.filePaths.length) return null;
    const texts = r.filePaths.filter((p) => fs.statSync(p).size < 1024 * 1024).map((p) => fs.readFileSync(p, 'utf8'));
    const out = await kaggle.addMany(texts);
    pushState();
    if (out.added.length) checkSoon();
    return out;
  });
  handle('kaggle:addMany', async (texts) => {
    const out = await kaggle.addMany((Array.isArray(texts) ? texts : [texts]).map((t) => String(t || '').slice(0, 1024 * 1024)));
    pushState();
    if (out.added.length) checkSoon();
    return out;
  });
  /**
   * GPU scan: checks every Google and Kaggle account and says which GPUs are free now, busy (your own
   * notebook, or a Colab Connect job / engine) or unavailable (no quota, sign-in needed…).
   */
  handle('gpus:scan', () => runGpuCheck('manual'));
  handle('gpus:last', () => settings.get('lastGpuCheck') || null);
  /**
   * Setup wizard GPU test: Colab from its runtime, Kaggle by starting a tiny test notebook and watching
   * whether Kaggle gives it a GPU (up to 2 min). Rows are sent as they change ('gpus:testProgress').
   */
  let gpuTestRun = null;
  handle('gpus:test', (ids) => {
    if (gpuTestRun) return gpuTestRun;
    gpuTestRun = (async () => {
      const GT = require('./gpuTest');
      const { rows, krows } = await scanGpus();
      const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
      const all = [...rows, ...krows].filter((r) => !want || want.has(r.id));
      const out = all.map((r) => ({ id: r.id, provider: r.provider, label: r.label, gpu: r.gpu, hoursLeft: r.hoursLeft, state: r.provider === 'kaggle' ? 'testing' : GT.colabTest(r).state, detail: r.provider === 'kaggle' ? 'Checking…' : GT.colabTest(r).detail, at: Date.now() }));
      const push = () => send('gpus:testProgress', out);
      push();
      await Promise.all(all.map(async (r, i) => {
        if (r.provider !== 'kaggle') return;
        const o = out[i];
        if (r.warm) Object.assign(o, { state: 'free', warm: true, detail: r.detail });
        else if (r.state === 'unavailable') Object.assign(o, { state: 'unavailable', detail: r.detail });
        else if (r.state === 'busy' && !r.external) Object.assign(o, { state: 'busy', detail: r.detail });
        else {
          const c = kaggle.client(r.label);
          let held = 0;
          try {
            held = (await c.activeSessions()).filter((s) => ['queued', 'running'].includes(s.status) && s.slug !== GT.TEST_SLUG && !/^cc-(libs|model)-/.test(s.slug)).length;
          } catch (_) {
            /* unknown: let the test find out */
          }
          const a = kaggle.store.get(r.label) || {};
          o.detail = 'Starting a small test on a Kaggle GPU…';
          push();
          Object.assign(o, await GT.kaggleTest(c, { machineShape: a.machineShape, held, onWait: (sec) => { o.detail = `Waiting for Kaggle to give the test a GPU… ${sec} s`; push(); } }));
        }
        o.at = Date.now();
        push();
      }));
      settings.set({ lastGpuTest: { at: Date.now(), rows: out } });
      return out;
    })().finally(() => {
      gpuTestRun = null;
    });
    return gpuTestRun;
  });
  handle('gpus:lastTest', () => settings.get('lastGpuTest') || null);
  /** Use a paused account anyway (until a later check finds it busy or unavailable again). */
  handle('gpus:resume', (id) => {
    scheduler.resume(String(id));
    pushState();
    rebalance().catch(() => {});
    return publicState();
  });
  /** Automatic checks: on/off and how often (5–10 minutes), keep running in the tray, start with Windows. */
  handle('gpus:setAuto', (o) => {
    const r = o || {};
    const cur = autoCheckCfg();
    const next = { on: typeof r.on === 'boolean' ? r.on : cur.on, minutes: r.minutes != null ? require('./autoCheck').clampMin(r.minutes) : cur.minutes, background: typeof r.background === 'boolean' ? r.background : cur.background };
    settings.set({ autoCheck: next });
    if (typeof r.startWithWindows === 'boolean') setStartWithWindows(r.startWithWindows);
    scheduleGpuChecks();
    updateTray();
    pushState();
    return publicState();
  });
  handle('kaggle:remove', (id) => {
    const username = kname(String(id));
    const busy = jobs().filter((j) => j.account === kid(username) && !TERMINAL.has(j.status));
    for (const j of busy) Object.assign(j, { status: 'error', error: 'The Kaggle account was removed.', finishedAt: Date.now() });
    if (busy.length) history.flush();
    kaggle.remove(username);
    scheduler.clearExhausted(kid(username));
    pushState();
  });
  handle('kaggle:setMachine', (id, machine) => {
    kaggle.setMachine(kname(String(id)), String(machine));
    pushState();
  });
  /** Queued and running sessions of each Kaggle account (or one), for the GPU panel's session list. */
  handle('kaggle:sessions', async (id) => {
    const ids = id ? [String(id)] : kaggle.accounts().map((k) => k.id);
    const out = [];
    for (const kid of ids) {
      const u = kname(kid);
      try {
        out.push({ account: kid, username: u, sessions: await kaggle.client(u).activeSessions() });
      } catch (e) {
        out.push({ account: kid, username: u, sessions: [], error: e.message });
      }
    }
    return out;
  });
  /**
   * Cancels a queued or running Kaggle session. A live engine on that notebook is stopped too. When Kaggle
   * doesn't let the app cancel it, the notebook's page opens in the browser (its Cancel button works there).
   */
  handle('kaggle:cancelSession', async (id, slug) => {
    const u = kname(String(id));
    const s = String(slug);
    const e = live && live.engineFor(u);
    const isEngine = e && ['starting', 'ready'].includes(e.state) && (e.slug || LIVE_SLUG) === s;
    if (isEngine) await live.stop(u); // a queued engine is also shut down by the app the moment it starts
    const r = await kaggle.client(u).cancelSession(s);
    if (r.cancelled && isEngine && e.state === 'starting') live.ended(e, 'Cancelled');
    if (r.denied) await shell.openExternal(r.url).catch(() => {});
    pushState();
    return { ...r, opened: !!r.denied };
  });
  handle('kaggle:refresh', async () => {
    await kaggle.refreshAll();
    applyKaggleQuota();
    return publicState();
  });

  // ---- auto switch
  handle('scheduler:set', (patch) => {
    scheduler.setConfig(patch || {});
    return publicState();
  });
  handle('switchlog:clear', () => {
    settings.set({ switchLog: [] });
    return publicState();
  });

  // ---- OAuth client
  handle('client:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Select the OAuth client JSON you downloaded from Google Cloud',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const text = fs.readFileSync(r.filePaths[0], 'utf8');
    parseClientJson(text); // validate before saving
    fs.mkdirSync(userDir(), { recursive: true });
    fs.writeFileSync(path.join(userDir(), 'oauth_client.json'), text);
    pushState();
    return true;
  });
  handle('client:remove', () => {
    try {
      fs.unlinkSync(path.join(userDir(), 'oauth_client.json'));
    } catch (_) {
      /* none */
    }
    pushState();
  });

  // ---- bridge
  handle('bridge:setup', async (email) => {
    const e = pick(email);
    if (!usable(e)) throw new Error(`Reconnect ${e} first.`);
    const info = await bridgeFor(e).setup();
    await pollHeartbeats();
    return info;
  });
  handle('bridge:open', async (email) => {
    const e = pick(email);
    const info = bridgeFor(e).info;
    if (!info) throw new Error('Set up the bridge for this account first.');
    // authuser makes Colab open the notebook as the right Google account when several are signed in.
    await shell.openExternal(asAccountUrl(e, info.notebookUrl));
  });
  handle('bridge:openFolder', async (email) => {
    const e = pick(email);
    const info = bridgeFor(e).info;
    if (info) await shell.openExternal(asAccountUrl(e, info.folderUrl));
  });
  // Fallback: open the notebook from Google Drive (Drive → Open with → Google Colaboratory).
  handle('bridge:openViaDrive', async (email) => {
    const e = pick(email);
    const info = bridgeFor(e).info;
    if (!info) throw new Error('Set up the bridge for this account first.');
    await shell.openExternal(asAccountUrl(e, `https://drive.google.com/file/d/${encodeURIComponent(info.notebookId)}/view`));
  });
  handle('bridge:refresh', async () => {
    await pollHeartbeats();
    return { ...heartbeats };
  });

  // ---- jobs
  handle('job:submit', async (spec) => forRenderer(await submitJob({ ...spec, source: { type: 'user' } })));
  handle('job:cancel', async (id) => cancelJobRecord(findJob(id)));
  handle('job:get', (id) => {
    const rec = findJob(id);
    return rec ? forRenderer(rec, true) : null;
  });
  handle('jobs:list', () => jobs().map((j) => ({ ...j, account: jobAccount(j), log: undefined, code: undefined })));
  handle('jobs:remove', (id) => {
    history.set({ jobs: jobs().filter((j) => j.id !== id) });
  });
  handle('job:openOutputs', async (id) => {
    const rec = findJob(id);
    if (rec && rec.outputDir && fs.existsSync(rec.outputDir)) await shell.openPath(rec.outputDir);
  });
  handle('job:openFile', async (id, name) => {
    const rec = findJob(id);
    const o = rec && (rec.outputs || []).find((x) => x.name === name);
    if (o && fs.existsSync(o.path)) shell.showItemInFolder(o.path);
  });
  handle('dialog:inputs', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose files', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    return r.filePaths.map((p) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size }));
  });

  // ---- Windows apps + local API
  handle('apps:list', async () => Promise.all(appsReg.list().map(async (a) => ({ ...a, icon: await iconFor(a.path) }))));
  handle('apps:add', async (keyOnly) => {
    if (keyOnly) {
      const a = appsReg.add({ name: 'API client' });
      pushState();
      return a;
    }
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a Windows program that should use your Colab GPU',
      filters: [{ name: 'Programs', extensions: ['exe', 'bat', 'cmd'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const a = appsReg.add({ path: r.filePaths[0] });
    pushState();
    return a;
  });
  // ---- Craft Anything: Colab Connect as one of its AI backends (it builds apps with your models)
  const craft = new (require('./craftAnything').CraftAnything)({ settings });
  const craftKey = () => {
    const a = appsReg.list().find((x) => x.craftAnything) || appsReg.add({ name: 'Craft Anything' });
    if (!a.craftAnything) appsReg.update(a.id, { craftAnything: true });
    return appsReg.get(a.id);
  };
  handle('craft:status', () => ({ ...craft.status(), models: gatewayConfig().models.filter((m) => m.type === 'chat').map((m) => m.id) }));
  handle('craft:connect', async (req) => {
    const r = req || {};
    if (!gateway.running) await applyGateway();
    if (!gateway.running) throw new Error('Turn on the Local AI API first (this page): Craft Anything talks to it.');
    const model = String(r.model || defaultChatModel() || '');
    if (!model) throw new Error('Add a chat model first (Models page).');
    const s = craft.connect({ baseUrl: gateway.baseUrl, key: craftKey().key, model, asBuilder: !!r.asBuilder });
    pushState();
    return { ...s, models: gatewayConfig().models.filter((m) => m.type === 'chat').map((m) => m.id) };
  });
  handle('craft:disconnect', () => ({ ...craft.disconnect(), models: gatewayConfig().models.filter((m) => m.type === 'chat').map((m) => m.id) }));
  handle('apps:update', (id, patch) => {
    const a = appsReg.update(String(id), patch || {});
    pushState();
    return a;
  });
  handle('apps:regenerateKey', (id) => {
    const a = appsReg.regenerateKey(String(id));
    pushState();
    return a;
  });
  handle('apps:remove', (id) => {
    appsReg.remove(String(id));
    pushState();
  });
  handle('apps:launch', async (id) => {
    const a = appsReg.get(String(id));
    if (!a) throw new Error('App not found.');
    if (a.disabled) throw new Error(`"${a.name}" is disabled. Enable it first.`);
    if (!gateway.running) await applyGateway();
    if (!gateway.running) throw new Error(gateway.status().error || 'The local API is not running.');
    AppRegistry.launch(a, gateway.baseUrl);
  });
  handle('apps:copy', (id, what) => {
    const a = appsReg.get(String(id));
    if (!a) return;
    const base = gateway.baseUrl;
    const text =
      what === 'key'
        ? a.key
        : what === 'url'
          ? base
          : Object.entries(AppRegistry.envFor(a, base))
              .map(([k, v]) => `set ${k}=${v}`)
              .join('\r\n');
    clipboard.writeText(text);
  });
  handle('apps:test', async (id) => {
    const a = appsReg.get(String(id));
    if (!a) throw new Error('App not found.');
    if (!gateway.running) throw new Error('The local API is not running.');
    const res = await fetch(`${gateway.baseUrl}/models`, { headers: { Authorization: `Bearer ${a.key}` } });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error ? j.error.message : `HTTP ${res.status}`);
    return j.data.map((m) => m.id);
  });
  handle('gateway:set', async (patch) => {
    const g = { ...(settings.get('gateway') || {}) };
    if (typeof patch.enabled === 'boolean') g.enabled = patch.enabled;
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be a number between 1024 and 65535.');
      g.port = port;
    }
    if (Array.isArray(patch.models)) {
      const models = patch.models
        .map((m) => ({
          id: String(m.id || '').trim(),
          type: m.type,
          hf: String(m.hf || '').trim(),
          ...(m.engine === 'gguf' && m.type === 'chat' ? { engine: 'gguf', file: String(m.file || '').trim() } : {}),
          ...(m.source ? { source: String(m.source) } : {}),
          ...(Number(m.needGb) > 0 ? { needGb: Number(m.needGb) } : {}),
          ...(m.steps ? { steps: Number(m.steps) } : {}),
          ...(m.guidance != null && m.guidance !== '' ? { guidance: Number(m.guidance) } : {}),
          // load settings (like LM Studio's): context length and flash attention
          ...(Number(m.n_ctx) >= 512 ? { n_ctx: Math.min(262144, Math.round(Number(m.n_ctx))) } : {}),
          ...(m.flash_attn === false ? { flash_attn: false } : {}),
          ...(Number.isInteger(Number(m.gpu_layers)) && Number(m.gpu_layers) >= 0 && m.gpu_layers !== '' && m.gpu_layers != null ? { gpu_layers: Math.min(999, Number(m.gpu_layers)) } : {}),
          // default sampling for this model (a request's own values win)
          ...(m.defaults && typeof m.defaults === 'object' && Object.keys(cleanDefaults(m.defaults)).length ? { defaults: cleanDefaults(m.defaults) } : {}),
        }))
        .filter((m) => m.id && m.hf && ['chat', 'image', 'stt'].includes(m.type) && (m.engine !== 'gguf' || /\.gguf$/i.test(m.file)));
      if (!models.length) throw new Error('Keep at least one model.');
      if (new Set(models.map((m) => m.id)).size !== models.length) throw new Error('Model names must be unique.');
      g.models = models;
    }
    if (patch.resetModels) g.models = DEFAULT_MODELS;
    settings.set({ gateway: g });
    await applyGateway();
    return publicState();
  });

  // ---- Push-to-talk: the recorded clip → 16 kHz mono WAV on this PC (ffmpeg) → Whisper on a GPU account → text
  handle('voice:transcribe', async (bytes, opts = {}) => {
    const buf = Buffer.from(bytes || []);
    if (buf.length < 1000) throw new Error('Nothing was recorded. Hold the microphone button while you speak.');
    if (buf.length > 25 * 1024 * 1024) throw new Error('That recording is too long (more than about 20 minutes).');
    const dir = path.join(app.getPath('temp'), 'cloud-ai-voice');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    const raw = path.join(dir, `voice-${stamp}.webm`);
    const wav = path.join(dir, `voice-${stamp}.wav`);
    fs.writeFileSync(raw, buf);
    try {
      await require('./videoStudio').ffmpeg(['-i', raw, '-ac', '1', '-ar', '16000', wav], { timeoutMs: 120_000 });
      const stt = gatewayConfig().models.find((m) => m.type === 'stt') || DEFAULT_MODELS.find((m) => m.type === 'stt');
      const rec = await studioRun({ title: 'Voice input · transcribe', code: require('./apiJobs').sttCode({ hf_model: stt.hf, language: opts.language || null }), inputs: [wav], modelKey: `stt:${stt.hf}` });
      if (rec.status !== 'done') throw new Error(rec.error || 'The transcription did not finish.');
      const out = outputFile(rec, 'response.json');
      const j = out ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
      return { text: String(j.text || '').trim(), account: rec.account || null };
    } finally {
      for (const f of [raw, wav]) fs.rm(f, { force: true }, () => {}); // the recording isn't kept
    }
  });
  // ---- Library: size, date and SHA-256 of files the AI made (folders: number of files)
  handle('files:info', async (paths) => {
    const crypto = require('crypto');
    const hashOf = (p) => new Promise((resolve) => {
      const h = crypto.createHash('sha256');
      fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', () => resolve(null));
    });
    const out = [];
    for (const p of (Array.isArray(paths) ? paths : []).slice(0, 400).map(String)) {
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) out.push({ path: p, exists: true, dir: true, mtime: st.mtimeMs, files: fs.readdirSync(p).length });
        else out.push({ path: p, exists: true, size: st.size, mtime: st.mtimeMs, sha256: st.size < 300 * 1024 * 1024 ? await hashOf(p) : null });
      } catch (_) {
        out.push({ path: p, exists: false });
      }
    }
    return out;
  });

  // ---- Chat studio: attachments, images, video, image questions
  const docStore = new (require('./docStore').DocStore)({
    dir: dataDir.sub('documents'),
    legacy: [path.join(userDir(), 'chatdocs')], // documents attached before the data folder existed
    // audio / video attachments: Whisper on a GPU account (the same engine as the API's /v1/audio/transcriptions)
    transcribe: async (audioFile) => {
      const stt = gatewayConfig().models.find((m) => m.type === 'stt') || DEFAULT_MODELS.find((m) => m.type === 'stt');
      const rec = await studioRun({ title: `Chat · transcribe ${path.basename(audioFile)}`, code: require('./apiJobs').sttCode({ hf_model: stt.hf, language: null }), inputs: [audioFile], modelKey: `stt:${stt.hf}` });
      const out = outputFile(rec, 'response.json');
      const j = out ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
      const fmt = (s) => (s == null ? '?' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`);
      // timestamps every ~30 s so the model can say where something was said
      if (Array.isArray(j.chunks) && j.chunks.length) {
        const lines = [];
        let mark = -30;
        for (const c of j.chunks) {
          if (c.start != null && c.start - mark >= 30) lines.push(`\n[${fmt((mark = c.start))}]`);
          lines.push(String(c.text || '').trim());
        }
        return lines.join(' ').trim();
      }
      return String(j.text || '');
    },
  });
  // ---- chat workspaces: each chat's own folder; uploads are processed there in the background
  workspaces = new (require('./workspace').Workspaces)({ settings, root: dataDir.sub('workspaces'), readDoc: (f) => attachOne(f), emit: (evt) => send('workspace', evt) });
  handle('workspace:ingest', async (chatId, title, paths) => {
    let list = (Array.isArray(paths) ? paths : []).map(String).filter((p) => path.isAbsolute(p) && fs.existsSync(p));
    if (!paths) {
      const r = await dialog.showOpenDialog(win, { title: 'Add files to this chat', properties: ['openFile', 'multiSelections'] });
      if (r.canceled) return null;
      list = r.filePaths;
    }
    if (!list.length) return null;
    return workspaces.ingest(String(chatId), String(title || 'chat'), list.slice(0, 50));
  });
  handle('workspace:list', (chatId) => workspaces.list(String(chatId)));
  handle('workspace:read', (chatId, rel) => workspaces.read(String(chatId), String(rel)));
  handle('workspace:write', (chatId, rel, content) => workspaces.write(String(chatId), String(rel), content));
  handle('workspace:changed', (chatId, since) => workspaces.changedSince(String(chatId), Number(since) || 0).slice(0, 40));
  handle('workspace:open', (chatId, title, rel) => {
    const dir = workspaces.dirFor(String(chatId), String(title || 'chat'));
    const target = rel ? require('./workspace').inside(dir, String(rel)) : dir;
    if (rel && !fs.statSync(target).isDirectory()) shell.showItemInFolder(target);
    else shell.openPath(target);
    return dir;
  });
  handle('workspace:zip', async (chatId, title) => {
    const dir = workspaces.dirFor(String(chatId), String(title || 'chat'));
    const r = await dialog.showSaveDialog(win, { title: 'Save the workspace as a .zip', defaultPath: path.join(app.getPath('downloads'), `${path.basename(dir)}.zip`), filters: [{ name: 'Zip', extensions: ['zip'] }] });
    if (r.canceled || !r.filePath) return null;
    const W = require('./workspace');
    const items = fs.readdirSync(dir).filter((n) => !['node_modules', '.git'].includes(n)).map((n) => path.join(dir, n));
    await W.createArchive(items, r.filePath);
    return r.filePath;
  });
  // Attached files are read in full into the document store (chunked, searchable, kept for the whole chat);
  // the chat gets a trimmed copy too for the studios that take a file as a source.
  const attachOne = async (p) => {
    try {
      const d = await docStore.add(p, { onStage: (stage) => send('chat:fileStage', { file: path.basename(p), stage }) });
      if (!d.id) return { name: d.name, path: d.path, size: d.size, kind: d.kind, loader: d.loader, ...(d.note ? { note: d.note } : {}) };
      const text = d.text.length > docs.MAX_CHARS ? `${d.text.slice(0, docs.MAX_CHARS)}\n…[truncated]` : d.text;
      return { ...docStore.info(d), docId: d.id, kind: 'text', text, truncated: d.text.length > docs.MAX_CHARS };
    } catch (e) {
      return { name: path.basename(p), path: p, size: 0, kind: 'other', note: `Couldn't read this file: ${e.message}` };
    } finally {
      send('chat:fileStage', { file: path.basename(p), stage: null });
    }
  };
  handle('studio:attach', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Attach files', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return [];
    return Promise.all(r.filePaths.slice(0, 20).map(attachOne));
  });
  handle('studio:attachPaths', (paths) => Promise.all((paths || []).map(String).filter((p) => fs.existsSync(p)).slice(0, 20).map(attachOne)));
  handle('docs:info', (ids) => (Array.isArray(ids) ? ids : []).map((id) => { try { return docStore.info(docStore.get(String(id))); } catch (_) { return null; } }).filter(Boolean));
  handle('docs:context', async (req) => {
    const r = req || {};
    const ids = (Array.isArray(r.ids) ? r.ids : []).map(String).slice(0, 30);
    const model = chatModelOr(r.model);
    const complete = async (messages) => (await chatComplete({ model, messages, temperature: 0.2, maxTokens: 1200 })).content;
    return docStore.context({ ids, query: String(r.query || '').slice(0, 4000), budget: Math.max(4000, Math.min(200_000, Number(r.budget) || require('./docStore').DEFAULT_BUDGET)), complete, onStage: (stage) => send('chat:fileStage', { file: '', stage }) });
  });
  handle('docs:text', (id) => {
    const d = docStore.get(String(id));
    if (!d) throw new Error('That document is no longer stored. Attach it again.');
    return { ...docStore.info(d), text: d.text };
  });
  const studioOutputs = (rec) => (rec.outputs || []).map((o) => ({ name: o.name, path: o.path, mime: o.mime, size: o.size, dataUrl: o.size <= 25 * 1024 * 1024 && /^(image|video)\//.test(o.mime || '') ? `data:${o.mime};base64,${fs.readFileSync(o.path).toString('base64')}` : null }));
  const studioRun = async (spec) => {
    const rec = await runApiJob({ ...spec, source: { type: 'api', app: 'Colab Connect chat', appId: 'builtin-chat' } });
    if (rec.status !== 'done') throw new Error(rec.error || `The job ended with status "${rec.status}".`);
    return rec;
  };
  // ---- Image studio: generation and editing engines (SDXL family, inpainting, outpainting, upscaling, cut-out)
  const IJ = require('./imageJobs');
  const imagesDir = () => dataDir.sub('images');
  const tmpDir = () => {
    const d = path.join(app.getPath('temp'), 'colab-connect-images');
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  /**
   * A copy of the picture small enough to send: Kaggle jobs carry their input inside the script, which
   * Kaggle limits to 1 MB. Small pictures go as they are (keeps transparency); big ones as a high-quality JPEG.
   */
  function compactPicture(src) {
    const LIMIT = 640 * 1024; // base64 grows it by a third
    const ext = path.extname(src).toLowerCase() || '.png';
    const out = (e) => path.join(tmpDir(), `image-${Date.now()}${e}`);
    if (fs.statSync(src).size <= LIMIT) {
      const p = out(ext);
      fs.copyFileSync(src, p);
      return p;
    }
    const { nativeImage } = require('electron');
    let img = nativeImage.createFromPath(src);
    if (img.isEmpty()) throw new Error('This picture could not be read.');
    let buf = null;
    for (const [side, q] of [[0, 94], [0, 88], [2048, 90], [1600, 88], [1280, 85], [1024, 82]]) {
      const s = img.getSize();
      const im = side && Math.max(s.width, s.height) > side ? img.resize(s.width >= s.height ? { width: side, quality: 'best' } : { height: side, quality: 'best' }) : img;
      buf = im.toJPEG(q);
      if (buf.length <= LIMIT) break;
    }
    const p = out('.jpg');
    fs.writeFileSync(p, buf);
    return p;
  }
  const OP_TITLE = { generate: 'Generate', inpaint: 'Fill area', remove: 'Remove object', outpaint: 'Expand', upscale: 'Upscale', bgremove: 'Remove background' };
  /** Runs one Image studio operation on a GPU account; results are copied to Documents\Colab Connect\Images. */
  async function runImageOp(req) {
    const op = OP_TITLE[req.op] ? req.op : 'generate';
    const inputs = [];
    if (op !== 'generate') {
      const src = String(req.image || '');
      if (!src || !fs.existsSync(src)) throw new Error('Open or create a picture first.');
      inputs.push(compactPicture(src)); // named "image-…": the GPU job tells the picture and the mask apart by name
      if (req.mask) {
        const m = /^data:image\/png;base64,(.+)$/.exec(String(req.mask));
        if (!m) throw new Error('The painted area could not be read.');
        const mp = path.join(tmpDir(), `mask-${Date.now()}.png`);
        fs.writeFileSync(mp, Buffer.from(m[1], 'base64'));
        inputs.push(mp);
      }
    }
    const params = {
      op,
      prompt: String(req.prompt || '').slice(0, 2000),
      negative: String(req.negative || '').slice(0, 1000),
      engine: IJ.ENGINES[req.engine] ? req.engine : 'photo',
      style: IJ.STYLES[req.style] ? req.style : 'none',
      aspect: IJ.ASPECTS[req.aspect] ? req.aspect : '1:1',
      n: Math.max(1, Math.min(4, Number(req.n) || 1)),
      seed: Number(req.seed) > 0 ? Math.floor(Number(req.seed)) : 0,
      steps: Number(req.steps) > 0 ? Math.min(60, Number(req.steps)) : undefined,
      guidance: req.guidance === '' || req.guidance == null ? undefined : Math.max(0, Math.min(15, Number(req.guidance))),
      scale: Number(req.scale) === 2 ? 2 : 4,
      left: Math.max(0, Math.min(2048, Number(req.left) || 0)),
      right: Math.max(0, Math.min(2048, Number(req.right) || 0)),
      top: Math.max(0, Math.min(2048, Number(req.top) || 0)),
      bottom: Math.max(0, Math.min(2048, Number(req.bottom) || 0)),
    };
    const t0 = Date.now();
    // no modelKey: image pipelines share the GPU process with the chat model instead of restarting it
    const rec = await studioRun({ title: `Image studio · ${OP_TITLE[op]}`, code: IJ.imageStudioCode(params), inputs, requirements: IJ.REQUIREMENTS[op] || [], needGb: IJ.NEED_GB[op] });
    const meta = (() => {
      const p = outputFile(rec, 'response.json');
      try {
        return p ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
      } catch (_) {
        return {};
      }
    })();
    fs.mkdirSync(imagesDir(), { recursive: true });
    const files = (rec.outputs || [])
      .filter((o) => /^image\//.test(o.mime || ''))
      .map((o, i) => {
        const dest = path.join(imagesDir(), `${stamp()}-${op}-${i + 1}.png`);
        fs.copyFileSync(o.path, dest);
        return { path: dest, name: path.basename(dest), mime: 'image/png', seed: (meta.seeds && meta.seeds[i]) || meta.seed || null };
      });
    for (const f of inputs) fs.rmSync(f, { force: true });
    return { files, meta, account: jobAccount(rec), ms: Date.now() - t0, op, engine: params.engine };
  }
  handle('images:run', (req) => runImageOp(req || {}));
  handle('images:meta', () => ({
    engines: Object.entries(IJ.ENGINES).map(([id, e]) => ({ id, label: e.label, model: e.hf })),
    styles: Object.entries(IJ.STYLES).map(([id, s]) => ({ id, label: s.label })),
    aspects: Object.keys(IJ.ASPECTS),
    folder: imagesDir(),
  }));
  handle('images:list', () => {
    const d = imagesDir();
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
      .map((f) => ({ path: path.join(d, f), name: f, mtime: fs.statSync(path.join(d, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 150);
  });
  handle('images:read', (p) => {
    const file = String(p || '');
    if (!/\.(png|jpe?g|webp|bmp|gif)$/i.test(file) || !fs.existsSync(file)) throw new Error('Picture not found.');
    if (fs.statSync(file).size > 40 * 1024 * 1024) throw new Error('This picture is too large (over 40 MB).');
    const ext = path.extname(file).slice(1).toLowerCase().replace('jpg', 'jpeg');
    return `data:image/${ext};base64,${fs.readFileSync(file).toString('base64')}`;
  });
  handle('images:saveDataUrl', (dataUrl, label) => {
    const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(String(dataUrl || ''));
    if (!m) throw new Error('Nothing to save.');
    fs.mkdirSync(imagesDir(), { recursive: true });
    const dest = path.join(imagesDir(), `${stamp()}-${String(label || 'edit').replace(/[^\w-]/g, '').slice(0, 20) || 'edit'}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`);
    fs.writeFileSync(dest, Buffer.from(m[2], 'base64'));
    return dest;
  });
  handle('images:open', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Open a picture', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  handle('images:folder', () => {
    fs.mkdirSync(imagesDir(), { recursive: true });
    return shell.openPath(imagesDir());
  });

  // ---- ComfyUI: its page, pictures and video in Chat, and the make_media tool in Code
  const { ComfyService, jobError } = require('./comfyService');
  const comfyStops = new Map(); // id -> AbortController
  /** A ComfyUI job on a GPU account; stopping it also stops the job. */
  const comfyGpu = (spec, { signal, onStage }) =>
    new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(new Error('Stopped.'));
      return submitJob({ ...spec, account: AUTO, source: { type: 'api', app: 'ComfyUI', appId: 'builtin-comfy' } })
        .then((rec) => {
          const stop = () => cancelJobRecord(findJob(rec.id)).catch(() => {});
          const late = setTimeout(() => { // no GPU took it
            const cur = findJob(rec.id);
            if (!cur || cur.status === 'running') return;
            waiters.delete(rec.id);
            activityHooks.delete(rec.id);
            stop();
            reject(new Error('No GPU was free for 30 minutes. Start a GPU on the GPU Cloud page, then try again.'));
          }, API_JOB_TIMEOUT_MS);
          if (onStage) activityHooks.set(rec.id, onStage);
          waiters.set(rec.id, (done) => {
            clearTimeout(late);
            activityHooks.delete(rec.id);
            if (signal) signal.removeEventListener('abort', stop);
            if (signal && signal.aborted) return reject(new Error('Stopped.'));
            if (done.status !== 'done') return reject(done.error ? jobError(done.error) : new Error(`The ComfyUI job ended with status "${done.status}".`));
            const files = (done.outputs || []).filter((o) => /^comfy_\d+\./.test(o.name) && fs.existsSync(o.path)).sort((a, b) => a.name.localeCompare(b.name)).map((o) => o.path);
            return files.length ? resolve({ files, account: jobAccount(done) }) : reject(new Error('ComfyUI finished, but its files did not arrive.'));
          });
          if (signal) {
            signal.addEventListener('abort', stop, { once: true });
            if (signal.aborted) stop();
          }
          schedulePoll(300);
        })
        .catch(reject);
    });
  comfy = new ComfyService({ settings, dir: path.join(userDir(), 'comfy'), out: (kind) => dataDir.sub(kind === 'video' ? 'videos' : 'images'), compact: compactPicture, gpu: comfyGpu });
  const inlineMedia = (f) => ({ ...f, dataUrl: f.size <= 25 * 1024 * 1024 ? `data:${f.mime};base64,${fs.readFileSync(f.path).toString('base64')}` : null });
  handle('comfy:meta', () => comfy.meta());
  handle('comfy:config', (patch) => comfy.setConfig(patch || {}));
  handle('comfy:test', (address) => comfy.check(address));
  handle('comfy:editor', () => shell.openExternal(comfy.config.address));
  handle('comfy:add', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Add a ComfyUI workflow (API format)', properties: ['openFile'], filters: [{ name: 'ComfyUI workflow', extensions: ['json'] }] });
    return r.canceled || !r.filePaths[0] ? null : comfy.add(r.filePaths[0]);
  });
  handle('comfy:remove', (id) => comfy.remove(id));
  handle('comfy:link', (id, name, url) => comfy.link(id, name, url));
  handle('comfy:read', (p) => {
    const file = path.resolve(String(p || ''));
    const type = require('./comfy').MIME[path.extname(file).toLowerCase()];
    if (!type || !fs.existsSync(file)) throw new Error('File not found.');
    if (fs.statSync(file).size > 150 * 1024 * 1024) return null; // too big to show here: open it instead
    return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
  });
  handle('comfy:run', async (req) => {
    const id = String((req && req.id) || '');
    const ctrl = new AbortController();
    comfyStops.set(id, ctrl);
    try {
      return await comfy.run(req || {}, { signal: ctrl.signal, onStage: (stage) => send('comfy:stage', { id, stage: String(stage && stage.stage ? stage.stage : stage) }) });
    } finally {
      comfyStops.delete(id);
    }
  });
  handle('comfy:stop', (id) => {
    const c = comfyStops.get(String(id));
    if (c) c.abort();
  });

  // ---- the Studio: ready-made apps on the same GPUs (or your own ComfyUI)
  const { StudioService, EXT: STUDIO_EXT } = require('./studioService');
  const SM = require('./studioMedia');
  studio = new StudioService({
    dir: path.join(userDir(), 'studio'),
    tmp: tmpDir,
    config: () => comfy.config,
    out: (kind) => dataDir.sub({ video: 'videos', audio: 'audio' }[kind] || 'images'),
    token: new TokenStore(path.join(userDir(), 'huggingface.bin'), safeStorage),
    gpu: comfyGpu,
    limit: () => (kaggle.accounts().length ? KAGGLE_MAX_INPUT - 60 * 1024 : Infinity), // the workflow travels with the files
    media: { ...SM, shrinkImage: (f, n, mask) => SM.shrinkImage(require('electron').nativeImage, f, n, mask) },
    trash: (f) => shell.trashItem(f),
  });
  handle('st:meta', () => studio.meta());
  handle('st:key', (key) => studio.setKey(key));
  handle('st:access', (id) => studio.checkAccess(id));
  handle('st:library', () => studio.list());
  handle('st:remove', (id) => studio.remove(String(id)));
  handle('st:run', (req) => studio.run(req || {}, { onStage: (stage) => send('st:stage', { id: String((req && req.id) || ''), stage: String(stage && stage.stage ? stage.stage : stage) }) }));
  handle('st:stop', (id) => studio.stop(id));
  handle('st:find', (query, max) => studio.find(String(query || ''), Math.min(20, Number(max) || 8)));
  handle('st:ask', (text, files) => studio.ask(String(text || ''), (Array.isArray(files) ? files : []).map(String)));
  handle('st:pick', async (type) => {
    const ext = { image: ['png', 'jpg', 'jpeg', 'webp', 'bmp'], video: ['mp4', 'mov', 'webm', 'mkv', 'm4v'], audio: ['mp3', 'wav', 'flac', 'ogg', 'm4a', 'opus'] }[type];
    if (!ext) throw new Error('This kind of file is not known.');
    const r = await dialog.showOpenDialog(win, { title: 'Choose a file', properties: ['openFile'], filters: [{ name: { image: 'Pictures', video: 'Clips', audio: 'Sound' }[type], extensions: ext }] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  /** An example file that comes with the app, as a file on disk. */
  handle('st:sample', (src) => {
    const root = path.join(__dirname, '..', 'renderer', 'studio');
    const from = path.join(root, path.relative('studio', path.normalize(String(src || ''))));
    if (!from.startsWith(root + path.sep) || !fs.existsSync(from)) throw new Error('This example is missing.');
    const to = path.join(userDir(), 'studio', 'examples', path.relative(root, from));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, fs.readFileSync(from));
    return to;
  });
  /** The area painted over a photo (white on black). */
  handle('st:mask', (dataUrl) => {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) throw new Error('The painted area could not be read.');
    const to = path.join(userDir(), 'studio', 'masks', `mask-${Date.now()}.png`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, Buffer.from(m[1], 'base64'));
    return to;
  });
  handle('st:kind', (p) => Object.keys(STUDIO_EXT).find((k) => STUDIO_EXT[k].test(String(p || ''))) || null);

  // Chat "make a picture of…": ComfyUI, or the Image studio's Photo / Art engine (Chat → Options).
  handle('studio:image', async (req) => {
    const text = String(req.prompt || '').slice(0, 4000);
    let note = '';
    if (comfy.config.chat) {
      try {
        const r = await comfy.run({ kind: 'image', prompt: text, n: Number(req.n) || 1 });
        return { ...r, files: r.files.map((f) => (f.mime.startsWith('video/') ? inlineMedia(f) : f)) };
      } catch (e) {
        if (!e.comfySetup) throw e;
        note = ' (ComfyUI did not start)'; // the picture is still made
      }
    }
    const art = /\b(anime|cartoon|illustration|drawing|painting|watercolou?r|sketch|digital art|concept art|fantasy art|pixel art|3d render|logo|comic|art)\b/i.test(text);
    const aspect = /\b(wallpaper|landscape|banner|wide|panorama|16:9|desktop)\b/i.test(text) ? '16:9' : /\b(portrait|phone wallpaper|story|poster|9:16|vertical)\b/i.test(text) ? '2:3' : '1:1';
    const r = await runImageOp({ op: 'generate', prompt: text, engine: art ? 'art' : 'photo', style: 'none', aspect, n: Math.max(1, Math.min(4, Number(req.n) || 1)) });
    return { files: r.files, account: r.account, ms: r.ms, model: IJ.ENGINES[r.engine].label + note };
  });
  handle('studio:video', async (req) => {
    const t0 = Date.now();
    const image = req.image && fs.existsSync(String(req.image)) ? String(req.image) : undefined;
    let note = '';
    if (comfy.config.chat || image) { // only ComfyUI can start from a picture
      try {
        const r = await comfy.run({ kind: 'video', prompt: String(req.prompt || '').slice(0, 4000), seconds: Number(req.seconds) || 3, image });
        return { ...r, files: r.files.map(inlineMedia) };
      } catch (e) {
        if (!e.comfySetup || image) throw e;
        note = ' (ComfyUI did not start)';
      }
    }
    const rec = await studioRun({ title: 'Chat · video', code: videoCode({ prompt: String(req.prompt || '').slice(0, 2000), seconds: Math.max(1, Math.min(5, Number(req.seconds) || 2)) }), requirements: VIDEO_REQUIREMENTS, modelKey: `video:${VIDEO_MODEL}`, needGb: 10 });
    return { files: studioOutputs(rec), account: jobAccount(rec), ms: Date.now() - t0, model: `Wan 2.1${note}` };
  });
  handle('studio:editImage', async (req) => {
    const { imageEditCode, editModeFor, EDIT_MODELS } = require('./apiJobs');
    const image = String((req && req.image) || '');
    if (!image || !fs.existsSync(image)) throw new Error('Attach an image to edit first.');
    const prompt = String(req.prompt || '').trim().slice(0, 1500);
    if (!prompt) throw new Error('Type what to change in the image.');
    const mode = req.mode === 'edit' || req.mode === 'restyle' ? req.mode : editModeFor(prompt);
    const t0 = Date.now();
    const rec = await studioRun({
      title: `Chat · ${mode === 'edit' ? 'edit image' : 're-imagine image'}`,
      code: imageEditCode({ prompt, mode, n: Math.max(1, Math.min(4, Number(req.n) || 1)), strength: Number(req.strength) || 0.6, image_guidance: Number(req.imageGuidance) || 1.5, size: Number(req.size) || 768 }),
      inputs: [image],
      needGb: mode === 'edit' ? 5 : 9,
    });
    return { files: studioOutputs(rec).filter((f) => f.mime && f.mime.startsWith('image/')), account: jobAccount(rec), ms: Date.now() - t0, mode, model: EDIT_MODELS[mode] };
  });
  handle('studio:thumb', (p, width) => {
    const file = String(p || '');
    if (!fs.existsSync(file)) return null;
    const { nativeImage } = require('electron');
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return null;
    const w = Math.max(64, Math.min(1600, Number(width) || 900));
    const s = img.getSize();
    return (s.width > w ? img.resize({ width: w, quality: 'good' }) : img).toDataURL();
  });
  handle('studio:saveAs', async (p) => {
    const file = String(p || '');
    if (!fs.existsSync(file)) throw new Error('File not found.');
    const r = await dialog.showSaveDialog(win, { title: 'Save as', defaultPath: path.join(app.getPath('pictures'), path.basename(file)), filters: [{ name: path.extname(file).slice(1).toUpperCase() || 'File', extensions: [path.extname(file).slice(1) || '*'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.copyFileSync(file, r.filePath);
    return r.filePath;
  });
  handle('studio:vision', async (req) => {
    const images = (req.images || []).map(String).filter((p) => fs.existsSync(p)).slice(0, 4);
    if (!images.length) throw new Error('Attach an image first.');
    const t0 = Date.now();
    const rec = await studioRun({ title: 'Chat · image question', code: visionCode({ question: String(req.question || 'Describe this image in detail.').slice(0, 4000), max_tokens: 4096 }), inputs: images, modelKey: `vision:${VISION_MODEL}`, needGb: 9 });
    const out = outputFile(rec, 'response.json');
    return { text: out ? JSON.parse(fs.readFileSync(out, 'utf8')).text : '', account: jobAccount(rec), ms: Date.now() - t0 };
  });
  // ---- Design studio: presentations, Word documents, graphics, websites, logos
  const designImage = async (prompt, size) => {
    const model = gatewayConfig().models.find((m) => m.type === 'image') || DEFAULT_MODELS.find((m) => m.type === 'image');
    const { width, height } = require('./apiJobs').parseSize(size);
    const rec = await runApiJob({
      title: 'Design · picture',
      code: imageCode({ hf_model: model.hf, prompt: String(prompt).slice(0, 1500), negative_prompt: 'text, watermark, letters, logo, blurry, low quality', n: 1, width, height, steps: model.steps || 25, guidance: model.guidance ?? 7 }),
      modelKey: `image:${model.hf}`,
      source: { type: 'api', app: 'Colab Connect design', appId: 'builtin-design' },
    });
    if (rec.status !== 'done') throw new Error(rec.error || `The picture job ended with status "${rec.status}".`);
    const img = (rec.outputs || []).find((o) => /^image\//.test(o.mime || ''));
    if (!img) throw new Error('The picture job returned no image.');
    return `data:${img.mime};base64,${fs.readFileSync(img.path).toString('base64')}`;
  };
  const design = new DesignService({
    complete: (req) => chatComplete(req),
    image: designImage,
    BrowserWindow,
    outDir: dataDir.sub('designs'),
    dataDir: path.join(userDir(), 'designs'),
    progress: (p) => send('design:progress', p),
  });
  handle('design:meta', () => design.meta());
  handle('design:generate', (req) => design.generate(req || {}));
  handle('design:revise', (project, instruction, o) => design.revise(project, instruction, o || {}));
  handle('design:preview', (project) => design.preview(project));
  handle('design:export', (project, format, o) => design.exportAs(project, String(format), o || {}));
  handle('design:list', () => design.list());
  handle('design:load', (id) => design.load(id));
  handle('design:remove', (id) => design.remove(id));
  handle('design:source', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Use a file as source material', properties: ['openFile'], filters: [{ name: 'Documents', extensions: ['pdf', 'docx', 'txt', 'md', 'csv', 'json', 'html', 'pptx'] }, { name: 'All files', extensions: ['*'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const d = await docs.extract(r.filePaths[0]);
    return { name: d.name, text: String(d.text || '').slice(0, 20000) };
  });
  handle('design:outDir', () => {
    fs.mkdirSync(design.outDir, { recursive: true });
    shell.openPath(design.outDir);
  });

  handle('studio:open', (p, reveal) => {
    const file = String(p);
    if (!fs.existsSync(file)) throw new Error('File not found.');
    if (reveal) shell.showItemInFolder(file);
    else shell.openPath(file);
  });

  // ---- one-click start of every GPU engine
  handle('engines:start', async () => {
    const steps = [];
    for (const a of accounts.accounts) {
      if (a.needsReconnect) {
        steps.push({ account: a.email, status: 'error', text: 'Needs reconnecting (Accounts page).' });
        continue;
      }
      try {
        let info = bridgeFor(a.email).info;
        if (!info) info = await bridgeFor(a.email).setup();
        const h = scheduler.health(a.email);
        if (h === 'ready' || h === 'busy') {
          steps.push({ account: a.email, status: 'ok', text: `Already running (${(heartbeats[a.email] || {}).gpu || 'GPU'}).` });
        } else {
          await shell.openExternal(asAccountUrl(a.email, info.notebookUrl));
          steps.push({ account: a.email, status: 'action', text: 'Opened its Colab notebook in your browser. Click Runtime → Run all there (Google requires this one click).' });
        }
      } catch (e) {
        steps.push({ account: a.email, status: 'error', text: e.message });
      }
    }
    await kaggle.refreshAll().catch(() => {});
    applyKaggleQuota();
    for (const k of kaggle.accounts()) {
      if (k.status === 'invalid') steps.push({ account: k.id, status: 'error', text: 'Kaggle rejected the token. Add the account again.' });
      else if (kaggle.quotaExhausted(k.username)) steps.push({ account: k.id, status: 'error', text: 'Weekly GPU quota used up.' });
      else {
        const left = k.quota && k.quota.remainingSec != null ? `${(k.quota.remainingSec / 3600).toFixed(1)} h of GPU left this week` : 'ready';
        steps.push({ account: k.id, status: 'ok', text: `Ready: starts by itself when a job needs it (${left}).` });
      }
    }
    if (!steps.length) steps.push({ account: null, status: 'error', text: 'No accounts yet. Add a Google or Kaggle account first.' });
    setTimeout(pollHeartbeats, 4000);
    pushState();
    return steps;
  });

  // ---- model browser (Hugging Face)
  handle('hub:search', (params) => hub.search(params || {}));
  handle('hub:files', (repo) => hub.files(String(repo)));
  handle('hub:run', async (repo, file) => {
    const f = (await hub.files(String(repo))).find((x) => x.file === file);
    if (!f) throw new Error('That file is not in this model repository anymore.');
    if (f.fit === 'none') throw new Error(`This file needs about ${f.needGb} GB of GPU memory, more than free Colab (15 GB) or Kaggle (2 × 15 GB) GPUs have. Pick a smaller one.`);
    const entry = hub.toEntry(String(repo), f);
    const id = addGatewayModel(entry);
    // Cache it on each selected Kaggle account now (free CPU session), so Kaggle replies skip the download.
    for (const k of kaggle.accounts()) {
      if (!scheduler.disabled().has(k.id) && k.status !== 'invalid') kaggle.ensureCache(k.username, { hf: entry.hf, file: entry.file, needGb: entry.needGb }).catch(() => {});
    }
    pushState();
    return { id, where: f.fit === 'colab' ? 'Colab or Kaggle' : 'Kaggle (too big for one Colab T4)' };
  });
  // ---- Setup wizard & calibration
  const runOnAccount = (spec, timeoutMs = 25 * 60_000, onStage = null) =>
    new Promise((resolve, reject) => {
      submitJob(spec)
        .then((rec) => {
          if (onStage) activityHooks.set(rec.id, onStage);
          const timer = setTimeout(() => {
            waiters.delete(rec.id);
            activityHooks.delete(rec.id);
            reject(new Error('Timed out waiting for the runtime.'));
          }, timeoutMs);
          waiters.set(rec.id, (done) => {
            clearTimeout(timer);
            activityHooks.delete(rec.id);
            resolve(done);
          });
          schedulePoll(300);
        })
        .catch(reject);
    });
  // ---- Video studio: storyboard → render farm (shots in parallel on many GPUs) → voice-over → one video
  const VM = require('./videoModels');
  const VS = require('./videoStudio');
  videoFarm = new (require('./videoFarm').VideoFarm)({ kaggle, settings, runOnAccount, outputFile, onChange: () => send('video:farm', videoFarm.list()) });
  const videosDir = () => dataDir.sub('videos');
  const vwork = (id) => path.join(app.getPath('temp'), 'colab-connect-video', id);
  /** Accounts that can render: Google accounts with a bridge notebook, and Kaggle accounts (filtered by your choice). */
  const farmAccounts = (onlySelected = true) => {
    const sel = videoFarm.config.accounts;
    const g = accounts.accounts.filter((a) => !a.needsReconnect && bridgeFor(a.email).info).map((a) => ({ id: a.email, provider: 'google', label: a.email, health: scheduler.health(a.email), gpu: (heartbeats[a.email] || {}).gpu || null }));
    const k = kaggle.accounts().filter((a) => a.status !== 'invalid').map((a) => ({ id: a.id, provider: 'kaggle', username: a.username, label: `Kaggle · ${a.username}`, health: scheduler.health(a.id), gpuLeftH: a.quota && a.quota.remainingSec != null ? Math.round(a.quota.remainingSec / 360) / 10 : null }));
    const all = [...g, ...k];
    return onlySelected && sel ? all.filter((a) => sel.includes(a.id)) : all;
  };
  const vprog = (p) => send('video:progress', p);
  // ---- GPU pool: several accounts' GPUs combined for one big chat model
  gpuPool = new (require('./gpuPool').GpuPool)({ kaggle, settings, runOnAccount, outputFile, onChange: () => pushState() });
  gpuPool.onContext = contextSeen;
  handle('pool:accounts', () => farmAccounts(false).map((a) => ({ ...a, gpuGb: a.provider === 'kaggle' ? require('./gpuPool').NODE_GB.kaggle : require('./gpuPool').NODE_GB.colab })));
  handle('pool:plan', (req) => {
    const r = req || {};
    const m = gatewayConfig().models.find((x) => x.id === r.modelId && x.engine === 'gguf');
    const all = farmAccounts(false);
    return require('./gpuPool').planPool(m ? m.needGb : 0, all.filter((a) => (r.accounts || []).includes(a.id)));
  });
  handle('pool:start', async (req) => {
    const r = req || {};
    const m = gatewayConfig().models.find((x) => x.id === r.modelId && x.engine === 'gguf');
    if (!m) throw new Error('Pick a GGUF chat model (Models page) for the pool.');
    const chosen = farmAccounts(false).filter((a) => (r.accounts || []).includes(a.id));
    await gpuPool.start(m, chosen);
    return publicState();
  });
  handle('pool:stop', async () => {
    await gpuPool.stop();
    return publicState();
  });
  // ---- Stop GPU (per account / all) and the watchdog for idle or stuck GPUs
  const guardHolds = (id) => {
    const out = [];
    const u = isKaggleId(id) ? kname(id) : null;
    if (u && live && live.holds(u)) out.push('live chat engine');
    const vw = videoFarm.activeOn(id).length;
    if (vw) out.push(vw > 1 ? `${vw} video render workers` : 'video render worker');
    const pl = gpuPool.list();
    if (pl && !['stopped', 'error'].includes(pl.state) && pl.nodes.some((n) => n.account === id && !['stopped', 'error'].includes(n.state))) out.push('GPU pool (all its machines)');
    return out;
  };
  gpuGuard = new (require('./gpuGuard').GpuGuard)({
    settings,
    accountIds: () => [...accounts.accounts.map((a) => a.email), ...kaggle.accounts().map((k) => k.id)],
    heartbeat: (id) => (isKaggleId(id) ? kaggle.heartbeat(kname(id)) : heartbeats[id] || {}),
    activeJobs: (id) => jobs().filter((j) => jobAccount(j) === id && !TERMINAL.has(j.status)),
    cancelJob: (rec) => cancelJobRecord(rec),
    logLen: (rec) => String(liveLogs.get(rec.id) || '').length,
    holds: guardHolds,
    stopHolds: async (id) => {
      const what = guardHolds(id);
      if (isKaggleId(id) && live && live.holds(kname(id))) await live.stop(kname(id));
      await videoFarm.stopAccount(id);
      if (what.some((w) => w.startsWith('GPU pool'))) await gpuPool.stop();
      return what;
    },
    control: async (id, action) => {
      const r = await bridgeFor(id).control(action);
      if (r.outdated) return 'This account’s bridge notebook is out of date, so it can’t shut the runtime down: open it in Colab and run it again (it updates itself), or use Runtime → Disconnect and delete runtime in Colab.';
      return action === 'release' ? 'Asked the Colab runtime to clear its GPU memory (takes a few seconds).' : 'Asked Colab to shut the runtime down; the GPU is given back within a few seconds.';
    },
    onStopped: (id) => {
      lastModelOn.delete(id);
      pushState();
    },
    notice,
  });
  handle('gpu:stop', async (id, mode) => {
    const r = await gpuGuard.stop(String(id), { mode: mode === 'release' ? 'release' : 'stop', reason: 'you' });
    pushState();
    schedulePoll(1000);
    return r;
  });
  handle('gpu:stopAll', async () => {
    const r = await gpuGuard.stopAll({ reason: 'you' });
    pushState();
    schedulePoll(1000);
    return r;
  });
  handle('gpu:guard', (patch) => {
    gpuGuard.setConfig(patch || {});
    pushState();
    return publicState();
  });
  handle('pool:set', (patch) => {
    const p = patch || {};
    if (p.idleMin != null) settings.set({ gpuPool: { ...(settings.get('gpuPool') || {}), idleMin: Math.max(10, Math.min(240, Number(p.idleMin) || 30)) } });
    return publicState();
  });
  // ---- timelines (every tool's steps, for continuing and rewinding) and Dev studio file checkpoints
  const timelines = new (require('./timeline').TimelineStore)(path.join(userDir(), 'timelines'));
  const checkpoints = new (require('./checkpoints').Checkpoints)(path.join(userDir(), 'checkpoints'));
  handle('timeline:load', (tool) => timelines.load(String(tool)));
  handle('timeline:save', (tool, data) => timelines.save(String(tool), data));
  handle('dev:checkpoint', (root) => checkpoints.create(String(root)));
  handle('dev:restoreCheckpoint', (root, cid) => checkpoints.restore(String(root), String(cid)));
  handle('dev:dropCheckpoints', (root, ids) => checkpoints.drop(String(root), Array.isArray(ids) ? ids : []));
  handle('video:meta', async () => ({
    models: Object.entries(VM.VIDEO_MODELS).map(([id, m]) => ({ id, label: m.label, speed: m.speed, i2v: !!m.i2v, fps: m.fps, maxSeconds: Math.floor(((m.maxFrames || m.frames) - 1) / m.fps), defSeconds: Math.round((m.frames - 1) / m.fps), minGpuGb: m.minGpuGb || null, hd: m.hd ? `${m.hd[0]}×${m.hd[1]}` : null, size: `${m.width}×${m.height}`, audio: !!m.audio, noNegative: !!m.noNegative, lowVram: !!m.lowVram, kaggle: require('./videoFarm').fitsKaggle(id), repo: m.t2v.repo })),
    voices: await VS.voices(),
    types: Object.entries(VS.VIDEO_TYPES).map(([id, t]) => ({ id, label: t.label })),
    sfx: Object.keys(VS.SFX),
    maxShotSeconds: 60,
    folder: videosDir(),
  }));
  handle('video:farm', () => ({ workers: videoFarm.list(), config: videoFarm.config, accounts: farmAccounts(false) }));
  handle('video:farmConfig', (patch) => {
    videoFarm.setConfig(patch || {});
    return { workers: videoFarm.list(), config: videoFarm.config, accounts: farmAccounts(false) };
  });
  handle('video:prepare', (model) => {
    const all = farmAccounts();
    const list = require('./videoFarm').accountsFor(String(model), all);
    videoFarm.prepare(String(model), list).catch(() => {});
    return { started: list.length, skippedKaggle: all.length - list.length };
  });
  handle('video:stopWorkers', () => videoFarm.stopAll());
  handle('video:storyboard', async (req) => {
    const r = req || {};
    const model = r.chatModel || defaultChatModel();
    const script = String(r.script || '');
    const type = VS.resolveVideoType(r.type, `${script}\n${r.style || ''}`);
    const shots = await VS.storyboard({ script, style: String(r.style || ''), type, maxShots: Math.max(1, Math.min(120, Number(r.maxShots) || 12)), complete: llm(model), onPart: (i, n) => vprog({ phase: 'board', text: `Writing part ${i} of ${n} of the storyboard` }) });
    return { shots, type, typeLabel: VS.VIDEO_TYPES[type].label };
  });
  handle('video:revise', async (req) => {
    const r = req || {};
    const model = r.chatModel || defaultChatModel();
    if (!model) throw new Error('Pick a chat model in Chat first.');
    return VS.reviseStoryboard({ shots: Array.isArray(r.shots) ? r.shots : [], instruction: String(r.instruction || ''), type: r.type, title: String(r.title || ''), complete: llm(model) });
  });
  handle('video:importGallery', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose the pictures of your story (in order)', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
    if (r.canceled) return [];
    // story order: by file name, with numbers compared as numbers (page2 before page10)
    return r.filePaths.slice().sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true })).slice(0, 200);
  });
  /**
   * Story from pictures: manga pages are cut into panels, the vision model reads each panel (scene, action,
   * speech bubbles, sound words), then the chat model gives the cast consistent names and adds narration.
   */
  handle('video:story', async (req) => {
    const r = req || {};
    const { nativeImage } = require('electron');
    const id = `story-${Date.now().toString(36)}`;
    const dir = path.join(vwork(id), 'panels');
    fs.mkdirSync(dir, { recursive: true });
    const pics = (r.images || []).map(String).filter((p) => fs.existsSync(p)).slice(0, 200);
    if (!pics.length) throw new Error('Add the pictures first.');
    // 1. panels
    const panels = [];
    for (let i = 0; i < pics.length; i++) {
      vprog({ phase: 'story', text: `Finding the panels on page ${i + 1} of ${pics.length}` });
      const img = nativeImage.createFromPath(pics[i]);
      if (img.isEmpty()) continue;
      let rects = [null];
      if (r.split !== false) {
        const sz = img.getSize();
        const small = sz.width > 1000 ? img.resize({ width: 1000 }) : img;
        const ss = small.getSize();
        const k = sz.width / ss.width;
        rects = VS.panelRects({ width: ss.width, height: ss.height, data: small.toBitmap() }, { rtl: r.rtl !== false }).map((q) => ({ x: Math.round(q.x * k), y: Math.round(q.y * k), width: Math.round(q.w * k), height: Math.round(q.h * k) }));
        if (rects.length === 1 && rects[0].width >= sz.width * 0.95 && rects[0].height >= sz.height * 0.95) rects = [null];
      }
      rects.forEach((q, j) => {
        if (!q) return panels.push(pics[i]);
        const pad = 4;
        const c = img.crop({ x: Math.max(0, q.x - pad), y: Math.max(0, q.y - pad), width: Math.min(img.getSize().width - Math.max(0, q.x - pad), q.width + pad * 2), height: Math.min(img.getSize().height - Math.max(0, q.y - pad), q.height + pad * 2) });
        const f = path.join(dir, `p${String(i + 1).padStart(3, '0')}-${String(j + 1).padStart(2, '0')}.png`);
        fs.writeFileSync(f, c.toPNG());
        panels.push(f);
      });
    }
    if (!panels.length) throw new Error('None of the pictures could be read.');
    const list = panels.slice(0, 160);
    // 2. vision: several panels per GPU job (Kaggle jobs carry their pictures inside a 1 MB script)
    const small = list.map((p, i) => {
      const im = nativeImage.createFromPath(p);
      const s = im.getSize();
      const fit = Math.max(s.width, s.height) > 1024 ? im.resize(s.width >= s.height ? { width: 1024, quality: 'best' } : { height: 1024, quality: 'best' }) : im;
      let q = 85;
      let buf = fit.toJPEG(q);
      while (buf.length > 150 * 1024 && q > 50) buf = fit.toJPEG((q -= 10));
      const f = path.join(dir, `v-${String(i).padStart(4, '0')}.jpg`);
      fs.writeFileSync(f, buf);
      return f;
    });
    const batches = [];
    let cur = [];
    let size = 0;
    for (const f of small) {
      const b = fs.statSync(f).size;
      if (cur.length && (size + b > 600 * 1024 || cur.length >= 6)) {
        batches.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(f);
      size += b;
    }
    if (cur.length) batches.push(cur);
    const answers = new Array(list.length).fill('');
    let done = 0;
    let failed = 0;
    let lastErr = '';
    const runBatch = async (b) => {
      try {
        const rec = await studioRun({ title: 'Video studio · reading the story', code: visionBatchCode({ question: VS.PANEL_QUESTION, max_tokens: 450 }), inputs: b, modelKey: `vision:${VISION_MODEL}`, needGb: 9 });
        const out = outputFile(rec, 'response.json');
        const res = out ? JSON.parse(fs.readFileSync(out, 'utf8')).answers || [] : [];
        for (const a of res) {
          const i = small.indexOf(b.find((f) => path.basename(f) === a.file));
          if (i >= 0) answers[i] = a.text;
        }
      } catch (e) {
        failed += b.length;
        lastErr = e.message;
      }
      done += b.length;
      vprog({ phase: 'story', text: `Reading the pictures: ${done} of ${list.length}` });
    };
    // two batches at a time (two GPU accounts or sessions can read in parallel)
    const queue = batches.slice();
    await Promise.all([0, 1].map(async () => {
      while (queue.length) await runBatch(queue.shift());
    }));
    if (failed === list.length) throw new Error(`The pictures could not be read on the GPU: ${lastErr}`);
    const analyses = answers.map((t) => VS.parsePanel(t));
    // 3. story pass: consistent names and narration (needs a chat model; skipped if none)
    let pass = null;
    const model = r.chatModel || defaultChatModel();
    if (model) {
      vprog({ phase: 'story', text: 'Writing the script: names, dialogue and narration' });
      const notes = analyses.map((a, i) => `Panel ${i + 1}: ${a.scene || '(no description)'}${a.action ? ` [${a.action}]` : ''}${a.characters.length ? ` Characters: ${a.characters.map((c) => `${c.name} (${c.gender}${c.look ? `, ${c.look}` : ''})`).join('; ')}.` : ''}${a.lines.map((l) => ` ${l.speaker} says: "${l.text}"`).join('')}${a.sounds.length ? ` Sounds: ${a.sounds.join(', ')}.` : ''}`).join('\n');
      try {
        pass = VS.parseStoryPass(await llm(model)([{ role: 'system', content: VS.STORY_SYSTEM }, { role: 'user', content: `${r.narrate === false ? 'Do not add narration (leave NARRATION empty).\n' : ''}Panels:\n${notes.slice(0, 14000)}` }], 3500), list.length);
      } catch (_) {
        pass = null;
      }
    }
    const spec = VM.VIDEO_MODELS[r.model] || VM.VIDEO_MODELS.ltxv;
    const shots = VS.storyShots(list, analyses, pass, { i2v: !!spec.i2v && r.animate !== false });
    const genders = {};
    analyses.forEach((a) => a.characters.forEach((c) => (genders[c.name] = genders[c.name] || c.gender)));
    if (pass) Object.assign(genders, pass.cast);
    const names = [...new Set(shots.flatMap((s) => s.lines.map((l) => l.speaker)))];
    const cast = VS.autoCast(names, genders, await VS.voices());
    return { shots, cast, panels: list.length, pages: pics.length, unread: failed, usedChat: !!pass, read: answers.map((t) => String(t || '').slice(0, 1500)) };
  });
  handle('video:detectType', (text, source) => {
    const type = VS.detectVideoType(String(text || ''), { source });
    return { type, label: VS.VIDEO_TYPES[type].label };
  });
  handle('video:importPdf', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Open a manga / comic PDF', properties: ['openFile'], filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const id = `pdf-${Date.now().toString(36)}`;
    return VS.pdfPages(r.filePaths[0], path.join(vwork(id), 'pages'), { maxPages: 60, onPage: (i, n) => vprog({ phase: 'import', text: `Reading page ${i} of ${n}` }) });
  });
  handle('video:importPhotos', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose photos or pictures', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
    return r.canceled ? [] : r.filePaths.slice(0, 60);
  });
  // a script that already has its storyboard (the template, a CSV sheet, JSON, a Word file…)
  handle('video:importBoard', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import a script / storyboard', properties: ['openFile'], filters: [{ name: 'Scripts and storyboards', extensions: ['txt', 'md', 'csv', 'json', 'docx', 'pdf', 'rtf'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const file = r.filePaths[0];
    const ext = path.extname(file).slice(1).toLowerCase();
    let text;
    if (['txt', 'md', 'csv', 'json'].includes(ext)) text = fs.readFileSync(file, 'utf8');
    else {
      const d = await docs.extract(file);
      if (d.kind !== 'text') throw new Error(d.note || 'This file has no readable text.');
      text = String(d.text || '');
    }
    if (!text.trim()) throw new Error('The file is empty.');
    return { name: path.basename(file), ...VS.parseStoryboardFile(text.slice(0, 400_000), { ext }) };
  });
  handle('video:saveTemplate', async (kind) => {
    const csv = kind === 'csv';
    const r = await dialog.showSaveDialog(win, {
      title: 'Save the storyboard template',
      defaultPath: path.join(app.getPath('documents'), csv ? 'video-storyboard-template.csv' : 'video-storyboard-template.txt'),
      filters: [csv ? { name: 'Spreadsheet (CSV)', extensions: ['csv'] } : { name: 'Text', extensions: ['txt'] }],
    });
    if (r.canceled || !r.filePath) return null;
    // a BOM so Excel opens the CSV as UTF-8 (names with accents stay right)
    fs.writeFileSync(r.filePath, csv ? `﻿${VS.STORYBOARD_CSV}` : VS.STORYBOARD_TEMPLATE.replace(/\n/g, '\r\n'), 'utf8');
    shell.showItemInFolder(r.filePath);
    return r.filePath;
  });
  handle('video:pickMusic', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose background music', properties: ['openFile'], filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('video:read', (p) => {
    const file = String(p || '');
    if (!/\.mp4$/i.test(file) || !fs.existsSync(file)) throw new Error('Video not found.');
    if (fs.statSync(file).size > 150 * 1024 * 1024) return null; // too big to preview inline: open it instead
    return `data:video/mp4;base64,${fs.readFileSync(file).toString('base64')}`;
  });
  handle('video:thumb', (p) => {
    const file = String(p || '');
    if (!fs.existsSync(file)) return null;
    const { nativeImage } = require('electron');
    const img = nativeImage.createFromPath(file);
    return img.isEmpty() ? null : img.resize({ width: 320, quality: 'good' }).toDataURL();
  });
  handle('video:speakTest', async (voice, rate, pitch, text) => {
    const f = path.join(vwork('voice'), `test-${Date.now()}.wav`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    await VS.speakAs(String(text || 'This is how the narration will sound in your video.').slice(0, 300), f, { voice, rate, pitch: Number(pitch) || 1 });
    return `data:audio/wav;base64,${fs.readFileSync(f).toString('base64')}`;
  });
  handle('video:render', async (project) => {
    const p = project || {};
    const spec = VM.VIDEO_MODELS[p.model] || VM.VIDEO_MODELS.ltxv;
    const shots = (p.shots || []).filter((s) => s && (s.prompt || s.image));
    if (!shots.length) throw new Error('Add at least one shot.');
    const id = `v-${Date.now().toString(36)}`;
    const work = vwork(id);
    fs.mkdirSync(work, { recursive: true });
    const aspect = ['9:16', '1:1'].includes(p.aspect) ? p.aspect : '16:9';
    // output size: 720p (default), 1080p or 1440p; the frames are scaled up in the final edit
    const short = { '720': 720, '1080': 1080, '1440': 1440 }[String(p.output || '720')] || 720;
    const long = Math.round((short * 16) / 9 / 2) * 2;
    const [OW, OH] = aspect === '16:9' ? [long, short] : aspect === '9:16' ? [short, long] : [short, short];
    // render size: the model's own, or its larger HD size (slower, more detail) when it has one
    const [bw, bh] = p.detail === 'hd' && spec.hd ? spec.hd : [spec.width, spec.height];
    const [gw, gh] = aspect === '16:9' ? [bw, bh] : aspect === '9:16' ? [bh, bw] : [bh, bh];
    const state = shots.map((s, i) => ({ n: i + 1, state: s.mode === 'motion' ? 'motion' : 'waiting' }));
    const report = (text, phase = 'render') => vprog({ id, phase, text, shots: state });
    // 1. sound first: narration, character dialogue (one voice per character) and sound effects; each
    //    shot then lasts as long as its sound
    const voiceOn = p.voice && p.voice.on;
    const cast = p.cast && typeof p.cast === 'object' ? p.cast : {};
    const voiceDur = [];
    const sfxDir = path.join(work, 'sfx');
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const lines = voiceOn && Array.isArray(s.lines) ? s.lines.filter((l) => l && l.text) : [];
      const sfx = p.sfx !== false && Array.isArray(s.sfx) ? s.sfx.filter((x) => VS.SFX[x]) : [];
      voiceDur[i] = 0;
      if (!(voiceOn && s.narration) && !lines.length && !sfx.length) continue;
      report(`Recording the sound (${i + 1} of ${shots.length})`, 'voice');
      const parts = [];
      if (voiceOn && s.narration) parts.push({ wav: await VS.speak(s.narration, path.join(work, `voice-${i + 1}.wav`), { voice: p.voice.id, rate: p.voice.rate }), text: s.narration, speaker: 'Narrator' });
      for (let j = 0; j < lines.length; j++) {
        const c = cast[lines[j].speaker] || {};
        parts.push({ wav: await VS.speakAs(lines[j].text, path.join(work, `line-${i + 1}-${j + 1}.wav`), { voice: c.voice || p.voice.id, rate: c.rate != null ? c.rate : p.voice.rate, pitch: c.pitch || 1 }), text: lines[j].text, speaker: lines[j].speaker });
      }
      const fx = [];
      for (let j = 0; j < sfx.length; j++) fx.push({ wav: await VS.makeSfx(sfx[j], path.join(sfxDir, `${sfx[j]}.wav`)), at: 0.1 + j * 0.45, vol: ['rain', 'wind'].includes(sfx[j]) ? 0.5 : 0.8 });
      const mix = await VS.mixShotAudio({ parts, sfx: fx, minDur: 0, out: path.join(work, `sound-${i + 1}.wav`) });
      if (!mix.file) continue;
      s.voiceWav = mix.file;
      s.subs = mix.subs.length ? mix.subs : null;
      voiceDur[i] = mix.dur;
    }
    // 2. AI shots on the render farm, in parallel
    const ai = shots.map((s, i) => ({ s, i })).filter((x) => x.s.mode !== 'motion');
    if (ai.length) {
      const active = videoFarm.list().filter((w) => w.model === p.model && ['starting', 'loading', 'ready', 'busy', 'waiting'].includes(w.state));
      if (!active.length) {
        const all = farmAccounts();
        if (!all.length) throw new Error('No GPU account is selected for rendering (Video studio → GPUs).');
        const list = require('./videoFarm').accountsFor(p.model, all);
        if (!list.length && spec.lowVram) throw new Error(`${spec.label.split(' (')[0]} runs on Kaggle accounts ("GPU T4 ×2") or Colab Pro L4 / A100 / H100. Tick at least one of those in Video studio → GPUs (free Colab T4s are too small).`);
        if (!list.length) throw new Error(`${spec.label.split(' ·')[0]} needs about ${spec.minGpuGb} GB of GPU memory, more than a Kaggle session has (GPUs of different accounts can't be combined for video: every step would send hundreds of MB between them). Tick a Colab account with a big GPU (Colab Pro A100 / H100), or pick a model for free GPUs such as Wan 2.2.`);
        report(`Starting render workers on ${list.length} account(s) and loading ${spec.label.split(' ·')[0]}`);
        videoFarm.prepare(p.model, list).catch(() => {});
      }
      const maxSec = ((spec.maxFrames || spec.frames) - 1) / spec.fps;
      const vtype = VS.resolveVideoType(p.type, [p.title, p.style, ...shots.map((s) => s.prompt)].filter(Boolean).join('\n'), { source: p.source });
      const look = VS.VIDEO_TYPES[vtype];
      report(`Video type: ${look.label}`);
      // short storyboard lines → the long, concrete descriptions video models need to look real
      const enhanced = new Map();
      const chatModel = p.chatModel || defaultChatModel();
      if (p.enhance !== false && chatModel) {
        report('Writing detailed shot descriptions for a more realistic look');
        try {
          const list = ai.map((x) => x.s.prompt || 'gentle natural motion');
          const better = await VS.enhanceShotPrompts({ prompts: list, type: vtype, style: p.style || '', complete: llm(chatModel) });
          ai.forEach((x, k) => better[k] !== list[k] && enhanced.set(x.i, better[k]));
          report(`Detailed ${enhanced.size} of ${ai.length} shot descriptions`);
        } catch (e) {
          report(`Using the storyboard text as it is (could not detail it: ${String(e.message || e).slice(0, 120)})`);
        }
      }
      const { nativeImage } = require('electron');
      const b64img = (file) => {
        const im = nativeImage.createFromPath(file);
        const sz = im.getSize();
        return (sz.width > 1280 || sz.height > 1280 ? im.resize(sz.width >= sz.height ? { width: 1280 } : { height: 1280 }) : im).toJPEG(92).toString('base64');
      };
      // long shots (longer than the model can make at once) are made in parts: each next part starts from
      // the last frame of the one before (image-to-video), so the motion continues; parts render in rounds,
      // and every round still renders all shots in parallel on the farm
      const plan = ai.map(({ s, i }) => {
        const want = Math.min(60, Math.max(Number(s.seconds) || (spec.frames - 1) / spec.fps, voiceDur[i] ? voiceDur[i] + 0.3 : 0));
        const parts = Math.max(1, Math.ceil(want / maxSec - 0.05));
        return { s, i, parts, secs: want / parts, files: [], seed: Number(s.seed) || 1 + Math.floor(Math.random() * 2e9), failed: null };
      });
      const rounds = Math.max(...plan.map((x) => x.parts));
      const totalParts = plan.reduce((t, x) => t + x.parts, 0);
      let partsDone = 0;
      for (let round = 0; round < rounds; round++) {
        const todo = plan.filter((x) => x.parts > round && !x.failed);
        if (!todo.length) break;
        const jobs = await Promise.all(todo.map(async (x) => {
          // models that make their own sound hear what the shot should sound like (sound effects, mood)
          const hear = spec.audio && Array.isArray(x.s.sfx) && x.s.sfx.length ? `sound of ${x.s.sfx.join(', ')}` : '';
          const job = { model: p.model, prompt: [enhanced.get(x.i) || x.s.prompt || 'gentle natural motion', p.style, look.prompt, hear].filter(Boolean).join(', '), negative: [p.negative, look.negative, 'blurry, low quality, distorted, watermark, jitter, deformed'].filter(Boolean).join(', '), width: gw, height: gh, frames: Math.round(x.secs * spec.fps) + 1, fps: spec.fps, steps: Number(p.stepsMul) > 0 ? Math.max(4, Math.round(spec.steps * Number(p.stepsMul))) : undefined, seed: x.seed + round };
          if (round === 0 && x.s.image && fs.existsSync(x.s.image)) job.image_b64 = b64img(x.s.image);
          else if (round > 0 && spec.i2v) job.image_b64 = b64img(await VS.lastFrame(x.files[round - 1], path.join(work, `last-${x.i + 1}-${round}.png`)));
          return { n: x.i + 1, job, out: path.join(work, `shot-${x.i + 1}${round ? `-part${round + 1}` : ''}.mp4`) };
        }));
        const res = await videoFarm.renderAll(jobs, {
          waitMs: 90 * 60_000,
          onShot: (u) => {
            Object.assign(state[u.n - 1], u, u.state === 'done' && plan.find((x) => x.i === u.n - 1).parts > round + 1 ? { state: 'rendering', stage: `part ${round + 1} done` } : {});
            if (u.state === 'done') partsDone++;
            report(rounds > 1 ? `Rendering: ${partsDone} of ${totalParts} parts done (long shots are made in parts)` : `Rendering ${state.filter((x) => x.state === 'done').length} of ${ai.length} shots done`);
          },
        });
        res.forEach((r) => {
          const x = plan.find((y) => y.i === r.n - 1);
          if (r && r.file) x.files.push(r.file);
          else x.failed = (r && r.error) || 'failed';
        });
      }
      for (const x of plan) {
        if (!x.files.length) continue;
        x.s.file = x.files.length > 1 ? await VS.joinClips(x.files, path.join(work, `shot-${x.i + 1}-long.mp4`), { audio: !!spec.audio }) : x.files[0];
        x.s.keepAudio = !!spec.audio;
        state[x.i].state = 'done';
      }
      const failed = plan.filter((x) => !x.files.length);
      if (failed.length === plan.length) throw new Error(`No shot could be rendered: ${(failed[0] && failed[0].failed) || 'no GPU worker'}`);
      // a failed AI shot falls back to a motion shot of its picture (if it has one), else it is left out
      failed.forEach((x) => {
        if (!x.s.image) x.s.skip = true;
      });
    }
    // 3. join everything
    const slug = String(p.title || shots[0].prompt || 'video').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'video';
    const out = path.join(videosDir(), `${slug}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.mp4`);
    const r = await VS.assemble({
      shots: shots.filter((s) => !s.skip).map((s) => ({ file: s.file, image: s.file ? null : s.image, seconds: s.seconds, narration: s.narration, voiceWav: s.voiceWav, subs: s.subs, action: s.action, keepAudio: !!(s.file && s.keepAudio), modelAudioVolume: p.modelAudioVolume })),
      out, width: OW, height: OH, fps: 24, music: p.music, musicVolume: p.musicVolume, subtitles: p.subtitles !== false, work: path.join(work, 'edit'),
    }, { onStage: (t) => report(t, 'edit') });
    report('Done', 'done');
    return { ...r, shotStates: state };
  });
  const setupDeps = {
    hubFiles: (repo) => hub.files(repo),
    models: () => gatewayConfig().models,
    addModel: (e) => addGatewayModel({ hf: e.repo || e.hf, file: e.file, needGb: e.needGb, id: e.configured ? e.id : undefined }),
    internet: async () => {
      const probe = async (url) => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10_000);
        try {
          const r = await fetch(url, { method: 'GET', signal: ctrl.signal });
          return r.status < 500;
        } catch (_) {
          return false;
        } finally {
          clearTimeout(t);
        }
      };
      const [hf, kg, gg] = await Promise.all([probe('https://huggingface.co/api/models?limit=1'), probe('https://www.kaggle.com/'), probe('https://www.googleapis.com/discovery/v1/apis?name=drive')]);
      const parts = [`Hugging Face ${hf ? '✓' : '✗'}`, `Kaggle ${kg ? '✓' : '✗'}`, `Google ${gg ? '✓' : '✗'}`];
      return { ok: hf && (kg || gg), detail: hf && (kg || gg) ? parts.join(' · ') : `${parts.join(' · ')} — check your internet connection, VPN or firewall.` };
    },
    ensureGateway: async () => {
      let fixed = '';
      if (!gatewayConfig().enabled) {
        settings.set({ gateway: { ...(settings.get('gateway') || {}), enabled: true } });
        fixed = 'Turned the Local AI API on.';
      }
      await applyGateway();
      if (!gateway.running) {
        // port taken: move to the next free one
        const g = { ...(settings.get('gateway') || {}) };
        const old = Number(g.port) || 8765;
        g.port = old + 1;
        settings.set({ gateway: g });
        await applyGateway();
        if (gateway.running) fixed = `${fixed} Port ${old} was busy, so it now uses port ${g.port}.`.trim();
      }
      return { ok: gateway.running, fixed, detail: gateway.running ? `Running at ${gateway.baseUrl}` : gateway.status().error || 'Could not start.' };
    },
    kaggleAccounts: () => kaggle.accounts(),
    kaggleRefresh: async () => {
      await kaggle.refreshAll();
      applyKaggleQuota();
    },
    kaggleCache: async (username, e) => {
      const gguf = { hf: e.repo || e.hf, file: e.file, needGb: e.needGb };
      let c;
      try {
        c = await kaggle.ensureCache(username, gguf);
      } catch (err) {
        return { status: 'waiting', error: err.message }; // e.g. Kaggle rate limit: try again on the next round
      }
      if (!c) return { status: 'skipped' }; // too big for a Kaggle notebook's output
      await kaggle.cacheReady(username, gguf).catch(() => null); // throttled: asks Kaggle at most every 20 s
      return kaggle.cacheState(username, gguf);
    },
    googleAccounts: () => accounts.accounts,
    bridgeInfo: (email) => bridgeFor(email).info,
    bridgeVersion: require('./notebook').BRIDGE_VERSION,
    bridgeSetup: async (email) => {
      const info = await bridgeFor(email).setup();
      await pollHeartbeats();
      return info;
    },
    heartbeat: (email) => heartbeats[email] || {},
    openNotebook: async (email) => {
      const info = bridgeFor(email).info;
      if (info) await shell.openExternal(asAccountUrl(email, info.notebookUrl));
    },
    testChat: async ({ account, entry, fresh, onStage }) => {
      const t0 = Date.now();
      const rec = await runOnAccount(
        {
        title: `Setup test · ${entry.id}`,
        account,
        fresh,
        modelKey: `gguf:${entry.repo || entry.hf}:${entry.file}`,
        needGb: entry.needGb,
        ggufModel: { hf: entry.repo || entry.hf, file: entry.file, needGb: entry.needGb },
        code: ggufChatCode({ hf_model: entry.repo || entry.hf, gguf_file: entry.file, messages: [{ role: 'user', content: 'Reply with one short friendly sentence saying you are ready.' }], max_tokens: 64, temperature: 0.2, stop: [] }),
        source: { type: 'api', app: 'Colab Connect setup', appId: 'builtin-setup' },
        },
        40 * 60_000,
        onStage
      );
      if (rec.status !== 'done') return { ok: false, error: `${rec.error || rec.status} ${String(rec.log || '').slice(-3000)}` };
      const out = outputFile(rec, 'response.json');
      const j = out ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
      if (!isKaggleId(account)) lastModelOn.set(account, { session: (heartbeats[account] || {}).session, key: `gguf:${entry.repo || entry.hf}:${entry.file}` });
      return { ok: !!j.text, text: j.text, tokensPerSecond: j.tokens_per_second || null, ms: Date.now() - t0, error: j.text ? null : 'The model answered with no text.' };
    },
    apply: async ({ modelId, accountIds, providers }) => {
      lastChatModelId = modelId;
      const all = allAccountIds();
      const on = all.filter((id) => (isKaggleId(id) ? providers.includes('kaggle') : providers.includes('colab')));
      if (accountIds.length) scheduler.setEnabled(on.length ? on : all);
      scheduler.setConfig({ autoWarm: true, autoSwitch: all.length > 1 ? true : scheduler.config.autoSwitch });
      settings.set({ setup: { ...(settings.get('setup') || {}), done: !!accountIds.length, model: modelId, providers, at: Date.now(), ready: accountIds, stage: accountIds.length ? 'done' : (settings.get('setup') || {}).stage } });
      pushState();
    },
  };
  const { Setup } = require('./setup');
  setupRunner = new Setup(setupDeps);
  handle('setup:recommend', (providers) => setupRunner.recommend((providers || []).map(String)));
  handle('setup:calibrate', async (plan) => {
    pushState();
    try {
      const r = await setupRunner.calibrate(plan || {}, (steps) => send('setup:progress', steps));
      if (!r.ok) settings.set({ setup: { ...(settings.get('setup') || {}), lastRun: Date.now(), lastOk: false } });
      return r;
    } finally {
      pushState();
    }
  });
  handle('setup:cancel', () => setupRunner.cancel());
  handle('setup:dismiss', () => {
    settings.set({ setup: { ...(settings.get('setup') || {}), dismissed: Date.now() } });
    pushState();
  });

  handle('hub:download', async (repo, file, size) => {
    const lmHome = lmstudio.status().home || path.join(require('os').homedir(), '.lmstudio');
    const modelsDir = (lmstudio.status().modelDirs || [])[0] || path.join(lmHome, 'models');
    const id = `${repo}/${file}`;
    if (downloads.has(id)) throw new Error('Already downloading.');
    const ctrl = new AbortController();
    downloads.set(id, ctrl);
    const report = (p) => send('hubDownload', { id, repo, file, ...p });
    report({ status: 'downloading', received: 0, total: size || null });
    let last = 0;
    hub
      .download({ repo: String(repo), file: String(file), size: Number(size) || null, modelsDir, signal: ctrl.signal, onProgress: (p) => { if (Date.now() - last > 700) { last = Date.now(); report({ status: 'downloading', ...p }); } } })
      .then((dest) => {
        report({ status: 'done', path: dest });
        notice({ kind: 'info', message: `Downloaded ${path.basename(dest)} into ${modelsDir}. It now shows up in ${lmstudio.status().productName} too.` });
        pollLmStudio(true).catch(() => {});
      })
      .catch((e) => report({ status: ctrl.signal.aborted ? 'cancelled' : 'error', error: e.message }))
      .finally(() => downloads.delete(id));
    return { id, modelsDir };
  });
  handle('hub:cancel', (id) => {
    const c = downloads.get(String(id));
    if (c) c.abort();
  });

  // ---- built-in chat (goes through the local API so it gets Colab, automatic switching and the Bionic fallback)
  handle('chat:send', (req) => chatComplete(req));
  /** Stop button: cancel the reply being written. Returns the text written so far. */
  handle('chat:stop', async (requestId) => {
    const rq = String(requestId);
    stoppedRequests.add(rq);
    setTimeout(() => stoppedRequests.delete(rq), 10 * 60_000);
    if (liveWaits.has(rq)) {
      liveWaits.get(rq).abort(); // the engine keeps starting in the background for the next message
      return { text: withPrefix(rq, '') };
    }
    if (live && live.abort(rq)) return { text: liveText.get(rq) || withPrefix(rq, '') };
    const id = chatRequests.get(rq);
    const rec = id && findJob(id);
    if (!rec) return { text: withPrefix(rq, '') };
    // between two parts the finished part is already in the prefix
    const partial = withPrefix(rq, TERMINAL.has(rec.status) && streamPrefix.has(rq) ? '' : streamedText(liveLogs.get(rec.id) || rec.log || '', streamPrefix.has(rq)));
    if (!TERMINAL.has(rec.status)) await backendFor(jobAccount(rec)).cancel(rec).catch(() => {});
    if (rec.kaggle) upsertJob(rec);
    schedulePoll(200);
    return { text: partial };
  });

  // ---- Writing & research: plagiarism check, academic projects, research-backed presentations
  const { checkPlagiarism } = require('./plagiarism');
  const ACAD = require('./academic');
  const writingDir = () => dataDir.sub('writing');
  const wprog = (kind) => (text) => send('writing:progress', { kind, text });
  const llm = (model) => async (messages, maxTokens) => (await chatComplete({ model, messages, maxTokens, temperature: 0.6 })).content;
  handle('writing:meta', () => ({
    levels: Object.entries(ACAD.LEVELS).map(([id, l]) => ({ id, label: l.label })),
    styles: Object.entries(ACAD.STYLES).map(([id, label]) => ({ id, label })),
    types: Object.entries(ACAD.TYPES).map(([id, t]) => ({ id, label: t.label })),
    folder: writingDir(),
  }));
  handle('writing:openFile', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Open a document to check', properties: ['openFile'], filters: [{ name: 'Documents', extensions: ['docx', 'pdf', 'txt', 'md', 'rtf', 'html'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const d = await docs.extract(r.filePaths[0]);
    if (d.kind !== 'text') throw new Error(d.note || 'This file has no readable text.');
    return { name: d.name, text: String(d.text || '') };
  });
  handle('writing:plagiarism', (text) => checkPlagiarism(String(text || '').slice(0, 60_000), { web: webTools(), onStage: wprog('plagiarism') }));
  handle('writing:project', async (req) => {
    const r = req || {};
    const writer = new ACAD.AcademicWriter({ complete: llm(r.model), web: r.research === false ? null : webTools() });
    const p = await writer.write(r, { onStage: wprog('project') });
    fs.mkdirSync(writingDir(), { recursive: true });
    const slug = p.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'project';
    const file = path.join(writingDir(), `${slug}-${new Date().toISOString().slice(0, 10)}.docx`);
    fs.writeFileSync(file, await ACAD.projectToDocx(p));
    return { file, project: p, text: ACAD.projectText(p) };
  });
  handle('writing:deck', async (req) => {
    const r = req || {};
    const stage = wprog('deck');
    let source = '';
    let sources = [];
    if (r.research !== false) {
      stage('Researching the topic on the web');
      // short excerpts: the slide instructions must still fit the model's memory (8k tokens on a T4)
      const w = await webTools().research(String(r.topic || ''), { maxPages: 4, perPageChars: 900, onStage: stage }).catch(() => ({ sources: [] }));
      sources = w.sources.map(({ n, title, url }) => ({ n, title, url }));
      source = w.sources.length ? `Facts from the web to use (real figures where relevant; end with a "Sources" slide listing these sites):\n${w.sources.map((s) => `[${s.n}] ${s.title} — ${new URL(s.url).hostname.replace(/^www\./, '')}:\n${s.text}`).join('\n\n')}` : '';
    }
    stage('Writing and designing the slides');
    const brief = `${String(r.topic || '').trim()}${r.audience ? ` (for ${String(r.audience).trim()})` : ''}${r.details ? `. ${String(r.details).trim().replace(/\s*\n+\s*/g, '; ')}` : ''}`;
    const project = await design.generate({ kind: 'deck', brief, source, mode: 'ai', options: { slides: Number(r.slides) || 10, tone: r.tone || 'professional', theme: r.theme, images: r.images !== false, model: r.model } });
    stage('Saving the PowerPoint file');
    const file = await design.exportAs(project, 'pptx');
    return { file, projectId: project.id, title: project.spec && project.spec.title, slides: project.spec && project.spec.slides ? project.spec.slides.length : 0, sources };
  });

  // ---- Dev studio: projects, files, terminal, tools, connections, deploy
  const DEP = require('./deploy');
  const PRJ = require('./projects');
  const conns = require('./connections');
  const devRoots = new Set([PRJ.PROJECTS_DIR]);
  const inRoots = (p) => {
    const full = path.resolve(String(p || ''));
    return [PRJ.PROJECTS_DIR, ...devRoots].some((r) => {
      const rel = path.relative(path.resolve(r), full);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
  };
  const needRoot = (p) => {
    if (!inRoots(p)) throw new Error('That file is outside your projects.');
    return path.resolve(p);
  };
  const devOut = (id) => (text) => send('dev:output', { id, text });
  handle('dev:projects', () => {
    fs.mkdirSync(PRJ.PROJECTS_DIR, { recursive: true });
    const extra = (settings.get('devOpened') || []).filter((d) => fs.existsSync(d));
    extra.forEach((d) => devRoots.add(d));
    const dirs = [...fs.readdirSync(PRJ.PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(PRJ.PROJECTS_DIR, d.name)), ...extra];
    return dirs.map((dir) => {
      let kinds = [];
      try {
        kinds = PRJ.detectProject(dir).kinds;
      } catch (_) {
        /* unreadable */
      }
      return { dir, name: path.basename(dir), kinds, mtime: fs.statSync(dir).mtimeMs };
    }).sort((a, b) => b.mtime - a.mtime);
  });
  handle('dev:templates', () => ({ templates: Object.entries(DEP.TEMPLATES).map(([id, t]) => ({ id, label: t.label })), targets: Object.entries(DEP.TARGETS).map(([id, t]) => ({ id, label: t.label, help: t.help || '' })), folder: PRJ.PROJECTS_DIR }));
  handle('dev:create', (req) => DEP.createProject({ name: req && req.name, template: req && req.template }, { onStage: devOut('create') }));
  handle('dev:clone', async (url) => {
    const r = PRJ.parseRepoUrl(url);
    const dest = path.join(PRJ.PROJECTS_DIR, r.repo);
    devOut('create')(`Downloading ${r.url}…`);
    const c = await PRJ.cloneRepo(url, { dest });
    return c.dir;
  });
  handle('dev:openFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Open a project folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = r.filePaths[0];
    devRoots.add(dir);
    settings.set({ devOpened: [...new Set([...(settings.get('devOpened') || []), dir])].slice(-20) });
    const perms = agent.permissions; // let the AI builder work there too
    if (!perms.folders.some((f) => path.resolve(dir).startsWith(path.resolve(f)))) agent.setPermissions({ folders: [...perms.folders, dir] });
    return dir;
  });
  // ---- projects (Home + Projects: chats, code, files, history, preview per project)
  const projectsHub = new (require('./projectsHub').ProjectsHub)({ root: () => PRJ.PROJECTS_DIR });
  handle('projects:list', () => projectsHub.list());
  handle('projects:create', (req) => projectsHub.create({ name: String((req && req.name) || ''), kind: req && req.kind === 'code' ? 'code' : 'work' }));
  handle('projects:update', (id, patch) => projectsHub.update(String(id), patch || {}));
  handle('projects:remove', (id) => projectsHub.remove(String(id)));
  handle('projects:files', (id) => projectsHub.files(String(id)));
  handle('projects:addChat', (id, chatId) => {
    const p = projectsHub.addChat(String(id), String(chatId));
    // the chat's workspace is the project folder: uploads, files the AI makes and tasks all land there
    settings.set({ workspaces: { ...(settings.get('workspaces') || {}), [String(chatId).replace(/[^\w-]/g, '').slice(0, 40)]: p.dir } });
    return p;
  });
  handle('projects:open', (id) => {
    const p = projectsHub.get(String(id));
    if (!p) throw new Error('That project no longer exists.');
    return shell.openPath(p.dir);
  });
  handle('dev:delete', (file) => {
    const f = needRoot(file);
    if (PRJ.PROJECTS_DIR && path.resolve(f).toLowerCase() === path.resolve(PRJ.PROJECTS_DIR).toLowerCase()) throw new Error('Refusing to delete the Projects folder.');
    if (fs.existsSync(f) && fs.statSync(f).isFile()) fs.rmSync(f);
    return true;
  });
  handle('dev:checkpoints', (root) => checkpoints.list(needRoot(root)));
  handle('dev:diff', (root, id) => checkpoints.diff(needRoot(root), String(id)));
  handle('dev:fileAt', (root, id, rel) => checkpoints.fileAt(needRoot(root), String(id), String(rel)));
  handle('dev:preview', async (root) => {
    // a static preview of the project (index.html / public / dist), or its running dev server
    const dir = needRoot(root);
    const pick = ['', 'public', 'dist', 'build', 'out'].map((d) => path.join(dir, d)).find((d) => fs.existsSync(path.join(d, 'index.html')));
    if (pick) return { url: await appStatics.serve(pick), how: 'static' };
    return appPreview(dir);
  });
  handle('dev:info', (root) => {
    const dir = needRoot(root);
    const p = PRJ.detectProject(dir);
    return { ...p, readme: undefined, summary: PRJ.describeProject(p, () => true).split('\nREADME')[0] };
  });
  handle('dev:tree', (root) => {
    const dir = needRoot(root);
    const out = [];
    const walk = (d, depth) => {
      if (out.length > 1500 || depth > 6) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))) {
        if (['node_modules', '.git', '.venv', '__pycache__', '.next', 'dist', 'build', '.dart_tool', '.gradle', 'bin', 'obj'].includes(e.name) && depth >= 0) {
          if (e.isDirectory()) out.push({ path: path.join(d, e.name), rel: path.relative(dir, path.join(d, e.name)), dir: true, depth, skipped: true });
          continue;
        }
        const p = path.join(d, e.name);
        out.push({ path: p, rel: path.relative(dir, p), dir: e.isDirectory(), depth });
        if (e.isDirectory()) walk(p, depth + 1);
      }
    };
    walk(dir, 0);
    return out;
  });
  handle('dev:read', (file) => {
    const f = needRoot(file);
    const st = fs.statSync(f);
    if (st.size > 2 * 1024 * 1024) throw new Error('This file is too large to edit here (over 2 MB).');
    const buf = fs.readFileSync(f);
    if (buf.includes(0)) throw new Error('This is a binary file.');
    return buf.toString('utf8');
  });
  handle('dev:write', (file, content) => {
    const f = needRoot(file);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, String(content ?? ''), 'utf8');
    return true;
  });
  handle('dev:run', async (root, command, runId) => {
    const dir = needRoot(root);
    const r = await PRJ.runPs(String(command || ''), { cwd: dir, timeoutMs: 30 * 60_000, onOutput: devOut(runId || 'terminal') });
    return { code: r.code, out: r.out.slice(-200_000) };
  });
  handle('dev:start', async (root, command) => agent.processes.start(needRoot(root), String(command || PRJ.detectProject(needRoot(root)).run || '')));
  handle('dev:stop', (id) => agent.processes.stop(String(id)));
  handle('dev:procs', () => agent.processes.list());
  handle('dev:tools', () => PRJ.toolsStatus());
  handle('dev:install', async (tool) => {
    const t = PRJ.TOOLS[String(tool)];
    if (!t) throw new Error('Unknown tool.');
    if (!t.winget) {
      shell.openExternal(t.manual);
      return { code: 0, out: `Opened the ${t.label} download page.` };
    }
    const r = await PRJ.runPs(`winget install --id ${t.winget} -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity`, { cwd: app.getPath('home'), timeoutMs: 30 * 60_000, onOutput: devOut(`install-${tool}`) });
    return { code: r.code, out: r.out.slice(-6000) };
  });
  handle('dev:connections', () => ({ list: connStore.list(), tokens: connStore.tokenNames() }));
  handle('dev:saveConnection', (c) => connStore.upsert(c || {}));
  handle('dev:removeConnection', (id) => connStore.remove(String(id)));
  handle('dev:testConnection', (id) => conns.testConnection(connStore, String(id)));
  handle('dev:pickKey', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose your SSH private key', properties: ['openFile', 'showHiddenFiles'], defaultPath: path.join(app.getPath('home'), '.ssh') });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('dev:setToken', (name, value) => {
    if (!['VERCEL_TOKEN', 'NETLIFY_AUTH_TOKEN'].includes(name)) throw new Error('Unknown token.');
    connStore.setToken(name, value);
    return connStore.tokenNames();
  });
  handle('dev:ssh', (id, command, cwd, runId) => conns.sshExec(connStore, String(id), String(command || ''), { cwd: cwd || undefined, onOutput: devOut(runId || 'ssh') }));
  handle('dev:deploy', (opts) => DEP.deploy({ ...(opts || {}), root: needRoot(opts && opts.root), store: connStore }, { onStage: devOut('deploy') }));
  handle('dev:build', (req) => {
    const r = req || {};
    const dir = needRoot(r.root);
    const model = r.model || defaultChatModel();
    const context = `You are a senior software engineer building an application in this project folder: ${dir}
Project: ${PRJ.describeProject(PRJ.detectProject(dir), (exe) => PRJ.hasTool(exe)).split('\nREADME')[0]}
Work only inside the project folder. Create or edit files with write_file (full file contents), install missing developer tools with install_tool, install dependencies and build with build_project or run_command (with "cwd" set to the project folder and a "timeout_minutes" for long installs), test it with run_project, fix any errors you see, and finish with a short summary of what you built and how to run it.`;
    return agent.start({ goal: String(r.goal || '').slice(0, 4000), model, context, maxSteps: Number(r.maxSteps) || 40 });
  });
  handle('dev:buildApp', (req) => {
    const r = req || {};
    const model = r.model || defaultChatModel();
    const complete = async (messages, maxTokens) => {
      const x = await chatComplete({ model, messages, maxTokens, temperature: 0.3 });
      return { text: x.content || '', finish: x.finishReason };
    };
    return require('./builder').buildApp({ root: needRoot(r.root), goal: String(r.goal || '').slice(0, 6000), complete, build: r.build !== false }, { onStage: devOut('builder') });
  });
  // ---- Code: the OpenHands engine and the built-in browser
  codeBrowser = new (require('./codeBrowser').CodeBrowser)({ win: () => win, emit: (s) => send('browser', s), external: (url) => shell.openExternal(url) });
  const modelContext = (id) => contextOf(require('./apiJobs').resolveModel(gatewayConfig().models, id, 'chat'));
  openhands = new (require('./openhands').OpenHands)({
    dir: path.join(userDir(), 'openhands'),
    browser: codeBrowser,
    denied: () => agent.permissions.tools,
    killTree: PRJ.killTree,
    media: async ({ media, prompt, file, shape, seconds, image }, o) => {
      const r = await comfy.run({ kind: media, prompt, shape, seconds, image, n: 1 }, o);
      const got = r.files.find((f) => f.mime.startsWith(media)) || r.files[0];
      let to = file;
      if (/\.jpe?g$/i.test(file) && got.mime !== 'image/jpeg') {
        const { nativeImage } = require('electron');
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, nativeImage.createFromPath(got.path).toJPEG(90));
      } else {
        to = file.slice(0, file.length - path.extname(file).length) + path.extname(got.path);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(got.path, to);
      }
      return { file: to, model: r.model, secs: Math.round(r.ms / 1000) };
    },
    studio,
    emit: (evt) => {
      send('code', evt);
      if (evt.confirm && win && !win.isFocused()) win.flashFrame(true);
    },
    server: (model) => {
      if (!gateway.running) throw new Error('OpenHands gets its model from this app’s local API. Turn it on in Settings → Windows apps.');
      let entry = appsReg.get(settings.get('openhandsAppId'));
      if (!entry) {
        entry = appsReg.add({ name: 'OpenHands (Code)' }); // its own key: it can be switched off like any other program
        settings.set({ openhandsAppId: entry.id });
      }
      if (entry.disabled) throw new Error('“OpenHands (Code)” is switched off in Settings → Windows apps.');
      return { baseUrl: gateway.baseUrl, key: entry.key, context: modelContext(model) };
    },
  });
  const findUv = async (onOutput) => {
    const home = app.getPath('home');
    const look = () => {
      const dirs = [...String(process.env.Path || process.env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'), path.join(process.env.LOCALAPPDATA || home, 'Microsoft', 'WinGet', 'Links')];
      return dirs.filter(Boolean).map((d) => path.join(d, 'uv.exe')).find((f) => fs.existsSync(f));
    };
    const have = look();
    if (have) return have;
    onOutput('Installing uv with winget…');
    const r = await PRJ.runPs('winget install --id astral-sh.uv -e --silent --accept-package-agreements --accept-source-agreements --disable-interactivity', { cwd: home, timeoutMs: 15 * 60_000 });
    const now = look();
    if (!now) throw new Error(`uv (needed to install OpenHands) could not be installed: ${r.out.trim().slice(-300)}`);
    return now;
  };
  handle('code:status', () => openhands.status());
  handle('code:install', () => openhands.install({ findUv, onOutput: (line) => send('code:installing', line) }));
  handle('code:session', (root) => openhands.view(needRoot(root)));
  handle('code:check', (root, model) => !!openhands.check(needRoot(root), String(model)));
  handle('code:send', (req) => openhands.send({ root: needRoot(req && req.root), text: String(req.text || '').slice(0, 40_000), model: String(req.model || ''), mode: req.mode }));
  handle('code:stop', (root) => openhands.stop(needRoot(root)));
  handle('code:answer', (root, id, how, reason) => openhands.answer(needRoot(root), id, how, reason));
  handle('code:new', (root) => openhands.reset(needRoot(root)));
  handle('code:sessions', (roots) => Object.fromEntries((roots || []).map((r) => [r, openhands.list(needRoot(r))])));
  handle('code:open', (root, id) => openhands.open(needRoot(root), String(id)));
  handle('code:remove', (root, id) => openhands.remove(needRoot(root), String(id)));
  // the project's own instructions: OpenHands reads AGENTS.md at the start of every session
  handle('code:instructions', (root, create) => {
    const f = path.join(needRoot(root), 'AGENTS.md');
    if (create && !fs.existsSync(f)) fs.writeFileSync(f, `# Instructions for ${path.basename(root)}\n\nWrite here how the AI should work in this project, for example:\n\n- Which commands start and test the app\n- Which style to keep to\n`);
    return { path: f, exists: fs.existsSync(f) };
  });
  // the colours of the window's own buttons follow the theme
  handle('frame:colors', ({ color, symbolColor } = {}) => {
    if (win && win.setTitleBarOverlay && /^#[0-9a-f]{6}$/i.test(color) && /^#[0-9a-f]{6}$/i.test(symbolColor)) win.setTitleBarOverlay({ color, symbolColor, height: 43 });
  });
  handle('code:setContext', async (id, tokens) => {
    const n = Number(tokens) > 0 ? Math.max(512, Math.min(262_144, Math.round(Number(tokens)))) : undefined; // none: the largest that fits
    const models = gatewayConfig().models;
    if (!models.some((m) => m.id === id)) throw new Error('That model no longer exists.');
    settings.set({ gateway: { ...(settings.get('gateway') || {}), models: models.map((m) => (m.id === id ? { ...m, n_ctx: n } : m)) } });
    await applyGateway();
    return publicState();
  });
  handle('browser:open', (url) => codeBrowser.open(url));
  handle('browser:go', (what) => codeBrowser.go(String(what)));
  handle('browser:place', (rect) => codeBrowser.place(rect));
  // ---- apps built from the chat: create the project → write the code → install/build → live preview
  const CA = require('./chatApps');
  const appStatics = new CA.StaticServers();
  app.on('will-quit', () => appStatics.stopAll());
  const appOut = devOut('chat-app');
  const appPreview = async (root, { restart = false } = {}) => {
    const p = PRJ.detectProject(root);
    const dir = p.root || root;
    const same = (d) => path.resolve(d).toLowerCase() === path.resolve(dir).toLowerCase();
    if (restart) agent.processes.stop(dir);
    const running = restart ? null : (agent.processes.list().find((x) => x.running && x.url && same(x.dir)) || {}).url || null;
    return CA.previewFor({ root: dir, kinds: p.kinds, run: p.run, statics: appStatics, running, startProcess: (d, cmd) => agent.processes.start(d, cmd, { waitMs: 90_000 }) });
  };
  // ---- the tool crew: architect, designer, coder, tester, debugger (and researcher / e-mail builder) together
  const runAgentWait = (o, onProgress) =>
    new Promise((resolve) => {
      const workspace = workspaces.dirFor(String(o.chatId), String(o.title || 'chat'));
      const id = agent.start({ goal: o.goal, model: o.model, context: o.context || '', workspace, chatId: o.chatId, maxSteps: o.maxSteps || 30 });
      let last = '';
      const iv = setInterval(() => {
        const t = agent.tasks.get(id);
        if (!t) return;
        const s = t.steps[t.steps.length - 1];
        const line = t.waiting ? `Waiting for your OK: ${t.waiting.tool}` : s ? `${s.title}${s.detail && s.kind === 'running' ? `\n${String(s.detail).slice(-300)}` : ''}` : '';
        if (line !== last) onProgress((last = line), id);
        if (!['running', 'waiting'].includes(t.status)) {
          clearInterval(iv);
          resolve({ status: t.status, result: t.result, steps: t.steps.length });
        }
      }, 1000);
    });
  const crew = new (require('./crew').Crew)({
    complete: null, // set per run (the chat's model)
    vision: async (images, question) => {
      const rec = await studioRun({ title: 'Crew · image reader', code: visionCode({ question, max_tokens: 900 }), inputs: images.slice(0, 4), modelKey: `vision:${VISION_MODEL}`, needGb: 9 });
      const out = outputFile(rec, 'response.json');
      return out ? JSON.parse(fs.readFileSync(out, 'utf8')).text : '';
    },
    web: webTools(),
    buildApp: null, // set per run
    runAgent: runAgentWait,
    workspaces,
    preview: async (dir) => appStatics.serve(dir),
    saveTo: (files, target) => require('./workspace').saveTo(files, target, { home: app.getPath('home') }),
  });
  handle('crew:run', async (req) => {
    const r = req || {};
    const asked = chatModelOr(r.model);
    if (!asked) throw new Error('Pick a chat model first: the crew works with it.');
    // writing a whole project needs a model of 7B+ (2–4B models leave files out and break syntax)
    const pickM = require('./modelRouter').codingModel(gatewayConfig().models, asked, { loaded: new Set((live ? live.list() : []).filter((e) => e.state === 'ready').map((e) => (gatewayConfig().models.find((m) => `${m.hf}/${m.file}` === e.model) || {}).id).filter(Boolean)) });
    const model = pickM.id;
    const complete = async (messages, maxTokens) => (await chatComplete({ model, messages, maxTokens, temperature: 0.3 })).content || '';
    crew.d.complete = complete;
    crew.d.buildApp = (root, goal) => require('./builder').buildApp({ root, goal, complete: async (messages, maxTokens) => { const x = await chatComplete({ model, messages, maxTokens, temperature: 0.3 }); return { text: x.content || '', finish: x.finishReason }; }, build: false });
    const images = (Array.isArray(r.images) ? r.images : []).map(String).filter((p) => path.isAbsolute(p) && fs.existsSync(p)).slice(0, 4);
    return crew.run({ chatId: String(r.chatId), title: String(r.title || 'chat'), goal: String(r.goal || '').slice(0, 6000), kind: r.kind === 'email' ? 'email' : 'software', images, model, modelNote: pickM.note, prior: r.prior && typeof r.prior === 'object' ? r.prior : null });
  });
  // ---- Connected apps: GitHub, Google Drive, Notion, Slack (tokens encrypted with the connection secrets)
  handle('apps2:status', () => connectedApps().status());
  handle('apps2:connect', (id, token) => connectedApps().connect(String(id), String(token || '')));
  handle('apps2:disconnect', (id) => connectedApps().disconnect(String(id)));
  handle('apps2:try', async (id) => {
    const c = connectedApps();
    if (id === 'github') return (await c.githubRepos()).slice(0, 10).map((r) => `${r.full_name}${r.private ? ' (private)' : ''}`);
    if (id === 'slack') return (await c.slackChannels()).slice(0, 15).map((x) => `#${x.name}${x.member ? '' : ' (bot not invited)'}`);
    if (id === 'notion') return (await c.notionSearch('')).slice(0, 10).map((p) => `${p.title} (${p.type})`);
    if (id === 'drive') {
      const g = activeGoogle();
      return g ? [`${g.email}: files go to “Colab Connect” in your Drive`] : ['No Google account connected.'];
    }
    return [];
  });
  // ---- Canvas: whiteboards saved as JSON in <data folder>\Canvas
  const canvasDir = () => dataDir.sub('Canvas');
  const boardFile = (id) => {
    if (!/^[a-z0-9-]{4,40}$/i.test(String(id))) throw new Error('Unknown board.');
    return path.join(canvasDir(), `${id}.json`);
  };
  handle('canvas:list', () => fs.readdirSync(canvasDir()).filter((n) => n.endsWith('.json')).map((n) => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(canvasDir(), n), 'utf8'));
      return { id: n.slice(0, -5), name: j.name || 'Board', updated: j.updated || fs.statSync(path.join(canvasDir(), n)).mtimeMs, shapes: (j.shapes || []).length };
    } catch (_) {
      return null;
    }
  }).filter(Boolean).sort((a, b) => b.updated - a.updated));
  handle('canvas:load', (id) => JSON.parse(fs.readFileSync(boardFile(id), 'utf8')));
  handle('canvas:save', (id, data) => {
    const json = JSON.stringify({ ...(data || {}), updated: Date.now() });
    if (json.length > 20 * 1024 * 1024) throw new Error('The board is too large to save.');
    fs.writeFileSync(boardFile(id), json, 'utf8');
    return true;
  });
  handle('canvas:delete', (id) => fs.rmSync(boardFile(id), { force: true }));
  handle('canvas:export', async (name, content, kind) => {
    const ext = kind === 'png' ? 'png' : 'svg';
    const r = await dialog.showSaveDialog(win, { title: 'Export the board', defaultPath: path.join(canvasDir(), `${String(name || 'board').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 60)}.${ext}`), filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
    if (r.canceled || !r.filePath) return null;
    if (ext === 'png') fs.writeFileSync(r.filePath, Buffer.from(String(content).replace(/^data:image\/png;base64,/, ''), 'base64'));
    else fs.writeFileSync(r.filePath, String(content), 'utf8');
    return r.filePath;
  });
  handle('chat:export', async (name, content) => {
    const n = String(name || 'chat.md').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80);
    const r = await dialog.showSaveDialog(win, { title: 'Export this chat', defaultPath: path.join(dataDir.sub('chats'), n), filters: /\.json$/i.test(n) ? [{ name: 'JSON', extensions: ['json'] }] : [{ name: 'Markdown', extensions: ['md'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, String(content || ''), 'utf8');
    return r.filePath;
  });
  // ---- Agents: the registry (12 configurable agents) and agent teams led by a supervisor
  const registry = new (require('./agentRegistry').AgentRegistry)(settings);
  const team = new (require('./team').Team)({
    registry,
    sharedModel: () => sharedModelId(),
    complete: async (messages, o) => (await chatComplete({ model: o.model, messages, maxTokens: o.maxTokens || 1500, temperature: 0.3 })).content || '',
    research: async (q) => {
      const W = require('./web');
      const r = await webTools().research(q, { maxPages: 4 });
      return { context: W.contextFor(r), sources: r.sources };
    },
    runAgent: runAgentWait,
    stopAgent: (id) => agent.stop(String(id)),
    makeDesign: async ({ kind, brief, source, model }) => {
      const project = await design.generate({ kind, brief, source, mode: 'ai', options: { model } });
      return design.exportAs(project, { deck: 'pptx', doc: 'docx', graphic: 'png' }[kind] || 'docx', {});
    },
    makeSheet: async ({ prompt, source, model }) => (await office.createSheet({ prompt, source, model })).file,
    vision: crew.d.vision,
    image: async (prompt) => {
      const m = gatewayConfig().models.find((x) => x.type === 'image') || DEFAULT_MODELS.find((x) => x.type === 'image');
      const rec = await studioRun({ title: 'Agent team · picture', code: imageCode({ hf_model: m.hf, prompt: String(prompt).slice(0, 1500), negative_prompt: 'blurry, low quality, watermark', n: 1, width: 1024, height: 1024, steps: m.steps || 25, guidance: m.guidance ?? 7 }), modelKey: `image:${m.hf}` });
      const img = (rec.outputs || []).find((x) => /^image\//.test(x.mime || ''));
      if (!img) throw new Error('The picture job returned no image.');
      const to = path.join(dataDir.sub('images'), `team-${Date.now().toString(36)}${path.extname(img.path) || '.png'}`);
      fs.copyFileSync(img.path, to);
      return to;
    },
    workspaces,
    runsDir: () => path.join(dataDir.sub('Agents'), 'runs'),
  });
  handle('agents:list', () => ({ agents: registry.list(), limits: registry.limits(), runs: team.list() }));
  handle('agents:set', (patch) => registry.set(patch || {}));

  // ---- Setup wizard (v2): choices saved after every step, so an unfinished setup resumes where it stopped
  const SETUP_KEYS = ['wizard', 'stage', 'mode', 'provider', 'failover', 'allowLocal', 'preference', 'perAgent', 'agents', 'migratedAt', 'allowNonCommercial', 'shared', 'gpuTestOnLaunch'];
  handle('setup:save', (patch) => {
    const p = patch || {};
    const cur = settings.get('setup') || {};
    const next = { ...cur };
    for (const k of SETUP_KEYS) if (p[k] !== undefined) next[k] = p[k];
    if (next.provider && !['colab', 'kaggle'].includes(next.provider)) delete next.provider;
    if (next.failover && !['ask', 'auto'].includes(next.failover)) next.failover = 'ask';
    if (next.preference && !['standard', 'less', 'mixed'].includes(next.preference)) next.preference = 'standard';
    settings.set({ setup: next });
    // cloud-only unless you allow this PC
    if (typeof p.allowLocal === 'boolean') lmstudio.setConfig({ fallback: p.allowLocal });
    pushState();
    return next;
  });

  // ---- Model discovery and pinned models per agent
  const modelPins = new (require('./modelRegistry').ModelRegistry)(settings);
  modelPinsRef = modelPins;
  const prefFor = (s, agent) => (s.preference === 'mixed' ? ((s.perAgent || {})[agent] === 'less' ? 'less' : 'standard') : s.preference === 'less' ? 'less' : 'standard');
  const discoverFor = async (o) => {
    const s = settings.get('setup') || {};
    const provider = o.provider || s.provider || (kaggle.accounts().length ? 'kaggle' : 'colab');
    const agents = (Array.isArray(o.agents) && o.agents.length ? o.agents : s.agents || ['general', 'coding', 'research', 'document']).map(String);
    const r = await require('./discovery').discover({
      provider,
      agents,
      preferenceOf: (a) => (o.preferences && o.preferences[a]) || prefFor(s, a),
      allowNonCommercial: !!(o.allowNonCommercial ?? s.allowNonCommercial),
      measured: (repo, file) => modelPins.measured(repo, file),
    });
    modelPins.setCatalog(r);
    return r;
  };
  handle('models:discover', (o) => discoverFor(o || {}));
  const pinsView = () => ({ pins: modelPins.pins(), upgrades: modelPins.upgrades(), catalogAt: (modelPins.catalog() || {}).at || null, measurements: modelPins.data.measurements });
  handle('models:pins', () => pinsView());
  // ---- All agents share one model
  const sharedView = () => {
    const s = settings.get('sharedModel') || {};
    const gen = modelPins.get('general');
    return { on: !!s.on, model: s.model || null, effective: sharedModelId(), generalPinned: (gen && gen.primary && gen.primary.id) || null };
  };
  handle('models:shared', () => sharedView());
  handle('models:setShared', (o) => {
    const r = o || {};
    const cur = settings.get('sharedModel') || {};
    const next = { on: typeof r.on === 'boolean' ? r.on : !!cur.on, model: r.model === undefined ? cur.model || null : r.model ? String(r.model) : null };
    if (next.model && !gatewayConfig().models.some((m) => m.id === next.model && m.type === 'chat')) throw new Error('That model is not in your models list.');
    settings.set({ sharedModel: next, setup: { ...(settings.get('setup') || {}), shared: next.on } }); // the wizard shows the same choice
    if (next.on && !sharedModelId()) {
      settings.set({ sharedModel: cur, setup: { ...(settings.get('setup') || {}), shared: !!cur.on } });
      throw new Error('Pick the model all agents should share (or pin one for the General assistant first).');
    }
    pushState();
    return sharedView();
  });
  // ---- Prepare all agents' models now: save every pinned model on each Kaggle account ahead of time
  const PM = require('./prepareModels');
  const prepAccounts = () => kaggle.accounts().filter((k) => !scheduler.disabled().has(k.id) && k.status !== 'invalid');
  const prepModels = () => {
    const fallbacks = !!(settings.get('prepare') || {}).fallbacks;
    const shared = sharedModelId();
    if (!shared) return PM.modelsToPrepare(modelPins.pins(), { fallbacks });
    // shared: only the one model every agent uses (and the General assistant's fallback, if asked)
    const m = gatewayConfig().models.find((x) => x.id === shared) || {};
    const gen = modelPins.get('general') || {};
    const isGenPrimary = gen.primary && gen.primary.id === shared;
    return PM.modelsToPrepare({ all: { primary: { repo: m.hf || m.repo, file: m.file, needGb: m.needGb }, fallback: isGenPrimary ? gen.fallback : null } }, { fallbacks }).map((x) => ({ ...x, agents: ['all'] }));
  };
  const prepStatus = () => ({ ...PM.prepareStatus(prepModels(), prepAccounts(), (u, m) => kaggle.cacheState(u, { hf: m.hf, file: m.file })), fallbacks: !!(settings.get('prepare') || {}).fallbacks, accounts: prepAccounts().length });
  handle('models:prepareStatus', () => prepStatus());
  handle('models:prepareAll', async (o) => {
    const r = o || {};
    if (typeof r.fallbacks === 'boolean') settings.set({ prepare: { ...(settings.get('prepare') || {}), fallbacks: r.fallbacks } });
    const models = prepModels();
    const accts = prepAccounts();
    if (!models.length) throw new Error('No agent has a pinned model yet. Run the setup wizard (or pin models on the Agents page) first.');
    if (!accts.length) throw new Error('Add a Kaggle account first: the models are saved on Kaggle.');
    const errors = [];
    for (const a of accts) {
      // one download runs at a time per account; the rest wait their turn and start by themselves
      for (const m of models) {
        if (PM.tooBig(m)) continue;
        try {
          await kaggle.ensureCache(a.username, { hf: m.hf, file: m.file, needGb: m.needGb });
        } catch (e) {
          errors.push(`${a.username}: ${e.message}`);
          if (e.kind === 'rate' || e.kind === 'auth') break;
        }
      }
    }
    pushState();
    return { ...prepStatus(), errors };
  });
  /** Pins an agent's primary and fallback models (both added to the models list) and points the agent at the primary. */
  handle('models:pin', (o) => {
    const r = o || {};
    const agent = String(r.agent || '');
    if (!registry.get(agent)) throw new Error('Unknown agent.');
    if (!r.primary || !r.primary.repo || !r.primary.file) throw new Error('Pick a model first.');
    const add = (c) => c && addGatewayModel({ ...require('./hub').toEntry(c.repo, { file: c.file, needGb: c.needGb }), revision: c.revision || null, sha256: c.sha256 || null, license: c.license || null });
    const primaryId = add(r.primary);
    const fallbackId = add(r.fallback);
    modelPins.pin(agent, { preference: r.preference, primary: r.primary, fallback: r.fallback || null, provider: r.provider || (settings.get('setup') || {}).provider || null });
    const pins = modelPins.pins();
    pins[agent].primary.id = primaryId;
    if (pins[agent].fallback) pins[agent].fallback.id = fallbackId;
    modelPins.save({ ...modelPins.data, agents: pins });
    registry.set({ id: agent, model: primaryId });
    pushState();
    return pinsView();
  });
  handle('models:unpin', (agent) => {
    modelPins.unpin(String(agent));
    registry.set({ id: String(agent), model: null });
    return pinsView();
  });
  /** Measures a pinned model on your GPU (a short real reply): the measured speed replaces the estimate. */
  handle('models:test', async (o) => {
    const r = o || {};
    const pin = modelPins.get(String(r.agent));
    const m = pin && (r.which === 'fallback' ? pin.fallback : pin.primary);
    if (!m) throw new Error('This agent has no pinned model yet.');
    const account = chooseAccount(AUTO, ineligibleFor({ needGb: m.needGb }));
    const out = await setupDeps.testChat({ account, entry: { repo: m.repo, hf: m.repo, file: m.file, needGb: m.needGb, id: m.id }, fresh: false });
    if (out.ok) modelPins.record(m.repo, m.file, { tps: out.tokensPerSecond, ms: out.ms, account });
    return { ...out, account, measurement: modelPins.measured(m.repo, m.file) };
  });
  // weekly catalog refresh while the app is open: only suggestions, nothing is switched by itself
  const refreshCatalog = () => {
    const pins = modelPins.pins();
    if (!Object.keys(pins).length || !modelPins.catalogStale()) return;
    discoverFor({ agents: Object.keys(pins), preferences: Object.fromEntries(Object.entries(pins).map(([a, p]) => [a, p.preference])) })
      .then(() => pushState())
      .catch(() => {});
  };
  setTimeout(refreshCatalog, 60_000);
  setInterval(refreshCatalog, 6 * 3600_000);
  handle('team:run', (req) => {
    const r = req || {};
    const model = chatModelOr(r.model);
    if (!model) throw new Error('Pick a chat model first: the agents work with it.');
    const images = (Array.isArray(r.images) ? r.images : []).map(String).filter((p) => path.isAbsolute(p) && fs.existsSync(p)).slice(0, 4);
    return team.run({ chatId: String(r.chatId), title: String(r.title || 'chat'), goal: String(r.goal || '').slice(0, 6000), model, images });
  });
  handle('team:cancel', (id) => team.cancel(String(id)));
  // ---- Auto model: the best available model for a request (a pinned model is used instead)
  handle('models:auto', (req) => {
    const R = require('./modelRouter');
    const r = req || {};
    const models = gatewayConfig().models.filter((m) => m.type === 'chat');
    const t = R.taskOf(String(r.text || ''), { docsChars: Number(r.docsChars) || 0 });
    const keyOf = (m) => `gguf:${m.repo || m.hf}:${m.file}`;
    const loaded = new Set();
    const starting = new Set(); // Kaggle live engines still starting
    for (const e of live ? live.list() : []) {
      const m = models.find((x) => `${x.hf}/${x.file}` === e.model);
      if (m && e.state === 'ready') loaded.add(m.id);
      else if (m && e.state === 'starting') starting.add(m.id);
    }
    for (const [acct, v] of lastModelOn.entries()) {
      const hb = heartbeats[acct] || {};
      if (hb.state === 'online' && hb.session === v.session) {
        const m = models.find((x) => keyOf(x) === v.key || `gguf:${x.hf}:${x.file}` === v.key);
        if (m) loaded.add(m.id);
      }
    }
    const lm = lmstudio.status();
    const localIds = new Set(models.filter((m) => m.source === 'lmstudio').map((m) => m.id));
    for (const m of models) if (m.source === 'lmstudio' && (lm.loadedLocal || []).some((p) => String(p).toLowerCase().endsWith(String(m.file || '').toLowerCase()))) loaded.add(m.id);
    const colab = accounts.accounts.filter((a) => ['ready', 'busy'].includes(scheduler.health(a.email)));
    const kag = kaggle.accounts().filter((k) => ['ready', 'busy'].includes(scheduler.health(k.id)));
    // warm cache: models saved on a switched-on Kaggle account start without a download
    const cached = new Set(models.filter((m) => m.hf && m.file && kag.some((k) => kaggle.cacheState(k.username, { hf: m.hf, file: m.file }).status === 'ready')).map((m) => m.id));
    for (const [id, at] of oomModels) if (Date.now() - at > 6 * 3600_000) oomModels.delete(id);
    // can the model stay loaded between messages? GGUF on Kaggle (live engine) or a Colab runtime: yes;
    // anything else on Kaggle runs as one-off jobs that start a session and load it every time
    const liveOn = !!(live && live.config.enabled);
    const reloadsEachPrompt = (m) => colab.length === 0 && kag.length > 0 && !(m.engine === 'gguf' && liveOn);
    const env = { loaded, live: starting, localIds, cached, reloadsEachPrompt, oom: new Set(oomModels.keys()), measured: (m) => (m.hf && modelPins ? modelPins.measured(m.hf, m.file) : null), colabReady: colab.length, colabGb: COLAB_GPU_GB, kaggleReady: kag.length, kaggleGb: 30, kaggleQuotaLow: kag.length > 0 && kag.every((k) => k.quota && k.quota.remainingSec != null && k.quota.remainingSec < 3 * 3600) };
    // modes: Instant leans on speed, Thinking / Deep Research on quality
    const prefer = { instant: 'instant', thinking: 'quality', research: 'quality', swarm: 'quality' }[String(r.mode || '')] || 'auto';
    env.contextOf = contextOf;
    const out = R.rank(models, env, { ...t, prefer });
    // all agents share one model: every kind of message goes to it
    const shared = sharedModelId();
    if (shared) {
      const pick = out.ranked.find((x) => x.id === shared) || { id: shared, reason: 'Shared by all agents' };
      return { ...out, pick, shared: true, task: t.task, needCtx: t.needCtx };
    }
    // pinned models: the agent for this kind of message uses its primary, then its fallback; other models
    // only if they match its preference (a preference is never swapped without your OK)
    const agentId = modelPins.agentForTask(t.task);
    const pin = modelPins.get(agentId);
    if (pin) {
      const less = require('./discovery').LESS_RX;
      const prefOk = (id) => {
        const m = models.find((x) => x.id === id) || {};
        return less.test(`${m.id} ${m.hf || ''} ${m.file || ''}`) === (pin.preference === 'less');
      };
      const ranked = out.ranked.filter((x) => prefOk(x.id));
      const byId = (id) => (id ? ranked.find((x) => x.id === id) : null);
      const pick = byId(pin.primary && pin.primary.id) || byId(pin.fallback && pin.fallback.id) || ranked[0] || null;
      return { ...out, ranked, pick, pinnedFor: agentId, preference: pin.preference, task: t.task, needCtx: t.needCtx, ...(pick ? {} : { note: `No ${pin.preference === 'less' ? 'less-restrictive' : 'standard'} model can run right now. Load one on GPU Cloud, or pick a model yourself.` }) };
    }
    return { ...out, task: t.task, needCtx: t.needCtx };
  });
  handle('files:pickFolder', async (title) => {
    const r = await dialog.showOpenDialog(win, { title: String(title || 'Choose a folder').slice(0, 120), properties: ['openDirectory', 'createDirectory'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  handle('files:saveTo', (files, target) => require('./workspace').saveTo((Array.isArray(files) ? files : []).map(String).filter((f) => path.isAbsolute(f)).slice(0, 20), String(target || ''), { home: app.getPath('home') }));
  handle('chat:app', async (req) => {
    const r = req || {};
    const model = r.model || defaultChatModel();
    if (!model) throw new Error('Pick a chat model first: it writes the code.');
    let root = r.root ? needRoot(r.root) : null;
    let checkpoint = null;
    if (!root) {
      const name = CA.uniqueName(PRJ.PROJECTS_DIR, r.name);
      appOut(`Creating the project “${name}”`);
      root = await DEP.createProject({ name, template: r.template || 'website' }, { onStage: appOut });
    } else {
      try {
        checkpoint = (await checkpoints.create(root)).id; // so the chat can undo this change
      } catch (_) {
        /* no undo for this step */
      }
    }
    const complete = async (messages, maxTokens) => {
      const x = await chatComplete({ model, messages, maxTokens, temperature: 0.3 });
      return { text: x.content || '', finish: x.finishReason };
    };
    const goal = r.root
      ? String(r.goal || '').slice(0, 6000)
      : `${String(r.goal || '').slice(0, 6000)}\n\nMake it complete and working, with a polished, modern, responsive design (good spacing, readable fonts, a consistent colour scheme, hover and focus states). Use realistic sample content instead of lorem ipsum.`;
    const b = await require('./builder').buildApp({ root, goal, complete, build: r.build !== false }, { onStage: appOut });
    let preview = { url: null, reason: 'The build failed, so there is nothing to preview yet.' };
    if (b.built !== false) {
      appOut('Starting the preview');
      try {
        preview = await appPreview(root, { restart: b.written.some((f) => /package\.json$|requirements\.txt$|vite\.config|next\.config/i.test(f)) });
      } catch (e) {
        preview = { url: null, reason: e.message };
      }
    }
    return { root, name: path.basename(root), kinds: PRJ.detectProject(root).kinds, plan: b.plan, written: b.written, deleted: b.deleted, built: b.built, buildLog: b.buildLog, run: b.run, preview, checkpoint, model };
  });
  handle('chat:appPreview', async (root, restart) => appPreview(needRoot(root), { restart: !!restart }));

  // ---- Office files from the chat: Excel, Word and PowerPoint — made, changed, previewed and edited
  const OFF = require('./office');
  const officeDir = () => dataDir.sub('office');
  const office = new OFF.Office({
    dataDir: path.join(userDir(), 'office'),
    outDir: officeDir(),
    serve: (dir) => appStatics.serve(dir),
    complete: async (model, messages, maxTokens) => (await chatComplete({ model, messages, maxTokens, temperature: 0.3 })).content || '',
    design,
  });
  const chatModelOr = (m) => m || defaultChatModel();
  handle('office:createSheet', (req) => office.createSheet({ prompt: String((req && req.prompt) || '').slice(0, 6000), source: String((req && req.source) || ''), model: chatModelOr(req && req.model) }));
  handle('office:revise', (id, instruction, model) => office.revise(String(id), String(instruction || '').slice(0, 4000), chatModelOr(model)));
  handle('office:save', (id, data) => office.saveEdits(String(id), data));
  handle('office:undo', (id) => office.undo(String(id)));
  handle('office:get', (id) => office.get(String(id)));
  handle('office:open', (file, o) => {
    const f = path.resolve(String(file || ''));
    if (!fs.existsSync(f)) throw new Error('That file was moved or deleted.');
    return office.open(f, { designId: o && o.designId ? String(o.designId) : null, title: o && o.title ? String(o.title) : null });
  });
  handle('office:text', (id) => office.text(String(id)));
  handle('chat:appUndo', async (root, cid) => {
    const dir = needRoot(root);
    const r = await checkpoints.restore(dir, String(cid));
    return { ...r, preview: await appPreview(dir).catch((e) => ({ url: null, reason: e.message })) };
  });

  handle('dev:openInEditor', async (root) => {
    const dir = needRoot(root);
    const r = await PRJ.runPs(`code "${dir}"`, { cwd: dir, timeoutMs: 20000 });
    if (r.code !== 0) await shell.openPath(dir);
    return true;
  });

  // ---- internet: search the web and read pages for the chat
  handle('web:research', async (message, requestId) => {
    const r = await webTools().research(String(message || '').slice(0, 2000), { onStage: (text) => send('web:progress', { requestId, text }) });
    return { query: r.query, ms: r.ms, sources: r.sources.map(({ n, title, url, snippet }) => ({ n, title, url, snippet })), context: contextFor(r) };
  });

  // ---- live engines
  handle('live:set', (patch) => {
    live.setConfig(patch || {});
    return publicState();
  });
  handle('live:warm', (modelId, account) => warmUp({ modelId: modelId ? String(modelId) : null, account: account ? String(account) : null }));
  /** End the GPU (live.stop: engine shutdown → Kaggle cancel → stop at its next sign of life). */
  handle('live:stop', async (username) => {
    const r = await live.stop(String(username));
    return { ...publicState(), stopResult: r };
  });
  /**
   * Reset a Kaggle account: end its GPU, cancel the app's own queued / running runs there (Kaggle allows it
   * for new API tokens; the others are listed with their kaggle.com page) and clear the app's pause, errors
   * and failure marks, so the account starts clean.
   */
  handle('kaggle:reset', async (id) => {
    const u = kname(String(id).startsWith('kaggle:') ? String(id) : kid(String(id)));
    if (!kaggle.store.get(u)) throw new Error('Unknown Kaggle account.');
    const out = { username: u, stop: await live.reset(u), cancelled: [], left: [], error: null };
    const c = kaggle.client(u);
    let sessions = [];
    try {
      sessions = await c.activeSessions();
    } catch (e) {
      out.error = e.message;
    }
    for (const s of sessions.filter((x) => x.app && ['queued', 'running'].includes(x.status))) {
      const r = await c.cancelSession(s.slug).catch((e) => ({ cancelled: false, error: e.message }));
      if (r.cancelled) out.cancelled.push(s.slug);
      else out.left.push({ slug: s.slug, title: s.title, status: s.status, url: s.url });
    }
    scheduler.resume(kid(u));
    scheduler.clearExhausted(kid(u));
    if ((kaggle.info.get(u) || {}).busy) kaggle.setBusy(u, null);
    const t = settings.get('lastGpuTest');
    if (t && Array.isArray(t.rows)) settings.set({ lastGpuTest: { ...t, rows: t.rows.filter((r) => r.id !== kid(u)) } });
    pushState();
    return out;
  });
  // Loaded models page: put a model on a Colab runtime's GPU now (it stays loaded for the next messages)
  handle('runtime:loadColab', (email, modelId) => {
    const entry = gatewayConfig().models.find((m) => m.id === String(modelId) && m.type === 'chat' && m.engine === 'gguf');
    if (!entry) throw new Error('Pick a GGUF chat model.');
    if (scheduler.health(String(email)) !== 'ready') throw new Error('That Colab runtime is not online and free. Start its notebook first (Accounts page).');
    preloaded.forEach((k) => k.startsWith(`${email}|`) && preloaded.delete(k));
    if (!warmColab(String(email), entry, 'from Loaded models')) throw new Error('It is already loaded there, or the runtime is busy.');
    return true;
  });
  handle('live:start', async (username, modelId) => {
    const m = gatewayConfig().models.find((x) => x.id === modelId && x.engine === 'gguf');
    if (!m) throw new Error('Pick a GGUF chat model first (Chat page).');
    await live.start(String(username), m);
    return publicState();
  });

  // ---- Agent (AI using this PC) + permissions
  handle('agent:start', (req) => {
    const model = req.model || defaultChatModel();
    // files you attached: the task may read and write their folders
    const files = (Array.isArray(req.files) ? req.files : []).map(String).filter((f) => path.isAbsolute(f) && fs.existsSync(f)).slice(0, 10);
    const list = files.length ? `Files the user attached (full paths):\n${files.map((f) => `- ${f}`).join('\n')}\n\n` : '';
    // a chat task runs in the chat's workspace folder; the model gets its file list
    let workspace = null;
    let wsList = '';
    if (req.chatId) {
      workspace = workspaces.dirFor(String(req.chatId), String(req.title || 'chat'));
      const w = workspaces.list(String(req.chatId));
      const shown = w.files.slice(0, 200).map((f) => `  ${f.path}${f.dir ? `/${f.skipped ? ' (not listed)' : ''}` : ` (${require('./workspace').human(f.size)})`}`);
      wsList = `Workspace folder: ${workspace}\n${shown.length ? `Files in it:\n${shown.join('\n')}${w.files.length > 200 ? `\n  … ${w.files.length - 200} more` : ''}` : 'It is empty.'}\n\n`;
    }
    return agent.start({ goal: String(req.goal || ''), model, context: `${wsList}${list}${String(req.context || '')}`.slice(0, 60_000), folders: files.map((f) => path.dirname(f)), workspace, chatId: req.chatId || null, maxSteps: req.chatId ? Math.max(agent.permissions.maxSteps, 30) : null });
  });
  handle('agent:list', () => agent.list());
  handle('agent:stop', (id) => agent.stop(String(id)));
  handle('agent:answer', (approvalId, decision) => agent.answer(String(approvalId), ['allow', 'always', 'deny'].includes(decision) ? decision : 'deny'));
  handle('agent:permissions', () => agent.permissions);
  handle('agent:setPermissions', (patch) => agent.setPermissions(patch || {}));
  handle('agent:addFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Allow the agent to use this folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return agent.permissions;
    return agent.setPermissions({ folders: [...agent.permissions.folders, r.filePaths[0]] });
  });

  // ---- hand results to Canva / CapCut
  handle('connect:openWith', async (target, file) => {
    const f = String(file || '');
    if (f && fs.existsSync(f)) shell.showItemInFolder(f);
    if (target === 'canva') {
      await shell.openExternal('https://www.canva.com/');
      return 'Canva opened in your browser. Drag the file from the folder window into your Canva design (or use Uploads).';
    }
    if (target === 'capcut') {
      const la = process.env.LOCALAPPDATA || '';
      const candidates = [path.join(la, 'CapCut', 'Apps', 'CapCut.exe'), path.join(la, 'Programs', 'CapCut', 'CapCut.exe'), 'C:\\Program Files\\CapCut\\CapCut.exe'];
      const exe = candidates.find((p) => fs.existsSync(p));
      if (exe) {
        require('child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
        return 'CapCut is opening. Import the file from the folder window (drag it into the Media panel).';
      }
      await shell.openExternal('https://www.capcut.com/editor');
      return 'CapCut desktop was not found, so CapCut Online opened in your browser. Upload the file from the folder window.';
    }
    throw new Error('Unknown app.');
  });

  // ---- LM Studio
  handle('lmstudio:refresh', async () => {
    await pollLmStudio(true, true);
    return publicState();
  });
  handle('lmstudio:set', async (patch) => {
    lmstudio.setConfig(patch || {});
    await pollLmStudio(false);
    return publicState();
  });
  handle('lmstudio:locate', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Find "Bionic.exe" or "LM Studio.exe"', filters: [{ name: 'Bionic / LM Studio', extensions: ['exe'] }], properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return publicState();
    lmstudio.setConfig({ exe: r.filePaths[0] });
    await pollLmStudio(true);
    return publicState();
  });
  handle('lmstudio:open', (id) => lmstudio.open(id ? String(id) : undefined));
  handle('lmstudio:startServer', async () => {
    if (compatGateway.running && compatGateway.port === Number(new URL(lmstudio.config.serverUrl).port || 1234)) {
      await compatGateway.stop(); // give the port back to LM Studio
    }
    await lmstudio.startServer();
    await pollLmStudio(false);
    return publicState();
  });
  /** Adds (on=true) or removes an LM Studio model from the models served on Colab. */
  handle('lmstudio:useModel', async (modelPath, on) => {
    const m = lmstudio.findModel(String(modelPath));
    if (!m) throw new Error('Model not found. Click Refresh.');
    const r = on ? await serveLocalModel(m, { strict: true }) : { warning: null };
    if (!on) unserveLocalModel(m);
    pushState();
    return { state: publicState(), warning: r.warning };
  });

  // ---- settings
  handle('settings:set', (patch) => {
    const allowed = {};
    if (typeof patch.deleteDriveFiles === 'boolean') allowed.deleteDriveFiles = patch.deleteDriveFiles;
    settings.set(allowed);
    pushState();
  });
  handle('settings:chooseOutputDir', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Where should job outputs be saved?', properties: ['openDirectory', 'createDirectory'] });
    if (!r.canceled && r.filePaths[0]) settings.set({ outputDir: r.filePaths[0] });
    pushState();
  });
  handle('open:external', async (url) => {
    const allowed = /^https:\/\/(colab\.research\.google\.com|drive\.google\.com|console\.cloud\.google\.com|myaccount\.google\.com|huggingface\.co|research\.google\.com)\/|^https:\/\/(github\.com\/settings\/personal-access-tokens\/new|www\.notion\.so\/profile\/integrations|api\.slack\.com\/apps)$/;
    if (!allowed.test(String(url))) throw new Error('Blocked link.');
    await shell.openExternal(url);
  });
}

// ------------------------------------------------------------------ window
function createWindow({ hidden = false } = {}) {
  win = new BrowserWindow({
    show: !hidden,
    width: 1280,
    height: 840,
    minWidth: 980,
    minHeight: 640,
    title: 'Cloud AI Studio',
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    // one bar at the top: ours, with the window's own buttons at its right end
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#ffffff', symbolColor: '#1f1f1e', height: 43 },
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Closing the window keeps Colab Connect in the tray, where it keeps checking your GPUs (Quit from the tray menu).
  win.on('close', (e) => {
    if (quitting || !autoCheckCfg().background || !tray) return; // no tray icon: a hidden window could not be reopened
    e.preventDefault();
    win.hide();
    if (!settings.get('trayHintShown')) {
      settings.set({ trayHintShown: Date.now() });
      notifyDesktop('Cloud AI Studio is still running', `It keeps checking your GPUs every ${autoCheckCfg().minutes} minutes. Right-click the tray icon to quit.`);
    }
  });
  win.on('session-end', () => saveHistoryNow()); // Windows is shutting down
  win.on('closed', () => {
    if (codeBrowser) codeBrowser.close();
    win = null;
  });
}

app.on('second-instance', () => showWindow());

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  settings = new JsonStore(path.join(userDir(), 'settings.json'), {
    deleteDriveFiles: true,
    outputDir: path.join(app.getPath('documents'), 'Colab Connect'),
    bridge: null,
    bridges: {},
    scheduler: {},
    accountOrder: [],
    exhausted: {},
    switchLog: [],
    gateway: { enabled: true, port: 8765, models: DEFAULT_MODELS },
  });
  migrateBridgeSettings(settings);
  // Context: the largest that fits, for every model (once; a size picked later in Models → Settings stays)
  if (!settings.get('contextLargest')) {
    const g = settings.get('gateway') || {};
    settings.set({ contextLargest: true, ...(Array.isArray(g.models) ? { gateway: { ...g, models: g.models.map(({ n_ctx, ...m }) => m) } } : {}) });
  }
  // the data folder: picked in the installer or in Settings → General (any drive)
  {
    const DD = require('./dataDir');
    dataDir = new DD.DataDir({ settings });
    require('./projects').setProjectsDir(dataDir.sub('projects'));
    // job outputs still on the old default (Documents\Colab Connect) follow the data folder
    const out = settings.get('outputDir');
    if (!out || path.resolve(out).toLowerCase() === DD.defaultDir().toLowerCase()) {
      if (!dataDir.info().isDefault) settings.set({ outputDir: dataDir.sub('outputs') });
    }
  }
  history = new JsonStore(path.join(userDir(), 'history.json'), { jobs: [] }, { compact: true });
  // Chat/API requests and preloads from a previous run have nobody waiting for them any more:
  // cancel those that haven't started, so they don't use GPU time (Kaggle hours especially).
  {
    let changed = false;
    for (const j of history.get('jobs')) {
      const orphan = j.source && ['api', 'preload'].includes(j.source.type) && j.status === 'queued' && !(j.kaggle && j.kaggle.phase === 'pushed');
      if (orphan) {
        Object.assign(j, { status: 'cancelled', error: 'Cancelled: the app was closed before this request started.', finishedAt: Date.now() });
        if (j.kaggle) j.kaggle.cancelRequested = true;
        changed = true;
      }
    }
    if (changed) history.flush();
  }
  accounts = new AccountManager({
    tokenStore: new TokenStore(path.join(userDir(), 'account.bin'), safeStorage),
    getClient,
    openExternal: (url) => shell.openExternal(url),
    onChange: () => pushState(),
  });
  kaggle = new KaggleManager({
    store: new KaggleStore(new TokenStore(path.join(userDir(), 'kaggle.bin'), safeStorage)),
    onChange: () => {
      if (scheduler) applyKaggleQuota();
      pushState();
    },
  });
  live = new LiveEngines({ kaggle, settings, onChange: () => pushState() });
  live.onContext = contextSeen;
  connStore = new (require('./connections').ConnectionStore)(new TokenStore(path.join(userDir(), 'connections.bin'), safeStorage));
  scheduler = new Scheduler({
    settings,
    accounts: () => [
      ...accounts.accounts.map((a) => ({ email: a.email, needsReconnect: a.needsReconnect, hasBridge: !!bridgeFor(a.email).info })),
      ...kaggle.accounts().map((k) => ({ email: k.id, needsReconnect: k.status === 'invalid', hasBridge: true })),
    ],
    heartbeats: () => allHeartbeats(),
  });
  // a stuck GPU (no progress while starting, or no words while replying) was stopped: start the model on the best
  // other account right away when keeping a GPU warm is on (the stalled account is avoided for a while)
  live.onStalled = async (e) => {
    notice({ kind: 'switch', from: kid(e.username), to: null, reason: e.error || 'The GPU stopped responding.' });
    if (!live.config.warm) return;
    const next = rankKaggleFor({ hf: e.entry.hf, file: e.entry.file, needGb: e.entry.needGb }, { needHours: 1 }).find((r) => r.username !== e.username);
    if (next) await live.start(next.username, e.entry);
  };
  // an account's 2 GPU sessions are taken (e.g. a session still closing): start on a free account instead of waiting
  live.onSessionsFull = async (e) => {
    const next = live.nextFree(e, rankKaggleFor({ hf: e.entry.hf, file: e.entry.file, needGb: e.entry.needGb }, { needHours: 1 }));
    if (!next) return false; // every account is full: wait here, and try again every minute
    live.fail(e, `Both GPU sessions of Kaggle · ${e.username} are in use, so ${next.username} took over.`);
    await live.start(next.username, e.entry);
    notice({ kind: 'switch', from: kid(e.username), to: next.id, reason: 'Both Kaggle GPU sessions of the first account were in use.' });
    return true;
  };
  // best Kaggle account first (model saved, most GPU hours left, not busy) instead of the list order
  scheduler.rankKaggle = (ids) => rankKaggleFor(null).map((r) => r.id).filter((id) => ids.includes(id));
  // before a live engine reaches Kaggle's 12-hour limit, a fresh session starts on the best other account
  live.onHandover = async (e) => {
    if (!scheduler.config.handover) return null;
    const next = rankKaggleFor({ hf: e.entry.hf, file: e.entry.file, needGb: e.entry.needGb }, { needHours: 2 }).find((r) => r.username !== e.username && !live.engineFor(r.username)?.retiring && !(live.engineFor(r.username) && ['starting', 'ready'].includes(live.engineFor(r.username).state) && live.engineFor(r.username).busy));
    if (!next) return null;
    await live.start(next.username, e.entry);
    notice({ kind: 'switch', from: kid(e.username), to: next.id, reason: `Kaggle sessions end after 12 hours: ${next.username} takes over (${next.reasons.join(', ') || 'best account'}).` });
    return next.username;
  };
  appsReg = new AppRegistry(new JsonStore(path.join(userDir(), 'apps.json'), { apps: [] }));
  lmstudio = new LmStudio({ settings });
  const gwOptions = {
    apps: appsReg,
    runJob: runApiJob,
    readOutput: (rec, name) => {
      const p = outputFile(rec, name);
      return p ? fs.readFileSync(p) : null;
    },
    outputPath: (jobId, name) => {
      const rec = findJob(jobId);
      return rec ? outputFile(rec, name) : null;
    },
    onRequest: () => pushState(),
    local: { enabled: () => lmstudio.config.fallback, colabAvailable, complete: (a) => lmstudio.complete(a) },
    live: liveChat,
  };
  gateway = new Gateway({ ...gwOptions, contextOf, onContext: contextSeen, config: gatewayConfig, internalKey: INTERNAL_KEY });
  // Apps preset for "LM Studio" send no key (or a dummy one), like LM Studio itself accepts.
  compatGateway = new Gateway({ ...gwOptions, contextOf, onContext: contextSeen, config: () => ({ ...gatewayConfig(), port: lmstudio.config.compatPortNumber }), allowAnonymous: true });

  agent = new AgentManager({
    settings,
    complete: async (model, messages) => (await chatComplete({ model, messages, maxTokens: 1024, temperature: 0.2 })).content,
    emit: (evt) => {
      send('agent', evt);
      if (evt.type === 'approval' && win && !win.isFocused()) win.flashFrame(true); // a background task needs your OK
    },
    actions: {
      // Connected apps (GitHub, Drive, Notion, Slack): the agent's tools for them
      connectedApps: () => connectedApps().connected(),
      app: (name, args) => {
        const c = connectedApps();
        const a = args || {};
        if (name === 'github_repos') return c.githubRepos();
        if (name === 'github_read') return c.githubFile(a.repo, a.path || '', a.ref);
        if (name === 'github_issue') return c.githubIssue(a.repo, a.title, a.body);
        if (name === 'notion_search') return c.notionSearch(a.query);
        if (name === 'notion_page') return c.notionPage(a.parent, a.title, a.content);
        if (name === 'slack_channels') return c.slackChannels();
        if (name === 'slack_post') return c.slackPost(a.channel, a.text);
        if (name === 'drive_upload') return c.driveUpload(a.path);
        throw new Error(`Unknown app tool ${name}.`);
      },
      openUrl: (u) => shell.openExternal(u),
      openPath: async (p) => {
        const err = await shell.openPath(p);
        if (err) throw new Error(err);
      },
      extract: (f) => docs.extract(f),
      fetchText,
      createProject: (name, template, progress) => require('./deploy').createProject({ name, template }, { onStage: progress }),
      sshRun: (id, command, cwd, progress) => require('./connections').sshExec(connStore, id, command, { cwd, onOutput: (o) => progress(o.slice(-600)) }),
      upload: (id, local, remote, progress) => require('./connections').upload(connStore, id, local, remote, { onProgress: (n, t, f) => progress(`Uploading ${n}/${t}: ${f}`) }),
      deploy: (o, progress) => require('./deploy').deploy({ ...o, store: connStore }, { onStage: progress }),
      webSearch: async (q) => {
        const list = await webTools().search(q);
        return list.slice(0, 8).map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join('\n') || 'No results.';
      },
      webPage: async (url) => {
        const p = await webTools().page(url, { maxChars: 15000 });
        return `${p.title}\n\n${p.text}`;
      },
      generateImage: async (prompt) => {
        const model = gatewayConfig().models.find((m) => m.type === 'image') || DEFAULT_MODELS.find((m) => m.type === 'image');
        const rec = await runApiJob({ title: 'Agent · image', code: imageCode({ hf_model: model.hf, prompt, negative_prompt: '', n: 1, width: 512, height: 512, steps: model.steps || 25, guidance: model.guidance ?? 7 }), modelKey: `image:${model.hf}`, source: { type: 'api', app: 'Colab Connect agent' } });
        if (rec.status !== 'done') throw new Error(rec.error || 'Image generation failed.');
        const img = (rec.outputs || []).find((o) => /^image\//.test(o.mime || ''));
        return img ? `Saved image to ${img.path}` : 'No image was produced.';
      },
    },
  });

  registerIpc();
  // started with Windows: stay in the tray and check the GPUs, without opening the window
  createWindow({ hidden: process.argv.includes('--background') && autoCheckCfg().background });
  updateTray();
  scheduleGpuChecks();
  setTimeout(() => {
    if (allAccountIds().length) runGpuCheck('start').catch(() => {});
  }, 20_000);
  // save libraries and models on Kaggle ahead of time (again whenever accounts or pinned models change)
  setTimeout(() => prepareCaches(), 30_000);
  setInterval(() => prepareCaches(), 30 * 60_000);
  // The local API starts right away; installed apps, running apps and graphics cards (4 Windows commands,
  // several seconds on a slow PC) are read once the window is up.
  await lmstudio.refresh({ rescan: true, system: false });
  await applyGateway();
  setTimeout(() => pollLmStudio(true, true).catch(() => {}), 4000);
  dataDir.checkInstaller().then((changed) => changed && pushState()).catch(() => {});
  // Re-read Bionic / LM Studio's models folder and loaded models every 10 s: new downloads and
  // models you load there show up (and get preloaded on Colab) automatically.
  setInterval(() => pollLmStudio(true).catch(() => {}), 10_000);
  setTimeout(() => syncLocalModels().catch(() => {}), 2500);
  schedulePoll(JOB_POLL_MS);
  setInterval(pollHeartbeats, HEARTBEAT_POLL_MS);
  setTimeout(pollHeartbeats, 1500);
  kaggle.refreshAll().catch(() => {});
  setInterval(() => kaggle.refreshAll().catch(() => {}), KAGGLE_QUOTA_POLL_MS);
  // Model caches that are downloading on Kaggle: progress + "ready" detection (each one asked at most every 20 s).
  let cacheTick = false;
  setInterval(() => {
    if (cacheTick) return;
    cacheTick = true;
    kaggle.refreshCaches().catch(() => {}).finally(() => (cacheTick = false));
  }, 10_000);
  setTimeout(() => kaggle.refreshCaches().catch(() => {}), 3000);
  // Video render workers on Kaggle: follow their sessions (address, model loading, end).
  let videoTick = false;
  setInterval(() => {
    if (videoTick || !videoFarm) return;
    videoTick = true;
    videoFarm.poll().catch(() => {}).finally(() => (videoTick = false));
  }, 5000);
  // Live engines: follow their Kaggle session (stage, address, health). A Kaggle job waiting for the account
  // (an image, video…) gets the session slot: an idle live engine steps aside for it.
  let poolTick = false;
  setInterval(() => {
    if (poolTick || !gpuPool) return;
    poolTick = true;
    gpuPool.poll().catch(() => {}).finally(() => (poolTick = false));
  }, 5000);
  let liveTick = false;
  setInterval(() => {
    if (liveTick) return;
    liveTick = true;
    live
      .poll()
      .then(() => {
        for (const e of live.list()) {
          if (e.state !== 'ready') continue;
          const waiting = jobs().some((j) => j.account === e.account && !TERMINAL.has(j.status) && j.kaggle && j.kaggle.phase === 'waiting');
          if (waiting && !live.aborts.size) live.stop(e.username).catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => (liveTick = false));
  }, 3000);
});

const saveHistoryNow = () => {
  try {
    if (history && history.timer) history.flush();
  } catch (_) {
    /* quitting anyway */
  }
};
app.on('will-quit', saveHistoryNow);
app.on('before-quit', () => {
  quitting = true;
  saveHistoryNow();
  if (gateway) gateway.stop();
  if (compatGateway) compatGateway.stop();
  if (agent) agent.processes.stopAll(); // apps/dev servers the agent started
  if (openhands) openhands.stopAll();
  // A live engine keeps running until it has been idle for the set time (it ends its Kaggle session itself);
  // the next app start reconnects to it, so the model is still loaded.
});
app.on('window-all-closed', () => {
  if (!quitting && settings && autoCheckCfg().background && tray) return; // keeps running in the tray
  app.quit();
});
