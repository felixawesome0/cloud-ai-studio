'use strict';
// ComfyUI (https://github.com/Comfy-Org/ComfyUI, GPL-3.0): pictures and video made by workflows.
//
// It runs in one of two places:
//   gpu  a job on one of your GPU accounts. The machine installs ComfyUI, starts it for itself only (127.0.0.1) and
//        runs the workflow. Its web page is never opened to the internet: free Colab doesn't allow web interfaces.
//   own  a ComfyUI you run yourself, on this PC or on a server, reached at its address.
//
// A workflow is ComfyUI's "API format": {nodeId: {class_type, inputs}}. The built-in ones are made here; your own
// are exported from ComfyUI (File → Export (API)).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VERSION = 'v0.48.0';
const PORT = 8188;
const HF = (dir, repo, file, gb) => ({ dir, repo, file, gb });

/** Model files by the name a workflow uses. */
const FILES = {
  'RealVisXL_V4.0_Lightning.safetensors': HF('checkpoints', 'SG161222/RealVisXL_V4.0_Lightning', 'RealVisXL_V4.0_Lightning.safetensors', 6.9),
  'DreamShaperXL_Lightning-SFW.safetensors': HF('checkpoints', 'Lykon/dreamshaper-xl-lightning', 'DreamShaperXL_Lightning-SFW.safetensors', 6.9),
  'ltxv-2b-0.9.8-distilled.safetensors': HF('checkpoints', 'Lightricks/LTX-Video', 'ltxv-2b-0.9.8-distilled.safetensors', 6.3),
  't5xxl_fp8_e4m3fn_scaled.safetensors': HF('text_encoders', 'comfyanonymous/flux_text_encoders', 't5xxl_fp8_e4m3fn_scaled.safetensors', 5.2),
  'wan2.2_ti2v_5B_fp16.safetensors': HF('diffusion_models', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors', 10),
  'umt5_xxl_fp8_e4m3fn_scaled.safetensors': HF('text_encoders', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors', 6.7),
  'wan2.2_vae.safetensors': HF('vae', 'Comfy-Org/Wan_2.2_ComfyUI_Repackaged', 'split_files/vae/wan2.2_vae.safetensors', 1.4),
};

const PRESETS = {
  photo: { kind: 'image', label: 'Photo · RealVisXL', ckpt: 'RealVisXL_V4.0_Lightning.safetensors', steps: 6, cfg: 1.5, needGb: 9 },
  art: { kind: 'image', label: 'Art · DreamShaper XL', ckpt: 'DreamShaperXL_Lightning-SFW.safetensors', steps: 6, cfg: 2, needGb: 9 },
  ltx: { kind: 'video', label: 'Fast · LTX-Video 2B', needGb: 10 },
  wan22: { kind: 'video', label: 'Better, slower · Wan 2.2 5B', needGb: 13 },
};
const SIZES = { image: { square: [1024, 1024], wide: [1344, 768], tall: [768, 1344] }, video: { square: [576, 576], wide: [832, 480], tall: [480, 832] } };
const NEG = { image: 'lowres, blurry, worst quality, watermark, signature, text, deformed, extra fingers', video: 'blurry, low quality, distorted, watermark, text, static picture, jittery motion' };

const clean = (s, n) => String(s || '').trim().slice(0, n);
const newSeed = () => crypto.randomInt(1, 2 ** 47);

/** A built-in workflow. `image`: name of the start picture in ComfyUI's input folder. */
function builtin({ preset, prompt, negative, shape, seconds, n, seed, image }) {
  const p = PRESETS[preset];
  if (!p) throw new Error('This ComfyUI model is not known.');
  const [w, h] = SIZES[p.kind][shape] || SIZES[p.kind][p.kind === 'video' ? 'wide' : 'square'];
  const g = {};
  const node = (id, class_type, inputs) => ((g[id] = { class_type, inputs }), id);
  const neg = clean(negative, 1000) || NEG[p.kind];
  if (image) {
    node('load', 'LoadImage', { image });
    node('start', 'ImageScale', { image: ['load', 0], upscale_method: 'lanczos', width: w, height: h, crop: 'center' });
  }
  const texts = (clip) => {
    node('positive', 'CLIPTextEncode', { text: prompt, clip });
    node('negative', 'CLIPTextEncode', { text: neg, clip });
  };
  if (p.kind === 'image') {
    node('model', 'CheckpointLoaderSimple', { ckpt_name: p.ckpt });
    texts(['model', 1]);
    if (image) {
      node('encoded', 'VAEEncode', { pixels: ['start', 0], vae: ['model', 2] });
      node('latent', 'RepeatLatentBatch', { samples: ['encoded', 0], amount: n });
    } else node('latent', 'EmptyLatentImage', { width: w, height: h, batch_size: n });
    node('sample', 'KSampler', { model: ['model', 0], seed, steps: image ? p.steps + 4 : p.steps, cfg: p.cfg, sampler_name: 'dpmpp_sde', scheduler: 'karras', positive: ['positive', 0], negative: ['negative', 0], latent_image: ['latent', 0], denoise: image ? 0.6 : 1 });
    node('decode', 'VAEDecode', { samples: ['sample', 0], vae: ['model', 2] });
    node('save', 'SaveImage', { images: ['decode', 0], filename_prefix: 'cas' });
    return g;
  }
  const length = 24 * seconds + 1;
  let vae;
  if (preset === 'ltx') {
    node('model', 'CheckpointLoaderSimple', { ckpt_name: 'ltxv-2b-0.9.8-distilled.safetensors' });
    vae = ['model', 2];
    node('clip', 'CLIPLoader', { clip_name: 't5xxl_fp8_e4m3fn_scaled.safetensors', type: 'ltxv' });
    texts(['clip', 0]);
    let pos = ['positive', 0];
    let negC = ['negative', 0];
    let latent;
    if (image) {
      node('latent', 'LTXVImgToVideo', { positive: pos, negative: negC, vae, image: ['start', 0], width: w, height: h, length, batch_size: 1, strength: 1 });
      [pos, negC, latent] = [['latent', 0], ['latent', 1], ['latent', 2]];
    } else latent = [node('latent', 'EmptyLTXVLatentVideo', { width: w, height: h, length, batch_size: 1 }), 0];
    node('cond', 'LTXVConditioning', { positive: pos, negative: negC, frame_rate: 24 });
    // the steps this distilled model was made for (configs/ltxv-2b-0.9.8-distilled.yaml of Lightricks/LTX-Video)
    node('sigmas', 'ManualSigmas', { sigmas: '1.0, 0.9937, 0.9875, 0.9812, 0.9750, 0.9094, 0.7250, 0.4219, 0.0' });
    node('sampler', 'KSamplerSelect', { sampler_name: 'euler' });
    node('sample', 'SamplerCustom', { model: ['model', 0], add_noise: true, noise_seed: seed, cfg: 1, positive: ['cond', 0], negative: ['cond', 1], sampler: ['sampler', 0], sigmas: ['sigmas', 0], latent_image: latent });
  } else {
    node('unet', 'UNETLoader', { unet_name: 'wan2.2_ti2v_5B_fp16.safetensors', weight_dtype: 'default' });
    node('clip', 'CLIPLoader', { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan' });
    node('vae', 'VAELoader', { vae_name: 'wan2.2_vae.safetensors' });
    vae = ['vae', 0];
    texts(['clip', 0]);
    node('model', 'ModelSamplingSD3', { model: ['unet', 0], shift: 8 });
    node('latent', 'Wan22ImageToVideoLatent', { vae, width: w, height: h, length, batch_size: 1, ...(image ? { start_image: ['start', 0] } : {}) });
    node('sample', 'KSampler', { model: ['model', 0], seed, steps: 20, cfg: 5, sampler_name: 'uni_pc', scheduler: 'simple', positive: ['positive', 0], negative: ['negative', 0], latent_image: ['latent', 0], denoise: 1 });
  }
  node('decode', 'VAEDecodeTiled', { samples: ['sample', 0], vae, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 });
  node('video', 'CreateVideo', { images: ['decode', 0], fps: 24 });
  // "format.codec" is how current versions write it, "codec" the older ones
  node('save', 'SaveVideo', { video: ['video', 0], filename_prefix: 'cas', format: 'mp4', 'format.codec': 'auto', codec: 'auto' });
  return g;
}

// ---- your own workflows
const LOADER_DIRS = { ckpt_name: 'checkpoints', unet_name: 'diffusion_models', clip_name: 'text_encoders', vae_name: 'vae', lora_name: 'loras', control_net_name: 'controlnet', style_model_name: 'style_models' };
const MODEL_FILE = /\.(safetensors|sft|gguf|ckpt|pt|pth|bin)$/i;
const isLink = (v) => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && Number.isInteger(v[1]);

/** Reads an exported workflow. @returns {{graph:object, kind:'image'|'video', needsImage:boolean, files:Array<{name,dir,known}>}} */
function readWorkflow(text) {
  let j;
  try {
    j = JSON.parse(String(text).replace(/^﻿/, ''));
  } catch (_) {
    throw new Error('This file is not a ComfyUI workflow (it is not valid JSON).');
  }
  if (j && Array.isArray(j.nodes)) throw new Error('This is the editor’s own format. In ComfyUI choose File → Export (API), and add that file.');
  const graph = j && j.prompt && typeof j.prompt === 'object' ? j.prompt : j;
  const nodes = graph && typeof graph === 'object' && !Array.isArray(graph) ? Object.values(graph) : [];
  if (!nodes.length || !nodes.every((n) => n && typeof n.class_type === 'string' && n.inputs && typeof n.inputs === 'object')) throw new Error('This file is not a ComfyUI workflow in API format. In ComfyUI choose File → Export (API).');
  const files = new Map();
  for (const n of nodes) {
    for (const [k, v] of Object.entries(n.inputs)) {
      if (typeof v !== 'string' || !MODEL_FILE.test(v)) continue;
      const dir = LOADER_DIRS[k.replace(/_?\d+$/, '')] || (k === 'model_name' && /upscale/i.test(n.class_type) ? 'upscale_models' : null);
      files.set(v, { name: v, dir: (FILES[v] || {}).dir || dir, known: !!FILES[v] });
    }
  }
  return { graph, kind: nodes.some((n) => /video|webm|animated/i.test(n.class_type) && /save|combine/i.test(n.class_type)) ? 'video' : 'image', needsImage: nodes.some((n) => n.class_type === 'LoadImage'), files: [...files.values()] };
}

/** Puts your words, seed and picture into an exported workflow. */
function fillWorkflow(graph, { prompt, negative, seed, image }) {
  const g = JSON.parse(JSON.stringify(graph));
  let placed = false;
  for (const n of Object.values(g)) {
    for (const [k, v] of Object.entries(n.inputs)) {
      if (typeof v === 'string' && v.includes('{prompt}')) {
        n.inputs[k] = v.split('{prompt}').join(prompt);
        placed = true;
      } else if ((k === 'seed' || k === 'noise_seed') && typeof v === 'number') n.inputs[k] = seed;
    }
    if (n.class_type === 'LoadImage') {
      if (!image) throw new Error('This workflow starts from a picture. Add one first.');
      n.inputs.image = image;
    }
  }
  /** Follows a connection back to the node that holds the text. */
  const textNode = (link, side, seen = new Set()) => {
    const n = isLink(link) && !seen.has(link[0]) ? g[link[0]] : null;
    if (!n) return null;
    seen.add(link[0]);
    const key = ['text', 'prompt', 't5xxl'].find((k) => typeof n.inputs[k] === 'string');
    if (key) return { n, key };
    const next = isLink(n.inputs[side]) ? [n.inputs[side]] : Object.entries(n.inputs).filter(([k, v]) => isLink(v) && /cond|text|prompt|string|positive|negative/i.test(k)).map(([, v]) => v);
    for (const l of next) {
      const hit = textNode(l, side, seen);
      if (hit) return hit;
    }
    return null;
  };
  const put = (side, text) => {
    let done = false;
    for (const n of Object.values(g)) {
      const hit = textNode(n.inputs[side] || (side === 'positive' ? n.inputs.conditioning : null), side);
      if (!hit) continue;
      hit.n.inputs[hit.key] = text;
      if (hit.key === 't5xxl' && typeof hit.n.inputs.clip_l === 'string') hit.n.inputs.clip_l = text;
      done = true;
    }
    return done;
  };
  if (!placed && !put('positive', prompt)) throw new Error('I can’t tell where your description goes in this workflow. Write {prompt} in its text box in ComfyUI and export it again.');
  if (negative) put('negative', negative);
  return g;
}

/** A Hugging Face download link → {repo, rev, file}. Only formats that can't contain programs. */
function parseLink(url) {
  const m = /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/(?:resolve|blob)\/([\w.-]+)\/([^?#]+\.(?:safetensors|sft|gguf))(?:[?#].*)?$/i.exec(String(url || '').trim());
  if (!m) throw new Error('Use a Hugging Face link to a .safetensors or .gguf file (https://huggingface.co/…/resolve/main/…).');
  return { repo: m[1], rev: m[2], file: decodeURIComponent(m[3]) };
}

/** The model files a workflow needs on the GPU machine. `links`: file name → Hugging Face address, given by you. */
function neededFiles(graph, links = {}) {
  return readWorkflow(JSON.stringify(graph)).files.map((f) => {
    if (/(^|[\\/])\.\.([\\/]|$)|^[\\/]|:/.test(f.name)) throw new Error(`The model name “${f.name}” is not allowed.`);
    if (f.known) return { name: f.name, ...FILES[f.name] };
    if (!links[f.name]) throw new Error(`This workflow needs the model file “${f.name}”. Add its Hugging Face link on the ComfyUI page.`);
    if (!f.dir) throw new Error(`I don’t know which ComfyUI folder “${f.name}” belongs in, so this workflow only runs on your own ComfyUI.`);
    return { name: f.name, dir: f.dir, ...parseLink(links[f.name]) };
  });
}

/** One request → what to run. */
function plan({ kind, preset, workflow, links, prompt, negative, shape, seconds, n, seed, image }) {
  const text = clean(prompt, 4000);
  if (!text) throw new Error('Describe what to make first.');
  const s = Number(seed) > 0 ? Math.floor(Number(seed)) : newSeed();
  const imageName = image ? `start${path.extname(image).toLowerCase() || '.png'}` : null;
  if (workflow) {
    const graph = fillWorkflow(workflow, { prompt: text, negative: clean(negative, 1000), seed: s, image: imageName });
    return { graph, seed: s, imageName, needGb: 13, kind: readWorkflow(JSON.stringify(graph)).kind, files: () => neededFiles(graph, links) };
  }
  const id = PRESETS[preset] && PRESETS[preset].kind === kind ? preset : kind === 'video' ? 'ltx' : 'photo';
  const graph = builtin({ preset: id, prompt: text, negative, shape, seconds: Math.max(1, Math.min(5, Math.round(Number(seconds) || 3))), n: Math.max(1, Math.min(4, Number(n) || 1)), seed: s, image: imageName });
  return { graph, seed: s, imageName, needGb: PRESETS[id].needGb, kind, label: PRESETS[id].label, files: () => neededFiles(graph) };
}

// ---- on a GPU account
/** Python for the GPU machine. Your words are only inside the base64 text, never in the program itself. */
function gpuCode({ graph, files, imageName, inputs, packs = [], needGb = 9, port = PORT }) {
  // inputs: the names the workflow gives its files, in the order they are sent. packs: [{repo, commit}] of custom nodes.
  const req = Buffer.from(JSON.stringify({ graph, files, inputs: inputs || (imageName ? [imageName] : []), packs, needGb, port, version: VERSION }), 'utf8').toString('base64');
  return GPU_PY.replace('__REQ__', req);
}

const GPU_PY = String.raw`import os, sys, re, json, time, base64, shutil, subprocess, urllib.request, urllib.error
REQ = json.loads(base64.b64decode("__REQ__").decode("utf-8"))
KAGGLE = os.path.isdir("/kaggle")
HOME = os.path.join("/kaggle/tmp" if KAGGLE else "/content" if os.path.isdir("/content") else os.path.expanduser("~"), "ComfyUI")
URL = "http://127.0.0.1:%d" % REQ["port"]
LOG = os.path.join(os.path.dirname(HOME), "comfyui.log")

def say(m):
    print(m, flush=True)

def api(p, data=None, timeout=30):
    body = None if data is None else json.dumps(data).encode("utf-8")
    r = urllib.request.Request(URL + p, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=timeout) as f:
        t = f.read()
    return json.loads(t) if t.strip() else {}

def alive():
    try:
        return bool(api("/system_stats", timeout=5).get("system"))
    except Exception:
        return False

def log_tail(n=3000):
    try:
        with open(LOG, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - n))
            return f.read().decode("utf-8", "replace")
    except Exception:
        return ""

def make_room():
    """Colab keeps the chat model in this process: it makes way, and loads again with the next chat."""
    m = globals().get("_cc_models") or {}
    if not m:
        return
    import gc, torch
    if torch.cuda.is_available() and torch.cuda.mem_get_info()[0] / 2**30 < REQ["needGb"]:
        say("Making room on the GPU: unloading the other model for now.")
        for k in list(m):
            try:
                m[k].close()
            except Exception:
                pass
            del m[k]
        gc.collect()
        torch.cuda.empty_cache()

def pack_name(p):
    return re.sub(r"[^A-Za-z0-9_.-]", "", p["repo"].rstrip("/").split("/")[-1])

def packs_here():
    try:
        return json.load(open(os.path.join(HOME, ".cc_server")))
    except Exception:
        return {}

def install_packs():
    """Custom nodes, only the ones this workflow names, at the exact version it was made with."""
    for p in REQ["packs"]:
        to = os.path.join(HOME, "custom_nodes", pack_name(p))
        done = os.path.join(to, ".cc_" + p["commit"])
        if os.path.exists(done):
            continue
        say("Installing the custom nodes " + pack_name(p) + "...")
        shutil.rmtree(to, ignore_errors=True)
        subprocess.run(["git", "clone", "-q", "--filter=blob:none", "--no-checkout", p["repo"], to], check=True, timeout=600)
        subprocess.run(["git", "-C", to, "checkout", "-q", p["commit"]], check=True, timeout=600)
        req = os.path.join(to, "requirements.txt")
        if os.path.exists(req):
            lines = [l.strip() for l in open(req, encoding="utf-8")]
            need = [l for l in lines if l and not l.startswith("#") and not re.match(r"(torch|torchvision|torchaudio)\b", l)]
            if need:
                r = subprocess.run([sys.executable, "-m", "pip", "install", "-q"] + need, capture_output=True, text=True, timeout=1500)
                if r.returncode:
                    raise RuntimeError("the custom nodes could not be installed: " + r.stderr[-600:])
        open(done, "w").close()

def install():
    if not os.path.exists(os.path.join(HOME, "main.py")):
        say("Installing ComfyUI " + REQ["version"] + " (once per machine)...")
        shutil.rmtree(HOME, ignore_errors=True)
        os.makedirs(os.path.dirname(HOME), exist_ok=True)
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", REQ["version"], "https://github.com/Comfy-Org/ComfyUI", HOME], check=True, timeout=600)
    done = os.path.join(HOME, ".cc_ready")
    if not os.path.exists(done):
        # the machine's own PyTorch stays: it matches its GPU
        lines = [l.strip() for l in open(os.path.join(HOME, "requirements.txt"), encoding="utf-8")]
        need = [l for l in lines if l and not l.startswith("#") and not re.match(r"(torch|torchvision|torchaudio)\b", l)]
        r = subprocess.run([sys.executable, "-m", "pip", "install", "-q"] + need, capture_output=True, text=True, timeout=1500)
        if r.returncode:
            raise RuntimeError("its libraries could not be installed: " + r.stderr[-600:])
        open(done, "w").close()

def start():
    say("Starting ComfyUI...")
    env = {k: v for k, v in os.environ.items() if not re.search(r"KEY|TOKEN|SECRET|PASSW|CREDENTIAL", k, re.I)}
    p = subprocess.Popen([sys.executable, "main.py", "--listen", "127.0.0.1", "--port", str(REQ["port"]), "--disable-auto-launch", "--disable-all-custom-nodes", "--disable-partner-nodes"]
                         + (["--whitelist-custom-nodes"] + [pack_name(x) for x in REQ["packs"]] if REQ["packs"] else []),
                         cwd=HOME, env=env, stdin=subprocess.DEVNULL, stdout=open(LOG, "wb"), stderr=subprocess.STDOUT, start_new_session=True)
    t0 = time.time()
    while not alive():
        if p.poll() is not None:
            raise RuntimeError("it stopped right after starting: " + log_tail(1200))
        if time.time() - t0 > 300:
            p.kill()
            raise RuntimeError("it did not start within 5 minutes: " + log_tail(1200))
        time.sleep(1)
    json.dump({"pid": p.pid, "packs": [pack_name(x) for x in REQ["packs"]]}, open(os.path.join(HOME, ".cc_server"), "w"))
    return p

def stop_old():
    """A ComfyUI from an earlier job that lacks the custom nodes this one needs: it starts again with them."""
    import signal
    pid = packs_here().get("pid")
    if not pid:
        raise RuntimeError("the ComfyUI on this machine was not started by this app")
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    for _ in range(30):
        if not alive():
            return
        time.sleep(1)
    raise RuntimeError("the earlier ComfyUI did not stop")

def from_link(url, to):
    """A file behind a license: your PC asked for this link, which works for an hour. The address is never printed."""
    part = to + ".part"
    for attempt in range(6):
        have = os.path.getsize(part) if os.path.exists(part) else 0
        try:
            r = urllib.request.Request(url, headers={"Range": "bytes=%d-" % have} if have else {})
            with urllib.request.urlopen(r, timeout=60) as f:
                if have and f.status != 206:
                    have = 0
                total = have + int(f.headers.get("Content-Length") or 0)
                with open(part, "ab" if have else "wb") as o:
                    shutil.copyfileobj(f, o, 8 << 20)
            if not total or os.path.getsize(part) >= total:
                os.replace(part, to)
                return
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 410):
                raise RuntimeError("LINK_EXPIRED: The download link of a licensed model ran out before the GPU used it. Try again.")
            if e.code == 416:
                os.remove(part)
        except OSError:
            pass
        time.sleep(2 + 3 * attempt)
    raise RuntimeError("A licensed model file could not be downloaded.")

def fetch_models():
    from huggingface_hub import hf_hub_download
    for i, f in enumerate(REQ["files"]):
        to = os.path.join(HOME, "models", f["dir"], *re.split(r"[\\/]", f["name"]))
        if os.path.exists(to):
            continue
        say("Downloading the model %d of %d: %s%s..." % (i + 1, len(REQ["files"]), f["name"], " (%.1f GB)" % f["gb"] if f.get("gb") else ""))
        os.makedirs(os.path.dirname(to), exist_ok=True)
        if f.get("url"):
            from_link(f["url"], to)
            continue
        got = hf_hub_download(f["repo"], f["file"], revision=f.get("rev") or None)
        if os.path.lexists(to):
            os.remove(to)
        try:
            os.symlink(os.path.realpath(got), to)
        except OSError:
            shutil.copyfile(got, to)

def why(e):
    """ComfyUI's own words about a workflow it refuses."""
    try:
        j = json.loads(e.read().decode("utf-8"))
        parts = [str((j.get("error") or {}).get("message", ""))]
        for nid, n in (j.get("node_errors") or {}).items():
            for x in n.get("errors", []):
                parts.append("%s: %s (%s)" % (n.get("class_type", nid), x.get("message", ""), x.get("details", "")))
        return " ".join(p for p in parts if p)[:1500]
    except Exception:
        return str(e)

server = None
try:
    if alive() and not set(pack_name(x) for x in REQ["packs"]) <= set(packs_here().get("packs") or []):
        stop_old()
    make_room()
    if not alive():
        install()
        install_packs()
        server = start()
except Exception as e:
    raise RuntimeError("COMFY_SETUP: ComfyUI could not be started on this GPU machine: " + str(e))

try:
    fetch_models()
    if REQ["inputs"]:
        here = sorted(os.listdir(INPUT_DIR))
        if len(here) < len(REQ["inputs"]):
            raise RuntimeError("The start picture did not arrive." if len(REQ["inputs"]) == 1 else "Not every file arrived on the GPU machine.")
        os.makedirs(os.path.join(HOME, "input"), exist_ok=True)
        for i, name in enumerate(REQ["inputs"]):
            shutil.copyfile(os.path.join(INPUT_DIR, name if name in here else here[i]), os.path.join(HOME, "input", name))
    say("Loading the model and making it...")
    t0 = time.time()
    mark = os.path.getsize(LOG) if os.path.exists(LOG) else 0
    try:
        pid = api("/prompt", {"prompt": REQ["graph"]})["prompt_id"]
    except urllib.error.HTTPError as e:
        raise RuntimeError("ComfyUI refused this workflow. " + why(e))
    last = None
    while True:
        h = api("/history/" + pid).get(pid)
        if h and (h.get("status") or {}).get("status_str") in ("success", "error"):
            break
        if server is not None and server.poll() is not None:
            raise RuntimeError("ComfyUI stopped in the middle of the work (often: not enough memory). " + log_tail(800))
        try:
            with open(LOG, "rb") as f:
                f.seek(mark)
                steps = re.findall(r"(\d+)/(\d+) \[", f.read().decode("utf-8", "replace"))
        except Exception:
            steps = []
        if steps and steps[-1] != last:
            last = steps[-1]
            print("@@P@@" + json.dumps({"done": int(last[0]), "total": int(last[1]), "unit": "steps"}), flush=True)
        time.sleep(1)
    if h["status"]["status_str"] == "error":
        bad = [m[1] for m in h["status"].get("messages", []) if m[0] == "execution_error"]
        raise RuntimeError("ComfyUI: " + ("%s: %s" % (bad[0].get("node_type"), str(bad[0].get("exception_message"))[:1200]) if bad else "the workflow failed."))
    names = []
    for out in h.get("outputs", {}).values():
        for items in out.values():
            for f in items if isinstance(items, list) else []:
                if not isinstance(f, dict) or not f.get("filename") or f.get("type") != "output":
                    continue
                src = os.path.join(HOME, "output", f.get("subfolder") or "", f["filename"])
                name = "comfy_%d%s" % (len(names), os.path.splitext(f["filename"])[1].lower())
                shutil.copyfile(src, os.path.join(OUTPUT_DIR, name))
                os.remove(src)
                names.append(name)
    if not names:
        raise RuntimeError("The workflow ran but saved nothing. It needs a node that saves a picture, a video or sound.")
    json.dump({"files": names, "secs": round(time.time() - t0, 1)}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
    say("Made %d file(s) in %.0f s." % (len(names), time.time() - t0))
finally:
    try:
        if KAGGLE and server is not None:
            server.kill()  # a Kaggle session ends with its job
        else:
            api("/free", {"unload_models": True, "free_memory": True})  # room for the chat model
    except Exception:
        pass
`;

// ---- your own ComfyUI
function ownAddress(a) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(String(a).trim()) ? String(a).trim() : `http://${String(a).trim()}`);
  } catch (_) {
    throw new Error('Type the address of your ComfyUI, e.g. http://127.0.0.1:8188');
  }
  return u.origin;
}

class OwnComfy {
  constructor(address, { fetchImpl = fetch, gapMs = 1000 } = {}) {
    this.base = ownAddress(address);
    this.fetch = fetchImpl;
    this.gapMs = gapMs;
  }

  async call(p, o = {}) {
    let r;
    try {
      r = await this.fetch(this.base + p, { ...o, signal: o.signal || AbortSignal.timeout(30_000) });
    } catch (e) {
      if (o.signal && o.signal.aborted) throw new Error('Stopped.');
      throw new Error(`Your ComfyUI at ${this.base} does not answer. Start it, or choose “GPU accounts” on the ComfyUI page.`);
    }
    if (r.ok) return r;
    const j = await r.json().catch(() => null);
    const nodes = Object.values((j && j.node_errors) || {}).flatMap((n) => (n.errors || []).map((x) => `${n.class_type}: ${x.message} (${x.details || ''})`));
    const missing = nodes.some((t) => /not in list/i.test(t)) ? ' Your ComfyUI does not have this model file yet.' : '';
    throw new Error(`Your ComfyUI refused this: ${[(j && j.error && j.error.message) || `error ${r.status}`, ...nodes].join(' ').slice(0, 1200)}${missing}`);
  }

  async check() {
    const s = await (await this.call('/system_stats')).json();
    if (!s || !s.system) throw new Error(`The program at ${this.base} is not ComfyUI.`);
    const d = (s.devices || [])[0] || {};
    return { version: s.system.comfyui_version || '', device: String(d.name || '').replace(/^cuda:\d+\s*/, '').split(' : ')[0], address: this.base };
  }

  /** Runs a workflow and saves its files as `dest(index, extension)`. */
  async run({ graph, image, imageName, inputs = image ? [{ path: image, name: imageName }] : [], dest, signal, onStage = () => {} }) {
    for (const f of inputs) { // ComfyUI takes pictures, video and sound at this same address
      const form = new FormData();
      const name = `cas-${crypto.randomUUID().slice(0, 8)}${path.extname(f.name)}`;
      form.append('image', new Blob([fs.readFileSync(f.path)]), name);
      await this.call('/upload/image', { method: 'POST', body: form, signal: AbortSignal.timeout(300_000) });
      for (const n of Object.values(graph)) if (/^Load/.test(n.class_type)) for (const k of Object.keys(n.inputs)) if (n.inputs[k] === f.name) n.inputs[k] = name;
    }
    const { prompt_id: id } = await (await this.call('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph }) })).json();
    onStage('Your ComfyUI is working on it…');
    let h;
    for (;;) {
      if (signal && signal.aborted) {
        // only this piece of work: waiting → taken out of the queue, running → interrupted
        const json = (p, b) => this.call(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).catch(() => {});
        await json('/queue', { delete: [id] });
        await json('/interrupt', { prompt_id: id });
        throw new Error('Stopped.');
      }
      h = (await (await this.call(`/history/${id}`)).json())[id];
      if (h && h.status && ['success', 'error'].includes(h.status.status_str)) break;
      await new Promise((r) => setTimeout(r, this.gapMs));
    }
    if (h.status.status_str === 'error') {
      const bad = (h.status.messages || []).find((m) => m[0] === 'execution_error');
      throw new Error(`ComfyUI: ${bad ? `${bad[1].node_type}: ${String(bad[1].exception_message).slice(0, 1200)}` : 'the workflow failed.'}`);
    }
    const files = [];
    for (const out of Object.values(h.outputs || {})) {
      for (const f of Object.values(out).filter(Array.isArray).flat()) {
        if (!f || !f.filename || f.type !== 'output') continue;
        const r = await this.call(`/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder || '', type: 'output' })}`, { signal: AbortSignal.timeout(300_000) });
        const to = dest(files.length, path.extname(f.filename).toLowerCase());
        fs.writeFileSync(to, Buffer.from(await r.arrayBuffer()));
        files.push(to);
      }
    }
    if (!files.length) throw new Error('The workflow ran but saved nothing. It needs a node that saves a picture, a video or sound.');
    return files;
  }
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4' };

module.exports = { VERSION, PRESETS, FILES, SIZES, MIME, builtin, readWorkflow, fillWorkflow, neededFiles, parseLink, plan, gpuCode, OwnComfy, ownAddress };
