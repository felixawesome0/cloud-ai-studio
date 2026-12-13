'use strict';
// GPU test (setup wizard): finds out whether each GPU can really be used right now.
//
// Colab: the runtime heartbeat says it all (online with an idle GPU = free; off = start it with "Run all").
// Kaggle: quota and sessions can look fine while Kaggle still keeps every new GPU job in its queue, so a tiny
// test notebook (nvidia-smi, 5 minutes at most) is started and watched for up to 2 minutes:
//   free        Kaggle started it: a GPU is available now
//   queued      Kaggle kept it waiting (no free GPU for this account right now)
//   full        both GPU sessions of the account are already taken (queued or running runs)
//   unavailable no quota, key rejected, phone verification, ...
// Only one test notebook per account: a test still waiting from earlier is watched again, not started twice.
// A test still waiting at the end is cancelled when Kaggle allows it (new API tokens); otherwise it ends by
// itself 5 minutes after it starts.

const TEST_SLUG = 'cc-gpu-test';
const TEST_TITLE = 'CC GPU test';
const TEST_SCRIPT = 'import subprocess\nprint("gpu test started", flush=True)\nprint(subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True).stdout or "no GPU", flush=True)\n';
const STARTED = new Set(['running', 'complete']);

/** Colab rows come from the GPU scan (gpuScan.colabRow). */
function colabTest(row) {
  if (row.state === 'free') return { state: 'free', detail: row.detail };
  if (row.state === 'standby') return { state: 'standby', detail: 'Runtime is off: click “Open Colab”, then “Run all” there. It shows as free here within a minute.' };
  if (row.state === 'busy') return { state: 'busy', detail: row.detail };
  if (/sign in/i.test(row.detail || '')) return { state: 'signin', detail: 'Google sign-in expired: sign in again to use this Colab.' };
  return { state: 'unavailable', detail: row.detail };
}

/**
 * @param {object} client   KaggleClient (status, push, cancelSession)
 * @param {object} o
 * @param {string} [o.machineShape]   the account's GPU (T4 ×2 or P100)
 * @param {number} [o.held]           GPU sessions already queued or running on the account (not counting the test)
 * @param {number} [o.waitMs]         how long to wait for Kaggle to start the test
 */
async function kaggleTest(client, { machineShape = 'NvidiaTeslaT4', held = 0, waitMs = 120_000, pollMs = 10_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), onWait = () => {} } = {}) {
  const pre = await client.status(TEST_SLUG).catch(() => null);
  if (pre && pre.status === 'running') return { state: 'free', detail: 'A GPU is running the test right now: this account gets GPUs.', startedAfterSec: 0 };
  const waiting = !!(pre && pre.status === 'queued');
  if (!waiting) {
    if (held >= 2) return { state: 'full', detail: `Both GPU sessions are taken by ${held} queued or running runs. Cancel one (GPU panel → “Queued & running Kaggle sessions”) and test again.` };
    try {
      await client.push({ text: TEST_SCRIPT, machineShape, timeoutSec: 300, slug: TEST_SLUG, title: TEST_TITLE, kernelSources: [] });
    } catch (e) {
      const m = String(e.message || e);
      if (/maximum batch gpu session/i.test(m)) return { state: 'full', detail: 'Both GPU sessions are taken by queued or running runs. Cancel one (GPU panel → “Queued & running Kaggle sessions”) and test again.' };
      if (/phone|verif/i.test(m)) return { state: 'unavailable', detail: 'Kaggle needs this account to be phone-verified (kaggle.com → Settings) before it gets GPUs.' };
      return { state: 'unavailable', detail: `Kaggle did not start the test: ${m.slice(0, 160)}` };
    }
  }
  const t0 = now();
  for (;;) {
    const st = await client.status(TEST_SLUG).catch((e) => ({ status: 'unknown', failureMessage: e.message }));
    const sec = Math.round((now() - t0) / 1000);
    if (STARTED.has(st.status)) return { state: 'free', detail: `Kaggle started a GPU after ${sec} s: this account can be used now.`, startedAfterSec: sec };
    if (st.status === 'error') {
      const fm = String(st.failureMessage || '');
      if (/phone|verif/i.test(fm)) return { state: 'unavailable', detail: 'Kaggle needs this account to be phone-verified (kaggle.com → Settings) before it gets GPUs.' };
      // the test notebook ran (and failed) on a machine, so Kaggle did hand out a session
      return { state: 'free', detail: `Kaggle started a machine after ${sec} s${fm ? ` (the test said: ${fm.slice(0, 80)})` : ''}.`, startedAfterSec: sec };
    }
    if (now() - t0 >= waitMs) break;
    onWait(sec);
    await sleep(pollMs);
  }
  const c = client.cancelSession ? await client.cancelSession(TEST_SLUG).catch(() => ({ cancelled: false })) : { cancelled: false };
  const min = Math.round(waitMs / 60_000);
  return {
    state: 'queued',
    detail: `Kaggle kept the test waiting for ${min} min: it has no free GPU for this account right now.${c.cancelled ? ' The test was cancelled.' : ' The test stays in Kaggle’s queue and ends by itself 5 min after it starts.'} Test again later.`,
  };
}

module.exports = { colabTest, kaggleTest, TEST_SLUG };
