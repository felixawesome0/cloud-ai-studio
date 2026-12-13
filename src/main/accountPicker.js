'use strict';
// Picks the best Kaggle account for the next GPU session, instead of always the first one in the list.
//
// Every Kaggle session lasts at most 12 hours and every account has about 30 GPU hours a week, so with
// several accounts the app should start each new session on the account that is ready fastest and has
// the most time left:
//   + the model is already saved on that account (no download)          +300
//   + the AI libraries are saved there                                    +50
//   + GPU hours left this week                                            +10 per hour (max 30 h → +300)
//   − the account is busy with a Colab Connect job                        −400
//   − one of your own notebooks is using a GPU there (last GPU check)     −500
//   − its engine serves another model (it would be replaced)              −150
//   − a session failed there in the last 30 minutes                       −300
// Accounts that can't run now are left out: switched off, token rejected, phone verification missing,
// paused by Kaggle, quota used up, or too little quota left for the job (needHours), or busy answering
// with another model.

const W = { cached: 300, libs: 50, perHour: 10, maxHours: 30, ownJob: -400, otherNotebook: -500, otherModel: -150, recentFail: -300 };

/**
 * @param {object[]} accounts  Kaggle accounts (publicState shape: id, username, status, phoneIssue, quota, rateLimitedFor, health)
 * @param {object} f
 * @param {(username) => boolean} f.modelCached   the job's model is saved on this account
 * @param {(username) => boolean} f.libsCached
 * @param {(id) => number} f.ownJobs              open Colab Connect jobs on the account
 * @param {(username) => object|null} f.engine     its live engine {state, busy, model, failedAt}
 * @param {(username) => object[]|null} f.otherSessions  running notebooks from the last GPU check
 * @param {string} [f.model]                       "hf/file" of the job's model
 * @param {number} [f.needHours]                   quota the job needs (default 0.5 h)
 * @param {number} [f.now]
 * @returns {{id, username, score, reasons: string[]}[]}  best first; empty when no account can run it
 */
function rankKaggle(accounts, f = {}) {
  const now = f.now || Date.now();
  const need = (f.needHours == null ? 0.5 : f.needHours) * 3600;
  const out = [];
  for (const a of accounts || []) {
    if (a.health === 'disabled' || a.health === 'paused' || a.status === 'invalid' || a.phoneIssue || a.rateLimitedFor > 60 || a.health === 'exhausted') continue;
    const q = a.quota || {};
    const left = q.remainingSec;
    if (left != null && q.gpu && q.gpu.allowedSec > 0 && left < Math.max(600, need)) continue;
    const e = (f.engine && f.engine(a.username)) || null;
    const otherModel = e && (e.state === 'ready' || e.state === 'starting') && f.model && e.model && e.model !== f.model;
    if (otherModel && e.busy) continue; // answering with another model right now: don't take it away
    let score = 0;
    const reasons = [];
    if (f.modelCached && f.modelCached(a.username)) {
      score += W.cached;
      reasons.push('model saved here');
    }
    if (f.libsCached && f.libsCached(a.username)) score += W.libs;
    if (left != null) {
      const h = Math.min(W.maxHours, left / 3600);
      score += Math.round(h * W.perHour);
      reasons.push(`${Math.round(h * 10) / 10} h GPU left`);
    }
    const own = (f.ownJobs && f.ownJobs(a.id)) || 0;
    if (own) {
      score += W.ownJob;
      reasons.push(`${own} job${own > 1 ? 's' : ''} running`);
    }
    const others = ((f.otherSessions && f.otherSessions(a.username)) || []).filter((s) => s.status === 'running' || s.status === 'queued');
    if (others.length) {
      score += W.otherNotebook;
      reasons.push('your notebook is using its GPU');
    }
    if (otherModel) {
      score += W.otherModel;
      reasons.push('replaces its idle engine');
    }
    if (e && e.failedAt && now - e.failedAt < 30 * 60_000) {
      score += W.recentFail;
      reasons.push('failed recently');
    }
    out.push({ id: a.id, username: a.username, score, reasons });
  }
  return out.sort((x, y) => y.score - x.score);
}

/**
 * Whether a live engine should hand over to a fresh session on another account: it is near Kaggle's
 * session limit (the engine stops itself at 11 h) and was used recently, so someone is still chatting.
 */
function needsHandover(e, { now = Date.now(), afterHours = 10, idleMin = 20 } = {}) {
  if (!e || e.state !== 'ready' || e.stopWhenReady || e.retiring) return false;
  const age = now - (e.pushedAt || e.startedAt || now); // Kaggle's 12-hour clock starts with the session
  const recent = now - (e.lastUsed || 0) < idleMin * 60_000;
  return age >= afterHours * 3600_000 && recent;
}

module.exports = { rankKaggle, needsHandover, WEIGHTS: W };
