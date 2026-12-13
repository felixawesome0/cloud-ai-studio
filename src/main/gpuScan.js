'use strict';
// GPU scan: one row per account (Google Colab and Kaggle) saying whether its GPU is free right now,
// so the user can switch on only the free ones.
//
//   free        — GPU available now (Kaggle: quota left and no GPU session running; Colab: runtime online with an idle GPU)
//   standby     — usable but not started (Colab runtime is off until you click "Run all" in Colab)
//   busy        — a GPU session is already running (one of your own notebooks, or a Colab Connect job / engine)
//   unavailable — cannot run now (no quota, token rejected, sign-in needed, paused by Kaggle, phone verification)
//
// Pure functions: main.js gathers the facts (heartbeats, quota, running sessions) and passes them in.

const ORDER = { free: 0, standby: 1, busy: 2, unavailable: 3 };
const hours = (sec) => (sec == null ? null : Math.max(0, Math.round((sec / 3600) * 10) / 10));

/**
 * @param {object} a  Google account from publicState (email, needsReconnect, bridge, heartbeat, exhausted, health)
 * @param {object} f  { ownJobs: number }
 */
function colabRow(a, f = {}) {
  const hb = a.heartbeat || {};
  const own = f.ownJobs || 0;
  const row = { id: a.email, provider: 'colab', label: a.email, gpu: hb.gpu || null, hoursLeft: null, enabled: a.health !== 'disabled' };
  if (a.needsReconnect) return { ...row, state: 'unavailable', detail: 'Sign in to Google again.' };
  if (!a.bridge && hb.state === 'not_setup') return { ...row, state: 'unavailable', detail: 'Not set up yet: open the Accounts page and finish the Colab setup.' };
  if (a.exhausted) return { ...row, state: 'unavailable', detail: a.exhausted.reason || 'GPU limit reached for now.' };
  if (hb.state === 'online') {
    if (!hb.gpu) return { ...row, state: 'unavailable', detail: 'Colab gave this account no GPU (its GPU limit is probably used up).' };
    if (hb.busy || own) return { ...row, state: 'busy', detail: own ? `Running ${own} Colab Connect job${own > 1 ? 's' : ''} on ${hb.gpu}.` : `${hb.gpu} is busy with a job.` };
    return { ...row, state: 'free', detail: `${hb.gpu} is online and idle.` };
  }
  if (hb.state === 'error') return { ...row, state: 'standby', detail: `Could not check the runtime (${String(hb.error || 'no answer').slice(0, 80)}). Usable after “Run all”.` };
  return { ...row, state: 'standby', detail: 'Runtime is off. It starts when you click “Run all” in Colab.' };
}

/**
 * @param {object} k  Kaggle account from publicState (id, username, status, error, quota, phoneIssue, rateLimitedFor, exhausted, health)
 * @param {object} f  { ownJobs, engine: {state, busy, model}|null, sessions: [{title, ref, status}]|null, sessionsError }
 */
function kaggleRow(k, f = {}) {
  const q = k.quota || {};
  const left = q.remainingSec != null ? hours(q.remainingSec) : null;
  const row = { id: k.id, provider: 'kaggle', label: k.username, gpu: k.lastGpu || 'Tesla T4 ×2', hoursLeft: left, enabled: k.health !== 'disabled', sessions: f.sessions || [] };
  if (k.status === 'invalid') return { ...row, state: 'unavailable', detail: 'Kaggle rejected the token. Import a new kaggle.json.' };
  if (k.rateLimitedFor > 60) return { ...row, state: 'unavailable', detail: `Kaggle paused API access for this account (about ${Math.ceil(k.rateLimitedFor / 60)} min).` };
  if (k.phoneIssue) return { ...row, state: 'unavailable', detail: 'Phone-verify this account on kaggle.com to use GPUs.' };
  if (k.exhausted || (q.gpu && q.gpu.allowedSec > 0 && q.remainingSec < 600)) return { ...row, state: 'unavailable', detail: 'Weekly GPU quota is used up.' };
  const e = f.engine;
  if (e && (e.state === 'ready' || e.state === 'starting')) {
    const m = String(e.model || '').split('/').pop().replace(/\.gguf$/i, '');
    if (e.stopping) return { ...row, state: 'busy', detail: `Ending ${m}: the app stops it as soon as Kaggle starts it (it holds a GPU session until then). ↺ Reset cancels it when Kaggle allows.` };
    if (e.busy) return { ...row, state: 'busy', detail: `Answering ${e.busy} request${e.busy > 1 ? 's' : ''} with ${m}.` };
    return { ...row, state: e.state === 'ready' ? 'free' : 'busy', detail: e.state === 'ready' ? `${m} is loaded and waiting: fastest.` : `Loading ${m}.`, warm: e.state === 'ready' };
  }
  if (f.ownJobs) return { ...row, state: 'busy', detail: `Running ${f.ownJobs} Colab Connect job${f.ownJobs > 1 ? 's' : ''}.` };
  const other = (f.sessions || []).filter((s) => s.status === 'running' || s.status === 'queued');
  if (other.length) return { ...row, state: 'busy', external: true, detail: `Your notebook “${other[0].title || other[0].ref}” is ${other[0].status}${other.length > 1 ? ` (+${other.length - 1} more)` : ''}.` };
  const note = f.sessionsError ? ' (could not check your other notebooks)' : '';
  return { ...row, state: 'free', detail: `${left != null ? `${left} h GPU left this week` : 'GPU quota not read yet'}${note}.` };
}

const sortRows = (rows) => [...rows].sort((x, y) => ORDER[x.state] - ORDER[y.state] || (y.hoursLeft || 0) - (x.hoursLeft || 0));
/** Ids worth switching on: free and standby accounts. */
const freeIds = (rows) => rows.filter((r) => r.state === 'free' || r.state === 'standby').map((r) => r.id);

module.exports = { colabRow, kaggleRow, sortRows, freeIds, ORDER };
