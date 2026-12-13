'use strict';
/**
 * Setup wizard and calibration.
 *
 * 1. recommend(): picks chat models that fit the GPUs the user chose (Colab T4 15 GB, Kaggle T4 ×2 30 GB).
 * 2. calibrate(): checks everything a fast, error-free chat needs, fixes what it can by itself, and
 *    reports what only the user can do:
 *      internet → local AI API → Kaggle tokens/quota/phone check → Kaggle model cache →
 *      Colab bridge notebook (created/updated) → Colab runtime online with a GPU →
 *      real test chat on every account (installs libraries + downloads the model there) with
 *      automatic fixes (fresh GPU process, smaller model file) → speed measurement → settings saved.
 *
 * All outside effects come in through `deps`, so the whole flow is unit-tested with fakes.
 */

// Well-known GGUF chat models, best first. Files are looked up live on Hugging Face.
const CANDIDATES = [
  { repo: 'unsloth/Qwen3-8B-GGUF', label: 'Qwen3 8B', blurb: 'Fast all-rounder: chat, writing, code. Best default for Colab.' },
  { repo: 'unsloth/Qwen3-14B-GGUF', label: 'Qwen3 14B', blurb: 'Smarter answers, a bit slower. Fits one Colab T4.' },
  { repo: 'unsloth/Qwen3-30B-A3B-GGUF', label: 'Qwen3 30B-A3B (MoE)', blurb: 'Large model that writes fast (only 3B active). Kaggle T4 ×2.' },
  { repo: 'unsloth/gemma-3-12b-it-GGUF', label: 'Gemma 3 12B', blurb: "Google's model: good writing and languages." },
  { repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', label: 'Qwen3 4B Instruct', blurb: 'Very fast and light; good for quick tasks and agents.' },
  { repo: 'bartowski/Llama-3.2-3B-Instruct-GGUF', label: 'Llama 3.2 3B', blurb: 'Tiny and quick; works everywhere.' },
];

const COLAB_GB = 14.5;
const KAGGLE_GB = 29;

/** Biggest GPU the chosen providers offer. */
function targetGb(providers) {
  return providers.includes('kaggle') && !providers.includes('colab') ? KAGGLE_GB : COLAB_GB;
}

/** Picks the best file of a repo for the GPU size: Q4_K_M-like quality that fits with room for context. */
function pickFile(files, maxGb) {
  const fits = files.filter((f) => f.needGb && f.needGb <= maxGb && f.fit !== 'none');
  if (!fits.length) return null;
  return [...fits].sort((a, b) => a.rank - b.rank || b.size - a.size)[0];
}
/** A smaller file of the same model (used when a test runs out of GPU memory). */
function smallerFile(files, current) {
  return files.filter((f) => f.needGb && f.needGb < current.needGb * 0.85 && f.fit !== 'none').sort((a, b) => b.needGb - a.needGb)[0] || null;
}

/** What went wrong in a failed test job, and whether the app can fix it itself. */
function classify(text) {
  const t = String(text || '');
  if (/out of memory|CUDA error: out of memory|OutOfMemory|cudaMalloc failed|failed to allocate|ggml_cuda.*alloc/i.test(t)) return 'oom';
  if (/no GPU|GPU is not available|without a GPU|torch\.cuda\.is_available\(\) *= *False|no CUDA-capable/i.test(t)) return 'no_gpu';
  if (/quota|exceeded your|weekly GPU/i.test(t)) return 'quota';
  if (/phone|verif/i.test(t)) return 'phone';
  if (/libcudart|libcublas|ImportError|ModuleNotFoundError|pip|wheel|No matching distribution|build|cmake|undefined symbol/i.test(t)) return 'library';
  if (/timed out|timeout|offline|not running|no runtime|waiting for colab/i.test(t)) return 'offline';
  if (/HTTP 40[13]|gated|Repository Not Found|404|access to model/i.test(t)) return 'model_access';
  if (/disconnect|crash|killed|lost|restarted/i.test(t)) return 'crash';
  return 'unknown';
}

const ADVICE = {
  no_gpu: { colab: 'In Colab choose Runtime → Change runtime type → T4 GPU, then Run all again.', kaggle: 'Kaggle gave no GPU. Phone-verify the account (kaggle.com → Settings) or wait for quota to refresh.' },
  quota: { colab: 'This Colab account has used up its GPU time for now. Try again later or use another account.', kaggle: 'The weekly Kaggle GPU quota is used up. It refreshes every week.' },
  phone: { kaggle: 'Phone-verify this Kaggle account (kaggle.com → Settings → Phone verification). Kaggle gives GPUs only to verified accounts.' },
  offline: { colab: 'The Colab runtime is not running. Open the notebook and click Runtime → Run all.' },
  model_access: { any: 'Hugging Face refused this model (it may be gated or renamed). Pick another model.' },
};
const advice = (kind, provider) => (ADVICE[kind] && (ADVICE[kind][provider] || ADVICE[kind].any)) || '';

class Setup {
  /**
   * deps: {
   *   hubFiles(repo) -> files[], models() -> configured chat models, addModel(entry) -> id,
   *   internet() -> {ok, detail}, ensureGateway() -> {ok, fixed, detail},
   *   kaggleAccounts() -> [{id, username, status, error, phoneIssue, quota}], kaggleRefresh(),
   *   kaggleCache(username, entry) -> 'ready'|'building'|'skipped'|'failed',
   *   googleAccounts() -> [{email, needsReconnect}], bridgeInfo(email) -> {version}|null, bridgeVersion,
   *   bridgeSetup(email), heartbeat(email) -> {state, gpu, bridge_version}, openNotebook(email),
   *   testChat({account, entry, fresh}) -> {ok, text, tokensPerSecond, ms, error},
   *   apply({modelId, accountIds}), sleep(ms), now()
   * }
   */
  constructor(deps) {
    this.d = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now(), ...deps };
    this.running = null;
    this.cancelled = false;
    this.colabWaitMs = deps.colabWaitMs ?? 12 * 60_000;
    this.cacheWaitMs = deps.cacheWaitMs ?? 20 * 60_000;
  }

  /** Recommended chat models for the chosen providers, with the exact file to run. */
  async recommend(providers = ['colab', 'kaggle']) {
    const maxGb = targetGb(providers);
    const configured = (this.d.models() || []).filter((m) => m.type === 'chat' && m.engine === 'gguf' && (!m.needGb || m.needGb <= maxGb)).map((m) => ({
      id: m.id, label: m.id, repo: m.hf, file: m.file, needGb: m.needGb || null, quant: null, configured: true,
      where: !m.needGb || m.needGb <= COLAB_GB ? 'Colab + Kaggle' : 'Kaggle only', blurb: 'Already in your models list.',
    }));
    const found = await Promise.all(CANDIDATES.map(async (c) => {
      try {
        const files = await withTimeout(this.d.hubFiles(c.repo), 15000);
        const f = pickFile(files, maxGb);
        if (!f) return null;
        return { ...c, file: f.file, needGb: f.needGb, quant: f.quant, sizeGb: Math.round((f.size / 1e9) * 10) / 10, where: f.needGb <= COLAB_GB ? 'Colab + Kaggle' : 'Kaggle only' };
      } catch (_) {
        return null;
      }
    }));
    const live = found.filter(Boolean).filter((c) => !configured.some((m) => m.repo === c.repo && m.file === c.file));
    const list = [...live, ...configured];
    // the first live candidate is the recommendation (fast, reliable)
    if (list.length) list[0].recommended = true;
    return list;
  }

  cancel() {
    this.cancelled = true;
  }

  /**
   * Runs the whole calibration. plan: {providers:['colab','kaggle'], model:{repo,file,needGb,id?}}
   * onStep(steps) is called whenever a step changes. Returns {ok, steps, summary}.
   */
  async calibrate(plan, onStep = () => {}) {
    if (this.running) throw new Error('Setup is already running.');
    this.cancelled = false;
    const steps = [];
    const emit = () => onStep(steps.map((s) => ({ ...s })));
    const step = (id, title) => {
      const s = { id, title, status: 'running', detail: '', fixes: [] };
      steps.push(s);
      emit();
      return {
        s,
        set: (status, detail) => {
          s.status = status;
          if (detail != null) s.detail = detail;
          emit();
        },
        fix: (text) => {
          s.fixes.push(text);
          emit();
        },
        note: (detail) => {
          s.detail = detail;
          emit();
        },
      };
    };
    const providers = plan.providers && plan.providers.length ? plan.providers : ['colab', 'kaggle'];
    const results = { ready: [], blocked: [] };
    this.running = (async () => {
      const check = () => {
        if (this.cancelled) throw Object.assign(new Error('Setup was stopped.'), { cancelled: true });
      };

      // 1. Internet
      let st = step('internet', 'Internet connection');
      const net = await this.d.internet();
      st.set(net.ok ? 'ok' : 'error', net.detail);
      if (!net.ok) return;
      check();

      // 2. Local AI API (the chat runs through it)
      st = step('gateway', 'Local AI API');
      const gw = await this.d.ensureGateway();
      if (gw.fixed) st.fix(gw.fixed);
      st.set(gw.ok ? (gw.fixed ? 'fixed' : 'ok') : 'error', gw.detail);
      if (!gw.ok) return;
      check();

      // 3. Model chosen → added to the app
      st = step('model', 'Chat model');
      let entry = { ...plan.model };
      if (!entry.repo || !entry.file) {
        st.set('error', 'No model was chosen.');
        return;
      }
      entry.id = await this.d.addModel(entry);
      st.set('ok', `${entry.id}${entry.needGb ? ` · needs about ${entry.needGb} GB of GPU memory` : ''}`);
      check();

      const kaggleAccts = providers.includes('kaggle') ? this.d.kaggleAccounts() : [];
      const googleAccts = providers.includes('colab') ? this.d.googleAccounts() : [];
      if (!kaggleAccts.length && !googleAccts.length) {
        step('accounts', 'Accounts').set('error', 'No account is connected for the providers you picked. Go back and add a Google or Kaggle account.');
        return;
      }

      // 4. Kaggle accounts: token, phone verification, quota, model cache
      if (kaggleAccts.length) {
        st = step('kaggle', 'Kaggle accounts');
        await this.d.kaggleRefresh().catch(() => {});
        const fresh = this.d.kaggleAccounts();
        const notes = [];
        for (const k of fresh) {
          if (k.rateLimitedFor >= 120) {
            const m = Math.round(k.rateLimitedFor / 60);
            notes.push(`${k.username}: Kaggle has paused API access for this account for about ${m >= 90 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`} (too many requests earlier). Kaggle jobs continue by themselves after that; run setup again then.`);
            results.blocked.push({ id: k.id, why: 'Kaggle API paused' });
          } else if (k.status === 'invalid') {
            notes.push(`${k.username}: token rejected — import a new kaggle.json.`);
            results.blocked.push({ id: k.id, why: 'Kaggle token rejected' });
          } else if (k.phoneIssue) {
            notes.push(`${k.username}: ${advice('phone', 'kaggle')}`);
            results.blocked.push({ id: k.id, why: 'not phone-verified' });
          } else if (k.quota && k.quota.gpu && k.quota.remainingSec < 600) {
            notes.push(`${k.username}: ${advice('quota', 'kaggle')}`);
            results.blocked.push({ id: k.id, why: 'GPU quota used up' });
          } else notes.push(`${k.username}: OK${k.quota && k.quota.remainingSec != null ? ` · ${Math.round(k.quota.remainingSec / 3600)} h GPU left this week` : ''}`);
        }
        const okK = fresh.filter((k) => !results.blocked.some((b) => b.id === k.id));
        st.set(okK.length ? (okK.length < fresh.length ? 'warn' : 'ok') : 'error', notes.join('\n'));
        check();

        if (okK.length && entry.needGb && entry.needGb <= KAGGLE_GB) {
          st = step('kaggle-cache', 'Download the model onto Kaggle (one time)');
          const deadline = this.d.now() + this.cacheWaitMs;
          const pending = new Set(okK.map((k) => k.username));
          const state = {};
          const info = {};
          const gb = (b) => `${(b / 1e9).toFixed(1)} GB`;
          const line = (u) => {
            const s = state[u];
            const p = info[u] && info[u].progress;
            if (s === 'building' && p && p.percent != null) return `${u}: downloading ${p.percent}% · ${gb(p.done)} of ${gb(p.total)}${p.bps ? ` · ${Math.round(p.bps / 1e6)} MB/s` : ''}`;
            if (s === 'waiting') return `${u}: waiting for Kaggle (${(info[u] && info[u].error) || 'busy'})…`;
            if (s === 'queued') return `${u}: waiting for the previous download to finish (Kaggle runs one at a time)…`;
            if (s === 'building' && p && p.finished) return `${u}: downloaded ✓ — Kaggle is saving it (a few minutes for big files)…`;
            return `${u}: ${{ ready: 'model saved on Kaggle ✓', building: 'Kaggle is starting a free CPU session to download it…', skipped: 'too big to cache — downloads at each start instead', failed: `cache failed${info[u] && info[u].error ? ` (${info[u].error})` : ''} — the model downloads at each start instead`, none: 'not started' }[s] || s}`;
          };
          while (pending.size && this.d.now() < deadline) {
            for (const u of [...pending]) {
              const r = await this.d.kaggleCache(u, entry).catch((e) => ({ status: 'waiting', error: e.message }));
              info[u] = typeof r === 'string' ? { status: r } : r || { status: 'failed' };
              state[u] = info[u].status;
              if (!['building', 'waiting', 'queued'].includes(state[u])) pending.delete(u);
            }
            const ps = Object.values(info).map((x) => x.progress && x.progress.percent).filter((x) => x != null);
            st.s.progress = ps.length ? Math.min(...ps) : null;
            st.note(Object.keys(state).map(line).join('\n'));
            if (pending.size) {
              check();
              await this.d.sleep(10000);
            }
          }
          st.s.progress = null;
          const vals = Object.values(state);
          st.set(vals.every((v) => v === 'ready') ? 'ok' : 'warn', pending.size ? `${st.s.detail}\nStill downloading in the background — chat works meanwhile, the first reply just takes longer.` : st.s.detail);
          check();
        }
      }

      // 5. Colab accounts: notebook created/updated, runtime online with a GPU
      const readyColab = [];
      for (const g of googleAccts) {
        st = step(`colab-${g.email}`, `Colab · ${g.email}`);
        if (g.needsReconnect) {
          st.set('error', 'Google sign-in expired. Reconnect this account on the Accounts page.');
          results.blocked.push({ id: g.email, why: 'needs reconnect' });
          continue;
        }
        let info = this.d.bridgeInfo(g.email);
        if (!info) {
          st.note('Creating the Colab bridge notebook in your Drive…');
          info = await this.d.bridgeSetup(g.email);
          st.fix('Created the Colab bridge notebook.');
        }
        let hb = this.d.heartbeat(g.email) || {};
        if (hb.state === 'online' && hb.bridge_version && this.d.bridgeVersion && hb.bridge_version !== this.d.bridgeVersion) {
          st.note('The running notebook is outdated — updating it…');
          await this.d.bridgeSetup(g.email);
          st.fix(`Updated the notebook to bridge ${this.d.bridgeVersion}.`);
          hb = { state: 'stale' };
        }
        if (hb.state !== 'online') {
          await this.d.openNotebook(g.email);
          st.note('Opened the notebook in your browser. Click Runtime → Run all there (Google requires a person to start Colab). Waiting for it…');
          const until = this.d.now() + this.colabWaitMs;
          while (this.d.now() < until) {
            check();
            await this.d.sleep(5000);
            hb = this.d.heartbeat(g.email) || {};
            if (hb.state === 'online' && (!this.d.bridgeVersion || !hb.bridge_version || hb.bridge_version === this.d.bridgeVersion)) break;
          }
        }
        if (hb.state !== 'online') {
          st.set('warn', `The runtime didn't start within ${Math.round(this.colabWaitMs / 60000)} minutes. ${advice('offline', 'colab')} You can run setup again later.`);
          results.blocked.push({ id: g.email, why: 'runtime not started' });
          continue;
        }
        if (!hb.gpu) {
          st.set('error', `The runtime has no GPU. ${advice('no_gpu', 'colab')}`);
          results.blocked.push({ id: g.email, why: 'no GPU' });
          continue;
        }
        if (entry.needGb && entry.needGb > COLAB_GB) {
          st.set('warn', `Online with ${hb.gpu}, but ${entry.id} needs ${entry.needGb} GB — more than a Colab T4. It will run on Kaggle; pick a smaller model to use Colab too.`);
          continue;
        }
        st.set('ok', `Online with ${hb.gpu}.`);
        readyColab.push(g.email);
      }
      check();

      // 6. Real test chat on every usable account, with automatic fixes
      const testIds = [...readyColab, ...this.d.kaggleAccounts().filter((k) => providers.includes('kaggle') && !results.blocked.some((b) => b.id === k.id) && (!entry.needGb || entry.needGb <= KAGGLE_GB)).map((k) => k.id)];
      let files = null;
      for (const id of testIds) {
        const provider = id.startsWith('kaggle:') ? 'kaggle' : 'colab';
        st = step(`test-${id}`, `Test chat · ${provider === 'kaggle' ? id.replace('kaggle:', 'Kaggle ') : id}`);
        st.note(provider === 'kaggle' ? 'Starting a Kaggle GPU machine, installing the AI libraries and loading the model (first time takes a few minutes)…' : 'Installing the AI libraries and loading the model onto the GPU (first time takes a few minutes)…');
        let fresh = false;
        let ok = false;
        for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
          check();
          let lastStage = 0;
          const onStage = (sg) => {
            // live stage of the GPU job: "Downloading the model · 45%", "Loading onto the GPU", …
            if (!sg || Date.now() - lastStage < 1000) return;
            lastStage = Date.now();
            st.s.progress = sg.progress != null && sg.progress < 100 ? sg.progress : null;
            st.note(`${sg.stage}${sg.detail ? ` — ${sg.detail}` : ''}${attempt > 1 ? ` (try ${attempt})` : ''}`);
          };
          const r = await this.d.testChat({ account: id, entry, fresh, onStage }).catch((e) => ({ ok: false, error: e.message }));
          st.s.progress = null;
          if (r.ok && r.text) {
            ok = true;
            const speed = r.tokensPerSecond ? `${r.tokensPerSecond} tokens/s` : `${Math.round(r.ms / 1000)} s`;
            st.set(st.s.fixes.length ? 'fixed' : 'ok', `Answered “${String(r.text).slice(0, 60)}” · ${speed}`);
            results.ready.push({ id, speed: r.tokensPerSecond || null });
            break;
          }
          const kind = classify(r.error);
          if (attempt === 3) break;
          if (kind === 'oom' || kind === 'crash' || kind === 'library' || kind === 'unknown') {
            if (kind === 'oom' && fresh) {
              // still out of memory in a clean process: use a smaller file of the same model
              files = files || (await this.d.hubFiles(entry.repo).catch(() => []));
              const smaller = smallerFile(files, { needGb: entry.needGb || 99 });
              if (!smaller) break;
              entry = { ...entry, file: smaller.file, needGb: smaller.needGb, quant: smaller.quant };
              entry.id = await this.d.addModel(entry);
              st.fix(`Out of GPU memory: switched to the smaller ${smaller.quant || 'file'} (${smaller.needGb} GB).`);
            } else {
              fresh = true;
              st.fix(kind === 'library' ? 'Library problem: reinstalling in a fresh GPU process.' : kind === 'oom' ? 'Out of GPU memory: restarting the GPU process to free it.' : 'Restarting the GPU process and trying again.');
            }
            continue;
          }
          if (kind === 'offline' && provider === 'colab') {
            await this.d.openNotebook(id);
            st.fix('Runtime went offline: reopened the notebook — click Run all.');
            await this.d.sleep(30000);
            continue;
          }
          st.set('error', `${String(r.error || 'Failed').slice(0, 300)}${advice(kind, provider) ? `\n→ ${advice(kind, provider)}` : ''}`);
          break;
        }
        if (!ok) {
          if (st.s.status === 'running') st.set('error', 'The test chat failed after automatic fixes. See Activity / History for the log.');
          results.blocked.push({ id, why: 'test chat failed' });
        }
      }

      // 7. Save the configuration
      st = step('apply', 'Save settings for fast chat');
      const accountIds = results.ready.map((r) => r.id);
      await this.d.apply({ modelId: entry.id, accountIds, providers });
      st.set(accountIds.length ? 'ok' : 'warn', accountIds.length ? `Chat uses ${entry.id} on ${accountIds.length} account(s); the model loads automatically whenever a runtime starts, and the next account is prepared at 90%.` : 'Nothing passed the test yet, so no account was switched on. Fix the items above and run setup again.');
    })();
    try {
      await this.running;
    } catch (e) {
      if (!e.cancelled) {
        const last = steps[steps.length - 1];
        if (last && last.status === 'running') {
          last.status = 'error';
          last.detail = e.message;
        } else steps.push({ id: 'error', title: 'Setup', status: 'error', detail: e.message, fixes: [] });
      } else {
        const last = steps[steps.length - 1];
        if (last && last.status === 'running') {
          last.status = 'warn';
          last.detail = 'Stopped.';
        }
      }
      emit();
    } finally {
      this.running = null;
    }
    const ok = results.ready.length > 0;
    return { ok, steps, ready: results.ready, blocked: results.blocked, fixes: steps.reduce((a, s) => a + s.fixes.length, 0) };
  }
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

module.exports = { Setup, classify, pickFile, smallerFile, targetGb, CANDIDATES, COLAB_GB, KAGGLE_GB };
