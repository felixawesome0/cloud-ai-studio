'use strict';
// Automatic GPU checks: after you import accounts, and then every few minutes (also while the window is
// closed and the app runs in the tray), every Kaggle and Colab account is scanned:
//   - busy (one of your own notebooks holds its GPU) or unavailable (no quota, token rejected, no GPU,
//     sign-in needed…) → "paused": the app stops sending work there. Nothing running on it is stopped.
//   - a paused account that is free again → back in use.
// Accounts you switched off yourself stay off. The best free Kaggle account is picked for each new
// session (accountPicker.js); for Colab the best free runtime becomes the active account.
//
// Pure decision logic: main.js runs the scan and applies the result.

/**
 * @param {object[]} rows       GPU check rows (gpuScan.js): id, provider, state, external, detail
 * @param {object} o
 * @param {Set<string>} o.manualOff  accounts you switched off yourself (never touched)
 * @param {Record<string, {reason, since}>} o.paused  accounts paused by an earlier check
 * @returns {{pause: {id, reason}[], resume: string[], keep: string[]}}
 */
function decide(rows, { manualOff = new Set(), paused = {} } = {}) {
  const pause = [];
  const resume = [];
  const keep = [];
  for (const r of rows || []) {
    if (manualOff.has(r.id)) continue;
    // busy because of Colab Connect's own job or engine is "in use", not a reason to pause
    const blocked = r.state === 'unavailable' || (r.state === 'busy' && r.external);
    if (blocked) {
      if (paused[r.id]) keep.push(r.id);
      else pause.push({ id: r.id, reason: r.detail || (r.state === 'busy' ? 'Its GPU is busy.' : 'Not available right now.') });
    } else if (paused[r.id]) resume.push(r.id);
  }
  return { pause, resume, keep };
}

/** The Colab account to make active: an online runtime with an idle GPU first, then one that is busy with our work. */
function bestColab(rows, current) {
  const usable = (rows || []).filter((r) => r.provider === 'colab');
  const cur = usable.find((r) => r.id === current);
  if (cur && (cur.state === 'free' || cur.state === 'busy')) return current;
  const pick = usable.find((r) => r.state === 'free') || usable.find((r) => r.state === 'busy' && !r.external) || usable.find((r) => r.state === 'standby');
  return pick ? pick.id : current || null;
}

const clampMin = (m) => Math.max(5, Math.min(10, Number(m) || 5));

module.exports = { decide, bestColab, clampMin };
