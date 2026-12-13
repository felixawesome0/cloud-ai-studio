'use strict';
// Stops GPU work on an account, by hand or automatically.
//
//   Stop GPU          cancels the account's jobs, stops the live chat engine / video render workers /
//                     GPU pool machines on it, and shuts the Colab runtime down (frees the GPU and quota).
//   Free GPU memory   cancels the jobs and restarts the Colab Python worker (clears loaded models and
//                     a hung process) but keeps the runtime connected.
//
// The watchdog runs after every status check and notices GPUs that are not working:
//   idle   the Colab runtime is online but nothing is running on it        -> optional auto-stop
//   stuck  a job is running but the GPU is at ~0 % and its log isn't moving -> warning, optional auto-stop

const DEFAULTS = { autoStopIdle: false, idleMin: 30, watchStuck: true, autoStopStuck: false, stuckMin: 20 };
const QUIET_UTIL = 2; // GPU utilisation (%) at or below which the GPU counts as doing nothing

const clamp = (v, def, lo, hi) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.max(lo, Math.min(hi, n)) : def;
};
const isKaggle = (id) => /^kaggle:/.test(String(id));
const nameOf = (id) => String(id).replace(/^kaggle:/, 'Kaggle ');

class GpuGuard {
  /**
   * @param {object} d
   * @param {{get,set}} d.settings
   * @param {() => string[]} d.accountIds                  every Google and Kaggle account id
   * @param {(id) => object} d.heartbeat                    last heartbeat ({state, busy, gpu, gpu_util})
   * @param {(id) => object[]} d.activeJobs                 the account's unfinished job records
   * @param {(rec) => Promise} d.cancelJob
   * @param {(rec) => number} d.logLen                      length of a running job's log so far
   * @param {(id) => string[]} d.holds                      long-running GPU work on the account ('live chat engine', …)
   * @param {(id) => Promise<string[]>} d.stopHolds         stops that work; returns what was stopped
   * @param {(id, action) => Promise<string>} d.control     Colab runtime control ('stop' | 'release'); returns a step text
   * @param {(id, mode) => void} [d.onStopped]
   * @param {(evt) => void} [d.notice]
   * @param {() => number} [d.now]
   */
  constructor(d) {
    this.d = { onStopped: () => {}, notice: () => {}, now: () => Date.now(), ...d };
    this.track = new Map(); // id -> { idleSince, activeAt, logLen, warned }
    this.last = new Map(); // id -> last stop { at, mode, reason, steps }
    this.stopping = new Set();
  }

  get config() {
    const c = { ...DEFAULTS, ...(this.d.settings.get('gpuGuard') || {}) };
    return {
      autoStopIdle: !!c.autoStopIdle,
      idleMin: clamp(c.idleMin, DEFAULTS.idleMin, 5, 240),
      watchStuck: c.watchStuck !== false,
      autoStopStuck: !!c.autoStopStuck,
      stuckMin: clamp(c.stuckMin, DEFAULTS.stuckMin, 5, 240),
    };
  }

  setConfig(patch) {
    const p = patch || {};
    const next = { ...this.config };
    for (const k of ['autoStopIdle', 'watchStuck', 'autoStopStuck']) if (p[k] !== undefined) next[k] = !!p[k];
    for (const k of ['idleMin', 'stuckMin']) if (p[k] !== undefined) next[k] = p[k];
    this.d.settings.set({ gpuGuard: next });
    return this.config;
  }

  /**
   * Stops GPU work on one account.
   * mode 'stop' (default) also shuts the Colab runtime down; 'release' only clears its GPU memory.
   */
  async stop(id, { mode = 'stop', reason = '' } = {}) {
    const d = this.d;
    if (this.stopping.has(id)) return { account: id, mode, steps: ['Already stopping.'], busy: true };
    this.stopping.add(id);
    const steps = [];
    try {
      for (const rec of d.activeJobs(id)) {
        try {
          await d.cancelJob(rec);
          steps.push(`Stopped job "${rec.title || rec.id}".`);
        } catch (e) {
          steps.push(`Could not stop job "${rec.title || rec.id}": ${e.message}`);
        }
      }
      try {
        for (const what of await d.stopHolds(id)) steps.push(`Stopped the ${what}.`);
      } catch (e) {
        steps.push(`Could not stop everything running there: ${e.message}`);
      }
      if (!isKaggle(id) && (d.heartbeat(id) || {}).state === 'online') {
        try {
          steps.push(await d.control(id, mode === 'release' ? 'release' : 'stop'));
        } catch (e) {
          steps.push(`Could not reach the Colab runtime: ${e.message}`);
        }
      }
      if (!steps.length) steps.push('Nothing was running on this GPU.');
      d.onStopped(id, mode);
      this.track.delete(id);
      const rec = { at: d.now(), mode, reason, steps };
      this.last.set(id, rec);
      return { account: id, ...rec };
    } finally {
      this.stopping.delete(id);
    }
  }

  async stopAll({ mode = 'stop', reason = '' } = {}) {
    const ids = this.d.accountIds().filter((id) => this.hasWork(id));
    const out = await Promise.all(ids.map((id) => this.stop(id, { mode, reason })));
    return out;
  }

  /** Whether anything of this app runs (or a Colab runtime is up) on the account. */
  hasWork(id) {
    const hb = this.d.heartbeat(id) || {};
    return this.d.activeJobs(id).length > 0 || this.d.holds(id).length > 0 || (!isKaggle(id) && hb.state === 'online');
  }

  /** What the watchdog knows about an account, for the UI. */
  status(id) {
    const t = this.d.now();
    const tr = this.track.get(id) || {};
    const c = this.config;
    const quietMs = tr.activeAt ? t - tr.activeAt : 0;
    return {
      idleMs: tr.idleSince ? t - tr.idleSince : 0,
      quietMs,
      stuck: !!tr.activeAt && c.watchStuck && quietMs >= c.stuckMin * 60_000,
      stopping: this.stopping.has(id),
      lastStop: this.last.get(id) || null,
      work: this.hasWork(id),
    };
  }

  /** Runs after every status check: follows idle and stuck GPUs and acts on them. */
  async check() {
    const d = this.d;
    const c = this.config;
    const t = d.now();
    const acted = [];
    for (const id of d.accountIds()) {
      if (this.stopping.has(id)) continue;
      const hb = d.heartbeat(id) || {};
      const tr = this.track.get(id) || {};
      this.track.set(id, tr);
      const jobs = d.activeJobs(id);
      const running = jobs.filter((j) => j.status === 'running');
      const holds = d.holds(id);

      // idle: a Colab runtime that is up with nothing to do (a Kaggle session ends by itself)
      if (!isKaggle(id) && hb.state === 'online' && !hb.busy && !jobs.length && !holds.length) tr.idleSince = tr.idleSince || t;
      else tr.idleSince = null;

      // stuck: a job running, the GPU doing nothing (when the runtime reports it) and no new output
      if (running.length) {
        const len = running.reduce((s, r) => s + (Number(d.logLen(r)) || 0), 0);
        const util = isKaggle(id) || hb.gpu_util == null ? null : Number(hb.gpu_util);
        const working = (util != null && util > QUIET_UTIL) || len !== tr.logLen || !tr.activeAt;
        tr.logLen = len;
        if (working) {
          tr.activeAt = t;
          tr.warned = false;
        }
      } else {
        tr.activeAt = null;
        tr.logLen = null;
        tr.warned = false;
      }

      if (c.autoStopIdle && tr.idleSince && t - tr.idleSince >= c.idleMin * 60_000) {
        const r = await this.stop(id, { mode: 'stop', reason: 'idle' });
        d.notice({ kind: 'gpuStop', account: id, message: `Shut down the idle Colab runtime of ${nameOf(id)}: nothing ran on its GPU for ${c.idleMin} min. ${r.steps.join(' ')}` });
        acted.push({ id, why: 'idle' });
        continue;
      }
      if (c.watchStuck && tr.activeAt && !tr.warned && t - tr.activeAt >= c.stuckMin * 60_000) {
        tr.warned = true;
        const how = isKaggle(id) ? 'no new output' : hb.gpu_util != null ? `GPU at ${hb.gpu_util}% and no new output` : 'no new output';
        if (c.autoStopStuck) {
          const r = await this.stop(id, { mode: 'release', reason: 'stuck' });
          d.notice({ kind: 'gpuStop', account: id, message: `Stopped the stuck work on ${nameOf(id)} (${how} for ${c.stuckMin} min). ${r.steps.join(' ')}` });
          acted.push({ id, why: 'stuck' });
        } else {
          d.notice({ kind: 'gpuStuck', account: id, message: `The GPU of ${nameOf(id)} looks stuck: ${how} for ${c.stuckMin} min. Use "Stop GPU" on the Accounts page to stop it.` });
          acted.push({ id, why: 'warned' });
        }
      }
    }
    return acted;
  }
}

module.exports = { GpuGuard, DEFAULTS, QUIET_UTIL };
