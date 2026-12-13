'use strict';
// Model discovery: finds GGUF models on Hugging Face for each agent, removes what can't or shouldn't run
// (format, architecture, licence, size for the chosen provider), and ranks the rest:
//
//   35% task quality Â· 25% inference speed Â· 20% memory efficiency Â· 10% compatibility margin Â· 10% reliability
//
// with the weights adjusted per agent (coding and reasoning lean on quality, chat and automation on speed).
// Scores are ESTIMATES (from size, family and popularity) until a model has run on your GPU; then its
// measured speed replaces the estimate and the result says "measured".
//
// Model preference per agent:
//   standard        instruction-tuned models with their normal alignment (abliterated / uncensored variants left out)
//   less            variants documented as less restrictive (abliterated / uncensored); no guarantee of any output
//   mixed           chosen per agent
// A preference is never swapped silently: when nothing matches it, the result asks for approval instead.
// Only metadata is fetched here; model files are downloaded on the GPU machine, never to this PC.

const hub = require('./hub');
const { qualityOf } = require('./modelRouter');

const API = 'https://huggingface.co/api';
const BUDGET_GB = { colab: 14.5, kaggle: 29 };

/** What each agent needs from a language model. null = not a language-model agent (own engine). */
const AGENT_TASK = {
  general: 'chat', supervisor: 'reasoning', research: 'research', coding: 'coding', browser: 'automation', automation: 'automation',
  document: 'writing', presentation: 'writing', spreadsheet: 'data', vision: null, design: null, media: null,
};
const NOT_LLM = {
  vision: 'Uses the built-in picture reader (Qwen2.5-VL) on your GPU. A model preference does not apply.',
  design: 'Uses the design studio with your chat model and the picture engines. A model preference does not apply to pictures.',
  media: 'Uses the picture engines (SDXL / FLUX family) on your GPU. A model preference does not apply to pictures.',
};

/** Families worth considering per task (examples, not fixed picks: versions and quantizations come from the live catalog). */
const TASKS = {
  chat: { label: 'Chat', families: ['Qwen3', 'gemma-3', 'Llama-3'], router: 'chat', w: { quality: 0.3, speed: 0.3, memory: 0.2, compat: 0.1, reliability: 0.1 } },
  reasoning: { label: 'Reasoning', families: ['Qwen3', 'DeepSeek-R1-Distill', 'QwQ'], router: 'reasoning', w: { quality: 0.45, speed: 0.15, memory: 0.2, compat: 0.1, reliability: 0.1 } },
  research: { label: 'Research', families: ['Qwen3', 'Mistral', 'gemma-3'], router: 'chat', w: { quality: 0.35, speed: 0.25, memory: 0.2, compat: 0.1, reliability: 0.1 } },
  coding: { label: 'Coding', families: ['Qwen2.5-Coder', 'Qwen3-Coder', 'DeepSeek-Coder', 'Qwen3'], router: 'code', w: { quality: 0.45, speed: 0.15, memory: 0.2, compat: 0.1, reliability: 0.1 } },
  writing: { label: 'Writing', families: ['Qwen3', 'gemma-3', 'Mistral'], router: 'chat', w: { quality: 0.35, speed: 0.25, memory: 0.2, compat: 0.1, reliability: 0.1 } },
  data: { label: 'Data', families: ['Qwen2.5-Coder', 'Qwen3'], router: 'code', w: { quality: 0.4, speed: 0.2, memory: 0.2, compat: 0.1, reliability: 0.1 } },
  automation: { label: 'Automation', families: ['Qwen3', 'Llama-3.1', 'Llama-3.2'], router: 'chat', w: { quality: 0.3, speed: 0.3, memory: 0.2, compat: 0.1, reliability: 0.1 } },
};
const DEFAULT_W = { quality: 0.35, speed: 0.25, memory: 0.2, compat: 0.1, reliability: 0.1 };

/** Names that mark a less-restrictive variant. Labels alone are not proof: the model card is linked for checking. */
const LESS_RX = /abliterat|uncensor|unfilter|unaligned|unbiased|lexi(?![a-z])|dolphin|heretic|josiefied/i;
/** Licences that allow normal use. Non-commercial and unclear licences are left out unless you allow them. */
const OK_LICENSE = /^(apache-2\.0|mit|bsd.*|llama[234](\.\d)?|gemma|qwen|other|cc-by-4\.0|cc-by-sa-4\.0|openrail.*|deepseek|mistral.*|afl-3\.0|artistic-2\.0)$/i;
const NC_LICENSE = /nc|non-commercial|research/i;

/** The same model uploaded by different people (unsloth, ggml-org, bartowski â€¦) counts once. */
const baseKey = (repo) => String(repo).split('/').pop().toLowerCase().replace(/[-_.]?gguf$/, '').replace(/[-_.](i1|imatrix|imat)$/, '');
const isLess = (m) => LESS_RX.test(`${m.id || m.repo || ''} ${m.file || ''}`);
const licenseOf = (tags) => ((tags || []).find((t) => /^license:/i.test(t)) || '').replace(/^license:/i, '') || null;

/** Active parameters in billions: "Qwen3-30B-A3B" â†’ 3 (MoE), otherwise the size. */
function activeParams(name, total) {
  const a = /(?:^|[-_])A(\d+(?:\.\d+)?)B(?:[-_.]|$)/i.exec(name);
  if (a) return Number(a[1]);
  if (total) return total / 1e9;
  const m = /(\d+(?:\.\d+)?)\s*[bB](?![a-z])/.exec(name);
  return m ? Number(m[1]) : 7;
}

/** Scores 0..1 for one candidate file. measured = {tps} from a real run on your GPU, if any. */
function scoreOf(c, task, budgetGb, measured) {
  const t = TASKS[task] || {};
  const name = `${c.repo} ${c.file || ''}`;
  let quality = qualityOf({ id: c.repo, hf: c.repo, file: c.file || '' }, t.router || 'chat');
  if (task === 'coding' || task === 'data') quality = /coder|code|devstral/i.test(name) ? Math.min(1, quality + 0.05) : quality;
  const active = activeParams(name, c.params);
  const speed = measured && measured.tps ? Math.min(1, measured.tps / 40) : Math.max(0.05, 1 - Math.log(active + 1) / Math.log(71));
  const memory = c.needGb ? Math.max(0, 1 - c.needGb / budgetGb) : 0.3;
  const arch = { tested: 1, supported: 0.8, unknown: 0.3, vision: 0.2 }[hub.archStatus(c.arch)] ?? 0.3;
  const compat = arch * (c.needGb && c.needGb <= budgetGb * 0.8 ? 1 : 0.6);
  const reliability = Math.min(1, Math.log10((c.downloads || 0) + 1) / 6) * 0.7 + Math.min(1, Math.log10((c.likes || 0) + 1) / 3) * 0.3;
  const w = t.w || DEFAULT_W;
  const total = w.quality * quality + w.speed * speed + w.memory * memory + w.compat * compat + w.reliability * reliability;
  const r2 = (x) => Math.round(x * 100) / 100;
  return { total: Math.round(total * 1000) / 1000, scores: { quality: r2(quality), speed: r2(speed), memory: r2(memory), compat: r2(compat), reliability: r2(reliability) }, measured: !!(measured && measured.tps) };
}

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Hugging Face returned HTTP ${res.status}`);
  return res.json();
}

/** One catalog search (GGUF only: plain weights, no repository code is ever run). */
async function searchCatalog(term, fetchImpl, limit = 60) {
  const q = new URLSearchParams({ filter: 'gguf', search: term, sort: 'downloads', direction: '-1', limit: String(limit) });
  for (const e of ['gguf', 'downloads', 'likes', 'lastModified', 'sha', 'tags']) q.append('expand[]', e);
  const list = await getJson(`${API}/models?${q.toString()}`, fetchImpl);
  return list.map((m) => ({
    repo: m.id,
    revision: m.sha || null,
    arch: (m.gguf && m.gguf.architecture) || null,
    params: (m.gguf && m.gguf.total) || null,
    context: (m.gguf && m.gguf.context_length) || null,
    downloads: m.downloads || 0,
    likes: m.likes || 0,
    lastModified: m.lastModified || null,
    license: licenseOf(m.tags),
    lessRestrictive: isLess({ id: m.id }),
  }));
}

/** Biggest file of a repo that fits the budget, best quantization first. */
function fileFor(files, budgetGb) {
  const fits = files.filter((f) => f.needGb && f.needGb <= budgetGb && f.fit !== 'none');
  return fits.sort((a, b) => a.rank - b.rank || b.size - a.size)[0] || null;
}

/**
 * Candidates for every requested agent.
 * @param {object} o
 * @param {'colab'|'kaggle'} o.provider
 * @param {string[]} o.agents                 agent ids
 * @param {(agentId) => 'standard'|'less'} o.preferenceOf
 * @param {boolean} [o.allowNonCommercial]
 * @param {(repo, file) => ({tps}|null)} [o.measured]
 * @param {number} [o.perAgent]               candidates kept per agent
 */
async function discover(o, fetchImpl = (...a) => fetch(...a)) {
  const budgetGb = BUDGET_GB[o.provider] || BUDGET_GB.colab;
  const measured = o.measured || (() => null);
  const searches = new Map(); // term -> promise (shared between agents)
  const search = (term) => {
    if (!searches.has(term)) searches.set(term, searchCatalog(term, fetchImpl).catch(() => []));
    return searches.get(term);
  };
  const filesCache = new Map();
  const filesOf = (repo) => {
    if (!filesCache.has(repo)) filesCache.set(repo, hub.files(repo, fetchImpl).catch(() => []));
    return filesCache.get(repo);
  };
  const out = [];
  for (const agent of o.agents) {
    const task = AGENT_TASK[agent];
    if (task === undefined) continue;
    if (task === null) {
      out.push({ agent, task: null, applicable: false, note: NOT_LLM[agent] || 'A model preference does not apply.', candidates: [] });
      continue;
    }
    const pref = o.preferenceOf(agent) === 'less' ? 'less' : 'standard';
    const T = TASKS[task];
    // less-restrictive variants are found by their markers, then matched to the task's families
    const terms = pref === 'less' ? ['abliterated', 'uncensored'] : T.families;
    const familyRx = new RegExp(T.families.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[-_. ]?')).join('|'), 'i');
    const seen = new Set();
    const pool = [];
    for (const list of await Promise.all(terms.map(search))) {
      for (const m of list) {
        if (seen.has(m.repo)) continue;
        seen.add(m.repo);
        if (pref === 'less' ? !m.lessRestrictive || !familyRx.test(m.repo) : m.lessRestrictive) continue;
        if (hub.archStatus(m.arch) === 'vision' || /vl\b|vision|embed|rerank|draft|mmproj|-ocr/i.test(m.repo)) continue;
        const lic = m.license;
        if (!lic || !OK_LICENSE.test(lic) || (NC_LICENSE.test(lic) && !o.allowNonCommercial)) continue;
        const est = hub.estimateFit(m.params);
        if (est && est.needGb > budgetGb) continue;
        if (m.params && m.params < 1.5e9) continue; // too small to be useful for these agents
        const dup = pool.findIndex((x) => baseKey(x.repo) === baseKey(m.repo));
        if (dup >= 0) {
          if (m.downloads > pool[dup].downloads) pool[dup] = m; // keep the most used upload
          continue;
        }
        pool.push(m);
      }
    }
    // rough ranking first (no file list yet), then the real files of the best few
    const rough = pool.map((m) => ({ m, s: scoreOf({ ...m, needGb: hub.estimateFit(m.params) ? hub.estimateFit(m.params).needGb : null }, task, budgetGb, null).total })).sort((a, b) => b.s - a.s).slice(0, o.shortlist || 8);
    const ranked = [];
    for (const { m } of rough) {
      const f = fileFor(await filesOf(m.repo), budgetGb);
      if (!f || !f.quant) continue; // unknown quantization: can't tell what it is
      const c = { repo: m.repo, file: f.file, quant: f.quant, needGb: f.needGb, sizeGb: Math.round((f.size / 1e9) * 10) / 10, sha256: f.sha256 || null, revision: m.revision, arch: m.arch, params: m.params, context: m.context, downloads: m.downloads, likes: m.likes, license: m.license, lessRestrictive: m.lessRestrictive, card: `https://huggingface.co/${m.repo}` };
      Object.assign(c, scoreOf(c, task, budgetGb, measured(c.repo, c.file)));
      ranked.push(c);
    }
    ranked.sort((a, b) => b.total - a.total);
    const candidates = ranked.slice(0, o.perAgent || 4);
    const primary = candidates[0] || null;
    // fallback: another model, no bigger than the primary (more likely to fit when the primary can't load)
    // fallback: another model (not another upload of the same one), preferably smaller so it loads when the primary can't
    const others = primary ? ranked.filter((c) => baseKey(c.repo) !== baseKey(primary.repo)) : [];
    const fallback = others.find((c) => c.needGb <= primary.needGb * 0.9) || others[0] || null;
    if (fallback && !candidates.includes(fallback)) candidates.push(fallback);
    out.push({
      agent, task, taskLabel: T.label, preference: pref, applicable: true, candidates, primary, fallback,
      needsApproval: !primary && pref === 'less' ? `No less-restrictive model for ${T.label} fits ${o.provider === 'kaggle' ? 'Kaggle' : 'Colab'} right now. Use a standard model for this agent instead?` : null,
      note: !primary && pref === 'standard' ? 'No compatible model found right now (check the internet connection).' : null,
    });
  }
  return { provider: o.provider, budgetGb, at: Date.now(), agents: out };
}

module.exports = { discover, scoreOf, activeParams, baseKey, isLess, licenseOf, AGENT_TASK, TASKS, BUDGET_GB, LESS_RX };
