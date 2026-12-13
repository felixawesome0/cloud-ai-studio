'use strict';
// Live engines: one Kaggle GPU session per account that keeps a chat model loaded and answers over a
// direct HTTPS connection (see LIVE_SERVER in apiJobs.js). Instead of "new Kaggle machine + model load
// for every message" (minutes), only the first message waits; the rest start streaming in about a second.
//
// Lifecycle per account:  starting (pushed / machine starting / loading)  →  ready (URL known, health ok)
//                         →  stopped (idle timeout, Stop, error, session ended)

const crypto = require('crypto');
const { liveServerCode } = require('./apiJobs');
const { buildRunnerScript, LIBS_SLUG } = require('./kaggle');

const QUEUED_STAGE = 'Queued at Kaggle: waiting for Kaggle to give this account a GPU';
const QUEUE_MAX_MIN = 90; // minutes a session may wait in Kaggle's queue before the app reports it
/** Queued at Kaggle: after 15 minutes say what usually causes it (Kaggle starts sessions within a few minutes). */
function queuedStage(ms) {
  const min = Math.floor(ms / 60_000);
  if (min < 15) return QUEUED_STAGE;
  return `Queued at Kaggle for ${min} min. Kaggle usually starts sessions within minutes: check at kaggle.com that this account is phone-verified (Settings) and has no other sessions running (Your Work → Code).`;
}
const LIVE_SLUG = 'cc-live-engine'; // Kaggle derives the slug from the title below
const LIVE_TITLE = 'CC Live Engine';
// P100 fallback: a T4 session still queued after FALLBACK_MIN minutes is replaced by one on a P100 (16 GB),
// a separate notebook so the two never replace each other. The queued T4 session can't be cancelled through
// Kaggle's API: it is remembered and shut down the moment it comes up.
const P100 = { machine: 'NvidiaTeslaP100', slug: 'cc-live-p100', title: 'CC Live P100' };
const FALLBACK_MIN = 5;
const slugOf = (e) => (e && e.slug) || LIVE_SLUG;
// watchdog: a starting session with no log progress for STALL_MIN, or a reply with no words for STUCK_MIN, is stopped
const STALL_MIN = 8;
const STUCK_MIN = 5;
const FULL_MIN = 10; // an account whose GPU sessions were all taken is not tried again for this long
const STUCK_MSG = `The GPU stopped answering (no words for ${STUCK_MIN} minutes). It was stopped and your next message goes to another GPU: your message is kept, send it again.`;

/** The last "@@LIVE@@{…}" announcement in a log (the tunnel address can change while it runs). */
function parseLive(log) {
  const lines = String(log || '').split('\n');
  let ended = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l.includes('@@LIVE_END@@')) ended = true;
    const at = l.indexOf('@@LIVE@@');
    if (at >= 0) {
      try {
        return { ...JSON.parse(l.slice(at + 8)), ended };
      } catch (_) {
        /* partial line */
      }
    }
  }
  return ended ? { ended } : null;
}

/** Last meaningful line of the engine's log: what it is doing right now. */
function liveStage(log) {
  const lines = String(log || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('@@T@@'));
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    const p = l.indexOf('@@P@@');
    if (p >= 0) {
      try {
        const j = JSON.parse(l.slice(p + 5));
        if (j.finished) return 'Loading the model onto the GPU';
        return `Getting the model · ${j.total ? Math.floor((j.done / j.total) * 100) : 0}%`;
      } catch (_) {
        continue;
      }
    }
    if (/Using the AI libraries saved/.test(l)) return 'Libraries ready; getting the model';
    if (/cached copy|already on this runtime/.test(l)) return 'Loading the saved model onto the GPU';
    if (/Installing llama|Adding NVIDIA|Compiling llama/.test(l)) return 'Installing llama.cpp';
    if (/secure tunnel/.test(l)) return 'Opening the secure connection';
    if (/Live engine ready/.test(l)) return 'Ready';
    if (/^Loading .* on the GPU/.test(l)) return 'Loading the model onto the GPU';
  }
  return 'Starting a Kaggle GPU machine';
}

/** Reads an OpenAI-style SSE stream; calls onText(fullTextSoFar). */
async function readStream(res, onText) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let text = '';
  let final = null;
  let ended = false; // "[DONE]" or a finish reason came
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n\n')) >= 0) {
      const evt = buf.slice(0, nl);
      buf = buf.slice(nl + 2);
      for (const line of evt.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          ended = true;
          continue;
        }
        let j;
        try {
          j = JSON.parse(data);
        } catch (_) {
          continue;
        }
        if (j.error) throw Object.assign(new Error(j.error.message || 'Live engine error'), { status: 502 });
        const ch = j.choices && j.choices[0];
        const d = ch && ch.delta && ch.delta.content;
        if (d) {
          text += d;
          onText(text);
        }
        if (ch && ch.finish_reason) ended = true;
        if (j.cc) final = j.cc;
      }
    }
  }
  return { text, final, done: ended };
}

/** The answer without its thinking. raw: keeps the spaces at both ends (parts of a long reply are joined there). */
const cleanReply = (t, raw = false) => {
  let s = String(t || '');
  if (s.includes('</think>')) s = s.split('</think>').pop();
  s = s.replace(/<think>[\s\S]*$/, '');
  return raw ? s : s.trim();
};

class LiveEngines {
  /**
   * @param {object} o
   * @param {import('./kaggle').KaggleManager} o.kaggle
   * @param {{get,set}} o.settings   settings.live = { enabled, idleMin }
   * @param {() => void} [o.onChange]
   */
  constructor({ kaggle, settings, onChange = () => {}, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), gaps = process.env.NODE_TEST_CONTEXT ? { status: 0, log: 0, health: 0 } : {} }) {
    Object.assign(this, { kaggle, settings, onChange, fetchImpl, now });
    this.engines = new Map(); // username -> engine
    this.fullAt = new Map(); // username -> when Kaggle last said both its GPU sessions are taken
    this.aborts = new Map(); // chat request id -> AbortController
    this.statusGapMs = gaps.status ?? 10_000;
    this.logGapMs = gaps.log ?? 5000;
    this.healthGapMs = gaps.health ?? 60_000;
    this.restore();
  }

  get config() {
    const c = this.settings.get('live') || {};
    // warm: start the engine as soon as you start typing (and keep it until idleMin), so replies begin at once
    // p100: a T4 session stuck in Kaggle's queue moves to a P100 GPU
    return { enabled: c.enabled !== false, idleMin: Math.max(5, Math.min(240, Number(c.idleMin) || 30)), warm: c.warm !== false, p100: c.p100 !== false };
  }

  setConfig(patch) {
    const cur = this.config;
    const next = { ...cur, ...(patch.enabled != null ? { enabled: !!patch.enabled } : {}), ...(patch.idleMin != null ? { idleMin: Math.max(5, Math.min(240, Number(patch.idleMin) || 20)) } : {}), ...(patch.warm != null ? { warm: !!patch.warm } : {}), ...(patch.p100 != null ? { p100: !!patch.p100 } : {}) };
    this.settings.set({ live: next });
    if (!next.enabled) for (const u of this.engines.keys()) this.stop(u).catch(() => {});
    this.onChange();
    return next;
  }

  /** Public view for the UI. */
  list() {
    return [...this.engines.values()].map((e) => ({
      username: e.username,
      account: `kaggle:${e.username}`,
      state: e.state,
      gpu: e.machine === P100.machine ? 'Tesla P100' : 'Tesla T4',
      stage: e.state === 'ready' ? (e.retiring ? `Ready · handing over to ${e.retiring.to} before Kaggle's 12-hour limit` : 'Ready: replies stream instantly') : e.stage,
      retiring: e.retiring ? e.retiring.to : null,
      stopping: !!e.stopWhenReady,
      sessionHoursLeft: e.state === 'ready' ? Math.max(0, Math.round((11 - (this.now() - (e.pushedAt || e.startedAt)) / 3600_000) * 10) / 10) : null,
      model: `${e.entry.hf}/${e.entry.file}`,
      modelId: e.entry.id || null,
      startedAt: e.startedAt,
      readyAt: e.readyAt || null,
      lastUsed: e.lastUsed || null,
      busy: e.busy || 0,
      served: e.served || 0,
      error: e.error || null,
      // Connect → Probe → Prepare → Download → Verify → Load → Test → Ready, from the engine's own events
      init: require('./initStages').initState(e.log, { provider: 'kaggle', status: e.state === 'error' ? 'error' : e.state === 'stopped' ? 'cancelled' : 'running', warm: e.state === 'ready', error: e.error || null, waiting: e.state === 'starting' && !e.log ? e.stage : null }),
      idleMin: this.config.idleMin,
    }));
  }

  /** Busy accounts: the live session holds Kaggle's session slot. */
  holds(username) {
    const e = this.engines.get(username);
    return !!e && (e.state === 'starting' || e.state === 'ready');
  }

  /**
   * A ready engine serving this model, or null. With the model running on several accounts, each request
   * goes to the least busy one, so requests that arrive together (an agent team, the tool crew, two chats)
   * are answered at the same time on different GPUs instead of waiting for each other.
   */
  endpointFor(entry) {
    let best = null;
    const same = (e) => e.state === 'ready' && e.url && !e.stopWhenReady && e.entry.hf === entry.hf && e.entry.file === entry.file;
    // an engine near the 12-hour limit only answers until its replacement is ready
    const fresh = [...this.engines.values()].some((e) => same(e) && !e.retiring);
    for (const e of this.engines.values()) {
      if (!same(e) || (fresh && e.retiring)) continue;
      if (!best || (e.busy || 0) < (best.busy || 0) || ((e.busy || 0) === (best.busy || 0) && (e.lastUsed || 0) < (best.lastUsed || 0))) best = e;
    }
    return best;
  }

  /** Engines serving this model: how many accounts run it, and how many requests each is answering now. */
  servingModel(entry) {
    return [...this.engines.values()].filter((e) => (e.state === 'ready' || e.state === 'starting') && !e.stopWhenReady && e.entry.hf === entry.hf && e.entry.file === entry.file).map((e) => ({ username: e.username, state: e.state, busy: e.busy || 0 }));
  }

  engineFor(username) {
    return this.engines.get(username) || null;
  }

  /** Starts the live engine for a model on a Kaggle account (replaces one serving another model). */
  async start(username, entry) {
    const cur = this.engines.get(username);
    if (cur && (cur.state === 'starting' || cur.state === 'ready') && !cur.stopWhenReady && cur.entry.hf === entry.hf && cur.entry.file === entry.file) return cur;
    if (cur && cur.state === 'starting' && cur.stopWhenReady && !cur.url && cur.entry.hf === entry.hf && cur.entry.file === entry.file) {
      // started again (same model) before the stopped session came up: keep that session instead of pushing another
      cur.stopWhenReady = false;
      cur.stage = cur.kstatus === 'queued' ? QUEUED_STAGE : 'Starting a Kaggle GPU machine';
      this.kaggle.setBusy(username, 'live');
      this.save();
      this.onChange();
      return cur;
    }
    if (cur && (cur.state === 'starting' || cur.state === 'ready')) await this.stop(username);
    if (await this.revive(cur, entry)) return cur;
    const a = this.kaggle.store.get(username);
    if (!a) throw new Error(`Kaggle account ${username} is not added.`);
    const key = crypto.randomBytes(24).toString('hex');
    // sessions of the engine this one replaces that may still come up later: shut down when they do
    const orphans = [...((cur && cur.orphans) || []), ...(cur && cur.slug && cur.pushedAt && cur.state !== 'stopped' && cur.kstatus !== 'complete' ? [{ slug: cur.slug, key: cur.key, since: this.now() }] : [])];
    const e = { orphans, username, entry: { hf: entry.hf, file: entry.file, id: entry.id, needGb: entry.needGb || null, n_ctx: entry.n_ctx || null, revision: entry.revision || null, sha256: entry.sha256 || null }, key, state: 'starting', stage: 'Starting a Kaggle GPU machine', startedAt: this.now(), url: null, log: '' };
    this.engines.set(username, e);
    this.kaggle.setBusy(username, 'live');
    this.save();
    this.count('starts'); // a new GPU session + model load
    await this.push(e, { first: true });
    this.onChange();
    return e;
  }

  /**
   * A session the app gave up on may still be waiting in Kaggle's queue (or running). Pushing again would only add
   * another session (Kaggle allows 2), so a start for the same model takes that session back instead.
   */
  async revive(cur, entry) {
    if (!cur || cur.state !== 'error' || cur.stalled || !cur.key || !cur.pushedAt || this.now() - cur.pushedAt > 11 * 3600_000) return false;
    if (cur.entry.hf !== entry.hf || cur.entry.file !== entry.file) return false;
    const st = await this.kaggle.client(cur.username).status(slugOf(cur)).catch(() => ({ status: 'unknown' }));
    if (st.status !== 'queued' && st.status !== 'running') return false;
    Object.assign(cur, { state: 'starting', error: null, failedAt: 0, kstatus: st.status, statusAt: 0, logAt: 0, startedAt: this.now(), url: null, stopWhenReady: false, needPush: false, restored: st.status === 'running' });
    cur.stage = st.status === 'queued' ? QUEUED_STAGE : 'Reconnecting to the running live engine';
    if (st.status === 'running') cur.runningAt = this.now();
    this.kaggle.setBusy(cur.username, 'live');
    this.save();
    this.onChange();
    return true;
  }

  /** Pushes the engine's Kaggle session. Kaggle allows 2 GPU sessions at once: when both are taken it waits. */
  async push(e, { first = false } = {}) {
    const { username, entry } = e;
    e.pushing = true;
    const a = this.kaggle.store.get(username);
    const code = liveServerCode({ hf_model: entry.hf, gguf_file: entry.file, n_ctx: entry.n_ctx || 0, ...(entry.revision ? { revision: entry.revision } : {}), ...(entry.sha256 ? { sha256: entry.sha256 } : {}), key: e.key, block: true, idle_min: this.config.idleMin, max_hours: 11, messages: [], max_tokens: 1 });
    const sources = [];
    const libs = await this.kaggle.cacheReady(username, { kind: 'libs' }).catch(() => null);
    if (libs) sources.push(`${username}/${LIBS_SLUG}`);
    const model = await this.kaggle.cacheReady(username, { hf: entry.hf, file: entry.file, needGb: entry.needGb }).catch(() => null);
    if (model) sources.push(`${username}/${model.slug}`);
    else if (first) this.kaggle.ensureCache(username, { hf: entry.hf, file: entry.file, needGb: entry.needGb }, { defer: true }).catch(() => {});
    const text = buildRunnerScript({ id: `live-${Date.now().toString(36)}`, code, requirements: [], inputs: [], require_gpu: true });
    e.pushTry = this.now();
    e.pushing = true; // the background poll must not read the previous session's end meanwhile
    try {
      const onP100 = e.machine === P100.machine;
      await this.kaggle.client(username).push({ text, machineShape: onP100 ? P100.machine : (a && a.machineShape) || 'NvidiaTeslaT4', timeoutSec: 12 * 3600, slug: onP100 ? P100.slug : LIVE_SLUG, title: onP100 ? P100.title : LIVE_TITLE, kernelSources: sources });
    } catch (err) {
      e.pushing = false;
      if (err.kind === 'rate' || /paused API access|too many requests|rate.?limit/i.test(err.message)) {
        // Kaggle briefly refuses API calls: push again shortly instead of giving up on the GPU
        e.needPush = true;
        e.stage = 'Kaggle asked the app to slow down; starting again in a minute';
        this.onChange();
        return;
      }
      if (/session count|maximum .*session|too many .*session/i.test(err.message) && this.now() - e.startedAt < 30 * 60_000) {
        // both GPU sessions of this account are in use: switch to another account at once when one is free
        this.fullAt.set(username, this.now());
        if (this.onSessionsFull && (await this.onSessionsFull(e).catch(() => false))) return;
        e.needPush = true;
        e.stage = 'Waiting for a free Kaggle GPU session (earlier sessions still finishing)';
        this.onChange();
        return;
      }
      this.fail(e, err.message);
      if (first) throw err;
      return;
    }
    this.fullAt.delete(username);
    e.needPush = false;
    e.pushing = false;
    e.pushedAt = this.now();
    e.stage = 'Starting a Kaggle GPU machine';
    this.onChange();
  }

  /**
   * The best account to move to when e's account has no free GPU session: one without an engine, and not one that
   * was full itself in the last FULL_MIN minutes. Without that, accounts that are all full hand the engine round
   * and round without a pause, which froze the app and flooded Kaggle with requests.
   * @param {Array<{username:string}>} ranked  best first
   */
  nextFree(e, ranked) {
    return ranked.find((r) => {
      const x = this.engineFor(r.username);
      return r.username !== e.username && !(x && ['ready', 'starting'].includes(x.state)) && this.now() - (this.fullAt.get(r.username) || -Infinity) > FULL_MIN * 60_000;
    }) || null;
  }

  /** Counters for the runtime-efficiency view: prompts served by live engines and engine (session) starts. */
  count(key) {
    const c = { since: this.now(), served: 0, starts: 0, ...(this.settings.get('liveCounters') || {}) };
    c[key] = (c[key] || 0) + 1;
    this.settings.set({ liveCounters: c });
  }

  /** Engines are saved so an app restart reconnects to one that is still running (instead of starting another). */
  save() {
    const saved = {};
    for (const e of this.engines.values()) {
      if (e.state === 'starting' || e.state === 'ready') saved[e.username] = { key: e.key, entry: e.entry, startedAt: e.startedAt, slug: e.slug, machine: e.machine, orphans: e.orphans, ...(e.stopWhenReady ? { stopping: true } : {}) };
      // stopped, but Kaggle has not confirmed yet that its session ended: keep checking after a restart
      else if (e.state === 'stopped' && e.orphans && e.orphans.length) saved[e.username] = { key: e.key, entry: e.entry, startedAt: e.startedAt, slug: e.slug, machine: e.machine, orphans: e.orphans, stopped: true, stage: e.stage };
      // a session given up on (not stuck) is remembered, so a later start can take it back from Kaggle's queue
      else if (e.state === 'error' && !e.stalled && e.key && e.pushedAt) saved[e.username] = { key: e.key, entry: e.entry, startedAt: e.startedAt, pushedAt: e.pushedAt, gaveUp: true, error: e.error, slug: e.slug, machine: e.machine, orphans: e.orphans };
    }
    this.settings.set({ liveSaved: saved });
  }

  restore() {
    const saved = this.settings.get('liveSaved') || {};
    for (const [username, s] of Object.entries(saved)) {
      if (!this.kaggle.store.get(username) || !s || !s.key || this.now() - (s.startedAt || 0) > 12 * 3600_000) continue;
      if (s.stopped) {
        this.engines.set(username, { username, entry: s.entry, key: s.key, state: 'stopped', stage: s.stage || 'Stopped', startedAt: s.startedAt, url: null, log: '', slug: s.slug, machine: s.machine, orphans: s.orphans });
        continue;
      }
      if (s.gaveUp) {
        this.engines.set(username, { username, entry: s.entry, key: s.key, state: 'error', error: s.error, stage: '', startedAt: s.startedAt, pushedAt: s.pushedAt, url: null, log: '', slug: s.slug, machine: s.machine, orphans: s.orphans });
        continue;
      }
      this.engines.set(username, { username, entry: s.entry, key: s.key, state: 'starting', stage: s.stopping ? 'Ending: waiting for the GPU session to answer' : 'Reconnecting to the running live engine', startedAt: s.startedAt, pushedAt: 0, url: null, log: '', restored: true, slug: s.slug, machine: s.machine, orphans: s.orphans, stopWhenReady: !!s.stopping });
      this.kaggle.setBusy(username, 'live');
    }
  }

  fail(e, msg) {
    e.state = 'error';
    e.error = msg;
    e.failedAt = this.now();
    e.url = null;
    if (this.kaggle.info.get(e.username) && this.kaggle.info.get(e.username).busy === 'live') this.kaggle.setBusy(e.username, null);
    this.save();
    this.onChange();
  }

  ended(e, stage) {
    e.state = 'stopped';
    e.stage = stage;
    e.url = null;
    if ((this.kaggle.info.get(e.username) || {}).busy === 'live') this.kaggle.setBusy(e.username, null);
    this.save();
    this.onChange();
  }

  /** Asks the engine to end its Kaggle session (Kaggle's API can't cancel sessions with an API token). */
  async shutdown(e) {
    if (!e.url) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const r = await this.fetchImpl(`${e.url}/shutdown`, { method: 'POST', headers: { Authorization: `Bearer ${e.key}`, 'Content-Type': 'application/json' }, body: '{}', signal: ctrl.signal });
      return r.ok;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ends the GPU. 1) the engine is asked to stop (it ends its Kaggle session at once); 2) if it can't be
   * reached, Kaggle is asked to cancel the session (allowed for new API tokens); 3) otherwise it is stopped at
   * its next sign of life, and at the latest by its own idle stop. After 1) the app keeps checking with Kaggle
   * until the session has really ended (and asks again if it is still running).
   * @returns {{ended: boolean, how?: string, pending?: boolean}}
   */
  async stop(username) {
    const e = this.engines.get(username);
    if (!e || (e.state !== 'starting' && e.state !== 'ready')) return { ended: false, already: true };
    const slug = e.slug || LIVE_SLUG;
    if (!e.pushing && (e.needPush || (!e.pushedAt && !e.restored && !e.url))) {
      this.ended(e, 'Stopped'); // never got a session
      return { ended: true, how: 'never-started' };
    }
    if (e.url && (await this.shutdown(e))) {
      this.confirmEnd(e, slug);
      this.ended(e, 'Stopped: releasing the GPU');
      return { ended: true, how: 'shutdown' };
    }
    const kc = this.kaggle.client(username);
    const c = kc.cancelSession ? await kc.cancelSession(slug).catch(() => ({ cancelled: false })) : { cancelled: false };
    if (c.cancelled) {
      this.ended(e, 'Stopped: Kaggle cancelled the session');
      return { ended: true, how: 'cancel' };
    }
    const queued = !e.url && e.state === 'starting';
    e.stopWhenReady = true;
    e.stage = e.url || e.state === 'ready'
      ? 'Ending: the GPU did not answer; it is stopped at its next sign of life (at the latest after its idle time)'
      : 'Stopping as soon as the session has started';
    this.save();
    this.onChange();
    return { ended: false, pending: true, queued };
  }

  /** Keeps checking with Kaggle that a stopped engine's session really ends (endOrphans asks it again if not). */
  confirmEnd(e, slug) {
    e.orphans = [...(e.orphans || []).filter((o) => o.slug !== slug), { slug, key: e.key, since: this.now(), checkedAt: this.now(), confirm: true }];
  }

  /**
   * Reset: ends the GPU (as stop) and forgets everything the app remembered about this account's engine:
   * errors, "given up", stalled / failed marks and the P100 switch, so the next start begins clean.
   */
  async reset(username) {
    const e = this.engines.get(username);
    const r = e && (e.state === 'starting' || e.state === 'ready') ? await this.stop(username) : { ended: false, already: true };
    const cur = this.engines.get(username);
    if (cur) {
      const keep = cur.orphans && cur.orphans.length ? cur.orphans : null;
      if (keep || cur.stopWhenReady) Object.assign(cur, { error: null, failedAt: 0, stalled: false, gaveUp: false, p100Tried: false, needPush: false });
      else this.engines.delete(username);
    }
    if ((this.kaggle.info.get(username) || {}).busy === 'live') this.kaggle.setBusy(username, null);
    this.save();
    this.onChange();
    return r;
  }

  /** Advances every engine: Kaggle status, log (stage + address), health check. Called every few seconds. */
  async poll() {
    for (const e of [...this.engines.values()]) {
      if (e.state !== 'starting' && e.state !== 'ready') continue;
      await this.pollOne(e).catch(() => {});
    }
    await this.handover().catch(() => {});
    await this.watchdog().catch(() => {});
    await this.fallback().catch(() => {});
    await this.endOrphans().catch(() => {});
  }

  /**
   * Stuck GPUs are stopped and replaced instead of keeping you waiting:
   *  - a session still starting with no progress in its log for STALL_MIN minutes (hung download, no GPU);
   *  - a reply that has produced no words for STUCK_MIN minutes (the engine hangs).
   * The session is ended, the account is avoided for a while (failedAt), and onStalled (main.js) starts the
   * model on the best other account when keeping a GPU warm is on.
   */
  async watchdog() {
    const t = this.now();
    for (const e of [...this.engines.values()]) {
      // only a session Kaggle reports as running can be stuck on our side; a queued one waits for Kaggle's GPU
      if (e.state === 'starting' && e.kstatus === 'running' && !e.needPush && !e.pushing && !e.stopWhenReady && !e.restored && e.pushedAt) {
        const since = Math.max(e.progressAt || 0, e.runningAt || 0, e.pushedAt);
        if (t - since > STALL_MIN * 60_000) {
          e.stalled = true;
          this.fail(e, `The GPU session made no progress for ${STALL_MIN} minutes, so it was stopped${this.onStalled ? ' and another GPU is being used' : ''}.`);
          this.kaggle.client(e.username).status(slugOf(e)).catch(() => {});
          if (this.onStalled) await this.onStalled(e).catch(() => {});
        }
      } else if (e.state === 'ready' && e.busy > 0 && e.ctrls && e.ctrls.size) {
        const since = Math.max(e.lastTokenAt || 0, e.busySince || 0);
        if (t - since > STUCK_MIN * 60_000) {
          for (const c of e.ctrls) {
            c.stuck = true;
            c.abort();
          }
          await this.shutdown(e).catch(() => false);
          e.stalled = true;
          this.fail(e, `The GPU stopped answering (no words for ${STUCK_MIN} minutes), so it was stopped.`);
          if (this.onStalled) await this.onStalled(e).catch(() => {});
        }
      }
    }
  }

  /** A T4 session queued for FALLBACK_MIN minutes moves to a P100 (if Kaggle has those free and P100 is on). */
  async fallback() {
    if (this.config.p100 === false) return;
    const t = this.now();
    for (const e of [...this.engines.values()]) {
      if (e.state !== 'starting' || e.kstatus !== 'queued' || e.machine === P100.machine || e.p100Tried || e.pushing || e.needPush || e.stopWhenReady || e.runningAt) continue;
      if (t - (e.pushedAt || e.startedAt) < FALLBACK_MIN * 60_000) continue;
      e.p100Tried = true;
      const old = { slug: slugOf(e), key: e.key, since: t };
      Object.assign(e, { machine: P100.machine, slug: P100.slug, kstatus: null, statusAt: 0, logAt: 0, log: '', progressAt: 0 });
      e.stage = `T4 GPUs are busy at Kaggle: starting on a P100 GPU instead`;
      this.onChange();
      const switchAccount = this.onSessionsFull;
      this.onSessionsFull = null; // the queued T4 session stays this engine's: no switch to another account here
      try {
        await this.push(e);
      } finally {
        this.onSessionsFull = switchAccount;
      }
      if (e.state === 'starting' && !e.needPush) {
        e.orphans = [...(e.orphans || []), old]; // the queued T4 session: shut down if it ever starts
        this.save();
      } else if (e.state === 'starting') {
        // no free session for the P100: stay with the queued T4 session
        Object.assign(e, { machine: null, slug: null, needPush: false, kstatus: 'queued', stage: QUEUED_STAGE });
        this.onChange();
      }
    }
  }

  /** Queued sessions given up for a P100 can't be cancelled through Kaggle's API: end them as soon as they start. */
  async endOrphans() {
    const t = this.now();
    for (const e of this.engines.values()) {
      if (!e.orphans || !e.orphans.length) continue;
      const keep = [];
      for (const o of e.orphans) {
        if (t - (o.checkedAt || 0) < 60_000) {
          keep.push(o);
          continue;
        }
        o.checkedAt = t;
        const c = this.kaggle.client(e.username);
        const st = await c.status(o.slug).catch(() => ({ status: 'unknown' }));
        if (['complete', 'error', 'cancel_acknowledged'].includes(st.status) || t - o.since > 12 * 3600_000) {
          if (o.confirm && e.state === 'stopped') {
            e.stage = 'Stopped: the GPU is released';
            this.onChange();
          }
          continue;
        }
        if (st.status === 'running') {
          const info = parseLive(await c.liveLog(o.slug, 2500).catch(() => ''));
          if (info && info.url && (await this.shutdown({ url: info.url, key: o.key }))) continue;
        }
        keep.push(o);
      }
      if (keep.length !== e.orphans.length) {
        e.orphans = keep;
        this.save();
      }
    }
  }

  /**
   * Kaggle sessions end after 12 hours (the engine stops itself at 11 h). An engine in use that is 10 h old
   * gets a replacement on the best other account (onHandover, set by main.js); it keeps answering until the
   * replacement is ready, then finishes its current replies and stops. No account free: it runs to its end.
   */
  async handover() {
    const { needsHandover } = require('./accountPicker');
    const t = this.now();
    for (const e of [...this.engines.values()]) {
      if (e.retiring) {
        const next = this.engines.get(e.retiring.to);
        const nextReady = next && next.state === 'ready' && next.entry.hf === e.entry.hf && next.entry.file === e.entry.file;
        const nextGone = !next || next.state === 'error' || next.state === 'stopped';
        if (nextGone) {
          e.retiring = null; // the replacement failed: keep this one until its own end (or try again later)
          e.handoverTried = t;
          this.onChange();
        } else if (nextReady && !(e.busy > 0) && e.state === 'ready') {
          await this.stop(e.username);
        }
        continue;
      }
      if (!this.onHandover || (e.handoverTried && t - e.handoverTried < 15 * 60_000)) continue;
      if (!needsHandover(e, { now: t, idleMin: this.config.idleMin })) continue;
      e.handoverTried = t;
      const to = await this.onHandover(e).catch(() => null);
      if (to) {
        e.retiring = { to, at: t };
        e.stage = `Handing over to ${to} before Kaggle's 12-hour limit`;
        this.onChange();
      }
    }
  }

  async pollOne(e) {
    const t = this.now();
    if (e.pushing) return;
    if (e.needPush) {
      if (t - (e.pushTry || 0) >= (process.env.NODE_TEST_CONTEXT ? 0 : 60_000)) await this.push(e);
      if (e.needPush && t - e.startedAt > 30 * 60_000) this.fail(e, 'Kaggle had no free GPU session for 30 minutes (two sessions were already running on this account).');
      return;
    }
    const c = this.kaggle.client(e.username);
    if (t - (e.statusAt || 0) >= this.statusGapMs) {
      e.statusAt = t;
      const st = await c.status(slugOf(e)).catch((err) => ({ status: err.kind === 'rate' ? 'rate' : 'unknown' }));
      if (t - (e.pushedAt || 0) >= 45_000) {
        if (st.status === 'running' && e.kstatus !== 'running') e.runningAt = t; // Kaggle handed out the GPU now
        e.kstatus = st.status;
        // queued at Kaggle: Kaggle is still looking for a free GPU; say so instead of "starting"
        if (e.state === 'starting' && st.status === 'queued' && !e.stopWhenReady) e.stage = queuedStage(t - (e.pushedAt || e.startedAt));
      }
      const fresh = t - (e.pushedAt || 0) < 45_000; // Kaggle can still report the previous run's end
      if (!fresh && ['complete', 'error', 'cancel_acknowledged'].includes(st.status)) {
        if (e.state === 'ready' || e.restored || e.stopWhenReady) this.ended(e, 'Stopped (idle or session ended)');
        else this.fail(e, st.failureMessage || 'The Kaggle session ended before the live engine was ready.');
        return;
      }
      // a session in Kaggle's queue keeps its place (giving up and pushing again would only queue another one)
      const queued = e.kstatus === 'queued' || e.kstatus === 'rate' || e.kstatus === 'unknown';
      const limit = queued && !(e.runningAt > 0) ? QUEUE_MAX_MIN : 25;
      if (e.state === 'starting' && !e.restored && t - Math.max(e.startedAt, e.runningAt || 0) > limit * 60_000) return this.fail(e, queued && !(e.runningAt > 0) ? `Kaggle gave this account no GPU for ${QUEUE_MAX_MIN} minutes (the session stays in Kaggle's queue; starting this model again picks it up).` : 'The live engine did not get ready within 25 minutes.');
    }
    if (t - (e.logAt || 0) >= this.logGapMs) {
      e.logAt = t;
      const log = await c.liveLog(slugOf(e), 2500).catch(() => '');
      if (log) {
        if (log.length !== (e.log || '').length) e.progressAt = t; // the session is doing something
        e.log = log.slice(-60_000);
      }
      const info = parseLive(e.log);
      if (info && info.n_ctx && this.onContext) this.onContext(e.entry, info.n_ctx);
      const prevStage = e.stage;
      if (e.state === 'starting' && !e.stopWhenReady && !e.restored) e.stage = e.kstatus === 'queued' && !e.log ? queuedStage(t - (e.pushedAt || e.startedAt)) : liveStage(e.log);
      if (info && info.ended && e.state === 'ready') return this.ended(e, 'Stopped (idle)');
      if (info && info.url && info.url !== e.url) {
        if (await this.healthy(info.url, e.key)) {
          e.url = info.url;
          if (e.stopWhenReady) {
            await this.shutdown(e);
            return this.ended(e, 'Stopped');
          }
          if (e.state !== 'ready') {
            e.state = 'ready';
            e.restored = false;
            e.readyAt = this.now();
            e.lastUsed = this.now();
          }
          this.onChange();
        }
      } else if (prevStage !== e.stage) this.onChange();
    }
    if (e.state === 'ready' && t - (e.healthAt || 0) >= this.healthGapMs) {
      e.healthAt = t;
      if (!(await this.healthy(e.url, e.key))) {
        e.healthFails = (e.healthFails || 0) + 1;
        if (e.healthFails >= 3) {
          e.url = null;
          e.state = 'starting'; // waits for a new tunnel address from the log, or for the session to end
          e.stage = 'Reconnecting';
          this.onChange();
        }
      } else e.healthFails = 0;
    }
  }

  async healthy(url, key) {
    if (!url) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r = await this.fetchImpl(`${url}/health`, { headers: { Authorization: `Bearer ${key}` }, signal: ctrl.signal });
      const j = await r.json().catch(() => ({}));
      return r.ok && j.ready === true;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Waits until the engine of this account is ready (or failed). onStage(text) reports progress. */
  async waitReady(username, { timeoutMs = 25 * 60_000, onStage = () => {}, signal } = {}) {
    const t0 = this.now();
    let last = '';
    for (;;) {
      const e = this.engines.get(username);
      if (!e) throw new Error('No live engine on this account.');
      if (e.state === 'ready' && e.url) return e;
      if (e.state === 'error' || e.state === 'stopped') throw new Error(e.error || 'The live engine stopped.');
      if (signal && signal.aborted) throw Object.assign(new Error('The request was stopped.'), { status: 499 });
      if (e.stage !== last) onStage((last = e.stage));
      if (this.now() - t0 > timeoutMs) throw new Error('The live engine is taking too long to start.');
      await this.pollOne(e).catch(() => {});
      await new Promise((r) => setTimeout(r, process.env.NODE_TEST_CONTEXT ? 5 : 2000));
    }
  }

  /**
   * One chat reply through a ready engine, streamed. Returns the gateway's response shape
   * {text, finish_reason, completion_tokens, prompt_tokens, tokens_per_second}.
   */
  async complete(e, payload, { requestId = null, onText = () => {} } = {}) {
    const ctrl = new AbortController();
    if (requestId) this.aborts.set(requestId, ctrl);
    (e.ctrls = e.ctrls || new Set()).add(ctrl);
    e.busySince = this.now();
    e.lastUsed = this.now();
    e.busy = (e.busy || 0) + 1; // requests this engine is answering now (for spreading work over accounts)
    e.served = (e.served || 0) + 1; // prompts answered by this session (model stays loaded between them)
    this.count('served');
    let text = '';
    let dispatched = false; // the engine accepted the prompt: it must not be run a second time elsewhere
    try {
      const res = await this.fetchImpl(`${e.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${e.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...require('./apiJobs').samplingOf(payload), messages: payload.messages, max_tokens: payload.max_tokens, temperature: payload.temperature, top_p: payload.top_p, stop: payload.stop || [], stream: true }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        if (res.status === 410 || res.status === 401) e.state = 'starting'; // model gone / engine replaced: don't use it again
        throw Object.assign(new Error((j.error && j.error.message) || `Live engine error (HTTP ${res.status})`), { status: 502, live: true });
      }
      dispatched = true;
      const r = await readStream(res, (t) => {
        text = t;
        e.lastTokenAt = this.now(); // words are arriving: not stuck
        onText(payload.continue ? cleanReply(t, true) : cleanReply(t));
      });
      if (ctrl.signal.aborted && ctrl.stuck) throw Object.assign(new Error(STUCK_MSG), { status: 502, live: true, stuck: true });
      if (ctrl.signal.aborted) return { text: cleanReply(text), finish_reason: 'cancelled', completion_tokens: 0, prompt_tokens: 0, cancelled: true };
      const f = r.final || {};
      // A part that stopped at the length limit, or continues one: exactly as streamed (engines trim `text`).
      const raw = cleanReply(r.text, true);
      const part = (payload.continue || f.finish_reason === 'length') && raw.trim();
      const out = part ? (payload.continue ? raw : raw.replace(/^\s+/, '')) : f.text != null ? f.text : cleanReply(r.text);
      // no final message: the connection ended in the middle of the reply
      if (!r.final && !r.done) throw Object.assign(new Error('the connection to the GPU was lost'), { status: 502, live: true });
      return { text: out, prefilled: !!f.prefilled, reasoning: f.reasoning || '', finish_reason: f.finish_reason || 'stop', completion_tokens: f.completion_tokens || 0, prompt_tokens: f.prompt_tokens || 0, tokens_per_second: f.tokens_per_second || null, time_to_first_token: f.time_to_first_token == null ? null : f.time_to_first_token, account: `kaggle:${e.username}` };
    } catch (err) {
      if (ctrl.signal.aborted && ctrl.stuck) throw Object.assign(new Error(STUCK_MSG), { status: 502, live: true, stuck: true, partial: cleanReply(text, true), dispatched });
      if (ctrl.signal.aborted) return { text: cleanReply(text), finish_reason: 'cancelled', completion_tokens: 0, prompt_tokens: 0, cancelled: true };
      if (!err.live) err.live = true;
      if (!text) e.healthAt = 0; // check it on the next poll
      throw Object.assign(err, { partial: cleanReply(text, true), dispatched });
    } finally {
      e.busy = Math.max(0, (e.busy || 1) - 1);
      if (e.ctrls) e.ctrls.delete(ctrl);
      if (requestId) this.aborts.delete(requestId);
      e.lastUsed = this.now();
    }
  }

  /** Stop button for a reply coming from a live engine. Returns true if one was stopped. */
  abort(requestId) {
    const c = this.aborts.get(requestId);
    if (!c) return false;
    c.abort();
    return true;
  }
}

module.exports = { LiveEngines, parseLive, liveStage, readStream, LIVE_SLUG, P100, FALLBACK_MIN };
