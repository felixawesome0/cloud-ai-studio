'use strict';
// Decides which Google account (= which Colab runtime) a job runs on, notices when an account's
// GPU is exhausted, and tells main.js when a job should move to the next account.
//
// "Exhausted" signals:
//   - the runtime is online but Colab gave it no GPU (typical when the GPU quota is used up)
//   - the runtime disconnected while it was running a job
//   - a job failed because CUDA has no device, or ran out of GPU memory
// An exhausted account is skipped until its cooldown ends, or earlier as soon as its runtime
// comes back online with a GPU in a new session.

const GPU_GONE = /No CUDA GPUs are available|Found no NVIDIA driver|no CUDA-capable device|cudaErrorNoDevice|CUDA driver version is insufficient|Torch not compiled with CUDA/i;
const OOM = /CUDA out of memory|torch\.OutOfMemoryError|OutOfMemoryError: CUDA|CUDA error: out of memory|CUBLAS_STATUS_ALLOC_FAILED|cudaMalloc failed: out of memory|failed to allocate CUDA\d* buffer/i;
const LOST = /runtime restarted|runtime disconnected/i;
// The Python process on the runtime died (usually out of RAM) — the runtime and its GPU quota are fine.
const CRASH = /worker exited unexpectedly|worker process exited unexpectedly/i;

const DEFAULTS = {
  autoSwitch: true,
  requireGpu: true,
  openNotebookOnSwitch: true,
  cooldownHours: 12,
  queueMoveSeconds: 45,
  autoWarm: true, // load the default model as soon as a runtime comes online
  prepareAt: 0.9, // get the next account ready when the current one has used this share of its budget
  colabSessionHours: 4, // Colab doesn't publish quota: estimated GPU time a free Colab session lasts
  bestKaggle: true, // start each Kaggle session on the best account (model saved, most GPU hours left, free), not the first in the list
  handover: true, // start a fresh session on another Kaggle account before a live engine reaches the 12-hour limit
};

/** Looks at a failed job result and says whether another account could succeed. */
function classifyFailure(result) {
  if (!result || result.status !== 'error') return null;
  const text = `${result.error || ''}\n${String(result.log || '').slice(-30000)}`;
  if (GPU_GONE.test(text)) return { kind: 'no_gpu', reason: 'The runtime has no usable GPU (Colab GPU quota likely used up).' };
  if (OOM.test(text)) return { kind: 'oom', reason: 'The runtime ran out of GPU memory.' };
  // llama.cpp couldn't load the model here (often too little GPU/RAM on this runtime): try the next account.
  if (/Failed to load model from file/i.test(text)) return { kind: 'oom', reason: 'This runtime could not load the model (often not enough GPU memory or RAM).' };
  if (LOST.test(text)) return { kind: 'lost', reason: 'The runtime disconnected or restarted during the job.' };
  if (CRASH.test(text)) return { kind: 'oom', reason: 'The Python process on the runtime stopped (often out of memory). Trying another account.' };
  return null;
}

class Scheduler {
  /**
   * @param {object} o
   * @param {{get,set}} o.settings       JsonStore with scheduler, accountOrder, exhausted
   * @param {() => Array<{email:string, needsReconnect?:boolean, hasBridge:boolean}>} o.accounts
   * @param {() => Record<string, object>} o.heartbeats
   * @param {() => number} [o.now]
   */
  constructor({ settings, accounts, heartbeats, now = () => Date.now() }) {
    this.settings = settings;
    this.accountsFn = accounts;
    this.heartbeatsFn = heartbeats;
    this.now = now;
    /** Optional (ids) => ids ranked best first, used for Kaggle accounts when config.bestKaggle is on. */
    this.rankKaggle = null;
  }

  get config() {
    return { ...DEFAULTS, ...(this.settings.get('scheduler') || {}) };
  }

  setConfig(patch) {
    const c = this.config;
    const next = { ...c };
    for (const k of Object.keys(DEFAULTS)) {
      if (patch[k] === undefined) continue;
      if (typeof DEFAULTS[k] === 'boolean') next[k] = !!patch[k];
      else if (k === 'prepareAt') next[k] = Math.max(0.5, Math.min(0.99, Number(patch[k]) || DEFAULTS.prepareAt));
      else if (k === 'colabSessionHours') next[k] = Math.max(0.5, Math.min(24, Number(patch[k]) || DEFAULTS.colabSessionHours));
      else next[k] = Math.max(0, Math.min(k === 'cooldownHours' ? 72 : 3600, Number(patch[k]) || 0));
    }
    this.settings.set({ scheduler: next });
    return next;
  }

  /** Accounts in priority order (user-defined order first, then newly added ones). */
  order() {
    const all = this.accountsFn().map((a) => a.email);
    const saved = (this.settings.get('accountOrder') || []).filter((e) => all.includes(e));
    return [...saved, ...all.filter((e) => !saved.includes(e))];
  }

  setOrder(emails) {
    const all = this.accountsFn().map((a) => a.email);
    const clean = emails.filter((e, i) => all.includes(e) && emails.indexOf(e) === i);
    this.settings.set({ accountOrder: [...clean, ...all.filter((e) => !clean.includes(e))] });
  }

  exhausted(email) {
    const map = this.settings.get('exhausted') || {};
    const m = map[email];
    if (!m) return null;
    if (m.until <= this.now()) {
      this.clearExhausted(email);
      return null;
    }
    return m;
  }

  /** @param {number} [untilAt] exact time the account is usable again (e.g. Kaggle's quota refresh) */
  markExhausted(email, reason, session, untilAt) {
    const map = { ...(this.settings.get('exhausted') || {}) };
    const until = untilAt && untilAt > this.now() ? untilAt : this.now() + this.config.cooldownHours * 3600_000;
    map[email] = { reason, since: this.now(), until, session: session || null };
    this.settings.set({ exhausted: map });
    return map[email];
  }

  clearExhausted(email) {
    const map = { ...(this.settings.get('exhausted') || {}) };
    if (!map[email]) return false;
    delete map[email];
    this.settings.set({ exhausted: map });
    return true;
  }

  /**
   * Call after every heartbeat poll. Marks CPU-only runtimes as exhausted and un-marks accounts
   * whose runtime came back with a GPU. Returns [{type:'exhausted'|'recovered', email, reason}].
   */
  refresh() {
    const events = [];
    const hbs = this.heartbeatsFn();
    const { requireGpu } = this.config;
    for (const a of this.accountsFn()) {
      const hb = hbs[a.email] || {};
      const mark = this.exhausted(a.email);
      if (hb.state !== 'online') continue;
      if (hb.gpu) {
        if (mark && (!mark.session || mark.session !== hb.session)) {
          this.clearExhausted(a.email);
          events.push({ type: 'recovered', email: a.email, reason: `Runtime is back online with a ${hb.gpu}.` });
        }
      } else if (requireGpu && !mark) {
        const reason = 'Colab gave this account a runtime without a GPU (GPU quota likely used up).';
        this.markExhausted(a.email, reason, hb.session);
        events.push({ type: 'exhausted', email: a.email, reason });
      }
    }
    return events;
  }

  /** ready | busy | no_gpu | offline | exhausted | reconnect | not_setup */
  /** Accounts the user switched off ("use only these GPU providers"). */
  disabled() {
    return new Set(this.settings.get('disabledAccounts') || []);
  }

  /** Keeps exactly `enabledIds` switched on. Switching an account on also ends an automatic pause. */
  setEnabled(enabledIds) {
    const all = this.accountsFn().map((a) => a.email);
    const on = new Set(enabledIds || []);
    const wasOff = this.disabled();
    this.settings.set({ disabledAccounts: all.filter((e) => !on.has(e)) });
    for (const id of on) if (wasOff.has(id)) this.resume(id); // switched on just now: start fresh
  }

  /** Accounts paused by the automatic GPU check (busy or unavailable): {id: {reason, since}}. */
  paused() {
    return { ...(this.settings.get('pausedAccounts') || {}) };
  }

  pause(id, reason) {
    const p = this.paused();
    p[id] = { reason: String(reason || '').slice(0, 200), since: (p[id] && p[id].since) || this.now() };
    this.settings.set({ pausedAccounts: p });
  }

  resume(id) {
    const p = this.paused();
    if (!p[id]) return false;
    delete p[id];
    this.settings.set({ pausedAccounts: p });
    return true;
  }

  health(email) {
    const a = this.accountsFn().find((x) => x.email === email);
    if (!a) return 'missing';
    if (this.disabled().has(email)) return 'disabled';
    if (this.paused()[email]) return 'paused';
    if (a.needsReconnect) return 'reconnect';
    if (!a.hasBridge) return 'not_setup';
    if (this.exhausted(email)) return 'exhausted';
    const hb = this.heartbeatsFn()[email] || {};
    if (hb.state !== 'online') return 'offline';
    if (this.config.requireGpu && !hb.gpu) return 'no_gpu';
    return hb.busy ? 'busy' : 'ready';
  }

  /**
   * Picks an account. Starts at `preferred` (usually the active account) and walks the priority list.
   * Returns { email, waiting } — waiting=true means that runtime is not online yet (job will queue) —
   * or null when no account can take the job.
   */
  pick({ preferred, exclude = [] } = {}) {
    const order = this.order();
    if (!order.length) return null;
    if (!this.config.autoSwitch) {
      const on = order.filter((x) => !this.disabled().has(x) && !this.paused()[x]);
      const e = preferred && on.includes(preferred) ? preferred : on[0];
      if (!e) return null;
      return exclude.includes(e) ? null : { email: e, waiting: this.health(e) !== 'ready' && this.health(e) !== 'busy' };
    }
    const start = Math.max(0, order.indexOf(preferred));
    let rotated = [...order.slice(start), ...order.slice(0, start)].filter((e) => !exclude.includes(e));
    if (this.config.bestKaggle && this.rankKaggle) {
      // Kaggle accounts in "best account" order (Google accounts keep your order); unranked ones go last
      const kag = rotated.filter((e) => String(e).startsWith('kaggle:'));
      const ranked = this.rankKaggle(kag) || [];
      const sorted = [...ranked.filter((e) => kag.includes(e)), ...kag.filter((e) => !ranked.includes(e))];
      let i = 0;
      rotated = rotated.map((e) => (String(e).startsWith('kaggle:') ? sorted[i++] : e));
    }
    const by = (h, kaggle) => rotated.find((e) => this.health(e) === h && (kaggle === undefined || String(e).startsWith('kaggle:') === kaggle));
    // A Colab runtime answers in seconds, a Kaggle session takes minutes to start: a Colab runtime that is
    // busy for a moment beats an idle Kaggle account.
    const ready = by('ready', false) || by('busy', false) || by('ready', true) || by('busy', true);
    if (ready) return { email: ready, waiting: false };
    const standby = by('offline');
    if (standby) return { email: standby, waiting: true };
    return null;
  }

  /** Whether a job sitting on `email` should be moved elsewhere. */
  shouldLeave(email) {
    return ['exhausted', 'no_gpu', 'reconnect', 'missing', 'not_setup', 'offline', 'disabled', 'paused'].includes(this.health(email));
  }
}

module.exports = { Scheduler, classifyFailure, DEFAULTS };
