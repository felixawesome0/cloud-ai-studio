'use strict';
// Auto model: picks the model for a request.
//   1. hard filters: it must be a chat model that fits a GPU you have (or runs on this PC), with enough
//      context for the request; for code, code models are preferred.
//   2. score the rest: 45% quality, 20% speed (measured tokens/s once known), 20% memory headroom (after
//      reserving KV cache and runtime), 10% warm cache (already loaded / saved), 5% reliability; take the best.
//      A model that ran out of GPU memory recently is skipped, so the next pick is smaller.
// A model you pick yourself (pinned) is always used instead.

const { contextOf } = require('./contextSize');

const W = { quality: 0.45, latency: 0.2, headroom: 0.2, warm: 0.1, reliability: 0.05 };

/** Size in billions of parameters, from the name ("Qwen3-30B-A3B" → 30, "phi-3-mini" → 3.8). */
function paramsOf(m) {
  const s = `${m.id} ${m.hf || ''} ${m.file || ''}`;
  const hit = /(\d+(?:\.\d+)?)\s*[xX]\s*(\d+(?:\.\d+)?)\s*[bB]\b/.exec(s); // 8x7B
  if (hit) return Number(hit[1]) * Number(hit[2]);
  const all = [...s.matchAll(/(?<![\w.])(\d+(?:\.\d+)?)\s*[bB](?![a-z])/g)].map((x) => Number(x[1])).filter((n) => n > 0.1 && n < 2000);
  if (all.length) return Math.max(...all);
  if (/mini|small|tiny/i.test(s)) return 3;
  return 7;
}

/** Quality from size (log scale: 1B → 0.1, 70B+ → 1), small boosts for the right kind of model. */
function qualityOf(m, task) {
  const p = paramsOf(m);
  let q = Math.max(0.05, Math.min(1, Math.log(p + 1) / Math.log(71)));
  const name = `${m.id} ${m.hf || ''} ${m.file || ''}`.toLowerCase();
  if (task === 'code' && /coder|code|devstral|starcoder/.test(name)) q = Math.min(1, q + 0.15);
  if (task === 'reasoning' && /qwen3|r1|think|reason|qwq|gpt-oss/.test(name)) q = Math.min(1, q + 0.1);
  if (/q2_|iq1|iq2/i.test(name)) q *= 0.85; // very low quantization loses quality
  return q;
}

/**
 * @param {object[]} models      the chat models (gateway config)
 * @param {object} env           what is running now:
 *   { loaded: Set<model id> (on a GPU or this PC right now), live: Set<id> (live engine starting),
 *     colabReady: number, colabGb: number, kaggleReady: number, kaggleGb: number, kaggleQuotaLow: boolean,
 *     localIds: Set<id> (runs on this PC) }
 * @param {{task?: 'chat'|'code'|'reasoning'|'long', needCtx?: number}} req
 */
/**
 * Weights per mode (the plan: 45% quality · 20% latency · 20% memory headroom · 10% warm cache · 5% reliability).
 * Instant leans on speed and what is already loaded; Thinking / Deep Research lean on quality.
 */
const MODE_WEIGHTS = {
  auto: W,
  instant: { quality: 0.25, latency: 0.35, headroom: 0.15, warm: 0.2, reliability: 0.05 },
  quality: { quality: 0.6, latency: 0.1, headroom: 0.15, warm: 0.1, reliability: 0.05 },
};
/** Active parameters (MoE "30B-A3B" → 3) — what decides speed. */
const activeParams = (m) => {
  const a = /\bA(\d+(?:\.\d+)?)B\b/i.exec(`${m.id} ${m.hf || ''} ${m.file || ''}`);
  return a ? Number(a[1]) : paramsOf(m);
};
/** Rough tokens per second on a T4 at 4-bit (replaced by the measured speed once the model has run). */
const estTps = (m) => Math.round(240 / (activeParams(m) + 1.5));

function rank(models, env, req = {}) {
  const task = req.task || 'chat';
  const w = MODE_WEIGHTS[req.prefer] || W;
  const out = [];
  for (const m of models.filter((x) => x.type === 'chat')) {
    const local = env.localIds && env.localIds.has(m.id);
    const need = Number(m.needGb) || paramsOf(m) * 0.7; // rough GB at 4-bit
    // reserve room for the KV cache and the runtime (longer context → more)
    // without a size set by you, the context adapts to the memory that is free
    const ctx = env.contextOf ? env.contextOf(m) : contextOf(m);
    const reserved = need * 1.1 + 0.6 + ((Number(m.n_ctx) || 8192) / 8192) * 0.5;
    const colabGb = env.colabGb || 15;
    const kaggleGb = env.kaggleGb || 30;
    const fitsColab = env.colabReady > 0 && reserved <= colabGb;
    const fitsKaggle = env.kaggleReady > 0 && reserved <= kaggleGb;
    const loaded = env.loaded && env.loaded.has(m.id);
    if (env.oom && env.oom.has(m.id) && !loaded) {
      out.push({ id: m.id, ok: false, why: 'ran out of GPU memory recently: a smaller model is used instead' });
      continue;
    }
    if (!local && !loaded && !fitsColab && !fitsKaggle) {
      out.push({ id: m.id, ok: false, why: `needs about ${Math.round(reserved)} GB of GPU memory with its context, more than a ready GPU has` });
      continue;
    }
    if (req.needCtx && req.needCtx > ctx * 0.85) {
      out.push({ id: m.id, ok: false, tooShort: true, why: `its context (${ctx.toLocaleString()} tokens) is too small for this request` });
      continue;
    }
    const quality = qualityOf(m, task);
    const measured = env.measured ? env.measured(m) : null;
    const tps = measured && measured.tps ? measured.tps : estTps(m);
    // a model that can't stay loaded between prompts (not GGUF on Kaggle: one-off notebook jobs) starts a GPU
    // session and loads again for every message: its real speed is far below its token rate
    const reloads = !loaded && !local && !!(env.reloadsEachPrompt && env.reloadsEachPrompt(m));
    // speed on a curve: 3 → 15 tokens/s matters far more than 25 → 40 (reading speed is reached early)
    const latency = Math.min(1, Math.log(1 + tps) / Math.log(41)) * (reloads ? 0.35 : 1);
    // memory headroom only counts when it gets tight: 20%+ of the GPU left free = full marks
    const gpuGb = local ? Math.max(need, 8) : fitsColab ? colabGb : kaggleGb;
    const free = Math.max(0, (gpuGb - reserved) / gpuGb);
    const headroom = free >= 0.2 ? 1 : 0.3 + 0.7 * (free / 0.2);
    const warm = loaded ? 1 : env.live && env.live.has(m.id) ? 0.6 : env.cached && env.cached.has(m.id) ? 0.5 : 0;
    const reliability = env.reliability && env.reliability[m.id] != null ? env.reliability[m.id] : /q2_|iq1|iq2/i.test(`${m.id} ${m.file || ''}`) ? 0.6 : 0.85;
    const total = w.quality * quality + w.latency * latency + w.headroom * headroom + w.warm * warm + w.reliability * reliability;
    out.push({ id: m.id, ok: true, total: Math.round(total * 1000) / 1000, quality: +quality.toFixed(2), latency: +latency.toFixed(2), headroom: +headroom.toFixed(2), warm, reliability, tps, measured: !!(measured && measured.tps), reloads, loaded: !!loaded, where: loaded ? 'loaded' : local ? 'this PC' : fitsKaggle && !fitsColab ? 'Kaggle' : 'Colab / Kaggle' });
  }
  const ok = out.filter((x) => x.ok).sort((a, b) => b.total - a.total);
  // longer than any model can read at once: it is summed up first, so every model will do
  if (!ok.length && req.needCtx && out.some((x) => x.tooShort)) return rank(models, env, { ...req, needCtx: 0 });
  // stay on the loaded model: switching means another GPU session or a reload, so only switch when another
  // model is clearly better (the runtime-fix design: "keep the model resident")
  const stick = env.stickiness == null ? 0.12 : env.stickiness;
  const warmBest = ok.find((x) => x.loaded);
  // …and never stay on a clearly weaker model (a loaded 1.5B doesn't keep a 14B away)
  if (warmBest && ok[0] !== warmBest && ok[0].total - warmBest.total < stick && ok[0].quality - warmBest.quality <= Math.max(0.15, stick)) {
    ok.splice(ok.indexOf(warmBest), 1);
    ok.unshift({ ...warmBest, kept: true });
  }
  return { pick: ok[0] || null, ranked: ok, rejected: out.filter((x) => !x.ok) };
}

/** "CUDA out of memory" and friends: the model did not fit (the next Auto pick is smaller). */
const OOM_RX = /out of memory|OutOfMemoryError|failed to allocate CUDA|cudaMalloc failed|CUBLAS_STATUS_ALLOC_FAILED|could not load the model/i;

/** What a message needs: code, reasoning, or a long context. */
function taskOf(text, { docsChars = 0 } = {}) {
  const t = String(text || '');
  const needCtx = Math.ceil((t.length + docsChars) / 3.5) + 1500;
  if (/```|\b(code|function|bug|error|stack ?trace|refactor|typescript|javascript|python|java|c\+\+|sql|regex|api|build me|app|script)\b/i.test(t)) return { task: 'code', needCtx };
  if (/\b(prove|step by step|reason|why does|calculate|solve|math|logic|plan|strategy|compare)\b/i.test(t)) return { task: 'reasoning', needCtx };
  return { task: needCtx > 6000 ? 'long' : 'chat', needCtx };
}

/**
 * The model the tool crew codes with. Models under 7B leave files out, break syntax and ignore rules when
 * they write a whole project, so a smaller chat model is swapped for the best 7B+ model you have: code
 * models first, one already loaded on a GPU next, big dense models (slow on a T4) last.
 * @returns {{id: string, note: string|null}}
 */
function codingModel(models, asked, { loaded = new Set(), minB = 7, maxGb = 29 } = {}) {
  const chat = (models || []).filter((m) => m.type === 'chat');
  const cur = chat.find((m) => m.id === asked);
  if (!cur || paramsOf(cur) >= minB) return { id: asked, note: null };
  const score = (m) => {
    const p = paramsOf(m);
    const name = `${m.id} ${m.hf || ''} ${m.file || ''}`;
    const moe = /\bA\d+(\.\d+)?B\b/i.test(name);
    return qualityOf(m, 'code') * 100 + (loaded.has(m.id) ? 25 : 0) - (p > 20 && !moe ? 15 : 0);
  };
  const better = chat.filter((m) => m.id !== asked && paramsOf(m) >= minB && !(m.needGb > maxGb)).sort((a, b) => score(b) - score(a))[0];
  const size = `${paramsOf(cur)}B`;
  if (!better) return { id: asked, note: `⚠ ${asked} (${size}) is small for writing a whole project: results may be incomplete. Add a 7B+ model (a 14B coder model works best) on the Models page.` };
  return { id: better.id, note: `🧠 Coding with ${better.id} instead of ${asked} (${size} is too small to write a whole project reliably).` };
}

module.exports = { rank, taskOf, paramsOf, qualityOf, codingModel, estTps, activeParams, OOM_RX, MODE_WEIGHTS, W };
