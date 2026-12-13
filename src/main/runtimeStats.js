'use strict';
// Runtime efficiency (runtime-fix design §08 "metrics"): over the last 7 days, how chat prompts were served
// and what each cost — read from the job logs the app already keeps and the live engines' counters.
//
//   prompts            chat / completion requests (agents, studios and the crew included)
//   livePrompts        answered by a live engine: the model stayed loaded, no new GPU session
//   batchPrompts       one-off Kaggle notebook jobs: each one starts a GPU session and loads the model
//   colabPrompts       Colab runtime jobs: the runtime stays; the model is kept loaded between jobs
//   sessionsStarted    Kaggle GPU sessions started (batch jobs + live engine starts)
//   modelLoads         times a model was loaded into GPU memory
//   downloads          model downloads (no saved copy) · installs: library installs
//   cacheHits          saved libraries / saved model copies / an already loaded model were reused
// The verdict says, in plain words, whether prompts are reusing a loaded model and what to change.

const DAY = 86400_000;
const CHAT_JOB = /\b(chat|completion)\b/i;
const RX = {
  download: /Downloading the model|Fetching \d+ files|model(-\d+-of-\d+)?\.safetensors:\s*\d|"stage":\s*"download"(?![^}]*"cached":\s*true)/i,
  install: /pip install|Installing (llama|the AI libraries|packages|llama-cpp)/i,
  noInstall: /no install needed/i,
  cache: /cached copy|saved on Kaggle|already loaded|\(no download needed\)|"cached":\s*true/i,
  load: /Loading .+ on the GPU|Loading weights|^Loading [\w./-]+\.\.\./im,
  reused: /already loaded|model is loaded already|reusing the loaded model/i,
};

/**
 * @param {object[]} jobs   job records ({title, account, backend, status, createdAt, log, modelKey})
 * @param {{served?: number, starts?: number}} liveCounters
 */
function summarize(jobs, liveCounters = {}, { now = Date.now(), days = 7, isKaggle = (a) => String(a || '').startsWith('kaggle:') } = {}) {
  const since = now - days * DAY;
  const c = { days, prompts: 0, livePrompts: 0, batchPrompts: 0, colabPrompts: 0, sessionsStarted: 0, modelLoads: 0, downloads: 0, installs: 0, cacheHits: 0, models: {} };
  for (const j of jobs || []) {
    if (!j || (j.createdAt || 0) < since || !CHAT_JOB.test(j.title || '') || !['done', 'error', 'cancelled'].includes(j.status)) continue;
    const log = String(j.log || '');
    const kag = isKaggle(j.account);
    c.prompts++;
    if (kag) {
      c.batchPrompts++;
      c.sessionsStarted++;
    } else c.colabPrompts++;
    const reused = RX.reused.test(log);
    if (RX.load.test(log) && !reused) c.modelLoads++;
    if (RX.download.test(log)) c.downloads++;
    if (RX.install.test(log) && !RX.noInstall.test(log)) c.installs++;
    if (RX.cache.test(log) || reused) c.cacheHits++;
    const key = String(j.modelKey || 'unknown').replace(/^(gguf|chat):/, '');
    const m = (c.models[key] = c.models[key] || { prompts: 0, batch: 0, gguf: /^gguf:/.test(j.modelKey || '') });
    m.prompts++;
    if (kag) m.batch++;
  }
  const served = liveCounters.served || 0;
  const starts = liveCounters.starts || 0;
  c.livePrompts = served;
  c.prompts += served;
  c.sessionsStarted += starts;
  c.modelLoads += starts;
  c.promptsPerLoad = c.modelLoads ? Math.round((c.prompts / c.modelLoads) * 10) / 10 : c.prompts ? c.prompts : 0;
  c.verdict = verdictOf(c);
  return c;
}

function verdictOf(c) {
  if (!c.prompts) return { tone: 'muted', text: 'No prompts in the last days yet.' };
  const worst = Object.entries(c.models).filter(([, m]) => m.batch >= 2).sort((a, b) => b[1].batch - a[1].batch)[0];
  if (c.batchPrompts >= 2 && c.batchPrompts >= c.livePrompts) {
    const why = worst && !worst[1].gguf
      ? `${worst[0]} isn't a GGUF model, so it can't stay loaded: each message starts a new Kaggle session and loads it again. Use a GGUF model (Models page) — the default now picks one.`
      : 'Messages ran as one-off Kaggle jobs instead of the live engine (it may have been off, stopped after being idle, or a different model was asked for each time).';
    return { tone: 'warn', text: `${c.batchPrompts} of ${c.prompts} prompts each started their own GPU session. ${why}` };
  }
  if (c.downloads > Math.max(1, c.prompts * 0.2)) return { tone: 'warn', text: `${c.downloads} model downloads for ${c.prompts} prompts: save the model on Kaggle (Agents → Prepare all agents' models) so sessions skip the download.` };
  return { tone: 'ok', text: `Good: about ${c.promptsPerLoad} prompts per model load; the model stays loaded between messages.` };
}

module.exports = { summarize, verdictOf, RX };
