'use strict';
// Turns OpenAI-style API requests into Python jobs for the Colab bridge.
// The request payload is embedded as base64 JSON so no user text is ever spliced into code.

const DEFAULT_MODELS = [
  { id: 'colab-chat', type: 'chat', hf: 'Qwen/Qwen2.5-1.5B-Instruct' },
  { id: 'colab-chat-3b', type: 'chat', hf: 'Qwen/Qwen2.5-3B-Instruct' },
  { id: 'colab-image', type: 'image', hf: 'stabilityai/sd-turbo', steps: 2, guidance: 0 },
  { id: 'whisper-1', type: 'stt', hf: 'openai/whisper-small' },
];

const HF_ID = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

/** Maps the `model` field of a request to a model entry. Raw Hugging Face ids ("org/name") are accepted too. */
function resolveModel(models, requested, type) {
  const list = (models && models.length ? models : DEFAULT_MODELS).filter((m) => m.type === type);
  if (requested) {
    const r = String(requested).toLowerCase();
    const tail = r.split('/').pop().replace(/\.gguf$/, '');
    // exact name, HF repo, or LM Studio-style ids ("publisher/repo/file.gguf", "qwen2.5-7b-instruct")
    const hit =
      list.find((m) => m.id === requested || m.hf === requested) ||
      list.find((m) => m.id.toLowerCase() === r || (m.hf || '').toLowerCase() === r) ||
      list.find((m) => m.id.toLowerCase() === tail || (m.file || '').toLowerCase().replace(/\.gguf$/, '') === tail) ||
      list.find((m) => m.engine === 'gguf' && tail.length >= 4 && m.id.toLowerCase().startsWith(tail));
    if (hit) return hit;
    if (HF_ID.test(requested)) return { id: requested, type, hf: requested };
  }
  if (!list.length) {
    const e = new Error(`No ${type} model is configured in Colab Connect.`);
    e.status = 400;
    throw e;
  }
  return list[0];
}

const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

const HEADER = (payload) => `import os, json, base64
REQ = json.loads(base64.b64decode("${b64(payload)}").decode("utf-8"))
MODEL_ID = REQ["hf_model"]
_models = globals().setdefault("_cc_models", {})
`;

function chatCode(payload) {
  return `${HEADER(payload)}import torch
from transformers import AutoTokenizer, AutoModelForCausalLM

if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...", flush=True)
    _tok = AutoTokenizer.from_pretrained(MODEL_ID)
    _mdl = AutoModelForCausalLM.from_pretrained(MODEL_ID, dtype="auto", device_map="auto")
    _models[MODEL_ID] = (_tok, _mdl)
tok, model = _models[MODEL_ID]

msgs = REQ["messages"]
if getattr(tok, "chat_template", None):
    enc = tok.apply_chat_template(msgs, add_generation_prompt=True, return_tensors="pt", return_dict=True)
else:
    text = "\\n".join(f"{m['role']}: {m['content']}" for m in msgs) + "\\nassistant:"
    enc = tok(text, return_tensors="pt")
input_ids = enc["input_ids"].to(model.device)
mask = enc.get("attention_mask")
# what fits in the model's memory next to the conversation, at most 4096 per part (the app continues long replies)
_ctx = int(getattr(model.config, "max_position_embeddings", 0) or 8192)
max_new = max(16, min(int(REQ["max_tokens"]), 4096, max(256, _ctx - int(input_ids.shape[-1]) - 8)))
kw = dict(max_new_tokens=max_new, pad_token_id=tok.pad_token_id if tok.pad_token_id is not None else tok.eos_token_id)
temp = float(REQ.get("temperature", 0.7))
if temp > 0:
    kw.update(do_sample=True, temperature=temp, top_p=float(REQ.get("top_p", 1.0)))
else:
    kw.update(do_sample=False)
with torch.no_grad():
    out = model.generate(input_ids=input_ids, attention_mask=mask.to(model.device) if mask is not None else None, **kw)
new = out[0][input_ids.shape[-1]:]
answer = tok.decode(new, skip_special_tokens=True)
finish = "length" if len(new) >= max_new else "stop"
for s in REQ.get("stop") or []:
    if s and s in answer:
        answer, finish = answer[:answer.index(s)], "stop"
json.dump({"text": answer, "finish_reason": finish, "prompt_tokens": int(input_ids.shape[-1]),
           "completion_tokens": int(len(new))}, open(os.path.join(OUTPUT_DIR, "response.json"), "w", encoding="utf-8"))
print(f"Generated {len(new)} tokens.")
`;
}

/**
 * GGUF models (the format LM Studio uses) run with llama.cpp via llama-cpp-python on the Colab GPU.
 * The first request installs a CUDA build of llama-cpp-python; the model stays loaded afterwards.
 */
function ggufChatCode(payload) {
  return HEADER(payload) + LLAMA_LOADER + FIT_CTX + GGUF_BODY + GGUF_GEN + GGUF_RUN;
}

/**
 * Gets a working CUDA build of llama-cpp-python on Colab / Kaggle, whatever their CUDA setup:
 *  1. prebuilt CUDA 12 wheel;
 *  2. if it can't find libcudart/libcublas (newer Colab images with Python 3.13 don't put CUDA 12
 *     on the loader path), find those libraries on disk and load them first;
 *  3. else pip-install NVIDIA's CUDA 12 runtime libraries and load those;
 *  4. last resort: compile llama.cpp with CUDA on the runtime (several minutes, once per runtime).
 */
const { FIT_CTX } = require('./contextSize');
const LLAMA_LOADER = `import re, sys, glob, ctypes, subprocess, time as _cc_time

def _cc_log(msg):
    print(msg, flush=True)

def _cc_stage(stage, **kw):
    """Structured progress for the app's setup panel: Probe, Prepare, Download, Verify, Load, Test, Ready."""
    try:
        kw.update(stage=stage, t=round(_cc_time.time(), 1))
        print("@@S@@" + json.dumps(kw), flush=True)
    except Exception:
        pass

def _cc_probe():
    """What this runtime really has: GPUs, free GPU memory, RAM, disk, CUDA and Python versions."""
    info = {"gpus": []}
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=20).stdout
        rows = [r.split(",") for r in out.strip().splitlines() if r.strip()]
        info["gpus"] = [r[0].strip() for r in rows]
        info["vram_total_mb"] = sum(int(float(r[1])) for r in rows)
        info["vram_free_mb"] = sum(int(float(r[2])) for r in rows)
        m = re.search(r"CUDA Version:\\s*([\\d.]+)", subprocess.run(["nvidia-smi"], capture_output=True, text=True, timeout=20).stdout)
        info["cuda"] = m.group(1) if m else None
    except Exception:
        pass
    try:
        import shutil
        info["disk_free_gb"] = round(shutil.disk_usage(os.path.expanduser("~")).free / 1e9, 1)
    except Exception:
        pass
    try:
        with open("/proc/meminfo") as f:
            mi = dict(l.split(":", 1) for l in f.read().splitlines() if ":" in l)
        info["ram_free_gb"] = round(int(mi.get("MemAvailable", "0 kB").split()[0]) / 1e6, 1)
    except Exception:
        pass
    info["python"] = sys.version.split()[0]
    _cc_stage("probe", **info)
    if not info["gpus"]:
        _cc_log("No GPU is allocated to this session.")
    return info

if not globals().get("_cc_probed"):
    _cc_probe()
    _cc_probed = True

# Colab: llama.cpp is installed into its own folder, which the bridge saves to your Drive once and
# restores on every new runtime (seconds instead of an install or a 5-10 minute compile).
_CC_PYLIB = "/content/cc_pylib"
_CC_COLAB = os.path.isdir("/content") and not os.path.isdir("/kaggle")
if _CC_COLAB:
    os.makedirs(_CC_PYLIB, exist_ok=True)
    if _CC_PYLIB not in sys.path:
        sys.path.insert(0, _CC_PYLIB)

def _cc_pip(args, env=None, target=False):
    if target and _CC_COLAB:  # self-contained: Colab's own numpy/jinja2 are used, nothing else changes
        args = ["--upgrade", "--no-deps", "--target", _CC_PYLIB] + args + ["diskcache"]
    return subprocess.run([sys.executable, "-m", "pip", "install", "-q"] + args, env=env).returncode == 0

def _cc_preload_cuda():
    names = ["libcudart.so.12", "libcublasLt.so.12", "libcublas.so.12"]
    roots = [p for p in dict.fromkeys(sys.path) if p and os.path.isdir(p)]
    roots += ["/usr/local/cuda/lib64", "/usr/local/cuda/targets/x86_64-linux/lib", "/usr/lib/x86_64-linux-gnu", "/usr/local/lib"]
    roots += sorted(glob.glob("/usr/local/cuda-12*/lib64"), reverse=True)
    loaded = 0
    for n in names:
        for r in roots:
            hits = glob.glob(os.path.join(r, "nvidia", "*", "lib", n)) + glob.glob(os.path.join(r, n))
            if hits:
                try:
                    ctypes.CDLL(hits[0], mode=ctypes.RTLD_GLOBAL)
                    loaded += 1
                except OSError:
                    pass
                break
    return loaded == len(names)

def _cc_import_llama():
    for m in [k for k in list(sys.modules) if k == "llama_cpp" or k.startswith("llama_cpp.")]:
        del sys.modules[m]
    import llama_cpp
    return llama_cpp

def _cc_use_saved_libs():
    """Kaggle: llama.cpp saved already installed (the "CC Libs" notebook) - just put it on the path."""
    if not os.path.isdir("/kaggle/input"):
        return False
    for pat in ("/kaggle/input/*/pylib", "/kaggle/input/*/*/pylib", "/kaggle/input/*/*/*/pylib", "/kaggle/input/*/*/*/*/pylib"):
        for d in glob.glob(pat):
            if os.path.isfile(os.path.join(d, "llama_cpp", "__init__.py")):
                if d not in sys.path:
                    sys.path.insert(0, d)
                _cc_log("Using the AI libraries saved on Kaggle (no install needed).")
                return True
    return False

def _cc_get_llama():
    if _cc_use_saved_libs():
        _cc_preload_cuda()  # the saved build needs CUDA 12 libraries on the loader path first
        try:
            return _cc_import_llama()
        except (ImportError, OSError, RuntimeError) as e:
            _cc_log("Saved libraries not usable here (" + str(e)[:160] + "); installing instead...")
            sys.path[:] = [p for p in sys.path if not p.endswith("/pylib")]
    if _CC_COLAB and os.path.isfile(os.path.join(_CC_PYLIB, ".cc_ready")):
        _cc_log("Using the AI libraries saved in your Drive (no install needed).")
        _cc_preload_cuda()
    try:
        return _cc_import_llama()
    except ModuleNotFoundError:
        _cc_log("Installing llama.cpp (prebuilt CUDA 12 build) on this runtime - first time only...")
        args = ["--only-binary=llama-cpp-python", "llama-cpp-python", "--extra-index-url", "https://abetlen.github.io/llama-cpp-python/whl/cu124"]
        cached = glob.glob("/kaggle/input/**/wheels/llama_cpp_python-*.whl", recursive=True)
        if cached:  # Kaggle model cache also holds the llama.cpp wheel: no download of it
            args = ["--find-links", os.path.dirname(cached[0]), "--prefer-binary"] + args
        _cc_pip(args, target=True)
    except (ImportError, OSError, RuntimeError):
        pass
    for step in ("find CUDA 12 libraries", "install CUDA 12 libraries"):
        if step == "install CUDA 12 libraries":
            _cc_log("Adding NVIDIA CUDA 12 runtime libraries for llama.cpp...")
            _cc_pip(["nvidia-cuda-runtime-cu12", "nvidia-cublas-cu12"], target=True)
        _cc_preload_cuda()
        try:
            return _cc_import_llama()
        except (ImportError, OSError, RuntimeError) as e:
            _cc_log("llama.cpp not usable yet (" + str(e)[:200] + ")")
    _cc_log("Compiling llama.cpp with CUDA for this runtime (one time, about 5-10 minutes; it is saved afterwards)...")
    env = dict(os.environ, CMAKE_ARGS="-DGGML_CUDA=on", FORCE_CMAKE="1")
    if os.path.exists("/usr/local/cuda/bin/nvcc"):
        env["CUDACXX"] = "/usr/local/cuda/bin/nvcc"
        env["PATH"] = "/usr/local/cuda/bin:" + env.get("PATH", "")
    if _CC_COLAB:
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--no-cache-dir", "--no-binary=llama-cpp-python", "--upgrade", "--no-deps", "--target", _CC_PYLIB, "llama-cpp-python", "diskcache"], env=env)
    else:
        subprocess.run([sys.executable, "-m", "pip", "uninstall", "-y", "-q", "llama-cpp-python"])
        subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--no-cache-dir", "--no-binary=llama-cpp-python", "llama-cpp-python"], env=env)
    return _cc_import_llama()

_cc_stage("prepare")
llama_cpp = _cc_get_llama()
from llama_cpp import Llama
_cc_stage("prepare", done=True, llama_cpp=getattr(llama_cpp, "__version__", "?"))
# Colab: mark the working build so the bridge saves it to Drive for the next runtimes.
try:
    if _CC_COLAB and str(getattr(llama_cpp, "__file__", "")).startswith(_CC_PYLIB) and llama_cpp.llama_supports_gpu_offload() and not os.path.isfile(os.path.join(_CC_PYLIB, ".cc_ready")):
        with open(os.path.join(_CC_PYLIB, ".cc_ready"), "w") as _f:
            json.dump({"python": sys.version.split()[0], "llama_cpp": getattr(llama_cpp, "__version__", "?")}, _f)
except Exception:
    pass
`;

const GGUF_BODY = `
def _cc_download(repo, names, connections=8):
    """Downloads model files into ~/.cache/cc_models (kept for later jobs on this runtime).
    Each file is fetched over several connections at once (much faster than one stream on Colab/Kaggle);
    progress goes to the app as @@P@@ lines."""
    import requests, threading, json as _json, time as _time
    root = os.path.join(os.path.expanduser("~"), ".cache", "cc_models", repo.replace("/", "--"))
    os.makedirs(root, exist_ok=True)
    rev = globals().get("_CC_REV") or "main"  # the pinned revision (commit) of the model
    base = "https://huggingface.co/%s/resolve/%s/" % (repo, rev)
    sizes, urls = {}, {}
    for n in names:
        try:
            h = requests.head(base + n, allow_redirects=True, timeout=60)
            sizes[n] = int(h.headers.get("content-length") or 0)
            urls[n] = h.url if h.ok else base + n
        except Exception:
            sizes[n], urls[n] = 0, base + n
    total = sum(sizes.values())
    missing = [n for n in names if not (os.path.exists(os.path.join(root, os.path.basename(n))) and (not sizes[n] or os.path.getsize(os.path.join(root, os.path.basename(n))) == sizes[n]))]
    if missing:
        need = sum(sizes[n] for n in missing)
        try:
            import shutil
            free = shutil.disk_usage(root).free
            if need and free < need + (1 << 30):
                raise RuntimeError("Not enough disk space on the GPU machine: the model needs %.1f GB, %.1f GB is free." % (need / 1e9, free / 1e9))
        except RuntimeError:
            raise
        except Exception:
            pass
        _cc_stage("download", file=os.path.basename(missing[0]), total=total, files=len(names))
    else:
        _cc_stage("download", cached=True, file=os.path.basename(names[0]), total=total)
    st = {"done": 0, "fetched": 0, "last": 0.0, "t0": _time.time()}
    lock = threading.Lock()

    def report(nbytes, fname):
        with lock:
            st["done"] += nbytes
            st["fetched"] += nbytes
            now = _time.time()
            if now - st["last"] > 1.5:
                st["last"] = now
                print("@@P@@" + _json.dumps({"file": fname, "done": st["done"], "total": total, "bps": int(st["fetched"] / max(0.5, now - st["t0"]))}), flush=True)

    def single(url, tmp, size, fname):
        for attempt in range(4):
            try:
                have = os.path.getsize(tmp) if os.path.exists(tmp) else 0
                with requests.get(url, headers={"Range": "bytes=%d-" % have} if have else {}, stream=True, allow_redirects=True, timeout=120) as r:
                    r.raise_for_status()
                    if r.status_code != 206 and have:
                        with lock:
                            st["done"] -= have
                        have = 0
                    with open(tmp, "ab" if have else "wb") as f:
                        for chunk in r.iter_content(chunk_size=8 << 20):
                            f.write(chunk)
                            report(len(chunk), fname)
                if size and os.path.getsize(tmp) < size:
                    raise IOError("connection dropped")
                return
            except Exception as e:
                if attempt == 3:
                    raise
                print("Download interrupted (" + str(e)[:120] + "), resuming...", flush=True)
                _time.sleep(3 * (attempt + 1))

    def parallel(url, tmp, size, fname):
        with open(tmp, "wb") as f:
            f.truncate(size)
        step = -(-size // connections)
        errors = []

        def worker(i):
            pos, end = i * step, min(size, (i + 1) * step) - 1
            for attempt in range(6):
                try:
                    with requests.get(url, headers={"Range": "bytes=%d-%d" % (pos, end)}, stream=True, allow_redirects=True, timeout=120) as r:
                        if r.status_code != 206:
                            raise IOError("server ignored the byte range (HTTP %d)" % r.status_code)
                        with open(tmp, "r+b") as f:
                            f.seek(pos)
                            for chunk in r.iter_content(chunk_size=4 << 20):
                                f.write(chunk)
                                pos += len(chunk)
                                report(len(chunk), fname)
                    if pos > end:
                        return
                    raise IOError("connection dropped")
                except Exception as e:
                    if attempt == 5:
                        errors.append(e)
                        return
                    _time.sleep(2 * (attempt + 1))

        threads = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(connections)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        if errors:
            raise errors[0]

    paths = []
    for n in names:
        fname = os.path.basename(n)
        dest = os.path.join(root, fname)
        if os.path.exists(dest) and (not sizes[n] or os.path.getsize(dest) == sizes[n]):
            report(os.path.getsize(dest), fname)
            st["fetched"] -= os.path.getsize(dest)
            paths.append(dest)
            print("The model %s is already on this runtime (no download)." % fname, flush=True)
            continue
        print("Downloading the model %s (%.1f GB, %d connections)..." % (fname, sizes[n] / 1e9, connections if sizes[n] > (256 << 20) else 1), flush=True)
        tmp = dest + ".part"
        before = st["done"]
        if sizes[n] > (256 << 20):
            try:
                parallel(urls[n], tmp, sizes[n], fname)
            except Exception as e:
                print("Fast download failed (" + str(e)[:120] + "); continuing with one connection...", flush=True)
                with lock:
                    st["done"] = before
                if os.path.exists(tmp):
                    os.remove(tmp)
                single(base + n, tmp, sizes[n], fname)
        else:
            single(base + n, tmp, sizes[n], fname)
        # verify before the file is marked complete: size, and the SHA-256 when the pin has one
        if sizes[n] and os.path.getsize(tmp) != sizes[n]:
            os.remove(tmp)
            raise IOError("The download of %s is incomplete (size does not match); it will be fetched again next time." % fname)
        exp = (globals().get("_CC_SHA") or "") if len(names) == 1 else ""
        if exp:
            _cc_stage("verify", file=fname)
            import hashlib
            h = hashlib.sha256()
            with open(tmp, "rb") as f:
                for chunk in iter(lambda: f.read(16 << 20), b""):
                    h.update(chunk)
            if h.hexdigest() != exp.lower():
                os.remove(tmp)
                _cc_stage("verify", ok=False, checked="sha256", detail="hash mismatch")
                raise IOError("The downloaded file %s does not match its published SHA-256; it was deleted." % fname)
        os.replace(tmp, dest)  # atomic: a file under its final name is always complete
        paths.append(dest)
    _cc_stage("verify", ok=True, checked="sha256" if (len(names) == 1 and globals().get("_CC_SHA") and missing) else "size")
    secs = _time.time() - st["t0"]
    if st["fetched"]:
        print("Downloaded %.1f GB in %d s (%.0f MB/s)." % (st["fetched"] / 1e9, secs, st["fetched"] / 1e6 / max(1, secs)), flush=True)
    print("@@P@@" + _json.dumps({"done": st["done"], "total": total or st["done"], "bps": 0, "finished": True}), flush=True)
    return paths

def _cc_free_gpu():
    """Drop every model earlier jobs loaded, including names that still point at them, so their GPU memory is freed."""
    held = set()
    for v in _models.values():
        for x in (v if isinstance(v, tuple) else (v,)):
            held.add(id(x))
    g = globals()
    for k in [k for k, v in list(g.items()) if not k.startswith("_") and (isinstance(v, Llama) or id(v) in held)]:
        del g[k]
    for v in list(_models.values()):
        for x in (v if isinstance(v, tuple) else (v,)):
            if isinstance(x, Llama):
                try:
                    x.close()
                except Exception:
                    pass
    _models.clear()
    import gc
    gc.collect()
    try:
        import torch
        torch.cuda.empty_cache()
    except Exception:
        pass

FILE = REQ["gguf_file"]
_CC_REV = REQ.get("revision") or "main"  # pinned commit of the model repository
_CC_SHA = REQ.get("sha256") or ""        # published SHA-256 of the file, checked after a download
_CC_FA = bool(REQ.get("flash_attn", True))
# load settings are part of the key: changing the context length or flash attention reloads the model
_CC_CTX = int(REQ.get("n_ctx") or 0)  # 0: the largest context that fits
KEY = MODEL_ID + "::" + FILE + "::" + str(_CC_CTX) + ("" if _CC_FA else "::nofa") + ("" if int(REQ.get("n_gpu_layers", -1)) < 0 else "::gl%d" % int(REQ.get("n_gpu_layers", -1)))
if KEY not in _models:
    if _models:
        # A free T4 has 15 GB: hold one big model at a time.
        print("Unloading previously loaded model(s) to free GPU memory...", flush=True)
        _cc_free_gpu()
    extra = None
    m = re.search(r"-(\\d{5})-of-(\\d{5})\\.gguf$", FILE, re.I)
    if m:  # split model: download all parts
        total = int(m.group(2))
        extra = [FILE.replace(m.group(0), "-%05d-of-%05d.gguf" % (i, total)) for i in range(2, total + 1)]
    if not llama_cpp.llama_supports_gpu_offload():
        print("WARNING: this llama.cpp build has no GPU support; the model will run on CPU.", flush=True)
    print(f"Loading {MODEL_ID}/{FILE} on the GPU...", flush=True)
    # A copy already on this machine (Kaggle model cache mounted under /kaggle/input) skips the download.
    local = None
    if os.path.isdir("/kaggle/input"):
        hits = glob.glob(os.path.join("/kaggle/input", "**", os.path.basename(FILE)), recursive=True)
        local = hits[0] if hits else None
    if local:
        print(f"Using the cached copy {local} (no download needed).", flush=True)
        load = dict(model_path=local, n_gpu_layers=int(REQ.get("n_gpu_layers", -1)), n_ctx=_CC_CTX or 16384)
        _cc_ctor = Llama
    else:
        try:
            # our own download: resumable, kept on the runtime, and reports progress (@@P@@ lines) to the app
            paths = _cc_download(MODEL_ID, [FILE] + list(extra or []))
            load = dict(model_path=paths[0], n_gpu_layers=int(REQ.get("n_gpu_layers", -1)), n_ctx=_CC_CTX or 16384)
            _cc_ctor = Llama
        except Exception as e:
            print("Direct download failed (" + str(e)[:200] + "); using huggingface_hub instead.", flush=True)
            load = dict(repo_id=MODEL_ID, filename=FILE, additional_files=extra, n_gpu_layers=int(REQ.get("n_gpu_layers", -1)), n_ctx=_CC_CTX or 16384)
            _cc_ctor = Llama.from_pretrained

    _q8 = _CC_FA  # the context in 8-bit numbers: nearly twice as much fits (needs flash attention)
    _fit16 = 0
    # Two GPUs (Kaggle T4 x2): a model that fits one GPU runs on one (faster: no traffic between the GPUs).
    try:
        import subprocess as _sp
        _gpus = [l for l in _sp.run(["nvidia-smi", "-L"], capture_output=True, text=True, timeout=20).stdout.splitlines() if l.strip()]
        _src = load.get("model_path")
        _size = (os.path.getsize(_src) * (1 + len(extra or []))) if _src and os.path.exists(_src) else 0  # split models: all parts
        _one = len(_gpus) > 1 and 0 < _size <= 10.5e9
        if not _CC_CTX and _size:
            _free = _cc_gpu_free()
            load["n_ctx"] = _cc_fit_ctx(_src, _size, _free, _q8)
            _fit16 = _cc_fit_ctx(_src, _size, _free, False)
            # both GPUs when the context would be smaller on one
            _one = _one and _cc_fit_ctx(_src, _size, _free[:1], _q8) >= load["n_ctx"]
            print(f"Context: {load['n_ctx']:,} tokens, the largest that fits.", flush=True)
        if _one:
            load.update(split_mode=0, main_gpu=0)  # LLAMA_SPLIT_MODE_NONE
            print("Using one GPU for this model (it fits).", flush=True)
    except Exception:
        pass

    def _cc_load(verbose, small=False, q8=False):
        load_ = dict(load, type_k=8, type_v=8) if q8 else load  # 8: GGML_TYPE_Q8_0
        # flash attention + a larger batch: faster prompt processing and generation on the T4
        try:
            if small:  # retry after a failed load: the smaller batch needs less GPU memory
                return _cc_ctor(verbose=verbose, flash_attn=_CC_FA, n_batch=512, **load_)
            return _cc_ctor(verbose=verbose, flash_attn=_CC_FA, n_batch=1024, n_ubatch=512, **load_)
        except TypeError:  # older llama-cpp-python without these options
            try:
                return _cc_ctor(verbose=verbose, flash_attn=_CC_FA, n_batch=512, **load)
            except TypeError:
                return _cc_ctor(verbose=verbose, **load)

    _cc_stage("load", file=os.path.basename(FILE))
    _cc_t_load = _cc_time.time()
    try:
        _models[KEY] = _cc_load(False, q8=_q8)
    except ValueError:
        # Load failed: free all GPU memory and retry once, printing llama.cpp's own messages so the
        # log shows the real reason (e.g. "cudaMalloc failed: out of memory") if it fails again.
        print("Load failed; freeing GPU memory and retrying with llama.cpp details...", flush=True)
        _cc_free_gpu()
        # the same size, then smaller ones; a model that refuses 8-bit numbers gets 16-bit ones
        _top = load["n_ctx"]
        _plan = [(_top, _q8)]
        if not _CC_CTX:
            _c = _top
            if _q8 and _top > 8192:
                _plan.append((max(8192, _top * 3 // 4 // 1024 * 1024), True))
            if _q8:
                _plan.append((max(8192, min(_top, _fit16 or 8192)), False))
            while _c > 8192:
                _c = max(8192, _c // 2)
                _plan.append((_c, _q8))
        if _q8 and (_plan[-1][0], False) not in _plan:
            _plan.append((_plan[-1][0], False))
        for _i, (_c, _k) in enumerate(_plan):
            load["n_ctx"] = _c
            if _i:
                print(f"That did not load; trying a context of {_c:,} tokens in {'8' if _k else '16'}-bit numbers.", flush=True)
            try:
                _models[KEY] = _cc_load(True, small=True, q8=_k)
                break
            except ValueError:
                if _i == len(_plan) - 1:
                    raise
                _cc_free_gpu()
    _cc_stage("load", done=True, seconds=round(_cc_time.time() - _cc_t_load, 1))
else:
    _cc_stage("ready", warm=True)  # already loaded on this GPU: nothing to download or load
llm = _models[KEY]
`;

/** One reply from the loaded model (shared by chat jobs and the live engine). */
const GGUF_GEN = `
import time, threading

def _cc_generate(llm, REQ, emit):
    """Writes one reply; emit(piece) gets every streamed text piece. One reply at a time per GPU."""
    with globals().setdefault("_cc_gpu_lock", threading.Lock()):
        return _cc_generate_locked(llm, REQ, emit)

def _cc_clear_context(llm):
    """Start each reply from an empty context. Reusing the previous reply's cached prompt can corrupt
    the next one when the model is split over two GPUs (Kaggle T4 x2): empty or cut-off answers."""
    try:
        llm.reset()
    except Exception:
        pass
    ctx = getattr(llm, "_ctx", None)
    for name in ("kv_cache_clear", "memory_clear"):
        f = getattr(ctx, name, None)
        if f:
            try:
                f()
                return
            except Exception:
                pass

def _cc_generate_locked(llm, REQ, emit):
    _cc_clear_context(llm)
    msgs = [dict(m) for m in REQ["messages"]]
    tmpl = str((getattr(llm, "metadata", None) or {}).get("tokenizer.chat_template", ""))

    # Keep the conversation inside the model's context window (llama.cpp refuses prompts that don't fit):
    # leave out the oldest messages first, then shorten one very long message (e.g. a huge document).
    nctx = int(llm.n_ctx())

    def ntok(ms):
        try:
            return len(llm.tokenize("".join(str(m.get("content", "")) for m in ms).encode("utf-8"), add_bos=False)) + 8 * len(ms)
        except Exception:
            return 0

    # one part of the reply may use all the room the conversation leaves free (at least half of the memory);
    # the app continues replies that need more
    max_tokens = max(16, min(int(REQ.get("max_tokens", 1024)), max(nctx // 2, nctx - ntok(msgs) - 256)))
    budget = nctx - max_tokens - 96
    dropped = 0
    while len(msgs) > 2 and ntok(msgs) > budget:
        msgs.pop(1 if msgs[0].get("role") == "system" else 0)
        dropped += 1
    if dropped:
        print(f"Context: left out the {dropped} oldest message(s) so the conversation fits the model's memory ({nctx} tokens).", flush=True)
    have = ntok(msgs)
    if have > budget and msgs:
        last = max(range(len(msgs)), key=lambda i: len(str(msgs[i].get("content", ""))))
        c = str(msgs[last].get("content", ""))
        keep = max(2000, int(len(c) * budget / max(1, have) * 0.9))
        msgs[last]["content"] = c[: keep // 2] + "\\n\\n[... part of this long text was left out to fit the model's memory ...]\\n\\n" + c[-(keep // 2):]
        print("Context: shortened a very long message to fit the model's memory.", flush=True)

    gen = dict(max_tokens=max_tokens, temperature=float(REQ.get("temperature", 0.7)),
               top_p=float(REQ.get("top_p", 1.0)), stop=REQ.get("stop") or None, stream=True)
    # the rest of the sampling settings (as in LM Studio / Bionic), when given
    for k, conv in (("top_k", int), ("min_p", float), ("repeat_penalty", float), ("presence_penalty", float), ("frequency_penalty", float), ("seed", int)):
        if REQ.get(k) is not None:
            try:
                gen[k] = conv(REQ[k])
            except Exception:
                pass
    # structured output: a JSON schema, or any JSON
    if REQ.get("json_schema") is not None or REQ.get("json_mode"):
        try:
            from llama_cpp import LlamaGrammar
            if REQ.get("json_schema") is not None:
                gen["grammar"] = LlamaGrammar.from_json_schema(json.dumps(REQ["json_schema"]), verbose=False)
            else:
                from llama_cpp.llama_grammar import JSON_GBNF
                gen["grammar"] = LlamaGrammar.from_string(JSON_GBNF, verbose=False)
        except Exception as e:
            print("Structured output is not available in this llama.cpp build:", e, flush=True)
    show_thinking = bool(REQ.get("thinking"))
    t_first = [None]

    # Skip "thinking": render the chat template ourselves and start the answer right after an empty
    # <think></think> block — what Qwen's own "thinking off" mode does. The answer starts immediately
    # instead of after hundreds of hidden reasoning tokens. With thinking on, the model reasons first
    # and the reasoning is returned separately (shown folded in the chat).
    prompt = None
    # Continuing a long reply: the text so far is put back as the start of the model's own message, so it goes on
    # from the exact character (the app's "continue" instruction is only for programs that can't do this).
    cont = None
    if REQ.get("continue") and tmpl and len(msgs) > 2 and msgs[-1].get("role") == "user" and msgs[-2].get("role") == "assistant":
        cont = str(msgs[-2].get("content", ""))
        show_thinking = False
    if tmpl and (cont is not None or ("<think>" in tmpl and not show_thinking)):
        try:
            from llama_cpp.llama_chat_format import Jinja2ChatFormatter

            def tok(t):
                try:
                    return llm.detokenize([t]).decode("utf-8", "ignore")
                except Exception:
                    return ""
            prompt = Jinja2ChatFormatter(template=tmpl, eos_token=tok(llm.token_eos()), bos_token=tok(llm.token_bos()))(messages=msgs if cont is None else msgs[:-2]).prompt
            tail = prompt.rstrip()
            if tail.endswith("<think>"):  # the template forces thinking: close the block right away
                prompt = tail + "\\n\\n</think>\\n\\n"
            elif "enable_thinking" in tmpl and not tail.endswith("</think>"):  # hybrid model (Qwen3): thinking off
                prompt = prompt + "<think>\\n\\n</think>\\n\\n"
            # else: the template only mentions <think> to clean up history (e.g. Qwen3-…-Instruct-2507);
            # the model never thinks, and an empty think block would make it end its reply at once
            if cont is not None:
                prompt = prompt + cont
        except Exception as e:
            print("Could not write this model's prompt directly:", e, flush=True)
            prompt = None
    prefilled = cont is not None and prompt is not None

    if prompt is not None:
        p = prompt
        if prefilled:  # the template already contains the start token: don't add a second one
            try:
                bos = llm.detokenize([llm.token_bos()], special=True).decode("utf-8", "ignore") if llm.token_bos() >= 0 else ""
                if bos and prompt.startswith(bos):
                    p = llm.tokenize(prompt.encode("utf-8"), add_bos=False, special=True)
            except Exception:
                p = prompt
        stream = llm.create_completion(prompt=p, **gen)
        delta = lambda ch: ch["choices"][0].get("text") or ""
    else:
        if not show_thinking and "enable_thinking" in tmpl and msgs and msgs[-1].get("role") == "user" and "/think" not in msgs[-1].get("content", ""):
            msgs[-1]["content"] = msgs[-1].get("content", "") + " /no_think"
        stream = llm.create_chat_completion(messages=msgs, **gen)
        delta = lambda ch: (ch["choices"][0].get("delta") or {}).get("content") or ""

    parts, finish, count, t0 = [], "stop", 0, time.time()
    try:
        for ch in stream:
            d = delta(ch)
            if d:
                if t_first[0] is None:
                    t_first[0] = time.time() - t0
                parts.append(d)
                count += 1
                emit(d)
            fr = ch["choices"][0].get("finish_reason")
            if fr:
                finish = fr
    except KeyboardInterrupt:  # Stop pressed in the app: keep what was written so far
        finish = "cancelled"
        print("Stopped by the user.", flush=True)
    text = "".join(parts)
    secs = max(0.001, time.time() - t0)

    # The reasoning: kept apart (shown folded when thinking is on), never mixed into the answer.
    reasoning = ""
    if "</think>" in text:
        reasoning, text = text.rsplit("</think>", 1)
        reasoning = reasoning.replace("<think>", "").strip()
    elif "<think>" in text:  # cut off while still thinking
        reasoning = text.split("<think>", 1)[1].strip()
        text = ""
    if not text.strip() and finish == "length":
        text = "(The model used up the reply length before answering. Turn Thinking off, or remove the reply limit in Chat → Options.)"
    try:
        prompt_tokens = len(llm.tokenize((prompt or "".join(str(m.get("content", "")) for m in msgs)).encode("utf-8"), add_bos=False))
    except Exception:
        prompt_tokens = 0
    # spaces and line breaks where a part starts or ends belong to the reply: the next part is joined to it
    if not prefilled:
        text = text.lstrip()
    if finish != "length":
        text = text.rstrip()
    return {"text": text, "prefilled": prefilled, "reasoning": reasoning if show_thinking else "", "finish_reason": finish, "prompt_tokens": prompt_tokens, "completion_tokens": count,
            "tokens_per_second": round(count / secs, 1), "secs": round(secs, 2), "time_to_first_token": round(t_first[0], 2) if t_first[0] is not None else None,
            "n_ctx": nctx}
`;

/** A chat job: stream the reply to the log (the app shows it live) and save response.json. */
const GGUF_RUN = `
_cc_stage("ready")
_cc_out = _cc_generate(llm, REQ, lambda d: print("@@T@@" + json.dumps(d), flush=True))
json.dump({k: _cc_out.get(k) for k in ("text", "prefilled", "reasoning", "finish_reason", "prompt_tokens", "completion_tokens", "tokens_per_second", "time_to_first_token", "secs", "n_ctx")},
          open(os.path.join(OUTPUT_DIR, "response.json"), "w", encoding="utf-8"))
print(f"Generated {_cc_out['completion_tokens']} tokens in {_cc_out['secs']:.1f}s ({_cc_out['tokens_per_second']} tokens/s).")
`;

/**
 * Live engine: keeps the model loaded on the GPU and answers over a small HTTPS endpoint, so a reply
 * starts in about a second instead of waiting for a new Kaggle machine and a model load per message.
 *  - a tiny OpenAI-style server (Python standard library) on 127.0.0.1, protected by a random key;
 *  - a Cloudflare quick tunnel (no account) gives it a temporary https://….trycloudflare.com address;
 *  - the address is printed as "@@LIVE@@{…}" in the log, which the app reads;
 *  - with block=True (Kaggle) the session stays up until it has been idle for idle_min minutes.
 */
const LIVE_SERVER = `
import http.server, socket

_CC_KEY = REQ["key"]
_cc_live = globals().setdefault("_cc_live", {"last": time.time(), "busy": 0})
_cc_live["last"] = time.time()

class _CCLive(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        b = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _ok(self):
        if self.headers.get("Authorization", "") != "Bearer " + _CC_KEY:
            self._send(401, {"error": {"message": "unauthorized"}})
            return False
        return True

    def do_GET(self):
        if not self._ok():
            return
        m = _models.get(KEY)
        self._send(200 if m is not None else 410, {"model": MODEL_ID, "file": FILE, "ready": m is not None, "busy": _cc_live["busy"],
                                                   "idle_s": int(time.time() - _cc_live["last"])})

    def do_POST(self):
        if not self._ok():
            return
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except Exception:
            return self._send(400, {"error": {"message": "bad JSON"}})
        if self.path.rstrip("/") == "/shutdown":  # Stop in the app (Kaggle's API can't cancel sessions)
            _cc_live["stop"] = True
            return self._send(200, {"ok": True})
        m = _models.get(KEY)
        if m is None:
            return self._send(410, {"error": {"message": "The model was unloaded on this GPU."}})
        req = {"messages": body.get("messages") or [], "max_tokens": int(body.get("max_tokens") or 1024),
               "temperature": float(body.get("temperature", 0.7)), "top_p": float(body.get("top_p", 1.0)), "stop": body.get("stop") or []}
        for k in ("top_k", "min_p", "repeat_penalty", "presence_penalty", "frequency_penalty", "seed", "json_schema", "json_mode", "thinking", "continue"):
            if body.get(k) is not None:
                req[k] = body[k]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        def emit(d):
            self.wfile.write(("data: " + json.dumps({"choices": [{"index": 0, "delta": {"content": d}}]}) + "\\n\\n").encode("utf-8"))
            self.wfile.flush()
        _cc_live["busy"] += 1
        _cc_live["last"] = time.time()
        try:
            out = _cc_generate(m, req, emit)
            self.wfile.write(("data: " + json.dumps({"choices": [{"index": 0, "delta": {}, "finish_reason": out["finish_reason"]}], "cc": out}) + "\\n\\n").encode("utf-8"))
            self.wfile.write(b"data: [DONE]\\n\\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            print("The app closed the connection (Stop).", flush=True)
        finally:
            _cc_live["busy"] -= 1
            _cc_live["last"] = time.time()

def _cc_tunnel(port):
    exe = os.path.join(os.path.expanduser("~"), ".cache", "cc_cloudflared")
    if not os.path.exists(exe):
        import requests
        print("Getting the secure tunnel program (cloudflared)...", flush=True)
        os.makedirs(os.path.dirname(exe), exist_ok=True)
        with requests.get("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(exe + ".part", "wb") as f:
                for chunk in r.iter_content(chunk_size=1 << 20):
                    f.write(chunk)
        os.replace(exe + ".part", exe)
        os.chmod(exe, 0o755)
    # Cloudflare's free quick tunnels refuse a request now and then, and some networks block the UDP (QUIC)
    # connection cloudflared uses by default: try again, the later tries over HTTP/2 (TCP).
    tail = []
    for attempt in range(4):
        args = [exe, "tunnel", "--no-autoupdate"]
        if attempt % 2 == 1:
            args += ["--protocol", "http2"]
        p = subprocess.Popen(args + ["--url", "http://127.0.0.1:%d" % port],
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        url, t0 = None, time.time()
        for line in p.stdout:
            tail = (tail + [line.rstrip()])[-15:]
            hit = re.search(r"https://[a-z0-9-]+\\.trycloudflare\\.com", line)
            if hit and "api.trycloudflare.com" not in hit.group(0):
                url = hit.group(0)
                break
            if time.time() - t0 > 90:
                break
        if url:
            threading.Thread(target=lambda: [None for _ in p.stdout], daemon=True).start()  # keep its output drained
            return p, url
        try:
            p.kill()
        except Exception:
            pass
        print("The secure tunnel did not open (try %d of 4); trying again..." % (attempt + 1), flush=True)
        time.sleep(3 + attempt * 4)
    print("cloudflared said:\\n" + "\\n".join(tail), flush=True)
    return None, None

def _cc_announce(url):
    print("@@LIVE@@" + json.dumps({"url": url, "model": MODEL_ID, "file": FILE, "n_ctx": int(llm.n_ctx())}), flush=True)

_cc_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _CCLive)
_cc_srv.daemon_threads = True
_cc_port = _cc_srv.server_address[1]
threading.Thread(target=_cc_srv.serve_forever, daemon=True).start()
_cc_proc, _cc_url = _cc_tunnel(_cc_port)
if not _cc_url:
    raise RuntimeError("Could not open the secure tunnel for the live engine.")
# short test (also warms up CUDA, so the first real reply doesn't pay for kernel setup)
_cc_stage("test")
_cc_t_test = time.time()
try:
    _cc_generate(llm, {"messages": [{"role": "user", "content": "Reply with OK."}], "max_tokens": 4, "temperature": 0}, lambda d: None)
    _cc_stage("test", ok=True, ms=int((time.time() - _cc_t_test) * 1000))
except Exception as e:
    print("Test skipped:", e, flush=True)
    _cc_stage("test", ok=False, ms=int((time.time() - _cc_t_test) * 1000))
_cc_stage("ready")
_cc_announce(_cc_url)
print("Live engine ready: replies now stream directly from this GPU.", flush=True)

if REQ.get("block"):
    _cc_idle = float(REQ.get("idle_min", 20)) * 60
    _cc_end = time.time() + float(REQ.get("max_hours", 11)) * 3600
    while time.time() < _cc_end:
        for _ in range(10):
            time.sleep(1)
            if _cc_live.get("stop"):
                break
        if _cc_live.get("stop"):
            print("Stopped from the app.", flush=True)
            break
        if _cc_proc.poll() is not None:  # tunnel dropped: open a new one and tell the app the new address
            print("Tunnel closed; reopening...", flush=True)
            _cc_proc, _cc_url = _cc_tunnel(_cc_port)
            if _cc_url:
                _cc_announce(_cc_url)
        if _cc_live["busy"] == 0 and time.time() - _cc_live["last"] > _cc_idle:
            print("No messages for %d minutes: stopping the live engine to save GPU time." % (_cc_idle // 60), flush=True)
            break
    print("@@LIVE_END@@", flush=True)
`;

/** Rebuilds the reply text streamed so far from a job log ("@@T@@" + JSON string per token piece). */
function streamedText(log, keepStart = false) {
  let out = '';
  for (const line of String(log || '').split('\n')) {
    if (!line.startsWith('@@T@@')) continue;
    try {
      out += JSON.parse(line.slice(5));
    } catch (_) {
      /* partial line */
    }
  }
  if (out.includes('</think>')) out = out.split('</think>').pop();
  out = out.replace(/<think>[\s\S]*$/, '');
  return keepStart ? out : out.replace(/^\s+/, '');
}

function imageCode(payload) {
  return `${HEADER(payload)}import torch
from diffusers import AutoPipelineForText2Image

if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...", flush=True)
    try:
        _pipe = AutoPipelineForText2Image.from_pretrained(MODEL_ID, torch_dtype=torch.float16, variant="fp16")
    except Exception:
        _pipe = AutoPipelineForText2Image.from_pretrained(MODEL_ID, torch_dtype=torch.float16)
    _models[MODEL_ID] = _pipe.to("cuda")
pipe = _models[MODEL_ID]

kw = dict(prompt=REQ["prompt"], num_inference_steps=int(REQ["steps"]), guidance_scale=float(REQ["guidance"]),
          width=int(REQ["width"]), height=int(REQ["height"]), num_images_per_prompt=int(REQ["n"]))
if REQ.get("negative_prompt"):
    kw["negative_prompt"] = REQ["negative_prompt"]
images = pipe(**kw).images
for i, img in enumerate(images):
    img.save(os.path.join(OUTPUT_DIR, f"image_{i}.png"))
json.dump({"count": len(images)}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
print(f"Saved {len(images)} image(s).")
`;
}

/**
 * Edits an attached image with an instruction.
 *  - mode "edit": InstructPix2Pix keeps the photo and changes only what you ask ("make the sky purple").
 *  - mode "restyle": SDXL-Turbo image-to-image redraws the whole picture ("as a watercolor painting").
 * Both fit a free T4 and take seconds once loaded.
 */
const EDIT_MODELS = { edit: 'timbrooks/instruct-pix2pix', restyle: 'stabilityai/sdxl-turbo' };
function imageEditCode(payload) {
  const mode = payload.mode === 'restyle' ? 'restyle' : 'edit';
  return `${HEADER({ hf_model: EDIT_MODELS[mode], ...payload, mode })}import math, torch
from PIL import Image, ImageOps

MODE = REQ["mode"]
files = [f for f in sorted(os.listdir(INPUT_DIR)) if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"))]
if not files:
    raise RuntimeError("No image was attached.")
src = ImageOps.exif_transpose(Image.open(os.path.join(INPUT_DIR, files[0]))).convert("RGB")
ow, oh = src.size
side = int(REQ.get("size", 768))
scale = side / max(ow, oh)
W, H = max(256, int(ow * scale) // 8 * 8), max(256, int(oh * scale) // 8 * 8)
img = src.resize((W, H), Image.LANCZOS)

if MODEL_ID not in _models:
    # one image model at a time on a 15 GB T4
    for k in [k for k in list(_models) if k != MODEL_ID and not isinstance(_models[k], tuple)]:
        try:
            del _models[k]
        except Exception:
            pass
    import gc
    gc.collect()
    torch.cuda.empty_cache()
    print(f"Loading {MODEL_ID} (first time downloads it to this runtime)...", flush=True)
    if MODE == "edit":
        from diffusers import StableDiffusionInstructPix2PixPipeline, EulerAncestralDiscreteScheduler
        p = StableDiffusionInstructPix2PixPipeline.from_pretrained(MODEL_ID, torch_dtype=torch.float16, safety_checker=None)
        p.scheduler = EulerAncestralDiscreteScheduler.from_config(p.scheduler.config)
    else:
        from diffusers import AutoPipelineForImage2Image
        try:
            p = AutoPipelineForImage2Image.from_pretrained(MODEL_ID, torch_dtype=torch.float16, variant="fp16")
        except Exception:
            p = AutoPipelineForImage2Image.from_pretrained(MODEL_ID, torch_dtype=torch.float16)
    _models[MODEL_ID] = p.to("cuda")
pipe = _models[MODEL_ID]

seed = int(REQ.get("seed") or int.from_bytes(os.urandom(3), "big"))
g = torch.Generator("cuda").manual_seed(seed)
n = max(1, min(4, int(REQ.get("n", 1))))
print(("Editing" if MODE == "edit" else "Re-imagining") + f" the image at {W}x{H}...", flush=True)
if MODE == "edit":
    out = pipe(prompt=REQ["prompt"], image=img, num_inference_steps=int(REQ.get("steps", 20)),
               image_guidance_scale=float(REQ.get("image_guidance", 1.5)), guidance_scale=float(REQ.get("guidance", 7.5)),
               negative_prompt=REQ.get("negative_prompt") or "blurry, distorted, low quality, watermark",
               num_images_per_prompt=n, generator=g).images
else:
    strength = max(0.1, min(0.95, float(REQ.get("strength", 0.6))))
    steps = max(int(REQ.get("steps", 4)), int(math.ceil(1.0 / strength)))
    out = pipe(prompt=REQ["prompt"], image=img, strength=strength, num_inference_steps=steps, guidance_scale=0.0,
               num_images_per_prompt=n, generator=g).images
for i, im in enumerate(out):
    if max(ow, oh) <= 2048 and im.size != (ow, oh):
        im = im.resize((ow, oh), Image.LANCZOS)  # same size as the original photo
    im.save(os.path.join(OUTPUT_DIR, f"edited_{i}.png"))
json.dump({"count": len(out), "mode": MODE, "seed": seed, "size": [ow, oh]}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
print(f"Saved {len(out)} edited image(s).")
`;
}

/** Picks the edit mode from the instruction: style changes redraw the whole image, everything else is a precise edit. */
function editModeFor(prompt) {
  return /\b(style|styled|as an? (painting|drawing|sketch|cartoon|anime|illustration|watercolou?r|oil painting|comic|pixar|3d render|poster)|in the style of|anime|cartoon|watercolou?r|oil painting|pencil sketch|sketch of|pixel art|cyberpunk|studio ghibli|ghibli|pixar|claymation|lego|van gogh|picasso|redraw|re-?imagine|reimagine|turn (it|this|the (image|photo|picture)) into|whole (image|picture|photo)|completely different|transform (it|this|the (image|photo)))\b/i.test(String(prompt || ''))
    ? 'restyle'
    : 'edit';
}

/**
 * Text-to-video with Wan 2.1 (1.3B), small enough for a free T4 with CPU offload.
 * A few seconds of 480p video take several minutes on a T4.
 */
const VIDEO_MODEL = 'Wan-AI/Wan2.1-T2V-1.3B-Diffusers';
const VIDEO_REQUIREMENTS = ['ftfy', 'imageio', 'imageio-ffmpeg'];
function videoCode(payload) {
  return `${HEADER({ hf_model: VIDEO_MODEL, ...payload })}import torch
from diffusers import WanPipeline, AutoencoderKLWan
from diffusers.utils import export_to_video

if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID} (first time downloads about 6 GB)...", flush=True)
    vae = AutoencoderKLWan.from_pretrained(MODEL_ID, subfolder="vae", torch_dtype=torch.float32)
    pipe = WanPipeline.from_pretrained(MODEL_ID, vae=vae, torch_dtype=torch.float16)
    pipe.enable_model_cpu_offload()  # fits the 15 GB T4
    _models[MODEL_ID] = pipe
pipe = _models[MODEL_ID]

fps = 16
frames_n = max(17, min(81, int(float(REQ.get("seconds", 2)) * fps) // 4 * 4 + 1))  # Wan wants 4k+1 frames
print(f"Generating {frames_n} frames at 832x480 (this takes several minutes on a T4)...", flush=True)
video = pipe(prompt=REQ["prompt"], negative_prompt=REQ.get("negative_prompt") or "blurry, low quality, distorted, watermark, text",
             height=480, width=832, num_frames=frames_n, guidance_scale=5.0, num_inference_steps=int(REQ.get("steps", 25))).frames[0]
export_to_video(video, os.path.join(OUTPUT_DIR, "video.mp4"), fps=fps)
json.dump({"file": "video.mp4", "frames": frames_n}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
print("Saved video.mp4")
`;
}

/** Answers a question about an attached image with a small vision-language model. */
const VISION_MODEL = 'Qwen/Qwen2.5-VL-3B-Instruct';
function visionCode(payload) {
  return `${HEADER({ hf_model: VISION_MODEL, ...payload })}import torch
from transformers import pipeline

if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...", flush=True)
    _models[MODEL_ID] = pipeline("image-text-to-text", model=MODEL_ID, torch_dtype=torch.float16, device_map="auto")
pipe = _models[MODEL_ID]

images = [os.path.join(INPUT_DIR, f) for f in sorted(os.listdir(INPUT_DIR))]
if not images:
    raise RuntimeError("No image was attached.")
content = [{"type": "image", "image": p} for p in images[:4]] + [{"type": "text", "text": REQ["question"]}]
out = pipe(text=[{"role": "user", "content": content}], max_new_tokens=int(REQ.get("max_tokens", 600)), return_full_text=False)
text = out[0]["generated_text"]
if isinstance(text, list):
    text = text[-1].get("content", "") if text else ""
json.dump({"text": str(text).strip(), "finish_reason": "stop"}, open(os.path.join(OUTPUT_DIR, "response.json"), "w", encoding="utf-8"))
print("Answered about", len(images), "image(s).")
`;
}

/** The same question about each picture separately (story panels): one model load, one answer per picture. */
function visionBatchCode(payload) {
  return `${HEADER({ hf_model: VISION_MODEL, ...payload })}import torch
from transformers import pipeline

if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...", flush=True)
    _models[MODEL_ID] = pipeline("image-text-to-text", model=MODEL_ID, torch_dtype=torch.float16, device_map="auto")
pipe = _models[MODEL_ID]

images = [os.path.join(INPUT_DIR, f) for f in sorted(os.listdir(INPUT_DIR))]
answers = []
for i, p in enumerate(images):
    content = [{"type": "image", "image": p}, {"type": "text", "text": REQ["question"]}]
    try:
        out = pipe(text=[{"role": "user", "content": content}], max_new_tokens=int(REQ.get("max_tokens", 500)), return_full_text=False)
        text = out[0]["generated_text"]
        if isinstance(text, list):
            text = text[-1].get("content", "") if text else ""
    except Exception as e:
        text = "ERROR: %s" % e
    answers.append({"file": os.path.basename(p), "text": str(text).strip()})
    print("Read picture %d of %d" % (i + 1, len(images)), flush=True)
json.dump({"answers": answers}, open(os.path.join(OUTPUT_DIR, "response.json"), "w", encoding="utf-8"))
`;
}

function sttCode(payload) {
  return `${HEADER(payload)}import torch
from transformers import pipeline

if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...", flush=True)
    _models[MODEL_ID] = pipeline("automatic-speech-recognition", model=MODEL_ID, device=0 if torch.cuda.is_available() else -1)
asr = _models[MODEL_ID]

files = sorted(os.listdir(INPUT_DIR))
if not files:
    raise RuntimeError("No audio file was uploaded.")
kw = {"return_timestamps": True}
if REQ.get("language"):
    kw["generate_kwargs"] = {"language": REQ["language"]}
r = asr(os.path.join(INPUT_DIR, files[0]), **kw)
chunks = [{"start": (c.get("timestamp") or (None, None))[0], "end": (c.get("timestamp") or (None, None))[1], "text": c.get("text", "")}
          for c in r.get("chunks", [])]
json.dump({"text": r["text"].strip(), "chunks": chunks}, open(os.path.join(OUTPUT_DIR, "response.json"), "w", encoding="utf-8"))
print("Transcribed", files[0])
`;
}

// ---------------------------------------------------------------- embeddings (/v1/embeddings)
const EMBED_MODEL = { id: 'text-embedding-bge-small', type: 'embed', hf: 'BAAI/bge-small-en-v1.5' };

/** Turns texts into vectors with a sentence-transformers model (small; runs on any GPU, even a CPU runtime). */
function embedCode(payload) {
  return `${HEADER(payload)}import subprocess, sys
try:
    import sentence_transformers  # noqa
except ImportError:
    print("Installing sentence-transformers...", flush=True)
    subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "sentence-transformers"])
from sentence_transformers import SentenceTransformer
import torch

if ("embed", MODEL_ID) not in _models:
    print(f"Loading {MODEL_ID}...", flush=True)
    _models[("embed", MODEL_ID)] = SentenceTransformer(MODEL_ID, device="cuda" if torch.cuda.is_available() else "cpu", trust_remote_code=True)
m = _models[("embed", MODEL_ID)]
texts = [str(t) for t in REQ["input"]]
vecs = m.encode(texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)
tokens = sum(len(m.tokenizer(t)["input_ids"]) for t in texts) if hasattr(m, "tokenizer") else 0
json.dump({"data": [v.tolist() for v in vecs], "prompt_tokens": tokens}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
print("Embedded %d text(s)." % len(texts), flush=True)
`;
}

// ---------------------------------------------------------------- sampling settings (as in LM Studio / Bionic)
const SAMPLING_KEYS = ['top_k', 'min_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty', 'seed', 'json_schema', 'json_mode', 'thinking', 'continue'];
const num = (v, lo, hi, int = false) => {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n)) return undefined;
  const c = Math.max(lo, Math.min(hi, n));
  return int ? Math.round(c) : c;
};

/**
 * The extra settings of an OpenAI-style request (plus LM Studio's names), checked and clamped:
 * top_k, min_p, repeat_penalty, presence/frequency penalty, seed, structured output (response_format) and thinking.
 */
function samplingFromBody(body) {
  const b = body || {};
  const out = {
    top_k: num(b.top_k, 0, 500, true),
    min_p: num(b.min_p, 0, 1),
    repeat_penalty: num(b.repeat_penalty ?? b.repetition_penalty, 0.5, 2.5),
    presence_penalty: num(b.presence_penalty, -2, 2),
    frequency_penalty: num(b.frequency_penalty, -2, 2),
    seed: num(b.seed, 0, 2 ** 31 - 1, true),
  };
  const rf = b.response_format;
  if (rf && rf.type === 'json_schema' && rf.json_schema) out.json_schema = rf.json_schema.schema || rf.json_schema;
  else if (rf && rf.type === 'json_object') out.json_mode = true;
  // thinking: our own switch, OpenAI's reasoning_effort, or LM Studio's reasoning setting
  const think = b.cc_thinking ?? (b.reasoning_effort ? b.reasoning_effort !== 'none' && b.reasoning_effort !== 'minimal' : undefined) ?? (b.reasoning && typeof b.reasoning === 'object' ? b.reasoning.effort !== 'none' : undefined);
  if (think) out.thinking = true;
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/** The sampling settings already in a job payload (to pass on to a live engine). */
const samplingOf = (payload) => Object.fromEntries(SAMPLING_KEYS.filter((k) => payload && payload[k] != null).map((k) => [k, payload[k]]));

/** OpenAI message content can be a string or an array of parts; the models here take plain text. */
function normalizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) {
    const e = new Error('"messages" must be a non-empty array.');
    e.status = 400;
    throw e;
  }
  return messages.map((m) => {
    let content = m.content;
    if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p && p.type === 'text' ? p.text : '')).filter(Boolean).join('\n');
    const role = m.role === 'developer' ? 'system' : ['system', 'user', 'assistant'].includes(m.role) ? m.role : 'user';
    return { role, content: String(content ?? '') };
  });
}

function parseSize(size) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(size || '512x512'));
  const clamp = (v) => Math.max(256, Math.min(1536, Math.round(Number(v) / 8) * 8));
  return m ? { width: clamp(m[1]), height: clamp(m[2]) } : { width: 512, height: 512 };
}

/** Live engine program: loads the model, serves it over a tunnel (see LIVE_SERVER). */
function liveServerCode(payload) {
  return HEADER(payload) + LLAMA_LOADER + FIT_CTX + GGUF_BODY + GGUF_GEN + LIVE_SERVER;
}

module.exports = { embedCode, EMBED_MODEL, samplingFromBody, samplingOf, SAMPLING_KEYS, liveServerCode, DEFAULT_MODELS, resolveModel, streamedText, chatCode, ggufChatCode, imageEditCode, editModeFor, EDIT_MODELS, videoCode, visionCode, visionBatchCode, VIDEO_MODEL, VIDEO_REQUIREMENTS, VISION_MODEL, imageCode, sttCode, normalizeMessages, parseSize };
