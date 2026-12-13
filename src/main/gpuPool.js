'use strict';
// GPU pool: several GPU accounts (Kaggle sessions, Colab runtimes) work as ONE big GPU for a chat model
// that is too large for any single one of them.
//
// How: llama.cpp's RPC backend. One machine (the "head") loads the model and runs it; every other
// machine (a "helper") runs ggml-rpc-server and lends its GPU memory: the head puts part of the model's
// layers on the helpers' GPUs and sends them the work for each token over the network.
//
//   app ──HTTPS──▶ head proxy ──▶ llama-server --rpc 127.0.0.1:p1,p2 ──▶ local forwarders
//                                                                         │ (WebSocket over HTTPS)
//                                     helper: ggml-rpc-server ◀── key-checked bridge ◀── Cloudflare tunnel
//
// The RPC protocol has no password and must never be open to the internet, so it only listens on
// 127.0.0.1 and is reached through a bridge that requires the pool's random key. Machines on different
// accounts are connected over the internet, so replies are slower than on one machine (a few words per
// second) and the first load takes a while (llama.cpp is compiled on each machine, and the helpers' part
// of the model is sent to them; helpers pre-download the model so most of it does not cross the tunnel).

const crypto = require('crypto');
const fs = require('fs');
const { buildRunnerScript } = require('./kaggle');

const HEAD_SLUG = 'cc-pool-head';
const HEAD_TITLE = 'CC Pool Head'; // Kaggle derives the slug from the title
const HELPER_SLUG = 'cc-pool-helper';
const HELPER_TITLE = 'CC Pool Helper';

/** Usable GPU memory per machine (GB): a Kaggle session has 2 × T4, a free Colab runtime one T4. */
const NODE_GB = { kaggle: 29, colab: 14.5 };
/** Memory each machine keeps free for its own work (compute buffers, CUDA context). */
const NODE_OVERHEAD_GB = 1.5;

const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');

/** All files of a model: a split GGUF ("-00001-of-00003.gguf") has several parts. */
function modelFiles(file) {
  const m = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(file);
  if (!m) return [file];
  const total = Number(m[2]);
  return Array.from({ length: total }, (_, i) => file.replace(m[0], `-${String(i + 1).padStart(5, '0')}-of-${m[2]}.gguf`));
}

/**
 * Which accounts to use and how much memory they give together. The head is a Kaggle account when there
 * is one (two GPUs, and the session stays up by itself).
 * accounts: [{id, provider: 'kaggle'|'google', username?, gpuGb?}]
 */
function planPool(needGb, accounts) {
  const list = (accounts || []).map((a) => ({ ...a, gb: Number(a.gpuGb) || NODE_GB[a.provider === 'kaggle' ? 'kaggle' : 'colab'] }));
  const head = list.find((a) => a.provider === 'kaggle') || list[0] || null;
  const ordered = head ? [head, ...list.filter((a) => a !== head)] : [];
  const totalGb = Math.round(ordered.reduce((n, a) => n + Math.max(0, a.gb - NODE_OVERHEAD_GB), 0) * 10) / 10;
  const need = Number(needGb) || 0;
  return { head, helpers: ordered.slice(1), totalGb, needGb: need, enough: !need || totalGb >= need };
}

/** The last "@@LIVE@@{…}" (head) or "@@POOL@@{…}" (helper) announcement in a log. */
function parseAnnounce(log, tag) {
  const lines = String(log || '').split('\n');
  let ended = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(`${tag}_END@@`)) ended = true;
    const at = lines[i].indexOf(`${tag}@@`);
    if (at >= 0) {
      try {
        return { ...JSON.parse(lines[i].slice(at + tag.length + 2)), ended };
      } catch (_) {
        /* partial line */
      }
    }
  }
  return ended ? { ended } : null;
}

/** What a pool machine is doing right now, from its log. */
function nodeStage(log) {
  const lines = String(log || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (/^@@/.test(l)) continue;
    if (/Pool helper ready|Pool head ready/.test(l)) return 'Ready';
    let m;
    if ((m = /Compiling (\S+): (\d+)%/.exec(l))) return `Compiling llama.cpp (${m[1]}) · ${m[2]}%`;
    if (/Compiling|Getting llama\.cpp/.test(l)) return 'Compiling llama.cpp with GPU sharing (10–20 min the first time)';
    if ((m = /Pre-loading the model: (\d+)%/.exec(l))) return `Pre-loading its part of the model · ${m[1]}%`;
    if (/Downloading /.test(l)) return 'Downloading the model';
    if (/Loading the model across/.test(l)) return 'Loading the model across the pooled GPUs (the slow part)';
    if (/load_tensors|offloaded|RPC/.test(l)) return `Loading: ${l.slice(0, 120)}`;
    if (/secure tunnel/.test(l)) return 'Opening the secure connection';
    if (/Traceback|Error|failed/i.test(l) && i === lines.length - 1) return `Problem: ${l.slice(0, 160)}`;
  }
  return 'Starting the GPU machine';
}

// ------------------------------------------------------------------ the program each machine runs
const { FIT_CTX } = require('./contextSize');
const NODE = String.raw`import os, sys, re, json, time, base64, socket, struct, shutil, asyncio, threading, subprocess, glob, ctypes
CFG = json.loads(base64.b64decode("__CFG__").decode("utf-8"))
${FIT_CTX}
ROLE = CFG["role"]
KEY = CFG["key"]
WORK = CFG.get("work") or "/tmp/cc_pool"
os.makedirs(WORK, exist_ok=True)
STATE = {"stop": False, "last": time.time(), "busy": 0, "conns": 0, "used": False, "ready": False, "cached": 0}
HASH_THRESHOLD = 10 * 1024 * 1024  # llama.cpp RPC sends a hash instead of the data above this size

def say(m):
    print(m, flush=True)

def tail(path, n=1500):
    try:
        return open(path, errors="replace").read()[-n:]
    except Exception:
        return ""

def pip_install(*pk):
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", *pk], check=False)

def need_ws():
    try:
        from websockets.asyncio.server import serve  # noqa: F401
    except Exception:
        say("Installing the connection library (websockets)...")
        pip_install("websockets>=13,<16")
        for m in [k for k in list(sys.modules) if k == "websockets" or k.startswith("websockets.")]:
            del sys.modules[m]
        import importlib
        importlib.invalidate_caches()

def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p

def gpus():
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,compute_cap", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=30).stdout
    except Exception:
        return []
    res = []
    for l in out.splitlines():
        p = [x.strip() for x in l.split(",")]
        if len(p) >= 3:
            try:
                res.append({"name": p[0], "gb": round(float(p[1]) / 1024, 1), "cc": p[2]})
            except Exception:
                pass
    return res

# llama.cpp from earlier runs of a pool on this machine (Colab keeps processes between jobs)
subprocess.run(["pkill", "-f", "/cc_llama/"], check=False)

# ---------------------------------------------------------------- llama.cpp with the RPC backend
def build_llama(targets):
    g = gpus()
    if not g:
        raise RuntimeError("This machine has no GPU.")
    archs = ";".join(sorted({x["cc"].replace(".", "") for x in g}))
    ref = CFG["llama_ref"]
    root = os.path.join(os.path.expanduser("~"), ".cache", "cc_llama", re.sub(r"[^A-Za-z0-9._-]", "_", ref)[:40] + "-" + archs.replace(";", "_"))
    build = os.path.join(root, "build")
    bindir = os.path.join(build, "bin")

    def find(names):
        for n in names:
            p = os.path.join(bindir, n)
            if os.path.isfile(p):
                return p
        return None

    if all(find(t) for t in targets):
        say("llama.cpp is already compiled on this machine.")
        return [find(t) for t in targets]
    src = os.path.join(root, "src")
    if not os.path.isfile(os.path.join(src, "CMakeLists.txt")):
        say("Getting llama.cpp " + ref[:12] + "...")
        shutil.rmtree(src, ignore_errors=True)
        os.makedirs(src)
        subprocess.run(["git", "init", "-q"], cwd=src, check=True)
        subprocess.run(["git", "remote", "add", "origin", "https://github.com/ggml-org/llama.cpp"], cwd=src, check=True)
        subprocess.run(["git", "fetch", "-q", "--depth", "1", "origin", ref], cwd=src, check=True)
        subprocess.run(["git", "checkout", "-q", "FETCH_HEAD"], cwd=src, check=True)
    env = dict(os.environ)
    env["PATH"] = "/usr/local/cuda/bin:" + env.get("PATH", "")
    log = os.path.join(root, "build.log")
    say("Compiling llama.cpp with GPU sharing for this GPU (sm_%s); about 10-20 minutes the first time..." % archs)
    with open(log, "w") as lf:
        r = subprocess.run(["cmake", "-S", src, "-B", build, "-DGGML_CUDA=ON", "-DGGML_RPC=ON", "-DLLAMA_CURL=OFF",
                            "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_CUDA_ARCHITECTURES=" + archs,
                            "-DLLAMA_BUILD_TESTS=OFF", "-DLLAMA_BUILD_EXAMPLES=OFF"], stdout=lf, stderr=subprocess.STDOUT, env=env)
    if r.returncode:
        raise RuntimeError("Configuring llama.cpp failed: " + tail(log))
    jobs = str(max(2, os.cpu_count() or 2))
    for names in targets:
        done = False
        for n in names:
            p = subprocess.Popen(["cmake", "--build", build, "--config", "Release", "-j", jobs, "--target", n],
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
            last = -10
            with open(log, "a") as lf:
                for line in p.stdout:
                    lf.write(line)
                    m = re.match(r"^\[\s*(\d+)%\]", line)
                    if m and int(m.group(1)) >= last + 10:
                        last = int(m.group(1))
                        say("Compiling %s: %d%%" % (n, last))
            if p.wait() == 0 and find([n]):
                done = True
                break
        if not done:
            raise RuntimeError("Compiling llama.cpp failed: " + tail(log))
    return [find(t) for t in targets]

# ---------------------------------------------------------------- secure tunnel (Cloudflare quick tunnel)
def tunnel(port):
    exe = os.path.join(os.path.expanduser("~"), ".cache", "cc_cloudflared")
    if not os.path.exists(exe):
        import requests
        say("Getting the secure tunnel program (cloudflared)...")
        os.makedirs(os.path.dirname(exe), exist_ok=True)
        with requests.get("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(exe + ".part", "wb") as f:
                for chunk in r.iter_content(chunk_size=1 << 20):
                    f.write(chunk)
        os.replace(exe + ".part", exe)
        os.chmod(exe, 0o755)
    p = subprocess.Popen([exe, "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:%d" % port],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    url, t0 = None, time.time()
    for line in p.stdout:
        hit = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
        if hit:
            url = hit.group(0)
            break
        if time.time() - t0 > 120:
            break
    threading.Thread(target=lambda: [None for _ in p.stdout], daemon=True).start()
    return p, url

# ---------------------------------------------------------------- TCP <-> WebSocket pump
async def pump(reader, writer, ws):
    try:
        writer.get_extra_info("socket").setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except Exception:
        pass

    async def up():  # local TCP -> WebSocket
        while True:
            b = await reader.read(1 << 20)
            if not b:
                break
            await ws.send(b)

    async def down():  # WebSocket -> local TCP
        async for m in ws:
            writer.write(m if isinstance(m, (bytes, bytearray)) else m.encode("utf-8"))
            await writer.drain()

    tasks = [asyncio.ensure_future(up()), asyncio.ensure_future(down())]
    _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for t in pending:
        t.cancel()
    try:
        writer.close()
    except Exception:
        pass

# ---------------------------------------------------------------- helper: pre-fill the RPC cache
FNV_C = "#include <stdint.h>\n#include <stddef.h>\nuint64_t cc_fnv(const unsigned char *d, size_t n, uint64_t h) { for (size_t i = 0; i < n; i++) { h ^= d[i]; h *= 0x100000001b3ULL; } return h; }\n"

def fnv_lib():
    c, so = os.path.join(WORK, "fnv.c"), os.path.join(WORK, "fnv.so")
    open(c, "w").write(FNV_C)
    subprocess.run(["gcc", "-O3", "-shared", "-fPIC", "-o", so, c], check=True)
    lib = ctypes.CDLL(so)
    lib.cc_fnv.restype = ctypes.c_uint64
    lib.cc_fnv.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint64]
    return lib

class Src:
    """Reads a file from Hugging Face front to back (one download, no copy of the whole file kept)."""
    def __init__(self, url):
        import requests
        h = {"Authorization": "Bearer " + os.environ["HF_TOKEN"]} if os.environ.get("HF_TOKEN") else {}
        self.r = requests.get(url, stream=True, timeout=120, headers=h)
        self.r.raise_for_status()
        self.raw = self.r.raw
        self.pos = 0
        self.total = int(self.r.headers.get("Content-Length") or 0)

    def read(self, n):
        out = bytearray()
        while len(out) < n:
            b = self.raw.read(min(n - len(out), 8 << 20))
            if not b:
                raise EOFError("the download ended early")
            out += b
        self.pos += n
        return bytes(out)

    def skip(self, n):
        while n > 0:
            k = min(n, 8 << 20)
            self.read(k)
            n -= k

def prefill(cache_dir):
    """llama.cpp's RPC cache: a big tensor is stored as a file named after the FNV-1a hash of its bytes.
    The head sends the hash first; when the helper already has the file, the data never crosses the
    tunnel. So the helper reads the model itself (fast, straight from Hugging Face) and fills the cache."""
    try:
        from gguf.constants import GGML_QUANT_SIZES, GGMLQuantizationType
    except Exception:
        pip_install("gguf")
        from gguf.constants import GGML_QUANT_SIZES, GGMLQuantizationType
    lib = fnv_lib()
    os.makedirs(cache_dir, exist_ok=True)
    scalar = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
    for fi, name in enumerate(CFG["files"]):
        s = Src("https://huggingface.co/%s/resolve/main/%s" % (CFG["hf"], name))
        u32 = lambda: struct.unpack("<I", s.read(4))[0]
        u64 = lambda: struct.unpack("<Q", s.read(8))[0]
        gstr = lambda: s.read(u64()).decode("utf-8", "replace")

        def value(t):
            if t in scalar:
                return s.read(scalar[t])
            if t == 8:
                return gstr()
            if t == 9:
                at, n = u32(), u64()
                if at in scalar:
                    s.skip(scalar[at] * n)
                else:
                    for _ in range(n):
                        value(at)
                return None
            raise ValueError("unknown GGUF value type %d" % t)

        if s.read(4) != b"GGUF":
            raise ValueError(name + " is not a GGUF file")
        u32()
        n_t, n_kv = u64(), u64()
        align = 32
        for _ in range(n_kv):
            k = gstr()
            v = value(u32())
            if k == "general.alignment" and isinstance(v, bytes) and len(v) == 4:
                align = struct.unpack("<I", v)[0]
        tensors = []
        for _ in range(n_t):
            tname = gstr()
            dims = [u64() for _ in range(u32())]
            tt, off = u32(), u64()
            size = None
            try:
                blk, tsz = GGML_QUANT_SIZES[GGMLQuantizationType(tt)]
                n = 1
                for d in dims:
                    n *= d
                size = n // blk * tsz
            except Exception:
                pass
            tensors.append((off, size, tname))
        start = (s.pos + align - 1) // align * align
        total = sum(t[1] or 0 for t in tensors) or 1
        done, shown = 0, -10
        for off, size, tname in sorted(tensors):
            s.skip(start + off - s.pos)
            if not size or size <= HASH_THRESHOLD:
                continue
            if shutil.disk_usage(cache_dir).free < size + (3 << 30):
                say("The disk is nearly full: the rest of the model will be sent over the connection instead.")
                return
            h, left = 0xcbf29ce484222325, size
            tmp = os.path.join(cache_dir, ".part")
            with open(tmp, "wb") as f:
                while left > 0:
                    b = s.read(min(left, 8 << 20))
                    h = lib.cc_fnv(b, len(b), h)
                    f.write(b)
                    left -= len(b)
            os.replace(tmp, os.path.join(cache_dir, "%016x" % h))
            STATE["cached"] += 1
            done += size
            pct = int(done * 100 / total)
            if pct >= shown + 10:
                shown = pct
                say("Pre-loading the model: %d%% (file %d of %d)" % (pct, fi + 1, len(CFG["files"])))
        s.r.close()

# ---------------------------------------------------------------- helper
def helper():
    need_ws()
    base = os.path.join(WORK, "rpc_cache")
    pre = {"error": None}

    def run_prefill():
        try:
            prefill(os.path.join(base, "rpc"))  # ggml-rpc-server reads $LLAMA_CACHE/rpc
        except Exception as e:
            pre["error"] = str(e)[:300]

    t = threading.Thread(target=run_prefill, daemon=True)
    if CFG.get("prefill", True):
        t.start()
    rpc_bin, = build_llama([["ggml-rpc-server", "rpc-server"]])
    rpc_port = free_port()
    env = dict(os.environ, LLAMA_CACHE=base)
    rlog = os.path.join(WORK, "rpc.log")
    rpc = None
    for extra in (["-c"], []):
        rpc = subprocess.Popen([rpc_bin, "-H", "127.0.0.1", "-p", str(rpc_port)] + extra, stdout=open(rlog, "w"), stderr=subprocess.STDOUT, env=env)
        time.sleep(4)
        if rpc.poll() is None:
            break
    if rpc.poll() is not None:
        raise RuntimeError("The GPU sharing server did not start: " + tail(rlog))
    if t.is_alive():
        say("Waiting for the model pre-load to finish...")
        t.join()
    if pre["error"]:
        say("Pre-loading skipped (" + pre["error"] + "); the model will be sent over the connection instead.")

    loop = asyncio.new_event_loop()
    bport = free_port()

    async def serve_bridge():
        from websockets.asyncio.server import serve

        def check(conn, req):
            path = req.path.split("?")[0]
            if path == "/" + KEY + "/health":
                return conn.respond(200, json.dumps({"ready": True, "conns": STATE["conns"], "gpus": gpus(), "cached": STATE["cached"]}) + "\n")
            if path == "/" + KEY + "/shutdown":
                STATE["stop"] = True
                return conn.respond(200, "stopping\n")
            if path != "/" + KEY:
                return conn.respond(401, "unauthorized\n")
            return None

        async def handler(ws):
            STATE["conns"] += 1
            STATE["used"] = True
            try:
                reader, writer = await asyncio.open_connection("127.0.0.1", rpc_port)
                await pump(reader, writer, ws)
            except Exception as e:
                say("Connection problem: " + str(e)[:200])
            finally:
                STATE["conns"] -= 1
                STATE["last"] = time.time()

        async with serve(handler, "127.0.0.1", bport, process_request=check, max_size=None, compression=None, ping_interval=20, ping_timeout=120):
            while not STATE["stop"]:
                await asyncio.sleep(1)

    threading.Thread(target=lambda: loop.run_until_complete(serve_bridge()), daemon=True).start()
    proc, url = tunnel(bport)
    if not url:
        raise RuntimeError("Could not open the secure tunnel.")
    g = gpus()

    def announce():
        print("@@POOL@@" + json.dumps({"url": url, "gpus": g, "gb": round(sum(x["gb"] for x in g), 1), "cached": STATE["cached"]}), flush=True)

    announce()
    say("Pool helper ready: lending %.0f GB of GPU memory (%s)." % (sum(x["gb"] for x in g), ", ".join(x["name"] for x in g)))
    t_ready = time.time()
    idle = float(CFG.get("idle_min", 30)) * 60
    end = time.time() + float(CFG.get("max_hours", 11)) * 3600
    while time.time() < end and not STATE["stop"]:
        time.sleep(5)
        if rpc.poll() is not None:
            say("The GPU sharing server stopped: " + tail(rlog, 600))
            break
        if proc.poll() is not None:
            say("Tunnel closed; reopening...")
            proc, url = tunnel(bport)
            if url:
                announce()
        quiet = time.time() - max(STATE["last"], t_ready)
        if STATE["conns"] == 0 and quiet > (idle if STATE["used"] else max(idle, 5400)):
            say("Not used for %d minutes: stopping to save GPU time." % (quiet // 60))
            break
    STATE["stop"] = True
    try:
        rpc.terminate()
    except Exception:
        pass
    print("@@POOL_END@@", flush=True)

# ---------------------------------------------------------------- head
def head():
    need_ws()
    import requests
    dl = {"paths": None, "error": None}

    def download():
        try:
            # a saved copy on Kaggle is used only when it has every part (llama.cpp finds the parts next to the first)
            saved = []
            for f in CFG["files"]:
                hit = glob.glob(os.path.join("/kaggle/input", "**", os.path.basename(f)), recursive=True) if os.path.isdir("/kaggle/input") else []
                saved.append(hit[0] if hit else None)
            if all(saved) and len({os.path.dirname(x) for x in saved}) == 1:
                say("Using the saved copy of the model.")
                dl["paths"] = saved
                return
            paths = []
            for f in CFG["files"]:
                say("Downloading " + f + "...")
                from huggingface_hub import hf_hub_download
                paths.append(hf_hub_download(CFG["hf"], f, local_dir=os.path.join(WORK, "model")))
            dl["paths"] = paths
        except Exception as e:
            dl["error"] = str(e)[:400]

    t = threading.Thread(target=download, daemon=True)
    t.start()
    server_bin, = build_llama([["llama-server"]])
    t.join()
    if dl["error"]:
        raise RuntimeError("Downloading the model failed: " + dl["error"])

    # helpers that answer (a helper whose session ended is left out)
    helpers = []
    for h in CFG.get("helpers") or []:
        try:
            r = requests.get(h["url"].rstrip("/") + "/" + KEY + "/health", timeout=20)
            if r.ok:
                helpers.append(h)
                continue
        except Exception:
            pass
        say("A helper GPU did not answer and is left out: " + h["url"])
    if CFG.get("helpers") and not helpers:
        raise RuntimeError("None of the helper GPUs answered.")

    # local ports that lead to the helpers' GPU servers
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()
    ports = []

    async def forwarders():
        from websockets.asyncio.client import connect
        for h in helpers:
            url = re.sub(r"^http", "ws", h["url"].rstrip("/")) + "/" + KEY

            async def on_client(reader, writer, url=url):
                try:
                    async with connect(url, max_size=None, compression=None, ping_interval=20, ping_timeout=120, open_timeout=60, close_timeout=5) as ws:
                        await pump(reader, writer, ws)
                except Exception as e:
                    say("Connection to a helper GPU failed: " + str(e)[:200])
                    try:
                        writer.close()
                    except Exception:
                        pass

            srv = await asyncio.start_server(on_client, "127.0.0.1", 0)
            ports.append(srv.sockets[0].getsockname()[1])

    asyncio.run_coroutine_threadsafe(forwarders(), loop).result(60)

    lport = free_port()
    llama = "http://127.0.0.1:%d" % lport
    slog = os.path.join(WORK, "server.log")
    base = [server_bin, "-m", dl["paths"][0], "--host", "127.0.0.1", "--port", str(lport), "-ngl", "999"]
    if ports:
        base += ["--rpc", ",".join("127.0.0.1:%d" % p for p in ports)]
    say("Loading the model across %d machine(s): this machine and %d helper(s)..." % (1 + len(ports), len(ports)))
    srv = None
    paths = dl["paths"]
    want = int(CFG.get("n_ctx") or 0)
    def sizes(q8):
        out = [want or _cc_fit_ctx(paths[0], sum(os.path.getsize(p) for p in paths), [float(g) * 0.95e9 for g in CFG.get("gpu_gb") or [15]], q8)]
        while not want and out[-1] > 8192:
            out.append(max(8192, out[-1] // 2))  # smaller ones, when the memory is not enough after all
        return out
    # the context in 8-bit numbers fits nearly twice as much; 16-bit ones for a model or server that refuses that
    q8_flags, plain = ["-ctk", "q8_0", "-ctv", "q8_0"], ["--jinja", "-np", "1"]
    tries = [(c, q8_flags + plain) for c in sizes(True)] + [(c, e) for c in sizes(False) for e in (plain, [])]
    too_big, no_q8 = set(), False
    for n, (ctx, extra) in enumerate(tries):
        q8 = extra[:4] == q8_flags
        if (ctx, q8) in too_big or (q8 and no_q8):
            continue
        say("Context: %d tokens in %s-bit numbers" % (ctx, "8" if q8 else "16"))
        srv = subprocess.Popen(base + ["-c", str(ctx)] + extra, stdout=open(slog, "w"), stderr=subprocess.STDOUT)
        seen, t0 = 0, time.time()
        ready = False
        while srv.poll() is None:
            try:
                if requests.get(llama + "/health", timeout=5).status_code == 200:
                    ready = True
                    break
            except Exception:
                pass
            text = tail(slog, 1 << 20)
            for line in text[seen:].splitlines():
                if re.search(r"RPC|load_tensors|offloaded|model size|out of memory|error|failed", line, re.I):
                    say(line.strip()[:220])
            seen = len(text)
            if time.time() - t0 > 3 * 3600:
                raise RuntimeError("Loading took more than 3 hours.")
            time.sleep(5)
        if ready:
            break
        if extra and re.search(r"invalid argument|unknown argument|unrecognized", tail(slog), re.I):
            no_q8 = no_q8 or q8
            continue
        too_big.add((ctx, q8))
        if n < len(tries) - 1 and any((c, e[:4] == q8_flags) not in too_big for c, e in tries[n + 1:]):
            continue
        raise RuntimeError("The model could not be loaded across the pooled GPUs: " + tail(slog))

    import http.server

    class Proxy(http.server.BaseHTTPRequestHandler):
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
            if self.headers.get("Authorization", "") != "Bearer " + KEY:
                self._send(401, {"error": {"message": "unauthorized"}})
                return False
            return True

        def do_GET(self):
            if not self._ok():
                return
            alive = srv.poll() is None
            self._send(200 if alive else 410, {"ready": alive, "model": CFG["hf"], "file": CFG["files"][0], "busy": STATE["busy"],
                                               "helpers": len(ports), "idle_s": int(time.time() - STATE["last"])})

        def do_POST(self):
            if not self._ok():
                return
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            except Exception:
                return self._send(400, {"error": {"message": "bad JSON"}})
            if self.path.rstrip("/") == "/shutdown":
                STATE["stop"] = True
                return self._send(200, {"ok": True})
            if srv.poll() is not None:
                return self._send(410, {"error": {"message": "The pooled model stopped."}})
            req = {"messages": body.get("messages") or [], "max_tokens": int(body.get("max_tokens") or 1024),
                   "temperature": float(body.get("temperature", 0.7)), "top_p": float(body.get("top_p", 1.0)),
                   "stop": body.get("stop") or [], "stream": True}
            for k in ("top_k", "min_p", "repeat_penalty", "presence_penalty", "frequency_penalty", "seed", "json_schema"):  # llama-server takes them too
                if body.get(k) is not None:
                    req[k] = body[k]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            def emit(obj):
                self.wfile.write(("data: " + json.dumps(obj) + "\n\n").encode("utf-8"))
                self.wfile.flush()

            STATE["busy"] += 1
            STATE["last"] = time.time()
            finish, ntok, tps = "stop", 0, None
            try:
                with requests.post(llama + "/v1/chat/completions", json=req, stream=True, timeout=(15, 1800)) as r:
                    if r.status_code != 200:
                        emit({"error": {"message": "llama-server: HTTP %d %s" % (r.status_code, r.text[:300])}})
                    else:
                        for line in r.iter_lines(decode_unicode=True):
                            if not line or not line.startswith("data:"):
                                continue
                            d = line[5:].strip()
                            if d == "[DONE]":
                                break
                            try:
                                j = json.loads(d)
                            except Exception:
                                continue
                            ch = (j.get("choices") or [{}])[0]
                            c = (ch.get("delta") or {}).get("content")
                            if c:
                                ntok += 1
                                emit({"choices": [{"index": 0, "delta": {"content": c}}]})
                            if ch.get("finish_reason"):
                                finish = ch["finish_reason"]
                            tm = j.get("timings") or {}
                            if tm.get("predicted_per_second"):
                                tps = round(float(tm["predicted_per_second"]), 2)
                                ntok = int(tm.get("predicted_n") or ntok)
                emit({"choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "cc": {"finish_reason": finish, "completion_tokens": ntok, "tokens_per_second": tps}})
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                say("The app closed the connection (Stop).")
            finally:
                STATE["busy"] -= 1
                STATE["last"] = time.time()

    hs = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    hs.daemon_threads = True
    threading.Thread(target=hs.serve_forever, daemon=True).start()
    proc, url = tunnel(hs.server_address[1])
    if not url:
        raise RuntimeError("Could not open the secure tunnel.")
    total = round(sum(x["gb"] for x in gpus()), 1)

    def announce():
        print("@@LIVE@@" + json.dumps({"url": url, "model": CFG["hf"], "file": CFG["files"][0], "n_ctx": ctx, "helpers": len(ports)}), flush=True)

    announce()
    say("Pool head ready: the model runs on this machine (%.0f GB) and %d helper machine(s)." % (total, len(ports)))
    idle = float(CFG.get("idle_min", 30)) * 60
    end = time.time() + float(CFG.get("max_hours", 11)) * 3600
    while time.time() < end and not STATE["stop"]:
        time.sleep(5)
        if srv.poll() is not None:
            say("The pooled model stopped (a helper GPU may have disconnected): " + tail(slog, 600))
            break
        if proc.poll() is not None:
            say("Tunnel closed; reopening...")
            proc, url = tunnel(hs.server_address[1])
            if url:
                announce()
        if STATE["busy"] == 0 and time.time() - STATE["last"] > idle:
            say("No messages for %d minutes: stopping the pool to save GPU time." % (idle // 60))
            break
    STATE["stop"] = True
    for h in helpers:
        try:
            requests.get(h["url"].rstrip("/") + "/" + KEY + "/shutdown", timeout=15)
        except Exception:
            pass
    try:
        srv.terminate()
    except Exception:
        pass
    print("@@LIVE_END@@", flush=True)

if ROLE == "helper":
    helper()
else:
    head()
`;

/** Program for one pool machine (Kaggle runs it as the session's main program). */
function nodeCode(cfg) {
  return NODE.replace('__CFG__', b64(cfg));
}

/**
 * Colab job: starts the pool program as its own background process on the runtime (so the bridge stays
 * free for other jobs), waits until it announces its address, and returns that address.
 */
function colabJobCode(cfg) {
  const node = Buffer.from(nodeCode({ ...cfg, work: `/content/cc_pool_${cfg.role}` }), 'utf8').toString('base64');
  return String.raw`import os, sys, time, json, base64, subprocess
NODE = base64.b64decode("${node}").decode("utf-8")
p = "/content/cc_pool_${cfg.role}.py"
open(p, "w").write(NODE)
log = p + ".log"
subprocess.run(["pkill", "-f", p], check=False)
proc = subprocess.Popen([sys.executable, "-u", p], stdout=open(log, "w"), stderr=subprocess.STDOUT, start_new_session=True)
pos, found, t0 = 0, None, time.time()
while time.time() - t0 < 110 * 60:
    time.sleep(3)
    data = open(log, errors="replace").read()
    for line in data[pos:].splitlines():
        print(line, flush=True)
        if "@@POOL@@" in line or "@@LIVE@@" in line:
            found = line
    pos = len(data)
    if found:
        break
    if proc.poll() is not None:
        raise RuntimeError("The pool program stopped: " + data[-1500:])
if not found:
    raise RuntimeError("The pool program did not get ready within 110 minutes.")
out = globals().get("OUTPUT_DIR") or "/tmp"
json.dump({"announce": found}, open(os.path.join(out, "response.json"), "w"))
`;
}

const ACTIVE = ['starting', 'waiting', 'ready'];

class GpuPool {
  /**
   * @param {object} o
   * @param {import('./kaggle').KaggleManager} o.kaggle
   * @param {{get,set}} o.settings
   * @param {(spec, timeoutMs, onStage) => Promise<rec>} o.runOnAccount   Colab jobs on a given account
   * @param {(rec, name) => string|null} o.outputFile
   */
  constructor({ kaggle, settings, runOnAccount, outputFile, onChange = () => {}, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
    Object.assign(this, { kaggle, settings, runOnAccount, outputFile, onChange, fetchImpl, now });
    this.pool = null;
  }

  get config() {
    const c = this.settings.get('gpuPool') || {};
    return { idleMin: Math.max(10, Math.min(240, Number(c.idleMin) || 30)) };
  }

  /** The llama.cpp version every machine compiles (all must match): the latest release, kept for a week. */
  async llamaRef() {
    const saved = this.settings.get('gpuPoolRef');
    if (saved && saved.ref && this.now() - saved.at < 7 * 86400_000) return saved.ref;
    const get = async (url) => {
      const r = await this.fetchImpl(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'colab-connect' } });
      if (!r.ok) throw new Error(`GitHub HTTP ${r.status}`);
      return r.json();
    };
    let ref = null;
    try {
      const rel = await get('https://api.github.com/repos/ggml-org/llama.cpp/releases/latest');
      ref = (await get(`https://api.github.com/repos/ggml-org/llama.cpp/commits/${encodeURIComponent(rel.tag_name)}`)).sha;
    } catch (_) {
      try {
        ref = (await get('https://api.github.com/repos/ggml-org/llama.cpp/commits/master')).sha;
      } catch (_) {
        /* offline */
      }
    }
    if (!ref) {
      if (saved && saved.ref) return saved.ref;
      throw new Error('Could not reach GitHub to pick the llama.cpp version for the pool.');
    }
    this.settings.set({ gpuPoolRef: { ref, at: this.now() } });
    return ref;
  }

  list() {
    const p = this.pool;
    if (!p) return null;
    return {
      id: p.id,
      model: p.entry.id || p.entry.file,
      hf: p.entry.hf,
      file: p.entry.file,
      state: p.state,
      stage: p.stage,
      error: p.error || null,
      totalGb: p.totalGb,
      startedAt: p.startedAt,
      readyAt: p.readyAt || null,
      nodes: p.nodes.map((n) => ({ id: n.id, account: n.account, label: n.label, role: n.role, state: n.state, stage: n.stage, error: n.error || null, gb: n.gb || null })),
    };
  }

  /** Kaggle accounts holding a pool session (their other jobs wait). */
  holds(username) {
    const p = this.pool;
    return !!p && ACTIVE.includes(p.state) && p.nodes.some((n) => n.kind === 'kaggle' && n.username === username && ACTIVE.includes(n.state));
  }

  /** A pool (starting or ready) for this model, or null. */
  activeFor(entry) {
    const p = this.pool;
    return p && ACTIVE.includes(p.state) && !p.stopping && p.entry.hf === entry.hf && p.entry.file === entry.file ? p : null;
  }

  /** The ready pool's endpoint for this model, in the live engine's shape (live.complete can use it). */
  endpointFor(entry) {
    const p = this.activeFor(entry);
    return p && p.state === 'ready' && p.endpoint && p.endpoint.url ? p.endpoint : null;
  }

  set(o, patch) {
    Object.assign(o, patch);
    this.onChange();
  }

  /**
   * Starts a pool for a GGUF chat model on the chosen accounts (at least two).
   * accounts: [{id, provider: 'kaggle'|'google', username?, label?}]
   */
  async start(entry, accounts) {
    if (!entry || !entry.hf || !entry.file) throw new Error('Pick a GGUF chat model for the pool.');
    if (!Array.isArray(accounts) || accounts.length < 2) throw new Error('Tick at least two GPU accounts to combine.');
    if (this.pool && ACTIVE.includes(this.pool.state)) await this.stop();
    const plan = planPool(entry.needGb, accounts);
    const ref = await this.llamaRef();
    const key = crypto.randomBytes(24).toString('hex');
    const mk = (a, role) => ({
      id: `${role}:${a.id}`,
      account: a.id,
      label: a.label || (a.provider === 'kaggle' ? `Kaggle · ${a.username}` : a.id),
      kind: a.provider === 'kaggle' ? 'kaggle' : 'colab',
      username: a.username || null,
      role,
      gb: a.gb,
      state: 'starting',
      stage: role === 'head' ? 'Waits for the helper GPUs' : 'Starting the GPU machine',
      url: null,
      log: '',
    });
    const p = {
      id: `pool-${Date.now().toString(36)}`,
      entry: { id: entry.id, hf: entry.hf, file: entry.file, needGb: entry.needGb || null, n_ctx: entry.n_ctx || null },
      key,
      ref,
      totalGb: plan.totalGb,
      state: 'starting',
      stage: `Starting ${plan.helpers.length} helper GPU machine(s)`,
      startedAt: this.now(),
      nodes: [mk(plan.head, 'head'), ...plan.helpers.map((a) => mk(a, 'helper'))],
      endpoint: null,
    };
    this.pool = p;
    for (const n of p.nodes) if (n.kind === 'kaggle') this.kaggle.setBusy(n.username, 'pool');
    await Promise.allSettled(p.nodes.filter((n) => n.role === 'helper').map((n) => this.launch(p, n)));
    this.onChange();
    return this.list();
  }

  cfgFor(p, n) {
    const base = { role: n.role, key: p.key, llama_ref: p.ref, hf: p.entry.hf, files: modelFiles(p.entry.file), idle_min: this.config.idleMin, max_hours: 11 };
    if (n.role === 'helper') return { ...base, prefill: true };
    return { ...base, n_ctx: p.entry.n_ctx || 0, gpu_gb: p.nodes.map((x) => x.gb || 15), helpers: p.nodes.filter((x) => x.role === 'helper' && x.url).map((x) => ({ url: x.url })) };
  }

  /** Starts one machine: a Kaggle session (pushed program) or a background program on a Colab runtime. */
  async launch(p, n) {
    const cfg = this.cfgFor(p, n);
    if (n.kind === 'kaggle') {
      const a = this.kaggle.store.get(n.username);
      const text = buildRunnerScript({ id: `pool-${n.role}-${Date.now().toString(36)}`, code: nodeCode(cfg), requirements: [], inputs: [], require_gpu: true });
      n.pushing = true;
      try {
        await this.kaggle.client(n.username).push({ text, machineShape: (a && a.machineShape) || 'NvidiaTeslaT4', timeoutSec: 12 * 3600, slug: n.role === 'head' ? HEAD_SLUG : HELPER_SLUG, title: n.role === 'head' ? HEAD_TITLE : HELPER_TITLE, kernelSources: [] });
        this.set(n, { state: 'starting', stage: 'Starting a Kaggle GPU machine', pushedAt: this.now(), needPush: false });
      } catch (e) {
        if (/session count|maximum .*session|too many .*session/i.test(e.message)) this.set(n, { state: 'waiting', stage: 'Waiting for a free Kaggle GPU session (2 per account)', needPush: true, pushTry: this.now() });
        else this.set(n, { state: 'error', error: e.message, stage: 'Could not start' });
      } finally {
        n.pushing = false;
      }
      return;
    }
    this.set(n, { state: 'starting', stage: 'Starting on the Colab runtime' });
    this.runOnAccount({ title: `GPU pool · ${n.role}`, code: colabJobCode(cfg), account: n.account }, 115 * 60_000, (st) => st && st.stage && this.set(n, { stage: st.stage }))
      .then((rec) => {
        if (rec.status !== 'done') throw new Error(rec.error || 'The pool program failed on Colab.');
        const f = this.outputFile(rec, 'response.json');
        const line = f ? JSON.parse(fs.readFileSync(f, 'utf8')).announce : '';
        const info = parseAnnounce(line, n.role === 'head' ? '@@LIVE' : '@@POOL');
        if (!info || !info.url) throw new Error('The Colab runtime did not report its address.');
        this.gotAddress(p, n, info);
      })
      .catch((e) => this.set(n, { state: 'error', error: String(e.message || e).slice(-600), stage: 'Failed' }));
  }

  gotAddress(p, n, info) {
    if (info.n_ctx && this.onContext) this.onContext(p.entry, info.n_ctx);
    if (info.gb) n.gb = info.gb;
    n.url = info.url;
    if (n.stopWhenReady || p.stopping) return this.shutdownNode(p, n);
    if (n.role === 'helper') this.set(n, { state: 'ready', stage: `Ready · lends ${Math.round(info.gb || n.gb || 0)} GB${info.cached ? ` · ${info.cached} parts pre-loaded` : ''}` });
    else this.set(n, { stage: 'Checking the connection' });
  }

  /** Advances the pool: Kaggle logs (addresses, stages), launching the head, health checks. Every few seconds. */
  async poll() {
    const p = this.pool;
    if (!p || !ACTIVE.includes(p.state)) return;
    for (const n of p.nodes) {
      if (n.kind !== 'kaggle' || n.pushing || !ACTIVE.includes(n.state) || (n.role === 'head' && !n.launched)) continue;
      try {
        if (n.needPush) {
          if (this.now() - (n.pushTry || 0) >= (process.env.NODE_TEST_CONTEXT ? 0 : 60_000)) {
            n.pushTry = this.now();
            await this.launch(p, n);
          }
          continue;
        }
        const c = this.kaggle.client(n.username);
        const slug = n.role === 'head' ? HEAD_SLUG : HELPER_SLUG;
        if (this.now() - (n.pushedAt || 0) > 45_000) {
          const st = await c.status(slug).catch(() => ({ status: 'unknown' }));
          if (['complete', 'error', 'cancel_acknowledged'].includes(st.status)) {
            this.set(n, n.state === 'ready' ? { state: 'stopped', stage: 'Session ended', url: null } : { state: 'error', error: st.failureMessage || 'The Kaggle session ended before it was ready.', stage: 'Failed', url: null });
            continue;
          }
        }
        if (n.state !== 'ready' || !n.url) {
          const log = await c.liveLog(slug, 2500).catch(() => '');
          if (log) n.log = log.slice(-40_000);
          const info = parseAnnounce(n.log, n.role === 'head' ? '@@LIVE' : '@@POOL');
          if (info && info.url && info.url !== n.url) this.gotAddress(p, n, info);
          else if (n.state !== 'ready') this.set(n, { stage: nodeStage(n.log) });
        }
      } catch (_) {
        /* next time */
      }
    }
    await this.advance(p);
  }

  async advance(p) {
    if (p.stopping) return;
    const head = p.nodes.find((n) => n.role === 'head');
    const helpers = p.nodes.filter((n) => n.role === 'helper');
    if (!head.launched) {
      const settled = helpers.every((n) => ['ready', 'error', 'stopped'].includes(n.state));
      const ok = helpers.filter((n) => n.state === 'ready' && n.url);
      const ready = helpers.filter((n) => n.state === 'ready').length;
      if (!settled) return this.set(p, { stage: `Preparing helper GPUs: ${ready} of ${helpers.length} ready` });
      if (!ok.length) return this.fail(p, `No helper GPU got ready: ${helpers.map((n) => n.error).filter(Boolean).join(' · ').slice(0, 400) || 'unknown problem'}`);
      head.launched = true;
      this.set(p, { stage: `Starting the main machine with ${ok.length} helper GPU(s)` });
      await this.launch(p, head);
      return;
    }
    if (head.state === 'error' || head.state === 'stopped') return head.state === 'error' ? this.fail(p, head.error || 'The main machine failed.') : this.ended(p, 'Stopped (idle or session ended)');
    if (p.state === 'starting') {
      if (head.url && (await this.healthy(head.url, p.key))) {
        p.endpoint = { username: head.username || head.account, account: head.account, url: head.url, key: p.key, state: 'ready', entry: p.entry, pool: true };
        this.set(head, { state: 'ready', stage: 'Ready · runs the model' });
        this.set(p, { state: 'ready', stage: `Ready · one model on ${p.nodes.filter((n) => n.state === 'ready').length} machines`, readyAt: this.now() });
      } else if (!head.url) this.set(p, { stage: head.stage === 'Waits for the helper GPUs' ? 'Starting the main machine' : `Main machine: ${head.stage}` });
      if (this.now() - p.startedAt > 4 * 3600_000) this.fail(p, 'The pool did not get ready within 4 hours.');
      return;
    }
    // ready: health check every minute; the address can change when a tunnel is reopened
    if (this.now() - (p.healthAt || 0) >= (process.env.NODE_TEST_CONTEXT ? 0 : 60_000)) {
      p.healthAt = this.now();
      if (head.kind === 'kaggle') {
        const info = parseAnnounce(await this.kaggle.client(head.username).liveLog(HEAD_SLUG, 2500).catch(() => ''), '@@LIVE');
        if (info && info.ended) return this.ended(p, 'Stopped (idle)');
        if (info && info.url && info.url !== head.url) head.url = p.endpoint.url = info.url;
      }
      if (await this.healthy(head.url, p.key)) p.healthFails = 0;
      else if ((p.healthFails = (p.healthFails || 0) + 1) >= 3) this.fail(p, 'Lost contact with the pool (a machine may have stopped). Start it again.');
    }
  }

  async healthy(url, key) {
    if (!url) return false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const r = await this.fetchImpl(`${url}/health`, { headers: { Authorization: `Bearer ${key}` }, signal: ctrl.signal });
      const j = await r.json().catch(() => ({}));
      return r.ok && j.ready === true;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  release(p) {
    for (const n of p.nodes) if (n.kind === 'kaggle' && (this.kaggle.info.get(n.username) || {}).busy === 'pool') this.kaggle.setBusy(n.username, null);
  }

  fail(p, msg) {
    this.set(p, { state: 'error', error: msg, stage: 'Failed' });
    this.stopNodes(p).catch(() => {});
  }

  ended(p, stage) {
    this.set(p, { state: 'stopped', stage });
    this.stopNodes(p).catch(() => {});
  }

  async shutdownNode(p, n) {
    if (!n.url) {
      n.stopWhenReady = true;
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    try {
      if (n.role === 'head') await this.fetchImpl(`${n.url}/shutdown`, { method: 'POST', headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' }, body: '{}', signal: ctrl.signal });
      else await this.fetchImpl(`${n.url}/${p.key}/shutdown`, { signal: ctrl.signal });
    } catch (_) {
      /* already gone */
    } finally {
      clearTimeout(timer);
    }
    this.set(n, { state: 'stopped', stage: 'Stopped', url: null });
  }

  async stopNodes(p) {
    p.stopping = true;
    await Promise.allSettled(p.nodes.filter((n) => !['stopped', 'error'].includes(n.state) || n.url).map((n) => this.shutdownNode(p, n)));
    this.release(p);
    this.onChange();
  }

  /** Stops every machine of the pool (machines still starting stop as soon as they report in). */
  async stop() {
    const p = this.pool;
    if (!p) return;
    if (ACTIVE.includes(p.state)) this.set(p, { state: 'stopped', stage: 'Stopped' });
    await this.stopNodes(p);
  }

  /** Waits until the pool for this model is ready; onStage(text) reports progress. */
  async waitReady(entry, { timeoutMs = 4 * 3600_000, onStage = () => {}, signal } = {}) {
    const t0 = this.now();
    let last = '';
    for (;;) {
      const p = this.pool;
      if (!p || p.entry.hf !== entry.hf || p.entry.file !== entry.file) throw new Error('No GPU pool for this model.');
      const e = this.endpointFor(entry);
      if (e) return e;
      if (p.state === 'error' || p.state === 'stopped') throw new Error(p.error || 'The GPU pool stopped.');
      if (signal && signal.aborted) throw Object.assign(new Error('The request was stopped.'), { status: 499 });
      if (p.stage !== last) onStage((last = p.stage));
      if (this.now() - t0 > timeoutMs) throw new Error('The GPU pool is taking too long to start.');
      await this.poll().catch(() => {});
      await new Promise((r) => setTimeout(r, process.env.NODE_TEST_CONTEXT ? 5 : 3000));
    }
  }
}

module.exports = { GpuPool, planPool, modelFiles, parseAnnounce, nodeStage, nodeCode, colabJobCode, NODE_GB, HEAD_SLUG, HELPER_SLUG };
