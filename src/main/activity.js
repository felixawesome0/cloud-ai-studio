'use strict';
// Turns a job's status and log into plain-language stages for the Activity panel:
// queued → picked up / machine starting → installing llama.cpp → getting the model (with %) →
// loading onto the GPU → writing the answer (tokens) → done.

const NOISE = /^(create_tensor|llama_model_loader|load_tensors|llm_load|print_info|llama_context|llama_kv_cache|llama_init|graph_|sched_|ggml_backend_cuda_buffer|.*\bset_abort_callback\b)|^\s*$|^@@[TP]@@/;

const gb = (b) => `${(b / 1e9).toFixed(b >= 1e10 ? 1 : 2)} GB`;
function parseProgress(line) {
  // our own downloader: @@P@@{"done":…,"total":…,"bps":…}
  const at = line.indexOf('@@P@@');
  if (at >= 0) {
    try {
      const p = JSON.parse(line.slice(at + 5));
      const total = Number(p.total) || 0;
      const done = Number(p.done) || 0;
      if (p.unit) return { percent: total ? Math.min(100, Math.floor((done / total) * 100)) : 0, done: String(done), total: `${total} ${p.unit === 'images' ? (total === 1 ? 'picture' : 'pictures') : p.unit}`, speed: null, unit: p.unit };
      if (p.finished) return { percent: 100, done: gb(done), total: gb(total || done), speed: null, finished: true };
      return { percent: total ? Math.min(100, Math.floor((done / total) * 100)) : 0, done: gb(done), total: total ? gb(total) : '?', speed: p.bps ? `${Math.round(p.bps / 1e6)} MB/s` : null };
    } catch (_) {
      return null;
    }
  }
  // tqdm / huggingface_hub progress: "file.gguf:  45%|████▌     | 4.6G/10.3G [00:30<00:37, 152MB/s]"
  const m = /(\d{1,3})%\|[^|]*\|\s*([\d.]+\s?[kMGT]?i?B?)\/([\d.]+\s?[kMGT]?i?B?)(?:\s*\[[^,\]]*(?:<[^,\]]*)?,\s*([\d.]+\s?[kMGT]?i?B\/s))?/.exec(line);
  if (!m) return null;
  return { percent: Math.min(100, Number(m[1])), done: m[2].trim(), total: m[3].trim(), speed: m[4] ? m[4].trim() : null };
}

/**
 * @param {object} o
 * @param {string} o.status   queued | running | done | error | cancelled
 * @param {boolean} o.kaggle
 * @param {string} [o.kagglePhase]  waiting | pushed
 * @param {boolean} [o.kaggleCached] model attached from the Kaggle cache
 * @param {string} [o.log]
 * @param {number} [o.startedAt] ms
 * @param {number} [o.now] ms
 */
function jobStage({ status, kaggle = false, kagglePhase, kaggleCached = false, kaggleNote = '', kaggleWait = null, log = '', startedAt = null, now = Date.now() }) {
  if (kaggle && (status === 'queued' || status === 'running') && /paused API access|limiting requests/i.test(kaggleNote || '')) {
    const steps = ['Waiting in line', 'Starting a Kaggle machine', 'Installing llama.cpp', 'Getting the model', 'Loading onto the GPU', 'Writing the answer'];
    const secs = Number((/(\d+)\s*s\b/.exec(kaggleNote) || [])[1]) || 0;
    const left = secs >= 3600 ? `${Math.floor(secs / 3600)} h ${Math.round((secs % 3600) / 60)} min` : secs >= 90 ? `${Math.round(secs / 60)} min` : secs ? `${secs} s` : 'a while';
    return { steps, step: status === 'running' ? 2 : 0, stage: 'Waiting: Kaggle has paused this account', detail: `Kaggle refused requests from this account for ${left} (too many requests earlier). It continues by itself after that — or pick a model that fits Colab to use a Colab GPU now.`, progress: null, tokens: 0, elapsed: null, tail: [] };
  }
  const steps = kaggle
    ? ['Waiting in line', 'Starting a Kaggle machine', 'Installing llama.cpp', kaggleCached ? 'Using the model cached on Kaggle' : 'Downloading the model', 'Loading onto the GPU', 'Writing the answer']
    : ['Waiting in line', 'Picked up by Colab', 'Installing llama.cpp', 'Downloading the model', 'Loading onto the GPU', 'Writing the answer'];
  const lines = String(log || '').split('\n');
  const tokens = lines.filter((l) => l.startsWith('@@T@@')).length;
  const tail = lines.filter((l) => !NOISE.test(l)).slice(-12).map((l) => l.slice(0, 220));
  const elapsed = startedAt ? Math.round((now - startedAt) / 1000) : null;
  const out = (step, stage, detail = '', progress = null) => ({ steps, step, stage, detail, progress, tokens, elapsed, tail });

  if (status === 'done') return out(steps.length, 'Done', tokens ? `${tokens} tokens written` : '');
  if (status === 'cancelled') return out(steps.length, 'Stopped', tokens ? `${tokens} tokens were written before stopping` : '');
  if (status === 'error') return out(steps.length, 'Failed', tail.slice(-1)[0] || '');
  if (status === 'queued') {
    if (kaggle && kagglePhase === 'pushed' && kaggleWait === 'slot') return out(1, 'Waiting for a free Kaggle session', 'Your Kaggle account is still saving a model download in the background (one time), and Kaggle limits how many sessions run at once. The chat starts as soon as it finishes, usually within a few minutes.');
    if (kaggle && kagglePhase === 'pushed' && kaggleWait === 'gpu-queue') return out(1, 'Waiting for a Kaggle GPU', 'Kaggle has queued the GPU machine (its free GPUs are busy right now). It starts by itself; this can take a few minutes.');
    if (kaggle && kagglePhase === 'pushed') return out(1, 'Starting a Kaggle machine', 'Kaggle starts a fresh machine for each request (about 30–90 s).');
    if (kaggle) return out(0, 'Waiting for this Kaggle account to be free', 'Kaggle runs one session per account at a time.');
    return out(0, 'Waiting for the Colab runtime to pick it up', 'If this takes long, the Colab notebook may have stopped (Colab runtime page).');
  }
  // running
  if (kaggle && tokens === 0 && !log) return out(2, 'Running on Kaggle', `Setting up, ${kaggleCached ? 'loading the cached model' : 'downloading the model'} and answering. Kaggle shows its log when the session ends${elapsed != null ? ` · ${elapsed}s so far` : ''}.`);
  if (tokens > 0) {
    const tps = elapsed ? ` · ${(tokens / Math.max(1, elapsed)).toFixed(1)} tokens/s overall` : '';
    return out(5, 'Writing the answer', `${tokens} tokens so far${tps}`);
  }
  // scan the log from the end for the latest recognisable stage
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    const p = parseProgress(l);
    if (p && p.finished) return out(4, 'Loading onto the GPU', `Model downloaded (${p.total}); moving it into GPU memory.`, 100);
    if (p && p.unit) return out(5, `${p.unit === 'tiles' ? 'Upscaling' : 'Drawing'} · ${p.percent}%`, `${p.done} of ${p.total}`, p.percent);
    if (p) return out(3, `Downloading the model · ${p.percent}%`, `${p.done} of ${p.total}${p.speed ? ` at ${p.speed}` : ''}`, p.percent);
    if (/ggml_cuda_init|load_tensors|llama_model_load|offload|CUDA0 model buffer/.test(l)) return out(4, 'Loading onto the GPU', 'Moving the model weights into GPU memory.');
    if (/^Loading .*(on the GPU|\.\.\.)/.test(l)) return out(3, 'Getting the model', 'Downloading it to the runtime if it is not there yet, then loading it.');
    if (/Unloading previously loaded model|freeing GPU memory|Making room on the GPU/i.test(l)) return out(3, 'Freeing GPU memory', 'Unloading the previous model.');
    if (/^Loading .*\(the first time it is downloaded/.test(l)) return out(3, 'Loading the image model', 'The first time on this GPU machine it is downloaded (a few GB); after that it stays loaded.');
    if (/^(Drawing|Repainting|Removing the object|Extending|Upscaling|Cutting out)/.test(l)) return out(5, l.replace(/\.\.\.$/, ''), '');
    if (/Compiling llama\.cpp/.test(l)) return out(2, 'Compiling llama.cpp', 'One time per runtime, about 5–10 minutes.');
    if (/Using the AI libraries saved on Kaggle/.test(l)) return out(3, 'Libraries ready (saved on Kaggle)', 'No install needed; getting the model next.');
    if (/Installing llama\.cpp|Adding NVIDIA CUDA|llama\.cpp not usable yet/.test(l)) return out(2, 'Installing llama.cpp', 'First time on this runtime.');
    if (/\[colab-connect\] pip install/.test(l)) return out(2, 'Installing packages', l.replace(/^\[colab-connect\] /, ''));
  }
  return out(1, kaggle ? 'Running on Kaggle' : 'Picked up by Colab', elapsed != null ? `${elapsed}s so far` : '');
}

module.exports = { jobStage, parseProgress };
