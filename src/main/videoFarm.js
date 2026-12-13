'use strict';
// Render farm: renders the shots of a video on many GPUs at the same time.
//
// GPUs on different machines can't be merged into one big GPU (they are connected over the internet),
// so the farm splits the work: every shot goes to the next free GPU worker, and the finished clips
// are joined afterwards. Workers keep the video model loaded, so only the first shot waits for it.
//
//   Kaggle: 1–2 render-worker sessions per account (Kaggle allows 2 GPU sessions at once; each has 2 × T4)
//   Colab:  the account's runtime (jobs run in its long-lived Python process; one shot at a time)

const crypto = require('crypto');
const fs = require('fs');
const { videoJobCode, videoWorkerCode, VIDEO_MODELS } = require('./videoModels');
const { buildRunnerScript } = require('./kaggle');

const slugFor = (slot) => `cc-video-worker-${slot}`; // Kaggle derives it from the title below
const titleFor = (slot) => `CC Video Worker ${slot}`;

/** GPU memory of a Kaggle session (2 × T4 16 GB, about 30 GB usable). */
const KAGGLE_GPU_GB = 30;

/** Whether a model can run on a Kaggle session (big models such as LTX-2 and MiniMax H3 cannot). */
const fitsKaggle = (model) => !((VIDEO_MODELS[model] || {}).minGpuGb > KAGGLE_GPU_GB);

/** The accounts that can run this model: Kaggle accounts are left out for models bigger than its GPUs. */
const accountsFor = (model, accounts) => (accounts || []).filter((a) => {
  if (a.provider === 'kaggle') return fitsKaggle(model);
  // 4-bit MiniMax H3 needs ~22 GB of GPU memory: a free Colab T4 (15 GB) can't, a Colab Pro L4 / A100 / H100 can
  if ((VIDEO_MODELS[model] || {}).lowVram) return !a.gpu || /A100|H100|H200|L4\b|L40|A10G?\b|A6000|V100.*32|RTX 6000/i.test(String(a.gpu)) && !/\bT4\b/i.test(String(a.gpu));
  return true;
});

function parseVideoLog(log) {
  const lines = String(log || '').split('\n');
  let ended = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes('@@VIDEO_END@@')) ended = true;
    const at = lines[i].indexOf('@@VIDEO@@');
    if (at >= 0) {
      try {
        return { ...JSON.parse(lines[i].slice(at + 9)), ended };
      } catch (_) {
        /* partial */
      }
    }
  }
  return ended ? { ended } : null;
}

function workerStage(log) {
  const lines = String(log || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (/Render worker ready/.test(l)) return 'Ready';
    if (/^Loading /.test(l)) return 'Downloading / loading the video model';
    if (/Installing \/ updating the video libraries/.test(l)) return 'Installing the video libraries';
    if (/Traceback|Error/.test(l) && i === lines.length - 1) return `Problem: ${l.slice(0, 160)}`;
  }
  return 'Starting a Kaggle GPU machine';
}

class VideoFarm {
  /**
   * @param {object} o
   * @param {import('./kaggle').KaggleManager} o.kaggle
   * @param {{get,set}} o.settings
   * @param {(spec, timeoutMs, onStage) => Promise<rec>} o.runOnAccount   Colab jobs on a given account
   * @param {(rec, name) => string|null} o.outputFile
   */
  constructor({ kaggle, settings, runOnAccount, outputFile, onChange = () => {}, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), pollMs = process.env.NODE_TEST_CONTEXT ? 1 : 5000 }) {
    Object.assign(this, { kaggle, settings, runOnAccount, outputFile, onChange, fetchImpl, now, pollMs });
    this.workers = new Map(); // id -> worker
  }

  get config() {
    const c = this.settings.get('videoFarm') || {};
    return { accounts: Array.isArray(c.accounts) ? c.accounts : null, kaggleSessions: c.kaggleSessions === 2 ? 2 : 1, idleMin: Math.max(10, Math.min(240, Number(c.idleMin) || 30)) };
  }

  setConfig(patch) {
    const c = { ...this.config, ...patch };
    if (patch.accounts !== undefined) c.accounts = Array.isArray(patch.accounts) ? patch.accounts.map(String) : null;
    this.settings.set({ videoFarm: c });
    this.onChange();
    return this.config;
  }

  list() {
    return [...this.workers.values()].map((w) => ({ id: w.id, account: w.account, kind: w.kind, slot: w.slot || null, state: w.state, stage: w.stage, model: w.model, error: w.error || null, shot: w.shot != null ? w.shot : null, progress: w.progress || null, done: w.done || 0 }));
  }

  /** Kaggle accounts holding render sessions (their other jobs wait). */
  holds(username) {
    return [...this.workers.values()].some((w) => w.kind === 'kaggle' && w.username === username && ['starting', 'loading', 'ready', 'busy', 'waiting'].includes(w.state));
  }

  set(w, patch) {
    Object.assign(w, patch);
    this.onChange();
  }

  /**
   * Starts workers on the chosen accounts and loads the model on each, so rendering starts right away.
   * accounts: [{id, provider: 'google'|'kaggle', username?}]
   */
  async prepare(model, accounts) {
    if (!VIDEO_MODELS[model]) throw new Error('Unknown video model.');
    if (!accounts.length) throw new Error('Tick at least one GPU account for rendering.');
    const usable = accountsFor(model, accounts);
    if (!usable.length && VIDEO_MODELS[model].lowVram) throw new Error('MiniMax H3 (free GPUs) runs on Kaggle accounts ("GPU T4 ×2") or Colab Pro L4 / A100 / H100. Tick at least one of those (free Colab T4s are too small).');
    if (!usable.length) throw new Error(`${VIDEO_MODELS[model].label.split(' ·')[0]} needs about ${VIDEO_MODELS[model].minGpuGb} GB of GPU memory, more than a Kaggle session has. Tick a Colab account with a big GPU (Colab Pro A100 / H100).`);
    const started = [];
    for (const a of usable) {
      if (a.provider === 'kaggle') {
        for (let slot = 1; slot <= this.config.kaggleSessions; slot++) started.push(this.startKaggle(a.username, slot, model));
      } else started.push(this.warmColab(a.id, model));
    }
    await Promise.allSettled(started);
    return this.list();
  }

  // ---------------------------------------------------------------- Kaggle render workers
  async startKaggle(username, slot, model) {
    const id = `kaggle:${username}#${slot}`;
    const cur = this.workers.get(id);
    if (cur && cur.model === model && ['starting', 'loading', 'ready', 'busy', 'waiting'].includes(cur.state)) return cur;
    if (cur && cur.url) await this.shutdownWorker(cur);
    const w = { id, account: `kaggle:${username}`, username, kind: 'kaggle', slot, model, key: crypto.randomBytes(24).toString('hex'), state: 'starting', stage: 'Starting a Kaggle GPU machine', url: null, startedAt: this.now(), done: 0 };
    this.workers.set(id, w);
    this.kaggle.setBusy(username, 'video');
    await this.pushKaggle(w);
    return w;
  }

  async pushKaggle(w) {
    const a = this.kaggle.store.get(w.username);
    const libs = await this.kaggle.cacheReady(w.username, { kind: 'libs' }).catch(() => null);
    const text = buildRunnerScript({ id: `video-${Date.now().toString(36)}`, code: videoWorkerCode({ model: w.model, key: w.key, idleMin: this.config.idleMin }), requirements: [], inputs: [], require_gpu: true });
    w.pushing = true;
    try {
      await this.kaggle.client(w.username).push({ text, machineShape: (VIDEO_MODELS[w.model] || {}).kaggleMachine || (a && a.machineShape) || 'NvidiaTeslaT4', timeoutSec: 12 * 3600, slug: slugFor(w.slot), title: titleFor(w.slot), kernelSources: libs ? [`${w.username}/${libs.slug}`] : [] });
      this.set(w, { state: 'starting', stage: 'Starting a Kaggle GPU machine', pushedAt: this.now(), needPush: false });
    } catch (e) {
      if (/session count|maximum .*session/i.test(e.message)) this.set(w, { state: 'waiting', stage: 'Waiting for a free Kaggle GPU session (2 per account; the chat live engine may use one)', needPush: true, pushTry: this.now() });
      else this.set(w, { state: 'error', error: e.message });
    } finally {
      w.pushing = false;
    }
  }

  async healthOf(w) {
    if (!w.url) return null;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const r = await this.fetchImpl(`${w.url}/health`, { headers: { Authorization: `Bearer ${w.key}` }, signal: ctrl.signal });
      return r.ok ? await r.json() : null;
    } catch (_) {
      return null;
    } finally {
      clearTimeout(t);
    }
  }

  /** Follows Kaggle workers: address, model loading, errors, end of session. */
  async poll() {
    for (const w of [...this.workers.values()]) {
      if (w.kind !== 'kaggle' || w.pushing || !['starting', 'loading', 'ready', 'busy', 'waiting'].includes(w.state)) continue;
      try {
        if (w.needPush) {
          if (this.now() - (w.pushTry || 0) >= this.pollMs * 12) {
            w.pushTry = this.now();
            await this.pushKaggle(w);
          }
          continue;
        }
        const c = this.kaggle.client(w.username);
        if (this.now() - (w.pushedAt || 0) > 45_000) {
          const st = await c.status(slugFor(w.slot)).catch(() => ({ status: 'unknown' }));
          if (['complete', 'error', 'cancel_acknowledged'].includes(st.status)) {
            this.set(w, { state: w.state === 'starting' ? 'error' : 'stopped', stage: 'Session ended', url: null, error: w.state === 'starting' ? st.failureMessage || 'The Kaggle session ended before the worker was ready.' : null });
            this.release(w);
            continue;
          }
        }
        if (w.state === 'starting' || w.state === 'loading' || !w.url) {
          const log = await c.liveLog(slugFor(w.slot), 2500).catch(() => '');
          if (log) w.log = log.slice(-40_000);
          const info = parseVideoLog(w.log);
          if (info && info.url && info.url !== w.url) w.url = info.url;
          if (w.state !== 'ready') this.set(w, { stage: workerStage(w.log) });
        }
        if (w.url && (w.state === 'starting' || w.state === 'loading')) {
          const h = await this.healthOf(w);
          if (h && h.error) this.set(w, { state: 'error', error: h.error, stage: 'The model could not be loaded' });
          else if (h && h.loaded) this.set(w, { state: 'ready', stage: `Ready · ${h.gpu}` });
          else if (h) this.set(w, { state: 'loading', stage: workerStage(w.log) });
        }
      } catch (_) {
        /* next time */
      }
    }
  }

  release(w) {
    if (w.kind === 'kaggle' && !this.holds(w.username) && (this.kaggle.info.get(w.username) || {}).busy === 'video') this.kaggle.setBusy(w.username, null);
  }

  async shutdownWorker(w) {
    if (w.kind !== 'kaggle') return this.set(w, { state: 'stopped' });
    if (w.url) await this.fetchImpl(`${w.url}/shutdown`, { method: 'POST', headers: { Authorization: `Bearer ${w.key}`, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
    this.set(w, { state: 'stopped', stage: 'Stopped', url: null });
    this.release(w);
  }

  /** Render workers of one account (id: Google email or "kaggle:<username>") that still hold a GPU. */
  activeOn(id) {
    return [...this.workers.values()].filter((w) => w.account === id && !['stopped', 'error'].includes(w.state));
  }

  /** Stops the render workers of one account; returns how many were stopped. */
  async stopAccount(id) {
    const list = this.activeOn(id);
    await Promise.allSettled(list.map((w) => this.shutdownWorker(w)));
    return list.length;
  }

  async stopAll() {
    await Promise.allSettled([...this.workers.values()].filter((w) => !['stopped', 'error'].includes(w.state)).map((w) => this.shutdownWorker(w)));
  }

  // ---------------------------------------------------------------- Colab runtimes
  async warmColab(email, model) {
    const id = `colab:${email}`;
    const cur = this.workers.get(id);
    if (cur && cur.model === model && ['ready', 'busy', 'loading'].includes(cur.state)) return cur;
    const w = { id, account: email, kind: 'colab', model, state: 'loading', stage: 'Loading the model on the Colab runtime', done: 0 };
    this.workers.set(id, w);
    this.onChange();
    try {
      const rec = await this.runOnAccount({ title: `Video studio · load ${VIDEO_MODELS[model].label.split(' ·')[0]}`, code: videoJobCode('load', { model }), account: email, fresh: true }, 45 * 60_000, (st) => this.set(w, { stage: st.stage }));
      if (rec.status !== 'done') throw new Error(rec.error || 'Loading failed.');
      this.set(w, { state: 'ready', stage: 'Ready (model loaded)' });
    } catch (e) {
      this.set(w, { state: 'error', error: String(e.message).slice(-600) });
    }
    return w;
  }

  // ---------------------------------------------------------------- rendering
  /** Renders one shot on one worker; resolves with the local .mp4 path. */
  async renderOn(w, job, outPath, onProgress = () => {}) {
    if (w.kind === 'colab') {
      const rec = await this.runOnAccount({ title: `Video studio · shot ${job.n || ''}`, code: videoJobCode('render', job), account: w.account }, 60 * 60_000, (st) => onProgress(st.progress != null ? st.progress / 100 : null, st.stage));
      if (rec.status !== 'done') throw new Error(rec.error || 'The shot failed on Colab.');
      const f = this.outputFile(rec, 'shot.mp4');
      if (!f) throw new Error('The Colab job finished without a video.');
      fs.copyFileSync(f, outPath);
      return outPath;
    }
    const H = { Authorization: `Bearer ${w.key}`, 'Content-Type': 'application/json' };
    const r = await this.fetchImpl(`${w.url}/jobs`, { method: 'POST', headers: H, body: JSON.stringify(job) });
    if (!r.ok) throw new Error(`The render worker refused the shot (HTTP ${r.status}).`);
    const { id } = await r.json();
    for (let misses = 0; ; ) {
      await new Promise((res) => setTimeout(res, this.pollMs));
      let s;
      try {
        const x = await this.fetchImpl(`${w.url}/jobs/${id}`, { headers: H });
        s = x.ok ? await x.json() : null;
      } catch (_) {
        s = null;
      }
      if (!s) {
        if (++misses > 24) throw new Error('Lost contact with the render worker.');
        continue;
      }
      misses = 0;
      if (s.status === 'error') throw new Error(s.error || 'The shot failed on Kaggle.');
      if (s.status === 'done') break;
      if (s.progress) onProgress(s.progress.done / s.progress.total, `Rendering step ${s.progress.done}/${s.progress.total}`);
      else if (s.status === 'queued') onProgress(0, 'Queued on the worker');
    }
    const v = await this.fetchImpl(`${w.url}/jobs/${id}/video`, { headers: H });
    if (!v.ok) throw new Error(`Could not download the shot (HTTP ${v.status}).`);
    fs.writeFileSync(outPath, Buffer.from(await v.arrayBuffer()));
    return outPath;
  }

  /**
   * Renders all shots in parallel on the ready workers (a shot that fails is retried once elsewhere).
   * shots: [{n, job, out}] → resolves with [{n, file, worker, secs} | {n, error}]
   */
  async renderAll(shots, { onShot = () => {}, waitMs = 60 * 60_000 } = {}) {
    const queue = shots.map((s) => ({ ...s, tries: 0 }));
    const results = new Map();
    const t0 = this.now();
    const busy = new Set();
    await new Promise((resolve) => {
      let scheduled = false;
      const later = (ms) => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(() => {
          scheduled = false;
          pump();
        }, ms);
      };
      const pump = async () => {
        if (results.size === shots.length) return resolve();
        const ready = [...this.workers.values()].filter((w) => w.state === 'ready' && !busy.has(w.id));
        // workers busy with another video count too: they come free, so wait for them
        if (!ready.length && !busy.size && !this.list().some((w) => ['starting', 'loading', 'waiting', 'busy'].includes(w.state))) {
          for (const s of queue.splice(0)) results.set(s.n, { n: s.n, error: 'No GPU worker is available (all stopped or failed).' }), onShot({ n: s.n, state: 'error', error: 'No GPU worker is available.' });
          return resolve();
        }
        if (!ready.length && this.now() - t0 > waitMs) {
          for (const s of queue.splice(0)) results.set(s.n, { n: s.n, error: 'Timed out waiting for a GPU worker.' });
          return resolve();
        }
        for (const w of ready) {
          if (!queue.length) break;
          // a shot that failed on this worker goes to another one, unless there is no other
          const others = this.list().some((x) => x.id !== w.id && ['ready', 'busy', 'starting', 'loading'].includes(x.state));
          const idx = queue.findIndex((q) => q.avoid !== w.id || !others);
          if (idx < 0) continue;
          const s = queue.splice(idx, 1)[0];
          busy.add(w.id);
          this.set(w, { state: 'busy', shot: s.n, progress: 0 });
          onShot({ n: s.n, state: 'rendering', worker: w.id, account: w.account });
          const st = this.now();
          this.renderOn(w, { ...s.job, n: s.n }, s.out, (p, stage) => {
            w.progress = p;
            onShot({ n: s.n, state: 'rendering', worker: w.id, account: w.account, progress: p, stage });
          })
            .then((file) => {
              results.set(s.n, { n: s.n, file, worker: w.id, secs: Math.round((this.now() - st) / 1000) });
              this.set(w, { state: 'ready', shot: null, progress: null, done: (w.done || 0) + 1 });
              onShot({ n: s.n, state: 'done', worker: w.id, account: w.account, file });
            })
            .catch((e) => {
              this.set(w, { state: w.kind === 'kaggle' && /Lost contact/.test(e.message) ? 'error' : 'ready', shot: null, progress: null, error: e.message });
              if (s.tries < 1) {
                s.tries++;
                s.avoid = w.id;
                queue.push(s);
                onShot({ n: s.n, state: 'retry', error: e.message });
              } else {
                results.set(s.n, { n: s.n, error: e.message });
                onShot({ n: s.n, state: 'error', error: e.message });
              }
            })
            .finally(() => {
              busy.delete(w.id);
              later(0);
            });
        }
        if (results.size < shots.length) later(this.pollMs);
      };
      pump();
    });
    return shots.map((s) => results.get(s.n));
  }
}

module.exports = { VideoFarm, parseVideoLog, workerStage, slugFor, KAGGLE_GPU_GB, fitsKaggle, accountsFor };
