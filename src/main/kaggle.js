'use strict';
// Kaggle accounts as GPU runtimes.
//
// Kaggle's public API (the one the official `kaggle` CLI / kagglesdk uses) can start a private GPU
// script by itself, so — unlike Colab — no one has to click "Run all". Each job:
//   1. SaveKernel pushes a new version of a private script "colab-connect-runner" with the job embedded
//      (code, pip packages, small input files) and a GPU machine shape → Kaggle runs it.
//   2. GetKernelSessionStatus is polled until it completes.
//   3. ListKernelSessionOutput lists /kaggle/working; we download cc_result.json, cc_log.txt and outputs/*.
// GetAcceleratorQuotaStatistics returns the real weekly GPU quota (used / allowed / refresh time),
// which drives the dashboards and automatic switching.
//
// Transport: POST https://api.kaggle.com/v1/<service>/<method> with a JSON body.
// Auth: new API tokens → "Authorization: Bearer <token>"; classic kaggle.json → HTTP Basic username:key.

const fs = require('fs');
const path = require('path');

const API = 'https://api.kaggle.com/v1';
const KERNELS = 'kernels.KernelsApiService';
const RUNNER_SLUG = 'colab-connect-runner';
const RUNNER_TITLE = 'Colab Connect Runner';
// the app's notebooks: always checked when listing an account's sessions
const ALWAYS_CHECK = ['cc-live-engine', 'cc-live-p100', RUNNER_SLUG, 'cc-libs-v1', 'cc-gpu-test'];
const isAppSlug = (slug) => /^(cc-|colab-connect-)/.test(String(slug || ''));
const MAX_INPUT_BYTES = 700 * 1024; // embedded (base64) in the script source, which Kaggle limits to 1 MB
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
/** Kaggle's answer when an account already runs its 2 GPU sessions. */
const SESSIONS_FULL = /session count|maximum .*session|too many .*session/i;

const MACHINES = [
  { id: 'NvidiaTeslaT4', label: 'GPU T4 ×2', gpu: 'Tesla T4 ×2' },
  { id: 'NvidiaL4', label: 'GPU L4 (if your account has access)', gpu: 'NVIDIA L4' },
  { id: 'NvidiaTeslaP100', label: 'GPU P100 (16 GB; often free when T4s are busy)', gpu: 'Tesla P100' },
];

class KaggleError extends Error {
  constructor(message, status, kind) {
    super(message);
    this.status = status;
    this.kind = kind; // 'auth' | 'quota' | 'phone' | 'other'
  }
}

/** Accepts kaggle.json content, or a bare API token. */
function parseCredentials(input, username) {
  const text = String(input || '').trim();
  if (!text) throw new Error('Paste an API token or import kaggle.json.');
  if (text.startsWith('{')) {
    let j;
    try {
      j = JSON.parse(text);
    } catch (_) {
      throw new Error('That kaggle.json is not valid JSON.');
    }
    if (!j.username || !j.key) throw new Error('kaggle.json must contain "username" and "key".');
    return { username: String(j.username).trim(), key: String(j.key).trim(), token: null };
  }
  const u = String(username || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(u)) throw new Error('Enter your Kaggle username (shown on your Kaggle profile URL).');
  if (/\s/.test(text) || text.length < 16) throw new Error('That does not look like a Kaggle API token.');
  return { username: u, key: null, token: text };
}

/**
 * Several Kaggle credentials at once, from one file or pasted text. Accepts:
 *   - one kaggle.json object, an array of them, or several objects one after another
 *   - lines "username:key", "username,key" or "username token" (a header line "username,key" is skipped)
 * Returns [{ input, username, label }] ready for parseCredentials(input, username), plus the lines it could not read.
 */
function splitCredentials(text) {
  const src = String(text || '').trim();
  const out = [];
  const bad = [];
  if (!src) return { items: out, bad };
  const fromObj = (j) => {
    if (j && j.username && (j.key || j.token)) out.push(j.key ? { input: JSON.stringify({ username: j.username, key: j.key }), username: '', label: String(j.username) } : { input: String(j.token), username: String(j.username), label: String(j.username) });
    else bad.push(JSON.stringify(j).slice(0, 60));
  };
  if (src.startsWith('[')) {
    try {
      const arr = JSON.parse(src);
      if (Array.isArray(arr)) {
        arr.forEach(fromObj);
        return { items: out, bad };
      }
    } catch (_) {
      /* fall through */
    }
  }
  if (src.startsWith('{')) {
    // one object, or several objects back to back ({..}{..} or one per line)
    const objs = src.match(/\{[^{}]*\}/g) || [];
    for (const o of objs) {
      try {
        fromObj(JSON.parse(o));
      } catch (_) {
        bad.push(o.slice(0, 60));
      }
    }
    return { items: out, bad };
  }
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z0-9_-]{1,64})\s*[:,;\t ]\s*(\S{16,})$/.exec(line);
    if (!m) {
      if (!/^username\b/i.test(line)) bad.push(line.slice(0, 60));
      continue;
    }
    // classic keys are 32 hex characters; anything else is a new-style API token
    if (/^[0-9a-f]{32}$/i.test(m[2])) out.push({ input: JSON.stringify({ username: m[1], key: m[2] }), username: '', label: m[1] });
    else out.push({ input: m[2], username: m[1], label: m[1] });
  }
  return { items: out, bad };
}

/** Protobuf JSON durations arrive as "123.4s"; also accept numbers, "hh:mm:ss" and {seconds, nanos}. */
function parseDuration(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'object') return Number(v.seconds || 0) + Number(v.nanos || 0) / 1e9;
  const s = String(v).trim();
  let m = /^(-?\d+(?:\.\d+)?)s$/.exec(s);
  if (m) return Number(m[1]);
  m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(s);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const STATUS_BY_NUMBER = ['queued', 'running', 'complete', 'error', 'cancel_requested', 'cancel_acknowledged', 'new_script'];
function parseStatus(v) {
  // proto3 JSON leaves out fields that have their default value, and QUEUED is enum value 0:
  // a missing status therefore means "queued", not "finished".
  if (v === undefined || v === null || v === '') return 'queued';
  if (typeof v === 'number') return STATUS_BY_NUMBER[v] || 'unknown';
  const s = String(v || '').toLowerCase().replace(/^kernel_worker_status_/, '');
  for (const k of STATUS_BY_NUMBER) if (s === k || s === k.replace('_', '')) return k;
  if (s.includes('cancel')) return 'cancel_acknowledged';
  return s || 'unknown';
}

function normalizeQuota(j) {
  const q = (x) =>
    x
      ? {
          usedSec: parseDuration(x.timeUsed) || 0,
          reservedSec: parseDuration(x.timeReserved) || 0,
          allowedSec: parseDuration(x.totalTimeAllowed) || 0,
          payToScale: !!x.isPayToScaleEnabled,
        }
      : null;
  const refresh = j && j.quotaRefreshTime ? Date.parse(typeof j.quotaRefreshTime === 'string' ? j.quotaRefreshTime : new Date(Number(j.quotaRefreshTime.seconds || 0) * 1000).toISOString()) : null;
  const gpu = q(j && j.gpuQuota);
  return {
    gpu,
    tpu: q(j && j.tpuQuota),
    refreshAt: Number.isFinite(refresh) ? refresh : null,
    remainingSec: gpu ? Math.max(0, gpu.allowedSec - gpu.usedSec - gpu.reservedSec) : null,
    checkedAt: Date.now(),
  };
}

function classifyKaggleMessage(msg) {
  const m = String(msg || '');
  if (/phone|verif/i.test(m)) return 'phone';
  if (/quota|accelerator.*(limit|exceed|unavailable)|exceeded.*(gpu|weekly)|out of gpu/i.test(m)) return 'quota';
  if (/unauthori[sz]ed|forbidden|invalid.*(token|credential|key)|401|403/i.test(m)) return 'auth';
  return 'other';
}

/**
 * Kaggle rate-limits its API per account ("Too many requests", HTTP 429). Every request of an account
 * goes through one gate: at most one call per `minGapMs`, and after a 429 the account waits with an
 * increasing back-off (10 s, 20 s, 40 s … 2 min, or Kaggle's Retry-After) before trying again.
 */
const gates = new Map(); // username -> { next, until, fails, chain }
function gateFor(username) {
  if (!gates.has(username)) gates.set(username, { next: 0, until: 0, fails: 0, chain: Promise.resolve() });
  return gates.get(username);
}
async function throttle(username) {
  const g = gateFor(username);
  if (g.until > Date.now()) {
    // paused by Kaggle: fail fast (waiting here would pile up calls that all fire when the pause ends)
    throw new KaggleError(`Kaggle has paused API access for this account; continuing in ${Math.ceil((g.until - Date.now()) / 1000)} s.`, 429, 'rate');
  }
  const turn = g.chain.then(async () => {
    const wait = g.next - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    g.next = Date.now() + KaggleClient.minGapMs;
  });
  g.chain = turn.catch(() => {});
  return turn;
}
function rateLimited(username, retryAfterSec) {
  const g = gateFor(username);
  g.fails += 1;
  const backoff = retryAfterSec > 0 ? retryAfterSec * 1000 : Math.min(120_000, 10_000 * 2 ** (g.fails - 1));
  g.until = Date.now() + backoff;
  if (backoff >= 60_000) pauseListeners.forEach((fn) => fn(username, g.until)); // long pauses survive restarts
  return backoff;
}
const pauseListeners = new Set();
/** Restores a pause that Kaggle set before the app restarted. */
function restorePause(username, until) {
  if (until > Date.now()) gateFor(username).until = until;
}
/** Seconds this account must still wait because of a rate limit (0 = free). */
function rateLimitWait(username) {
  const g = gates.get(username);
  return g ? Math.max(0, Math.ceil((g.until - Date.now()) / 1000)) : 0;
}

class KaggleClient {
  constructor(creds, fetchImpl = (...a) => fetch(...a)) {
    this.creds = creds;
    this.fetch = fetchImpl;
  }

  get username() {
    return this.creds.username;
  }

  authHeader() {
    if (this.creds.token) return `Bearer ${this.creds.token}`;
    return `Basic ${Buffer.from(`${this.creds.username}:${this.creds.key}`).toString('base64')}`;
  }

  async call(method, body = {}, service = KERNELS) {
    await throttle(this.username);
    let res;
    try {
      res = await this.fetch(`${API}/${service}/${method}`, {
        method: 'POST',
        headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json', 'User-Agent': 'colab-connect/1.5 (kaggle-api compatible)' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new KaggleError(`Could not reach Kaggle: ${e.message}`, 0, 'other');
    }
    const text = await res.text();
    let j = {};
    try {
      j = text ? JSON.parse(text) : {};
    } catch (_) {
      j = { message: text.slice(0, 300) };
    }
    if (!res.ok) {
      // Kaggle errors look like {"error":{"code":401,"message":"Unauthenticated","status":"UNAUTHENTICATED"}}
      const msg = (j.error && typeof j.error === 'object' ? j.error.message : j.error) || j.message || `Kaggle API error (HTTP ${res.status})`;
      if (res.status === 429 || /too many requests/i.test(msg)) {
        const ms = rateLimited(this.username, Number(res.headers && res.headers.get && res.headers.get('retry-after')) || 0);
        throw new KaggleError(`Kaggle is limiting requests from this account; retrying in ${Math.round(ms / 1000)} s.`, 429, 'rate');
      }
      // a refused key looks like "Unauthenticated" or "Permission 'users.get' was denied"
      if (res.status === 401 || /'users\.get' was denied/i.test(msg)) throw new KaggleError(`Kaggle does not accept the key of “${this.username}” any more. Sign in at kaggle.com to check the account, then create a new key there (Settings → API) and import it here.`, res.status, 'auth');
      throw new KaggleError(msg, res.status, res.status === 401 || res.status === 403 ? 'auth' : classifyKaggleMessage(msg));
    }
    gateFor(this.username).fails = 0;
    return j;
  }

  async quota() {
    return normalizeQuota(await this.call('GetAcceleratorQuotaStatistics', {}));
  }

  async push({ text, machineShape, timeoutSec, slug = RUNNER_SLUG, title = RUNNER_TITLE, kernelSources = [] }) {
    const r = await this.call('SaveKernel', {
      slug: `${this.username}/${slug}`,
      newTitle: title,
      text,
      language: 'python',
      kernelType: 'script',
      isPrivate: true,
      enableInternet: true,
      ...(machineShape ? { machineShape } : {}), // no machine shape = CPU session (uses no GPU quota)
      datasetDataSources: [],
      kernelDataSources: kernelSources, // outputs of other notebooks, mounted under /kaggle/input
      competitionDataSources: [],
      modelDataSources: [],
      categoryIds: [],
      ...(timeoutSec ? { sessionTimeoutSeconds: timeoutSec } : {}),
    });
    if (r.error) throw new KaggleError(`Kaggle refused the job: ${r.error}`, 400, classifyKaggleMessage(r.error));
    return { ref: r.ref, url: r.url, versionNumber: r.versionNumber, kernelId: r.kernelId };
  }

  async status(slug = RUNNER_SLUG) {
    const r = await this.call('GetKernelSessionStatus', { userName: this.username, kernelSlug: slug });
    return { status: parseStatus(r.status), failureMessage: r.failureMessage || null };
  }

  /**
   * Every queued or running session on this account (the app's own and yours), newest first, so you can see
   * what holds the account's 2 GPU sessions and cancel it. Checks notebooks run in the last day plus the
   * app's live, runner and library notebooks (a queued version keeps the time of its last real run).
   */
  async activeSessions({ now = Date.now(), max = 8 } = {}) {
    let r;
    try {
      r = await this.call('ListKernels', { user: this.username, pageSize: 50, page: 1, sortBy: 'dateRun' });
    } catch (e) {
      if (e.kind === 'rate' || e.kind === 'auth') throw e;
      r = await this.call('ListKernels', { user: this.username, pageSize: 50, page: 1 });
    }
    const mine = (ref) => String(ref || '').split('/')[0].toLowerCase() === this.username.toLowerCase();
    const list = (r.kernels || r.items || [])
      .filter((k) => k && mine(k.ref))
      .map((k) => ({ ref: String(k.ref), slug: String(k.ref).split('/')[1], title: k.title || String(k.ref).split('/')[1], lastRun: Date.parse(k.lastRunTime || '') || 0 }))
      .filter((k) => now - k.lastRun < 24 * 3600_000 || ALWAYS_CHECK.includes(k.slug))
      .sort((a, b) => b.lastRun - a.lastRun)
      .slice(0, max);
    const out = [];
    for (const k of list) {
      const st = await this.call('GetKernelSessionStatus', { userName: this.username, kernelSlug: k.slug }).catch((e) => {
        if (e.kind === 'rate') throw e;
        return null;
      });
      if (!st) continue;
      const status = parseStatus(st.status);
      if (!['queued', 'running', 'cancel_requested'].includes(status)) continue;
      out.push({ slug: k.slug, title: k.title, status, app: isAppSlug(k.slug), url: `https://www.kaggle.com/code/${this.username}/${k.slug}` });
    }
    return out;
  }

  /**
   * Cancels a queued or running session. Kaggle allows this only for some credentials: when it refuses
   * ({denied: true}) the notebook's page on kaggle.com has a Cancel button.
   */
  async cancelSession(slug) {
    try {
      await this.call('CancelKernelSession', { userName: this.username, kernelSlug: String(slug) });
      return { cancelled: true };
    } catch (e) {
      if (e.status === 403 || e.kind === 'auth' || /permission|denied/i.test(e.message)) return { cancelled: false, denied: true, url: `https://www.kaggle.com/code/${this.username}/${slug}` };
      throw e;
    }
  }

  /**
   * The user's own notebooks that are running or queued right now (outside Colab Connect), for the GPU scan.
   * Lists the account's most recently run notebooks and asks the status of the newest few (run in the last
   * 12 h), skipping Colab Connect's own notebooks. Keeps API calls low: 1 list + at most `max` status calls.
   */
  async otherSessions({ max = 3, now = Date.now() } = {}) {
    let r;
    try {
      r = await this.call('ListKernels', { group: 'KERNELS_LIST_GROUP_PROFILE', user: this.username, sortBy: 'KERNELS_LIST_SORT_TYPE_DATE_RUN', pageSize: 10, page: 1 });
    } catch (e) {
      if (e.kind === 'rate' || e.kind === 'auth') throw e;
      r = await this.call('ListKernels', { user: this.username, pageSize: 20, page: 1 }); // older API shape
    }
    const list = (r.kernels || r.items || [])
      .map((k) => ({ ref: String(k.ref || ''), title: k.title || '', lastRun: Date.parse(k.lastRunTime || '') || 0 }))
      .filter((k) => k.ref.includes('/') && !/\/(colab-connect-|cc-libs-|cc-model-|cc-gpu-test)/.test(k.ref) && (!k.lastRun || now - k.lastRun < 12 * 3600_000))
      .sort((a, b) => b.lastRun - a.lastRun)
      .slice(0, max);
    const out = [];
    for (const k of list) {
      const [owner, slug] = k.ref.split('/');
      if (owner.toLowerCase() !== this.username.toLowerCase()) continue;
      const st = await this.call('GetKernelSessionStatus', { userName: owner, kernelSlug: slug }).catch((e) => {
        if (e.kind === 'rate') throw e;
        return null;
      });
      // an empty answer would read as "queued" (enum 0); for someone else's notebook treat it as unknown, not busy
      if (st) out.push({ ref: k.ref, title: k.title, status: st.status == null || st.status === '' ? 'unknown' : parseStatus(st.status) });
    }
    return out;
  }

  /**
   * Live log of the running session (GetKernelSessionLogsStream: server-sent events while the session
   * runs). Reads what is available for up to ~2.5 s, then returns the text so far.
   */
  async liveLog(slug = RUNNER_SLUG, maxMs = 2500) {
    if (rateLimitWait(this.username) > 0) return '';
    await throttle(this.username).catch(() => null);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), maxMs);
    let res;
    try {
      res = await this.fetch(`${API}/${KERNELS}/GetKernelSessionLogsStream`, {
        method: 'POST',
        headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
        body: JSON.stringify({ userName: this.username, kernelSlug: slug }),
        signal: ctrl.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      if (ctrl.signal.aborted) return '';
      throw new KaggleError(`Live log unavailable: ${e.message}`, 0, 'other');
    }
    if (!res.ok) {
      clearTimeout(timer);
      if (res.status === 429) {
        rateLimited(this.username, 0);
        return '';
      }
      throw new KaggleError(`Live log unavailable (HTTP ${res.status})`, res.status, 'other');
    }
    let raw = '';
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    // Each read races its own deadline, so an open stream (session still running) can never hang us.
    const deadline = new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), maxMs));
    try {
      for (;;) {
        const r = await Promise.race([reader.read(), deadline]);
        if (r.timeout || r.done) break;
        raw += dec.decode(r.value, { stream: true });
        if (raw.length > 4_000_000 || /END_OF_LOG/.test(raw)) break;
      }
    } catch (_) {
      /* stream aborted: keep what arrived */
    } finally {
      clearTimeout(timer);
      reader.cancel().catch(() => {});
    }
    return parseLogStream(raw);
  }

  async outputs(slug = RUNNER_SLUG) {
    const files = [];
    let pageToken;
    let log = '';
    for (let i = 0; i < 10; i++) {
      const r = await this.call('ListKernelSessionOutput', { userName: this.username, kernelSlug: slug, pageSize: 200, ...(pageToken ? { pageToken } : {}) });
      files.push(...(r.files || []));
      if (r.log) log = r.log;
      pageToken = r.nextPageToken;
      if (!pageToken) break;
    }
    return { files, log };
  }

  async download(url) {
    let res = await this.fetch(url);
    if (res.status === 401 || res.status === 403) res = await this.fetch(url, { headers: { Authorization: this.authHeader() } });
    if (!res.ok) throw new KaggleError(`Could not download a Kaggle output file (HTTP ${res.status}).`, res.status, 'other');
    return Buffer.from(await res.arrayBuffer());
  }
}
// One request per second per account (tests run without the gap).
KaggleClient.minGapMs = process.env.NODE_TEST_CONTEXT ? 0 : 1000;

/**
 * Model cache: a CPU-only Kaggle notebook (uses no GPU quota) that downloads a GGUF model and the
 * llama.cpp wheel into its output. GPU jobs then attach that output (kernelDataSources), so Kaggle
 * mounts the files instead of downloading 5–16 GB again for every request.
 */
const CACHE_MAX_BYTES = 18.5e9; // a notebook's output is limited to about 20 GB
const cacheKey = (hf, file) => require('crypto').createHash('sha1').update(`${hf}/${file}`).digest('hex').slice(0, 10);
const cacheSlug = (key) => `cc-model-${key}`;
const cacheTitle = (key) => `CC Model ${key}`; // Kaggle derives the slug "cc-model-<key>" from this title

const LIBS = { kind: 'libs' };
const keyOf = (g) => (g && g.kind === 'libs' ? 'libs-v1' : cacheKey(g.hf, g.file));

function splitParts(file) {
  const m = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(file);
  if (!m) return [file];
  return Array.from({ length: Number(m[2]) }, (_, i) => file.replace(/-\d{5}-of-\d{5}\.gguf$/i, `-${String(i + 1).padStart(5, '0')}-of-${m[2]}.gguf`));
}

function buildCacheScript(hf, file) {
  const payload = Buffer.from(JSON.stringify({ repo: hf, files: splitParts(file) }), 'utf8').toString('base64');
  return `# Colab Connect model cache - keeps a model on Kaggle so GPU jobs don't download it every time. Safe to delete.
import os, sys, json, time, base64, subprocess
C = json.loads(base64.b64decode("${payload}").decode("utf-8"))
W = "/kaggle/working"
os.makedirs(os.path.join(W, "wheels"), exist_ok=True)
r = subprocess.run([sys.executable, "-m", "pip", "download", "-q", "--no-deps", "--only-binary=llama-cpp-python", "-d", os.path.join(W, "wheels"),
                    "llama-cpp-python", "--extra-index-url", "https://abetlen.github.io/llama-cpp-python/whl/cu124"])
print("llama.cpp wheel cached:", r.returncode == 0, flush=True)
import requests
M = os.path.join(W, "model")
os.makedirs(M, exist_ok=True)
base = "https://huggingface.co/%s/resolve/main/" % C["repo"]
sizes = {}
for f in C["files"]:
    try:
        sizes[f] = int(requests.head(base + f, allow_redirects=True, timeout=60).headers.get("content-length") or 0)
    except Exception:
        sizes[f] = 0
total = sum(sizes.values())
print("@@P@@" + json.dumps({"done": 0, "total": total, "bps": 0}), flush=True)
done, t0, last = 0, time.time(), 0
for f in C["files"]:
    dest = os.path.join(M, os.path.basename(f))
    for attempt in range(4):
        try:
            got = 0
            with requests.get(base + f, stream=True, allow_redirects=True, timeout=120) as resp:
                resp.raise_for_status()
                with open(dest, "wb") as out:
                    for chunk in resp.iter_content(chunk_size=8 << 20):
                        out.write(chunk)
                        got += len(chunk)
                        now = time.time()
                        if now - last > 2:
                            last = now
                            print("@@P@@" + json.dumps({"file": os.path.basename(f), "done": done + got, "total": total, "bps": int((done + got) / max(0.5, now - t0))}), flush=True)
            if sizes[f] and os.path.getsize(dest) != sizes[f]:
                raise IOError("incomplete download (%d of %d bytes)" % (os.path.getsize(dest), sizes[f]))
            break
        except Exception as e:
            print("Download problem (%s), retrying..." % str(e)[:200], flush=True)
            time.sleep(5 * (attempt + 1))
    else:
        raise SystemExit("Could not download " + f)
    done += os.path.getsize(dest)
    print("cached", dest, round(os.path.getsize(dest) / 1e9, 2), "GB", flush=True)
print("@@P@@" + json.dumps({"done": done, "total": total or done, "bps": 0, "finished": True}), flush=True)
json.dump({"repo": C["repo"], "files": C["files"], "bytes": done, "at": time.time()}, open(os.path.join(W, "cc_cache.json"), "w"))
print("Model cache ready.")
`;
}

/**
 * Saved AI libraries: a one-time CPU notebook that installs llama.cpp (CUDA build) into its output folder
 * "pylib". GPU jobs attach it and put it on sys.path, so a fresh Kaggle machine needs no pip install.
 */
const LIBS_KEY = 'libs-v1';
const LIBS_SLUG = 'cc-libs-v1';
const LIBS_TITLE = 'CC Libs v1'; // Kaggle derives the slug "cc-libs-v1" from this title
function buildLibsScript() {
  return `# Colab Connect saved libraries - llama.cpp installed once so GPU jobs start without installing it. Safe to delete.
import os, sys, json, time, subprocess
W = "/kaggle/working"
T = os.path.join(W, "pylib")
os.makedirs(T, exist_ok=True)
t0 = time.time()
r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-deps", "--target", T, "--only-binary=llama-cpp-python", "--prefer-binary",
                    "llama-cpp-python", "diskcache", "--extra-index-url", "https://abetlen.github.io/llama-cpp-python/whl/cu124"])
if r.returncode != 0:
    raise SystemExit("pip could not install llama-cpp-python")
ver = None
for d in os.listdir(T):
    if d.startswith("llama_cpp_python-") and d.endswith(".dist-info"):
        ver = d[len("llama_cpp_python-"):-len(".dist-info")]
ok = os.path.isfile(os.path.join(T, "llama_cpp", "__init__.py"))
json.dump({"llama_cpp_python": ver, "python": sys.version.split()[0], "ok": ok, "at": time.time()}, open(os.path.join(W, "cc_libs.json"), "w"))
print("Saved llama-cpp-python", ver, "in", round(time.time() - t0), "s; complete:", ok, flush=True)
if not ok:
    raise SystemExit("llama_cpp package missing after install")
`;
}

/** Latest download progress in a log ("@@P@@{json}" lines): {percent, done, total, bps, finished}. */
function lastProgress(log) {
  const lines = String(log || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i].indexOf('@@P@@');
    if (at < 0) continue;
    try {
      const p = JSON.parse(lines[i].slice(at + 5));
      const total = Number(p.total) || 0;
      const done = Number(p.done) || 0;
      return { percent: total ? Math.min(100, Math.floor((done / total) * 100)) : null, done, total, bps: Number(p.bps) || 0, finished: !!p.finished, file: p.file || null };
    } catch (_) {
      /* partial line */
    }
  }
  return null;
}

/** The Python script Kaggle runs for one job. The whole job travels base64-encoded. */
function buildRunnerScript(job) {
  const payload = Buffer.from(JSON.stringify(job), 'utf8').toString('base64');
  return `# Colab Connect job runner - generated by the Colab Connect desktop app. Safe to delete.
import os, sys, json, time, base64, shutil, subprocess, traceback, platform

JOB = json.loads(base64.b64decode("${payload}").decode("utf-8"))
W = "/kaggle/working"
OUT = os.path.join(W, "outputs")
INP = "/kaggle/tmp/cc_inputs"
os.makedirs(OUT, exist_ok=True)
os.makedirs(INP, exist_ok=True)

class _Tee:
    def __init__(self, a, b): self.a, self.b = a, b
    def write(self, s): self.a.write(s); self.b.write(s); self.b.flush()
    def flush(self): self.a.flush(); self.b.flush()
    def isatty(self): return False
_log = open(os.path.join(W, "cc_log.txt"), "w", encoding="utf-8")
sys.stdout = _Tee(sys.stdout, _log)
sys.stderr = _Tee(sys.stderr, _log)

def _gpu():
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=20)
        rows = [x.split(",") for x in r.stdout.strip().splitlines() if x.strip()]
        if rows:
            return {"gpu": rows[0][0].strip() + (" x%d" % len(rows) if len(rows) > 1 else ""), "gpu_count": len(rows), "gpu_mem_total_mb": int(float(rows[0][1]))}
    except Exception:
        pass
    return {}

result = {"id": JOB["id"], "status": "running", "started_at": time.time(), "python": platform.python_version()}
result.update(_gpu())
print("Colab Connect job %s on Kaggle - GPU: %s" % (JOB["id"], result.get("gpu", "none")), flush=True)

try:
    for f in JOB.get("inputs", []):
        with open(os.path.join(INP, os.path.basename(f["name"])), "wb") as fh:
            fh.write(base64.b64decode(f["data"]))
    if JOB.get("require_gpu") and not result.get("gpu"):
        raise RuntimeError("No CUDA GPUs are available on this Kaggle session (weekly GPU quota used up, or the account is not phone-verified).")
    reqs = [r for r in JOB.get("requirements", []) if r.strip()]
    if reqs:
        print("[colab-connect] pip install " + " ".join(reqs), flush=True)
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q"] + reqs)
    ns = {"__name__": "__main__", "OUTPUT_DIR": OUT, "INPUT_DIR": INP, "JOB_ID": JOB["id"]}
    os.chdir(W)
    exec(compile(JOB["code"], "job_" + JOB["id"] + ".py", "exec"), ns)
    result["status"] = "done"
except SystemExit as e:
    result["status"] = "done" if e.code in (None, 0) else "error"
    if result["status"] == "error":
        result["error"] = "Job exited with code %s" % (e.code,)
except BaseException:
    traceback.print_exc()
    result["status"] = "error"
    result["error"] = traceback.format_exc()[-6000:]
result["finished_at"] = time.time()
sys.stdout.flush()
with open(os.path.join(W, "cc_result.json"), "w") as fh:
    json.dump(result, fh)
print("Colab Connect: %s in %.1fs" % (result["status"], result["finished_at"] - result["started_at"]), flush=True)
`;
}

function inputsPayload(paths) {
  let total = 0;
  const out = [];
  for (const p of paths || []) {
    const buf = fs.readFileSync(p);
    total += buf.length;
    if (total > MAX_INPUT_BYTES) {
      const e = new Error(`Input files are larger than ${MAX_INPUT_BYTES / 1048576} MB, which Kaggle jobs can't carry.`);
      e.code = 'kaggle_inputs_too_big';
      throw e;
    }
    out.push({ name: path.basename(p), data: buf.toString('base64') });
  }
  return out;
}

const inputsSize = (paths) => (paths || []).reduce((n, p) => n + (fs.existsSync(p) ? fs.statSync(p).size : 0), 0);

/** Encrypted list of Kaggle credentials (same DPAPI store technique as Google tokens). */
class KaggleStore {
  constructor(tokenStore) {
    this.tokenStore = tokenStore;
    const d = tokenStore.load();
    this.data = d && Array.isArray(d.accounts) ? d : { accounts: [] };
  }
  list() {
    return this.data.accounts;
  }
  get(username) {
    return this.data.accounts.find((a) => a.username.toLowerCase() === String(username).toLowerCase()) || null;
  }
  upsert(acct) {
    const i = this.data.accounts.findIndex((a) => a.username.toLowerCase() === acct.username.toLowerCase());
    if (i >= 0) this.data.accounts[i] = { ...this.data.accounts[i], ...acct };
    else this.data.accounts.push({ addedAt: Date.now(), machineShape: MACHINES[0].id, ...acct });
    this.save();
    return this.get(acct.username);
  }
  remove(username) {
    this.data.accounts = this.data.accounts.filter((a) => a.username.toLowerCase() !== String(username).toLowerCase());
    this.save();
  }
  save() {
    if (this.data.accounts.length) this.tokenStore.save(this.data);
    else this.tokenStore.clear();
  }
}

const kid = (username) => `kaggle:${username}`;
const isKaggleId = (id) => typeof id === 'string' && id.startsWith('kaggle:');
const kname = (id) => String(id).slice('kaggle:'.length);

/**
 * Runs jobs on Kaggle accounts. One job at a time per account (one runner notebook per account).
 * Records keep Kaggle state in rec.kaggle = { phase: 'waiting'|'pushed', pushedAt, sawActive, cancelRequested }.
 */
class KaggleManager {
  constructor({ store, fetchImpl, now = () => Date.now(), onChange = () => {}, sessionTimeoutSec = 2 * 3600, gaps = process.env.NODE_TEST_CONTEXT ? { status: 0, live: 0, cache: 0 } : {} }) {
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.onChange = onChange;
    this.sessionTimeoutSec = sessionTimeoutSec;
    this.info = new Map(); // username -> { quota, status, error, lastGpu, checkedAt, busy }
    this.liveLogs = new Map(); // job id -> live log text of the running Kaggle session
    this.liveLogBusy = new Set();
    this.liveLogOff = false;
    this.cacheProg = new Map(); // "user/key" -> latest download progress of a building cache
    this.cacheWait = new Map(); // username -> { fails, until } after Kaggle refused to start a cache job
    this.cacheCheckAt = new Map(); // "user/key" -> last time Kaggle was asked about it
    // Kaggle punishes too many API calls with a multi-hour lock (HTTP 429 + Retry-After), so stay well below it.
    // Kaggle's long API pauses are saved with the account, so a restart doesn't run straight into them again.
    for (const a of store.list()) if (a.pausedUntil) restorePause(a.username, a.pausedUntil);
    this.onPause = (username, until) => {
      if (this.store.get(username)) {
        this.store.upsert({ username, pausedUntil: until });
        this.onChange();
      }
    };
    pauseListeners.add(this.onPause);
    this.statusGapMs = gaps.status ?? 8000; // how often a running job's status is asked
    this.liveGapMs = gaps.live ?? 6000; // live log (streamed reply / download progress)
    this.cacheGapMs = gaps.cache ?? 30_000; // model caches still downloading
  }

  client(username) {
    const a = this.store.get(username);
    if (!a) throw new Error(`Kaggle account ${username} is not added.`);
    return new KaggleClient({ username: a.username, key: a.key, token: a.token }, this.fetchImpl);
  }

  /** Validates credentials by reading the quota, then saves them. */
  async add(input, username) {
    const creds = parseCredentials(input, username);
    const c = new KaggleClient(creds, this.fetchImpl);
    let quota;
    try {
      quota = await c.quota();
    } catch (e) {
      if (e.kind === 'auth') throw new Error('Kaggle rejected these credentials. Create a new API token on kaggle.com → Settings → API.');
      throw e;
    }
    const acct = this.store.upsert({ username: creds.username, key: creds.key, token: creds.token });
    this.info.set(acct.username, { ...(this.info.get(acct.username) || {}), quota, status: 'ok', error: null, checkedAt: this.now() });
    this.onChange();
    return this.publicAccount(acct);
  }

  /**
   * Adds several accounts (one file with many credentials, or many kaggle.json files). Each is checked
   * against Kaggle like add(); one bad token doesn't stop the others.
   * @param {string[]} texts  file contents / pasted text
   * @returns {{added: object[], failed: {label: string, error: string}[]}}
   */
  async addMany(texts) {
    const items = [];
    const failed = [];
    for (const t of texts || []) {
      const { items: its, bad } = splitCredentials(t);
      items.push(...its);
      for (const b of bad) failed.push({ label: b, error: 'Not a Kaggle credential (expected kaggle.json or "username:key").' });
    }
    const seen = new Set();
    const added = [];
    for (const it of items) {
      const k = it.label.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      try {
        added.push(await this.add(it.input, it.username));
      } catch (e) {
        failed.push({ label: it.label, error: e.message });
      }
    }
    return { added, failed };
  }

  remove(username) {
    this.store.remove(username);
    this.info.delete(username);
    this.onChange();
  }

  setMachine(username, machineShape) {
    if (!MACHINES.some((m) => m.id === machineShape)) throw new Error('Unknown machine type.');
    const a = this.store.get(username);
    if (!a) throw new Error('Unknown Kaggle account.');
    this.store.upsert({ username: a.username, machineShape });
    this.onChange();
  }

  async refreshQuota(username) {
    const prev = this.info.get(username) || {};
    try {
      const quota = await this.client(username).quota();
      this.info.set(username, { ...prev, quota, status: 'ok', error: null, checkedAt: this.now() });
    } catch (e) {
      if (e.kind === 'rate') return prev; // paused by Kaggle: keep the last known quota
      this.info.set(username, { ...prev, status: e.kind === 'auth' ? 'invalid' : 'error', error: e.message, checkedAt: this.now() });
    }
    return this.info.get(username);
  }

  async refreshAll() {
    await Promise.all(this.store.list().map((a) => this.refreshQuota(a.username)));
    this.onChange();
  }

  publicAccount(a) {
    const inf = this.info.get(a.username) || {};
    const m = MACHINES.find((x) => x.id === a.machineShape) || MACHINES[0];
    return {
      id: kid(a.username),
      provider: 'kaggle',
      username: a.username,
      tokenType: a.token ? 'API token' : 'kaggle.json key',
      machineShape: m.id,
      machineLabel: m.label,
      addedAt: a.addedAt,
      quota: inf.quota || null,
      status: inf.status || 'unknown',
      error: inf.error || null,
      lastGpu: inf.lastGpu || null,
      phoneIssue: !!inf.phoneIssue,
      busy: inf.busy || null,
      caches: Object.entries(a.caches || {}).map(([key, c]) => ({ key, kind: c.kind || 'model', label: c.kind === 'libs' ? 'AI libraries (llama.cpp, installed)' : String(c.file || '').replace(/\.gguf$/i, ''), model: c.kind === 'libs' ? 'llama.cpp' : `${c.hf}/${c.file}`, file: c.file, status: c.status, error: c.error || null, startedAt: c.startedAt || null, progress: c.status === 'building' ? this.cacheProg.get(`${a.username}/${key}`) || null : null })),
      rateLimitedFor: rateLimitWait(a.username),
    };
  }

  accounts() {
    return this.store.list().map((a) => this.publicAccount(a));
  }

  /** Synthetic heartbeat so the scheduler can treat Kaggle like a runtime that starts on demand. */
  heartbeat(username) {
    const p = this.publicAccount(this.store.get(username));
    if (p.status === 'invalid') return { state: 'error', error: p.error };
    if (rateLimitWait(username) > 60) return { state: 'offline', error: 'Kaggle has paused API access for this account for now.', provider: 'kaggle' };
    const full = (this.info.get(username) || {}).sessionsFullAt;
    if (full && this.now() - full < 3 * 60_000) return { state: 'offline', error: 'Both Kaggle GPU sessions of this account are in use.', provider: 'kaggle' };
    if (p.phoneIssue) return { state: 'online', gpu: null, provider: 'kaggle' };
    const m = MACHINES.find((x) => x.id === p.machineShape) || MACHINES[0];
    return { state: 'online', gpu: p.lastGpu || m.gpu, busy: p.busy, provider: 'kaggle', session: `kaggle-${username}` };
  }

  /** Remaining GPU quota is below the safety margin (10 min). */
  quotaExhausted(username) {
    const q = (this.info.get(username) || {}).quota;
    return !!(q && q.gpu && q.gpu.allowedSec > 0 && q.remainingSec < 600);
  }

  setBusy(username, jobId) {
    const inf = this.info.get(username) || {};
    this.info.set(username, { ...inf, busy: jobId });
  }

  /** Creates the local record. The job is pushed by pump() when the account is free. */
  submit(spec, id, username) {
    if (!this.store.get(username)) throw new Error(`Kaggle account ${username} is not added.`);
    if (inputsSize(spec.inputs) > MAX_INPUT_BYTES) {
      const e = new Error('Input files are too large for a Kaggle job (Kaggle allows about 700 KB per job). Use a Colab runtime for big files.');
      e.code = 'kaggle_inputs_too_big';
      throw e;
    }
    return {
      id,
      account: kid(username),
      backend: 'kaggle',
      title: spec.title || 'Untitled job',
      template: spec.template || null,
      status: 'queued',
      createdAt: this.now(),
      code: spec.code,
      requirements: spec.requirements || [],
      inputs: (spec.inputs || []).map((p) => path.basename(p)),
      inputPaths: [...(spec.inputs || [])],
      fresh: !!spec.fresh,
      source: spec.source || { type: 'user' },
      drive: null,
      gguf: spec.ggufModel || null, // lets the job use the Kaggle model cache
      kaggle: { phase: 'waiting' },
    };
  }

  async push(rec, { requireGpu = true } = {}) {
    const username = kname(rec.account);
    const a = this.store.get(username);
    const text = buildRunnerScript({ id: rec.id, code: rec.code, requirements: rec.requirements || [], inputs: inputsPayload(rec.inputPaths), require_gpu: requireGpu });
    // Attach the cached model if this account has one; otherwise start building it for next time.
    let kernelSources = [];
    let cached = false;
    // saved AI libraries: no pip install on the fresh machine
    const libs = await this.cacheReady(username, LIBS).catch(() => null);
    if (libs) kernelSources.push(`${username}/${libs.slug}`);
    else this.ensureCache(username, LIBS, { defer: true }).catch(() => {});
    rec.libsCached = !!libs;
    if (rec.gguf) {
      const c = await this.cacheReady(username, rec.gguf).catch(() => null);
      if (c) {
        kernelSources.push(`${username}/${c.slug}`);
        cached = true;
      } else this.ensureCache(username, rec.gguf, { defer: true }).catch(() => {}); // starts after this job
    }
    const r = await this.client(username).push({ text, machineShape: a.machineShape || MACHINES[0].id, timeoutSec: this.sessionTimeoutSec, kernelSources });
    rec.kaggle = { phase: 'pushed', pushedAt: this.now(), sawActive: false, version: r.versionNumber, url: r.url, cached };
    this.setBusy(username, rec.id);
  }

  /** The cache entry for a model on this account if it finished building, else null. */
  async cacheReady(username, gguf) {
    const a = this.store.get(username);
    const key = keyOf(gguf);
    const c = a && a.caches && a.caches[key];
    if (!c) return null;
    if (c.status === 'ready') return c;
    if (c.status !== 'building') return null;
    // Asked at most every 20 s per model (Kaggle rate-limits); in between the last answer stands.
    const ck = `${username}/${key}`;
    if (this.now() - (this.cacheCheckAt.get(ck) || 0) < this.cacheGapMs) return null;
    this.cacheCheckAt.set(ck, this.now());
    const client = this.client(username);
    const st = await client.status(c.slug);
    if (st.status === 'complete') {
      // Only "ready" if the model file really is in the notebook's output.
      const out = await client.outputs(c.slug).catch(() => null);
      const names = out ? out.files.map((f) => String(f.fileName || f.name || '')) : null;
      const want = c.kind === 'libs' ? ['cc_libs.json'] : splitParts(c.file).map((f) => path.basename(f));
      if (names && names.length && !want.every((w) => names.some((n) => n.endsWith(`model/${w}`) || n.endsWith(`/${w}`) || n === w))) {
        this.setCache(username, key, { ...c, status: 'failed', error: c.kind === 'libs' ? 'The libraries did not install completely.' : 'The model file is missing from the cache (download did not finish).', failedAt: this.now() });
        this.cacheProg.delete(ck);
        this.onChange();
        return null;
      }
      this.setCache(username, key, { ...c, status: 'ready', readyAt: this.now() });
      this.cacheProg.delete(ck);
      this.onChange();
      return { ...c, status: 'ready' };
    }
    if (['error', 'cancel_acknowledged'].includes(st.status) || this.now() - c.startedAt > 3 * 3600_000) {
      this.setCache(username, key, { ...c, status: 'failed', error: st.failureMessage || st.status, failedAt: this.now() });
      this.cacheProg.delete(ck);
      this.onChange();
      return null;
    }
    if (st.status === 'running') {
      const p = lastProgress(await client.liveLog(c.slug, 2500).catch(() => ''));
      if (p) {
        this.cacheProg.set(ck, { ...p, at: this.now() });
        this.onChange();
      }
    }
    return null;
  }

  /**
   * Starts a cache job from the timer. When Kaggle refuses (session limit, rejected key, no internet…) it waits
   * 30 s, 1 min, 2 min … up to 30 min before asking again, instead of every 10 s for every account.
   */
  async startCache(username, what) {
    const w = this.cacheWait.get(username);
    if (w && this.now() < w.until) return null;
    try {
      const r = await this.ensureCache(username, what);
      this.cacheWait.delete(username);
      return r;
    } catch (_) {
      const fails = (w ? w.fails : 0) + 1;
      this.cacheWait.set(username, { fails, until: this.now() + Math.min(30 * 60_000, 30_000 * 2 ** (fails - 1)) });
      return null;
    }
  }

  /** Checks every model cache that is still downloading (called on a timer by the app). */
  async refreshCaches() {
    for (const a of this.store.list()) {
      for (const c of Object.values(a.caches || {})) {
        if (c.status !== 'building') continue;
        await this.cacheReady(a.username, c).catch(() => null);
      }
      // start the next waiting download when the account is free (no download running, no chat job)
      let fresh = this.store.get(a.username);
      const libsEntry = fresh && fresh.caches && fresh.caches[LIBS_KEY];
      if (fresh && (!libsEntry || libsEntry.status === 'failed') && rateLimitWait(a.username) === 0 && (this.info.get(a.username) || {}).status !== 'invalid') {
        await this.startCache(a.username, LIBS); // every account gets the saved libraries once
        fresh = this.store.get(a.username);
      }
      const caches = Object.values((fresh && fresh.caches) || {});
      const building = caches.some((c) => c.status === 'building' && this.now() - c.startedAt < 3 * 3600_000);
      // the small libraries job goes first: it speeds up every chat
      const next = caches.filter((c) => c.status === 'queued').sort((x, y) => (x.kind === 'libs' ? -1 : 0) - (y.kind === 'libs' ? -1 : 0) || (x.queuedAt || 0) - (y.queuedAt || 0))[0];
      if (next && !building && !(this.info.get(a.username) || {}).busy && rateLimitWait(a.username) === 0) {
        await this.startCache(a.username, next.kind === 'libs' ? LIBS : { hf: next.hf, file: next.file, needGb: next.needGb });
      }
    }
  }

  /** Local state of a model's cache, without asking Kaggle: {status, progress, error}. */
  cacheState(username, gguf) {
    const a = this.store.get(username);
    const key = keyOf(gguf);
    const c = a && a.caches && a.caches[key];
    if (!c) return { status: 'none' };
    return { status: c.status, error: c.error || null, progress: this.cacheProg.get(`${username}/${key}`) || null };
  }

  setCache(username, key, entry) {
    const a = this.store.get(username);
    if (!a) return;
    this.store.upsert({ username: a.username, caches: { ...(a.caches || {}), [key]: entry } });
  }

  /** Starts the CPU-only cache notebook for a model (once per model and account). */
  async ensureCache(username, gguf, opts = {}) {
    const a = this.store.get(username);
    const isLibs = !!(gguf && gguf.kind === 'libs');
    if (!a || !gguf || (!isLibs && (!gguf.hf || !gguf.file))) return null;
    const key = keyOf(gguf);
    const cur = a.caches && a.caches[key];
    if (cur && cur.status === 'queued' && opts.defer) return cur;
    if (cur && (cur.status === 'ready' || (cur.status === 'building' && this.now() - cur.startedAt < 3 * 3600_000))) return cur;
    // A failed cache is retried once right away, then only after 6 hours.
    if (cur && cur.status === 'failed' && (cur.retries || 0) >= 1 && this.now() - (cur.failedAt || cur.startedAt || 0) < 6 * 3600_000) return cur;
    const bytes = gguf.needGb ? ((gguf.needGb - 1.2) / 1.15) * 1e9 : 0;
    if (bytes > CACHE_MAX_BYTES) return null; // too big for a notebook's output
    const slug = isLibs ? LIBS_SLUG : cacheSlug(key);
    const base = isLibs ? { slug, kind: 'libs', hf: null, file: null, needGb: null } : { slug, hf: gguf.hf, file: gguf.file, needGb: gguf.needGb || null };
    const retries = cur && cur.status === 'failed' ? (cur.retries || 0) + 1 : (cur && cur.retries) || 0;
    // Kaggle limits how many sessions run at once: one download at a time, and never while a chat job is
    // waiting or running (it would hold the slot the GPU job needs). Otherwise it waits its turn.
    const otherBuilding = Object.entries(a.caches || {}).some(([k2, c2]) => k2 !== key && c2.status === 'building' && this.now() - c2.startedAt < 3 * 3600_000);
    const jobActive = !!(this.info.get(username) || {}).busy || opts.defer;
    if (otherBuilding || jobActive) {
      if (cur && cur.status === 'queued') return cur;
      const entry = { ...base, status: 'queued', queuedAt: this.now(), retries };
      this.setCache(username, key, entry);
      this.onChange();
      return entry;
    }
    await this.client(username).push(isLibs ? { text: buildLibsScript(), slug, title: LIBS_TITLE, timeoutSec: 1800 } : { text: buildCacheScript(gguf.hf, gguf.file), slug, title: cacheTitle(key), timeoutSec: 3600 });
    const entry = { ...base, status: 'building', startedAt: this.now(), retries };
    this.cacheCheckAt.set(`${username}/${key}`, this.now()); // give Kaggle time to start it before asking
    this.setCache(username, key, entry);
    this.onChange();
    return entry;
  }

  /**
   * Advances one Kaggle job. Returns a bridge-style result object:
   * { status: queued|running|done|error|cancelled, log, error, outputs:[{name,size,mime,data}], outputs_skipped, started_at, finished_at }
   */
  async poll(rec, { busyElsewhere = false, requireGpu = true } = {}) {
    const username = kname(rec.account);
    const k = rec.kaggle || { phase: 'waiting' };
    if (k.phase === 'waiting') {
      if (k.cancelRequested) return { status: 'cancelled', finished_at: this.now() / 1000 };
      if (busyElsewhere) return { status: 'queued' };
      try {
        await this.push(rec, { requireGpu });
      } catch (e) {
        if (e.kind === 'rate') {
          rec.kaggle = { ...k, lastError: e.message };
          return { status: 'queued' }; // paused by Kaggle: wait (or let automatic switching move it)
        }
        // both GPU sessions of this account are taken: it counts as offline for a few minutes, so automatic
        // switching moves the job to a free account instead of failing it
        if (SESSIONS_FULL.test(e.message)) {
          this.info.set(username, { ...(this.info.get(username) || {}), sessionsFullAt: this.now() });
          rec.kaggle = { ...k, lastError: e.message, note: 'Both Kaggle GPU sessions of this account are in use: moving to a free account…' };
          return { status: 'queued' };
        }
        return this.failure(username, e.message, e.kind);
      }
      return { status: 'queued' };
    }

    const c = this.client(username);
    if (k.cancelRequested) {
      // Stop: free the account right away instead of waiting for Kaggle to finish the session,
      // and ask Kaggle to cancel it (best effort; older API versions may not support this).
      this.setBusy(username, null);
      if (!k.cancelSent) {
        k.cancelSent = true;
        c.call('CancelKernelSession', { userName: username, kernelSlug: RUNNER_SLUG }).catch(() => {});
      }
      return { status: 'cancelled', log: this.liveLogs.get(rec.id) || '', finished_at: this.now() / 1000 };
    }
    // Ask Kaggle at most every few seconds (it rate-limits); in between, report the last known state.
    const holding = { status: k.sawActive ? 'running' : 'queued', ...(k.sawActive ? { started_at: (k.startedAt || this.now()) / 1000, log: this.liveLogs.get(rec.id) || '' } : {}) };
    if (this.now() - (k.lastTry || 0) < this.statusGapMs || rateLimitWait(username) > 0) {
      if (k.sawActive) this.refreshLiveLog(rec, c);
      return holding;
    }
    k.lastTry = this.now();
    let st;
    try {
      st = await c.status();
      k.lastStatus = st.status;
      k.lastError = null;
    } catch (e) {
      if (e.kind === 'auth') return this.failure(username, e.message, 'auth');
      if (e.kind === 'rate') {
        k.lastError = e.message;
        k.pushedAt += this.statusGapMs; // rate-limit waits don't count towards "never started"
        return holding;
      }
      k.lastError = e.message; // shown in History; the next poll tries again
      if (!k.sawActive && this.now() - k.pushedAt > 30 * 60_000) return this.failure(username, `The Kaggle session never started (last error: ${e.message}).`, 'other');
      return { status: rec.status === 'running' ? 'running' : 'queued' };
    }
    k.lastCheck = this.now();
    // Right after a push, Kaggle can still report the previous version's final status.
    if (!k.sawActive && ['complete', 'error', 'cancel_acknowledged'].includes(st.status) && this.now() - k.pushedAt < 45_000) return { status: 'queued' };
    if (!k.sawActive && st.status === 'queued') {
      // say why a GPU job hasn't started: Kaggle counts the model downloads against the session limit
      const a = this.store.get(username);
      const dl = Object.values((a && a.caches) || {}).some((x) => x.status === 'building');
      k.note = this.now() - k.pushedAt > 90_000 ? (dl ? 'slot' : 'gpu-queue') : null;
    }
    if (st.status === 'running' || st.status === 'cancel_requested') {
      k.sawActive = true;
      this.refreshLiveLog(rec, c); // in the background: never slows down the polling loop
      return { status: 'running', started_at: (k.startedAt = k.startedAt || this.now()) / 1000, log: this.liveLogs.get(rec.id) || '' };
    }
    // Only these three mean the session is over; anything else (queued, new_script, unknown values) means "keep waiting".
    if (!['complete', 'error', 'cancel_acknowledged'].includes(st.status)) {
      if (!k.sawActive && this.now() - k.pushedAt > 30 * 60_000) return this.failure(username, `The Kaggle session never started (Kaggle status "${st.status}" for 30 minutes).`, 'other');
      if (this.now() - k.pushedAt > 6 * 3600_000) return this.failure(username, `Kaggle session never finished (last status "${st.status}").`, 'other');
      return { status: k.sawActive ? 'running' : 'queued' };
    }

    this.setBusy(username, null);
    let out = { files: [], log: '' };
    try {
      out = await c.outputs();
    } catch (_) {
      /* no outputs available */
    }
    const byName = new Map(out.files.map((f) => [String(f.fileName || f.name || '').replace(/^\/?kaggle\/working\//, ''), f]));
    let result = null;
    let log = '';
    try {
      if (byName.has('cc_result.json')) result = JSON.parse((await c.download(byName.get('cc_result.json').url)).toString('utf8'));
      if (byName.has('cc_log.txt')) log = (await c.download(byName.get('cc_log.txt').url)).toString('utf8');
    } catch (_) {
      /* fall through */
    }
    if (!log) log = flattenKaggleLog(out.log);
    if (result && result.id !== rec.id) result = null; // output of an older version

    if (k.cancelRequested) return { status: 'cancelled', log, finished_at: this.now() / 1000 };
    if (st.status === 'cancel_acknowledged') return { status: 'cancelled', log, error: 'The Kaggle session was cancelled.', finished_at: this.now() / 1000 };
    if (!result) {
      const msg = st.failureMessage || 'The Kaggle session ended without a result.';
      return { ...this.failure(username, msg, classifyKaggleMessage(msg)), log };
    }
    const inf = this.info.get(username) || {};
    if (result.gpu) this.info.set(username, { ...inf, lastGpu: result.gpu, phoneIssue: false });

    const files = [];
    const skipped = [];
    let total = 0;
    for (const [name, f] of byName) {
      if (!name.startsWith('outputs/')) continue;
      const rel = name.slice('outputs/'.length);
      try {
        const buf = await c.download(f.url);
        if (total + buf.length > MAX_OUTPUT_BYTES) {
          skipped.push({ name: rel, size: buf.length });
          continue;
        }
        total += buf.length;
        files.push({ name: rel, size: buf.length, mime: guessMime(rel), data: buf.toString('base64') });
      } catch (_) {
        skipped.push({ name: rel, size: f.size || 0 });
      }
    }
    // a "No CUDA GPUs" job on Kaggle means the GPU wasn't granted
    if (result.status === 'error' && /No CUDA GPUs are available/.test(result.error || '')) this.info.set(username, { ...(this.info.get(username) || {}), lastGpu: null });
    this.refreshQuota(username).then(() => this.onChange()).catch(() => {});
    return {
      status: result.status === 'done' ? 'done' : 'error',
      error: result.error || null,
      log,
      outputs: files,
      outputs_skipped: skipped,
      started_at: result.started_at,
      finished_at: result.finished_at,
      gpu: result.gpu || null,
    };
  }

  failure(username, message, kind) {
    this.setBusy(username, null);
    const inf = this.info.get(username) || {};
    if (kind === 'phone') this.info.set(username, { ...inf, phoneIssue: true, error: message });
    if (kind === 'auth') this.info.set(username, { ...inf, status: 'invalid', error: message });
    let error = message;
    if (kind === 'quota') error = `No CUDA GPUs are available: Kaggle GPU quota is used up for ${username}. (${message})`;
    if (kind === 'phone') error = `No CUDA GPUs are available: ${username} needs phone verification on kaggle.com to use GPU and internet. (${message})`;
    return { status: 'error', error, finished_at: this.now() / 1000, kaggleKind: kind };
  }

  /**
   * Stops a job. One that is already at Kaggle (in its queue or running) is cancelled there too: it would
   * otherwise start later and use GPU hours. @returns {Promise<{denied?:boolean,url?:string}>}
   */
  async cancel(rec) {
    const sent = (rec.kaggle || {}).phase === 'pushed' && !rec.kaggle.cancelRequested;
    rec.kaggle = { ...(rec.kaggle || {}), cancelRequested: true, ...(sent ? { cancelSent: true } : {}) };
    const user = kname(rec.account);
    if (!sent || !this.store.get(user)) return {};
    return this.client(user).cancelSession(RUNNER_SLUG).catch(() => ({ denied: true, url: `https://www.kaggle.com/code/${user}/${RUNNER_SLUG}` }));
  }

  /** Reads the running session's live log (Kaggle's log stream) so replies stream like on Colab. */
  refreshLiveLog(rec, client) {
    if (this.liveLogOff || this.liveLogBusy.has(rec.id)) return;
    const k = rec.kaggle || {};
    if (this.now() - (k.liveAt || 0) < this.liveGapMs) return;
    k.liveAt = this.now();
    this.liveLogBusy.add(rec.id);
    client
      .liveLog()
      .then((text) => {
        if (text) this.liveLogs.set(rec.id, text);
      })
      .catch((e) => {
        if (e.status === 404 || e.status === 400 || e.status === 501) this.liveLogOff = true; // not available: final log only
      })
      .finally(() => this.liveLogBusy.delete(rec.id));
  }
}

/** Turns Kaggle's log stream (server-sent events or JSON) into plain text lines. */
function parseLogStream(raw) {
  const text = String(raw || '');
  if (!text.trim()) return '';
  const pick = (o) => (typeof o === 'string' ? o : o && (o.data ?? o.log ?? o.message ?? o.text ?? o.content ?? '')) || '';
  if (/^\s*[[{]/.test(text) && !/^data:/m.test(text)) {
    try {
      const j = JSON.parse(text);
      if (Array.isArray(j)) return j.map(pick).join('');
      if (Array.isArray(j.logs)) return j.logs.map(pick).join('');
      return flattenKaggleLog(pick(j));
    } catch (_) {
      /* not one JSON document */
    }
  }
  let out = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === 'END_OF_LOG') continue;
    try {
      const j = JSON.parse(payload);
      out += Array.isArray(j) ? j.map(pick).join('') : pick(j);
    } catch (_) {
      out += `${payload}\n`;
    }
  }
  return out;
}

/** Kaggle session logs are often a JSON array of {stream_name, time, data}. */
function flattenKaggleLog(log) {
  if (!log) return '';
  try {
    const j = JSON.parse(log);
    if (Array.isArray(j)) return j.map((x) => x.data || '').join('');
  } catch (_) {
    /* plain text */
  }
  return String(log);
}

function guessMime(name) {
  const ext = path.extname(name).toLowerCase();
  return { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.txt': 'text/plain', '.json': 'application/json', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4' }[ext] || 'application/octet-stream';
}

module.exports = {
  KaggleClient,
  KaggleManager,
  KaggleStore,
  KaggleError,
  parseCredentials,
  splitCredentials,
  parseDuration,
  parseStatus,
  normalizeQuota,
  buildRunnerScript,
  buildCacheScript,
  buildLibsScript,
  LIBS_SLUG,
  cacheKey,
  cacheSlug,
  splitParts,
  parseLogStream,
  lastProgress,
  rateLimitWait,
  flattenKaggleLog,
  classifyKaggleMessage,
  MACHINES,
  kid,
  isKaggleId,
  kname,
  MAX_INPUT_BYTES,
  RUNNER_SLUG,
};
