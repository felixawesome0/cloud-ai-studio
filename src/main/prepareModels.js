'use strict';
// "Prepare all agents' models now": saves every agent's pinned model on each Kaggle account ahead of time
// (Kaggle's model cache: a CPU-only notebook, no GPU quota), so even an agent's first reply skips the download.
// Kaggle runs one such download at a time per account; the app's cache timer starts the next one by itself.
//
// Pure helpers: main.js passes the pins, the accounts and the cache state.

const MAX_CACHE_GB = 18.5; // a notebook's output is limited to about 20 GB (kaggle.js CACHE_MAX_BYTES)
const fileGb = (needGb) => (needGb ? Math.max(0, (needGb - 1.2) / 1.15) : 0);

/**
 * The distinct models to prepare (primary models, plus fallbacks when asked), with the agents that use each.
 * @param {object} pins  agent -> { primary: {repo, file, needGb}, fallback }
 */
function modelsToPrepare(pins, { fallbacks = false } = {}) {
  const map = new Map();
  for (const [agent, p] of Object.entries(pins || {})) {
    for (const [which, m] of [['primary', p && p.primary], ['fallback', fallbacks && p && p.fallback]]) {
      if (!m || !m.repo || !m.file || !/\.gguf$/i.test(m.file)) continue;
      const key = `${m.repo}::${m.file}`;
      const cur = map.get(key) || { hf: m.repo, file: m.file, needGb: m.needGb || null, sizeGb: Math.round(fileGb(m.needGb) * 10) / 10 || null, agents: [], which };
      if (!cur.agents.includes(agent)) cur.agents.push(agent);
      if (which === 'primary') cur.which = 'primary';
      map.set(key, cur);
    }
  }
  // primaries first (they are used first), then the smaller files (ready sooner)
  return [...map.values()].sort((a, b) => (a.which === b.which ? 0 : a.which === 'primary' ? -1 : 1) || (a.sizeGb || 0) - (b.sizeGb || 0));
}

const tooBig = (m) => fileGb(m.needGb) * 1e9 > MAX_CACHE_GB * 1e9;

/**
 * One row per model and account, plus totals.
 * @param {object[]} models   from modelsToPrepare
 * @param {object[]} accounts Kaggle accounts {username, id}
 * @param {(username, gguf) => {status, progress, error}} stateOf
 */
function prepareStatus(models, accounts, stateOf) {
  const rows = [];
  for (const m of models) {
    for (const a of accounts) {
      const s = tooBig(m) ? { status: 'too_big' } : stateOf(a.username, m) || { status: 'none' };
      const p = s.progress || null;
      rows.push({
        hf: m.hf, file: m.file, agents: m.agents, sizeGb: m.sizeGb, account: a.id, username: a.username,
        status: s.status, // none | queued | building | ready | failed | too_big
        percent: p && p.total ? Math.round((p.done / p.total) * 100) : null,
        error: s.error || null,
      });
    }
  }
  const count = (st) => rows.filter((r) => r.status === st).length;
  const usable = rows.filter((r) => r.status !== 'too_big');
  return {
    rows,
    total: usable.length,
    ready: count('ready'),
    building: count('building'),
    queued: count('queued'),
    failed: count('failed'),
    tooBig: count('too_big'),
    done: usable.length > 0 && usable.every((r) => r.status === 'ready' || r.status === 'failed'),
    storageGb: Math.round(models.filter((m) => !tooBig(m)).reduce((s, m) => s + (m.sizeGb || 0), 0) * 10) / 10,
  };
}

module.exports = { modelsToPrepare, prepareStatus, tooBig, MAX_CACHE_GB };
