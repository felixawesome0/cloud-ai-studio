'use strict';
// Visible remote initialization: turns what the GPU worker reports into eight stages
//
//   Connect → Probe → Prepare → Download → Verify → Load → Test → Ready
//
// and a state for the whole request:
//   DISCONNECTED → AUTH_REQUIRED / CONNECTING → PROBING → PREPARING → DOWNLOADING → VERIFYING → LOADING → READY → RUNNING
//   (any stage may end in RETRYABLE_ERROR, CANCELLED or UNAVAILABLE)
//
// The worker prints structured events ("@@S@@{"stage":…}") and byte progress ("@@P@@{done,total,bps}"); older
// worker output is understood from its plain-text lines. Progress is only ever taken from these real events.

const STAGES = [
  { id: 'connect', label: 'Connect', state: 'CONNECTING' },
  { id: 'probe', label: 'Probe', state: 'PROBING' },
  { id: 'prepare', label: 'Prepare', state: 'PREPARING' },
  { id: 'download', label: 'Download', state: 'DOWNLOADING' },
  { id: 'verify', label: 'Verify', state: 'VERIFYING' },
  { id: 'load', label: 'Load', state: 'LOADING' },
  { id: 'test', label: 'Test', state: 'LOADING' },
  { id: 'ready', label: 'Ready', state: 'READY' },
];
const INDEX = Object.fromEntries(STAGES.map((s, i) => [s.id, i]));

const gb = (b) => `${(b / 1e9).toFixed(b >= 1e10 ? 1 : 2)} GB`;
const secs = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 90 ? `${Math.round(s / 60)} min` : `${Math.max(1, Math.round(s))} s`);

function json(line, marker) {
  const at = line.indexOf(marker);
  if (at < 0) return null;
  try {
    return JSON.parse(line.slice(at + marker.length));
  } catch (_) {
    return null;
  }
}

/**
 * @param {string} log                       the worker's output so far
 * @param {object} [o]
 * @param {'kaggle'|'colab'} [o.provider]
 * @param {string} [o.status]                job status: queued | running | done | error | cancelled
 * @param {boolean} [o.authRequired]         the provider needs you (e.g. Colab: click Run all)
 * @param {string} [o.waiting]               why it waits to connect (Kaggle queue, …)
 * @param {string} [o.error]
 * @param {boolean} [o.unavailable]          no account of the provider can run it (quota, no GPU …)
 * @param {boolean} [o.warm]                 the model was already loaded (live engine ready)
 */
function initState(log, o = {}) {
  const lines = String(log || '').split('\n');
  let reached = -1; // highest stage started
  const done = new Set();
  const skipped = new Set();
  let probe = null;
  let download = null;
  let verify = null;
  let load = null;
  let test = null;
  let tokens = 0;
  let noGpu = false;
  const reach = (id) => {
    reached = Math.max(reached, INDEX[id]);
    for (let i = 0; i < INDEX[id]; i++) done.add(STAGES[i].id);
  };
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith('@@T@@')) {
      tokens++;
      continue;
    }
    const s = json(l, '@@S@@');
    if (s && INDEX[s.stage] != null) {
      reach(s.stage);
      if (s.stage === 'probe') {
        probe = { gpus: s.gpus || [], vramTotalGb: s.vram_total_mb ? s.vram_total_mb / 1024 : null, vramFreeGb: s.vram_free_mb ? s.vram_free_mb / 1024 : null, diskFreeGb: s.disk_free_gb ?? null, ramFreeGb: s.ram_free_gb ?? null, cuda: s.cuda || null, python: s.python || null };
        if (!probe.gpus.length) noGpu = true;
        done.add('probe');
      }
      if (s.stage === 'prepare' && s.done) done.add('prepare');
      if (s.stage === 'download') {
        if (s.cached) {
          skipped.add('download');
          done.add('download');
          download = { cached: true, file: s.file || null, total: s.total || null };
        } else download = { ...(download || {}), file: s.file || (download && download.file) || null, total: s.total || (download && download.total) || null };
      }
      if (s.stage === 'verify') {
        verify = { ok: s.ok !== false, checked: s.checked || 'size', detail: s.detail || '' };
        if (s.ok !== undefined) done.add('verify');
      }
      if (s.stage === 'load') {
        load = { ...(load || {}), ...(s.done ? { seconds: s.seconds || null } : {}) };
        if (s.done) done.add('load');
      }
      if (s.stage === 'test') {
        test = { ok: s.ok, ms: s.ms || null };
        if (s.ok !== undefined) done.add('test');
      }
      if (s.stage === 'ready') {
        done.add('ready');
        if (s.warm) ['connect', 'probe', 'prepare', 'download', 'verify', 'load', 'test'].forEach((x) => done.add(x));
      }
      continue;
    }
    const p = json(l, '@@P@@');
    if (p && !p.unit) {
      reach('download');
      if (p.finished) {
        done.add('download');
        download = { ...(download || {}), done: p.done, total: p.total || p.done, bps: 0, finished: true };
      } else download = { ...(download || {}), file: p.file || (download && download.file) || null, done: Number(p.done) || 0, total: Number(p.total) || (download && download.total) || 0, bps: Number(p.bps) || 0 };
      continue;
    }
    if (l.includes('@@LIVE@@')) {
      reach('ready');
      done.add('ready');
      continue;
    }
    // plain-text lines from workers without structured events
    if (/Using the AI libraries saved|libraries saved in your Drive/.test(l)) {
      reach('prepare');
      done.add('prepare');
    } else if (/Installing llama\.cpp|Adding NVIDIA CUDA|Compiling llama\.cpp|pip install/.test(l)) reach('prepare');
    else if (/already on this runtime|Using the cached copy/.test(l)) {
      reach('download');
      skipped.add('download');
      done.add('download');
      download = download || { cached: true };
    } else if (/^Downloading the model/.test(l)) reach('download');
    else if (/^Loading .* on the GPU|ggml_cuda_init|load_tensors/.test(l)) reach('load');
    else if (/Live engine ready/.test(l)) {
      reach('ready');
      done.add('ready');
    }
  }
  if (o.warm) ['connect', 'probe', 'prepare', 'download', 'verify', 'load', 'test', 'ready'].forEach((x) => done.add(x));
  if (reached >= 0 || o.status === 'running') done.add('connect');
  if (reached < 0) reached = 0;
  if (done.has('ready')) reached = INDEX.ready;

  // the whole request's state
  let state;
  if (o.status === 'cancelled') state = 'CANCELLED';
  else if (o.unavailable || noGpu) state = 'UNAVAILABLE';
  else if (o.status === 'error' || o.error) state = 'RETRYABLE_ERROR';
  else if (tokens > 0) state = 'RUNNING';
  else if (done.has('ready')) state = 'READY';
  else if (o.authRequired) state = 'AUTH_REQUIRED';
  else if (o.status === 'queued' && reached === 0) state = o.waiting ? 'CONNECTING' : 'CONNECTING';
  else state = STAGES[reached].state;

  const cur = STAGES[reached].id;
  const stages = STAGES.map((s) => ({ id: s.id, label: s.label, status: skipped.has(s.id) ? 'skipped' : done.has(s.id) ? 'done' : s.id === cur && !['CANCELLED', 'RETRYABLE_ERROR', 'UNAVAILABLE'].includes(state) ? 'active' : s.id === cur ? 'failed' : 'pending' }));

  // download numbers: bytes, speed, time left
  if (download && download.total && download.done != null && !download.finished) {
    download.percent = Math.min(100, Math.floor((download.done / download.total) * 100));
    download.etaSec = download.bps > 0 ? Math.round((download.total - download.done) / download.bps) : null;
  } else if (download && download.finished) download.percent = 100;

  const where = o.provider === 'kaggle' ? 'Kaggle' : o.provider === 'colab' ? 'Colab' : 'the GPU';
  const text = {
    CONNECTING: o.waiting || `Connecting to ${where}`,
    AUTH_REQUIRED: o.provider === 'colab' ? 'Waiting for you: open the Colab notebook and click Run all' : 'Waiting for your authorization',
    PROBING: 'Checking the GPU, memory and disk',
    PREPARING: 'Checking Python and installing the pinned libraries',
    DOWNLOADING: download && download.total ? `Downloading ${download.file ? String(download.file).split('/').pop() : 'the model'} · ${gb(download.done || 0)} of ${gb(download.total)}${download.bps ? ` · ${Math.round(download.bps / 1e6)} MB/s` : ''}${download.etaSec ? ` · ${secs(download.etaSec)} left` : ''}` : 'Downloading the model (size not known yet)',
    VERIFYING: 'Checking the revision, file sizes and hashes',
    LOADING: done.has('load') ? 'Running a short test' : 'Loading the weights into GPU memory',
    READY: 'Model ready',
    RUNNING: 'Writing the answer',
    CANCELLED: 'Stopped',
    UNAVAILABLE: noGpu ? `${where} gave this session no GPU` : o.error || `${where} is not available right now`,
    RETRYABLE_ERROR: o.error || 'Something went wrong; you can retry',
  }[state];
  const detail = [
    probe ? `GPU: ${probe.gpus.length ? `${probe.gpus.length > 1 ? `${probe.gpus.length} × ` : ''}${probe.gpus[0]}` : 'none'}${probe.vramFreeGb != null ? ` · ${probe.vramFreeGb.toFixed(1)} GB free` : ''}${probe.diskFreeGb != null ? ` · disk ${probe.diskFreeGb} GB free` : ''}${probe.cuda ? ` · CUDA ${probe.cuda}` : ''}` : '',
    download && download.cached ? 'Model already on this machine: no download' : '',
    verify ? `Verified (${verify.checked})${verify.ok ? '' : ' — failed'}` : '',
    test && test.ok ? `Test answer in ${test.ms != null ? `${(test.ms / 1000).toFixed(1)} s` : 'a moment'}` : '',
  ].filter(Boolean).join(' · ');
  return { state, stage: cur, index: reached, label: text, detail, stages, download, probe, tokens, generating: state === 'RUNNING' };
}

module.exports = { initState, STAGES };
