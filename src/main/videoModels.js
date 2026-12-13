'use strict';
// Video studio engines: Python programs that run on the Colab / Kaggle GPUs.
//
// One program loads a video model ONCE and keeps it in GPU memory, then renders shot after shot:
//   • Colab: as jobs in the bridge's long-lived Python process (the pipeline stays loaded between jobs);
//   • Kaggle: as a "render worker" session with a small job server behind a secure tunnel (like the
//     chat live engine), so a session keeps the model loaded for every shot until it has been idle.
//
// Fitting free GPUs: on a single T4 (15 GB) the big models are loaded in 4-bit (NF4) so they fit on the
// GPU without spilling to the 12 GB of system RAM; on Kaggle's 2 × T4 the model is spread over both GPUs;
// GPUs with 40 GB+ (Colab Pro A100) run them at full precision.

const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');

/** The video models (frames must be 4k+1 for Wan/Cog/Hunyuan, 8k+1 for LTX). */
const VIDEO_MODELS = {
  wan22: {
    label: 'Wan 2.2 · TI2V 5B (720p-class, text or image)',
    family: 'wan',
    t2v: { repo: 'Wan-AI/Wan2.2-TI2V-5B-Diffusers', cls: 'WanPipeline' },
    i2v: { repo: 'Wan-AI/Wan2.2-TI2V-5B-Diffusers', cls: 'WanImageToVideoPipeline' },
    width: 832, height: 480, hd: [1280, 704], fps: 24, frames: 49, maxFrames: 81, steps: 30, guidance: 5.0,
    fullGb: 24, quantize: ['transformer', 'text_encoder'], minDiffusers: '0.35.0',
    speed: 'about 6–12 min per 2-second shot on a T4',
  },
  hunyuan15: {
    label: 'HunyuanVideo 1.5 · 480p distilled (text or image)',
    family: 'hunyuan15',
    t2v: { repo: 'hunyuanvideo-community/HunyuanVideo-1.5-Diffusers-480p_t2v_distilled', cls: 'HunyuanVideo15Pipeline' },
    i2v: { repo: 'hunyuanvideo-community/HunyuanVideo-1.5-Diffusers-480p_i2v', cls: 'HunyuanVideo15ImageToVideoPipeline' },
    width: 848, height: 480, fps: 24, frames: 49, maxFrames: 121, steps: 12, guidance: null,
    fullGb: 34, quantize: ['transformer', 'text_encoder'], minDiffusers: '0.36.0',
    speed: 'about 5–10 min per 2-second shot on a T4 (fewer steps: distilled)',
  },
  ltx2: {
    label: 'LTX-2 · 19B (needs a 40 GB+ GPU, e.g. Colab Pro A100)',
    family: 'ltx2',
    t2v: { repo: 'Lightricks/LTX-2', cls: 'LTX2Pipeline' },
    i2v: { repo: 'Lightricks/LTX-2', cls: 'LTX2ImageToVideoPipeline' },
    width: 768, height: 512, hd: [1280, 704], fps: 24, frames: 97, maxFrames: 241, steps: 40, guidance: 4.0,
    fullGb: 45, minGpuGb: 39, quantize: [], minDiffusers: '0.39.0',
    speed: 'fast on an A100/H100; does not fit free T4 GPUs',
  },
  // MiniMax H3 (open weights, Aug 2026): 33B omni-modal model that makes video WITH its own stereo sound in
  // one pass. Shipped as Modular Diffusers blocks (ModularPipeline), not a classic pipeline class; guidance
  // is distilled into the weights (no CFG, no negative prompt). Frames snap to 17n+5 at 24 fps, 4–15 s.
  // The bf16 transformer alone is ~62 GB: 768p runs on one 80 GB GPU with automatic CPU offload.
  minimaxh3: {
    label: 'MiniMax H3 · 33B with sound (needs an 80 GB GPU, e.g. A100 80 GB / H100)',
    family: 'h3',
    engine: 'modular',
    module: 'minimax_h3',
    audio: true,
    noNegative: true,
    t2v: { repo: 'MiniMaxAI/MiniMax-H3', cls: 'ModularPipeline' },
    i2v: { repo: 'MiniMaxAI/MiniMax-H3', cls: 'ModularPipeline' },
    width: 1344, height: 768, fps: 24, frames: 107, maxFrames: 345, steps: 30, guidance: null,
    fullGb: 80, minGpuGb: 75, quantize: [], minDiffusers: '0.37.0', gitDiffusers: true,
    speed: 'makes its own sound (ambience, effects, speech); needs Colab Pro with an 80 GB A100 or H100 and a high-RAM runtime',
  },
  // The same MiniMax H3 for free GPUs: the big parts are loaded in 4-bit (NF4, about a quarter of the size)
  // and spread over BOTH T4s of a Kaggle "GPU T4 ×2" machine (they share one PCIe bus, so this is fast,
  // unlike GPUs of different accounts). Smaller picture (480p) and short parts (≤ 4.4 s; longer shots are
  // made of several parts). Every Kaggle account renders different shots at the same time.
  minimaxh3free: {
    label: 'MiniMax H3 · free GPUs (4-bit on Kaggle 2 × T4, 480p, with sound, very slow)',
    family: 'h3',
    engine: 'modular',
    module: 'minimax_h3',
    audio: true,
    noNegative: true,
    lowVram: true,
    kaggleMachine: 'NvidiaTeslaT4',
    t2v: { repo: 'MiniMaxAI/MiniMax-H3', cls: 'ModularPipeline' },
    i2v: { repo: 'MiniMaxAI/MiniMax-H3', cls: 'ModularPipeline' },
    width: 848, height: 480, fps: 24, frames: 90, maxFrames: 107, steps: 30, guidance: null,
    fullGb: 80, minTotalGb: 22, minRamGb: 24, minDiskGb: 70, quantize: ['all large parts'], minDiffusers: '0.37.0', gitDiffusers: true,
    speed: 'very slow on T4s (often an hour or more per 4-second part); one shot per Kaggle account at a time. Needs Kaggle “GPU T4 ×2”',
  },
  ltxv: {
    label: 'LTX-Video · 2B (fastest, text or image)',
    family: 'ltx',
    t2v: { repo: 'Lightricks/LTX-Video', cls: 'LTXPipeline' },
    i2v: { repo: 'Lightricks/LTX-Video', cls: 'LTXImageToVideoPipeline' },
    width: 704, height: 480, hd: [1216, 704], fps: 24, frames: 97, maxFrames: 161, steps: 40, guidance: 3.0,
    fullGb: 18, quantize: ['text_encoder'], minDiffusers: '0.32.0',
    speed: 'about 1–3 min per 4-second shot on a T4',
  },
  cogvideox5b: {
    label: 'CogVideoX · 5B (text or image)',
    family: 'cog',
    t2v: { repo: 'THUDM/CogVideoX-5b', cls: 'CogVideoXPipeline' },
    i2v: { repo: 'THUDM/CogVideoX-5b-I2V', cls: 'CogVideoXImageToVideoPipeline' },
    width: 720, height: 480, fps: 8, frames: 49, maxFrames: 49, steps: 50, guidance: 6.0,
    fullGb: 26, quantize: ['transformer', 'text_encoder'], minDiffusers: '0.30.0',
    speed: 'about 8–15 min per 6-second shot on a T4',
  },
  cogvideox2b: {
    label: 'CogVideoX · 2B (lighter, text only)',
    family: 'cog',
    t2v: { repo: 'THUDM/CogVideoX-2b', cls: 'CogVideoXPipeline' },
    i2v: null,
    width: 720, height: 480, fps: 8, frames: 49, maxFrames: 49, steps: 50, guidance: 6.0,
    fullGb: 18, quantize: ['text_encoder'], fp16: true, minDiffusers: '0.30.0',
    speed: 'about 4–8 min per 6-second shot on a T4',
  },
};

const PACKAGES = ['diffusers', 'transformers', 'accelerate', 'bitsandbytes', 'imageio', 'imageio-ffmpeg', 'ftfy', 'sentencepiece', 'protobuf'];

/** Shared Python: package check, loading with the right GPU strategy, rendering one shot. */
const CORE = `import os, io, sys, gc, re, json, time, base64, inspect, threading, subprocess, importlib
REQ = json.loads(base64.b64decode("__REQ__").decode("utf-8"))
SPECS = REQ["specs"]
_models = globals().setdefault("_cc_models", {})
_vstate = globals().setdefault("_cc_video", {"progress": None})

def vlog(m):
    print(m, flush=True)

def _ver(v):
    return tuple(int(x) for x in re.findall(r"\\d+", v.split("dev")[0])[:3] or [0])

def _has_engine(spec):
    import diffusers
    if spec.get("engine") == "modular":
        import importlib.util
        return importlib.util.find_spec("diffusers.modular_pipelines." + spec["module"]) is not None
    return hasattr(diffusers, spec["t2v"]["cls"])

def _purge_libs():
    for m in [k for k in list(sys.modules) if k.split(".")[0] in ("diffusers", "transformers", "accelerate", "bitsandbytes", "huggingface_hub", "tokenizers", "safetensors")]:
        del sys.modules[m]
    importlib.invalidate_caches()

def ensure_packages(spec):
    need = spec.get("minDiffusers", "0.32.0")
    try:
        import diffusers
        ok = _ver(diffusers.__version__) >= _ver(need) and _has_engine(spec)
    except Exception:
        ok = False
    try:
        import bitsandbytes  # noqa
    except Exception:
        ok = False
    if ok:
        return
    vlog("Installing / updating the video libraries (diffusers %s+, first time on this machine)..." % need)
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U"] + ${JSON.stringify(PACKAGES)})
    _purge_libs()
    if spec.get("gitDiffusers"):
        try:
            ok = _has_engine(spec)
        except Exception:
            ok = False
        if not ok:
            # brand-new models land in diffusers' main branch before the next release
            vlog("This model is newer than the released diffusers; installing diffusers from its main branch...")
            subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "git+https://github.com/huggingface/diffusers"])
            _purge_libs()

import torch

def gpu_plan(spec):
    n = torch.cuda.device_count()
    if not n:
        raise RuntimeError("No GPU on this machine.")
    mem = min(torch.cuda.get_device_properties(i).total_memory for i in range(n)) / 2**30
    if spec.get("minGpuGb") and mem < spec["minGpuGb"] and n * mem < spec["minGpuGb"] * 1.15:
        raise RuntimeError("%s needs a GPU with about %d GB of memory; this machine has %d x %.0f GB. Use a Colab Pro A100, or pick another model." % (spec["label"], spec["minGpuGb"], n, mem))
    if mem >= spec["fullGb"]:
        return {"mode": "full", "n": n, "mem": mem}
    if n >= 2 and n * mem >= spec["fullGb"] * 1.15:
        return {"mode": "balanced", "n": n, "mem": mem}
    return {"mode": "nf4", "n": n, "mem": mem, "balanced": n >= 2}

def pick_dtype(spec, force_bf16=False):
    major = torch.cuda.get_device_capability(0)[0]
    if major >= 8 or force_bf16:
        return torch.bfloat16
    return torch.float16  # T4: no fast bfloat16; bad frames are retried in bfloat16

def _free_gpu(min_free_gb=12):
    """One video model at a time: free other video / image pipelines (and chat models only if needed)."""
    for k in [k for k in list(_models) if k.startswith(("video::", "gen::", "inpaint::", "upscale::"))]:
        del _models[k]
    gc.collect()
    torch.cuda.empty_cache()
    if torch.cuda.mem_get_info()[0] / 2**30 < min_free_gb:
        for k in [k for k in list(_models) if type(_models[k]).__name__.startswith("Llama")]:
            vlog("Making room on the GPU: unloading the chat model for now.")
            try:
                _models[k].close()
            except Exception:
                pass
            del _models[k]
        gc.collect()
        torch.cuda.empty_cache()

_BIG_PART = re.compile(r"transformer|text_encoder|encoder|dit|llm|language|unet|backbone", re.I)
_SMALL_PART = re.compile(r"vae|tokenizer|scheduler|processor|feature_extractor|vocoder|guider|image_processor", re.I)

def _ram_gb():
    try:
        return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30
    except Exception:
        return 0.0

def _roomiest_disk():
    import shutil
    best = None
    for d in ["/kaggle/tmp", "/tmp", "/content", "/root", os.path.expanduser("~")]:
        try:
            os.makedirs(d, exist_ok=True)
            free = shutil.disk_usage(d).free / 2**30
        except Exception:
            continue
        if best is None or free > best[1]:
            best = (d, free)
    return best or (os.getcwd(), 0.0)

def _drop_download(repo, cache):
    """Deletes the downloaded files of a part once it is loaded, so the next part fits on the disk."""
    import shutil
    shutil.rmtree(os.path.join(cache, "models--" + repo.replace("/", "--")), ignore_errors=True)

def _part_library(pipe, name):
    try:
        specs = getattr(pipe, "_component_specs", None) or {}
        th = getattr(specs.get(name), "type_hint", None)
        if th is not None and th.__module__.split(".")[0] == "transformers":
            return "transformers"
    except Exception:
        pass
    return "diffusers"

def _nf4(lib, compute):
    if lib == "transformers":
        from transformers import BitsAndBytesConfig as Q
    else:
        from diffusers import BitsAndBytesConfig as Q
    return Q(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=compute, bnb_4bit_use_double_quant=True)

def _load_part(pipe, name, kw):
    try:
        return pipe.load_components([name], **kw)
    except TypeError:
        return pipe.load_components(names=[name], **kw)

def load_modular_lowvram(model_id, spec):
    """MiniMax H3 on free GPUs: every large part in 4-bit (NF4), spread over all GPUs of this machine
    (Kaggle: 2 x T4), downloaded and loaded one part at a time so the disk never holds the whole model."""
    key = "video::%s::modular" % model_id
    n = torch.cuda.device_count()
    mems = [torch.cuda.get_device_properties(i).total_memory / 2**30 for i in range(n)]
    total, ram = sum(mems), _ram_gb()
    disk, free = _roomiest_disk()
    if total < spec.get("minTotalGb", 22):
        raise RuntimeError("%s needs about %d GB of GPU memory in total: a Kaggle 'GPU T4 x2' machine (2 x 15 GB) or one 24 GB+ GPU (Colab Pro L4 / A100). This machine has %d x %.0f GB (a free Colab T4 is too small)." % (spec["label"], spec.get("minTotalGb", 22), n, mems[0] if mems else 0))
    if ram and ram < spec.get("minRamGb", 24):
        raise RuntimeError("%s needs about %d GB of system memory while loading; this machine has %.0f GB. Use Kaggle (29 GB) or a Colab high-RAM runtime." % (spec["label"], spec.get("minRamGb", 24), ram))
    if free < spec.get("minDiskGb", 70):
        raise RuntimeError("%s downloads its biggest part (about 62 GB) before shrinking it to 4-bit, so it needs about %d GB of free disk; the roomiest folder here (%s) has %.0f GB free." % (spec["label"], spec.get("minDiskGb", 70), disk, free))
    cache = os.path.join(disk, "hf-h3")
    os.makedirs(cache, exist_ok=True)
    compute = torch.bfloat16 if (torch.cuda.get_device_capability(0)[0] >= 8 or globals().get("_cc_h3_bf16")) else torch.float16
    import diffusers
    from diffusers import ModularPipeline
    repo = spec["t2v"]["repo"]
    vlog("Loading %s: 4-bit on %d GPU(s) (%s), %.0f GB RAM, downloads in %s. The first load takes a long time (it downloads about 115 GB, one part at a time)..." % (
        spec["label"], n, " + ".join("%.0f GB" % m for m in mems), ram, disk))
    t0 = time.time()
    pipe = ModularPipeline.from_pretrained(repo, cache_dir=cache)
    names = list(getattr(pipe, "pretrained_component_names", None) or getattr(pipe, "component_names", None) or [])
    if not names:
        names = [k for k in (getattr(pipe, "_component_specs", None) or {})]
    if not names:
        raise RuntimeError("Could not read the parts of %s from its files (diffusers changed?)." % repo)
    reserve = 2.5  # GB per GPU kept free for the video being made
    max_memory = {i: "%dGiB" % max(1, int(m - reserve)) for i, m in enumerate(mems)}
    max_memory["cpu"] = "%dGiB" % max(4, int(ram - 8))
    for name in names:
        big = bool(_BIG_PART.search(name)) and not _SMALL_PART.search(name)
        kw = {"torch_dtype": compute, "cache_dir": cache}
        if big:
            kw["quantization_config"] = _nf4(_part_library(pipe, name), compute)
            kw["device_map"] = "auto"
            kw["max_memory"] = max_memory
        vlog("Loading the %s%s..." % (name, " in 4-bit across the GPUs" if big else ""))
        try:
            _load_part(pipe, name, kw)
        except Exception as e:
            if not big:
                raise
            vlog("Spreading the %s over the GPUs failed (%s); putting it on the first GPU." % (name, str(e)[:120]))
            kw.pop("device_map", None)
            kw.pop("max_memory", None)
            _load_part(pipe, name, kw)
        part = getattr(pipe, name, None)
        if not big and part is not None and hasattr(part, "to") and hasattr(part, "parameters"):
            try:
                part.to("cuda:0")
            except Exception:
                pass
        _drop_download(repo, cache)
        gc.collect()
        torch.cuda.empty_cache()
        used = ", ".join("GPU%d %.1f GB" % (i, torch.cuda.memory_allocated(i) / 2**30) for i in range(n))
        vlog("  %s ready (%s)." % (name, used))
    for f in ("enable_vae_tiling", "enable_vae_slicing"):
        try:
            getattr(getattr(pipe, "vae", None) or pipe, f)()
        except Exception:
            pass
    vlog("Loaded in %.0f min (4-bit, %s)." % ((time.time() - t0) / 60, "bfloat16" if compute == torch.bfloat16 else "float16"))
    _models[key] = pipe
    return pipe, spec

def load_modular(model_id, spec):
    """Modular Diffusers models (MiniMax H3): one pipeline does text-to-video and image-to-video."""
    key = "video::%s::modular" % model_id
    if key in _models:
        return _models[key], spec
    _free_gpu(min_free_gb=10**6)  # this model needs the whole GPU
    if spec.get("lowVram"):
        ensure_packages(spec)
        return load_modular_lowvram(model_id, spec)
    plan = gpu_plan(spec)  # refuses small GPUs with a clear message before any download
    ensure_packages(spec)
    import diffusers
    from diffusers import ModularPipeline
    repo = spec["t2v"]["repo"]
    vlog("Loading %s (bf16 on %d x %.0f GB GPU, weights move between CPU and GPU as needed; the first time it downloads about 115 GB, then it stays loaded)..." % (spec["label"], plan["n"], plan["mem"]))
    t0 = time.time()
    cm = None
    try:
        cm = diffusers.ComponentsManager()
        cm.enable_auto_cpu_offload(device="cuda")
    except Exception as e:
        vlog("Automatic CPU offload is not available (%s); loading everything on the GPU." % str(e)[:120])
        cm = None
    pipe = ModularPipeline.from_pretrained(repo, components_manager=cm) if cm is not None else ModularPipeline.from_pretrained(repo)
    try:
        pipe.load_components(dtype=torch.bfloat16)
    except TypeError:
        pipe.load_components(torch_dtype=torch.bfloat16)
    if cm is None:
        pipe.to("cuda")
    if torch.cuda.get_device_capability(0)[0] >= 9:
        try:
            pipe.transformer.set_attention_backend("_flash_3_hub")  # about 3x faster on H100
            vlog("Using FlashAttention 3 (H100).")
        except Exception:
            pass
    vlog("Loaded in %.0f s." % (time.time() - t0))
    _models[key] = pipe
    return pipe, spec

def load_pipe(model_id, kind, force_bf16=False):
    spec = SPECS[model_id]
    if spec.get("engine") == "modular":
        return load_modular(model_id, spec)
    part = spec[kind] if spec.get(kind) else spec["t2v"]
    key = "video::%s::%s::%s" % (model_id, part["cls"], "bf16" if force_bf16 else "auto")
    if key in _models:
        return _models[key], spec
    # text-to-video and image-to-video from the same weights (long shots switch between them): share the
    # loaded components instead of loading the model a second time
    other_kind = "t2v" if kind == "i2v" else "i2v"
    other = spec.get(other_kind)
    if other and other["repo"] == part["repo"]:
        okey = "video::%s::%s::%s" % (model_id, other["cls"], "bf16" if force_bf16 else "auto")
        if okey in _models:
            try:
                import diffusers
                Cls = getattr(diffusers, part["cls"])
                pipe = Cls.from_pipe(_models[okey])
                try:
                    pipe.set_progress_bar_config(disable=True)
                except Exception:
                    pass
                _models[key] = pipe
                vlog("Using the loaded model for %s too (no second download)." % ("image-to-video" if kind == "i2v" else "text-to-video"))
                return pipe, spec
            except Exception as e:
                vlog("Could not share the loaded model (%s); loading again." % str(e)[:120])
    _free_gpu()
    ensure_packages(spec)
    import diffusers
    Cls = getattr(diffusers, part["cls"], None)
    if Cls is None:
        if kind == "i2v":
            vlog("%s is not in this diffusers version; using text-to-video." % part["cls"])
            return load_pipe(model_id, "t2v", force_bf16)
        raise RuntimeError("This diffusers version has no %s." % part["cls"])
    plan = gpu_plan(spec)
    dtype = pick_dtype(spec, force_bf16)  # T4: float16 first (fast); empty frames are retried in bfloat16
    kw = {"torch_dtype": dtype}
    if plan["mode"] == "balanced" or plan.get("balanced"):
        kw["device_map"] = "balanced"
    if plan["mode"] == "nf4" and spec.get("quantize"):
        from diffusers import PipelineQuantizationConfig
        kw["quantization_config"] = PipelineQuantizationConfig(
            quant_backend="bitsandbytes_4bit",
            quant_kwargs={"load_in_4bit": True, "bnb_4bit_quant_type": "nf4", "bnb_4bit_compute_dtype": dtype},
            components_to_quantize=spec["quantize"])
    vlog("Loading %s (%s, %s on %d x %.0f GB GPU; first time it downloads several GB, then it stays loaded)..." % (
        spec["label"], kind, plan["mode"] + (" + 2 GPUs" if kw.get("device_map") else ""), plan["n"], plan["mem"]))
    t0 = time.time()
    try:
        pipe = Cls.from_pretrained(part["repo"], **kw)
    except Exception as e:
        if "device_map" in kw:
            vlog("Spreading over two GPUs failed (%s); loading on one GPU with offload." % str(e)[:120])
            kw.pop("device_map")
            pipe = Cls.from_pretrained(part["repo"], **kw)
        else:
            raise
    if "device_map" not in kw:
        try:
            if plan["mode"] == "nf4" or plan["mode"] == "full":
                pipe.to("cuda")
        except Exception as e:
            vlog("Not enough GPU memory to hold everything (%s); using CPU offload." % str(e)[:100])
            pipe.enable_model_cpu_offload()
    for f in ("enable_vae_tiling", "enable_vae_slicing"):
        try:
            getattr(pipe, f)()
        except Exception:
            pass
    try:
        pipe.set_progress_bar_config(disable=True)
    except Exception:
        pass
    vlog("Loaded in %.0f s." % (time.time() - t0))
    _models[key] = pipe
    return pipe, spec

def _fit_image(img, w, h):
    from PIL import ImageOps
    return ImageOps.fit(img.convert("RGB"), (w, h))

def _snap(frames, family, max_frames=None):
    f = max(9, int(frames))
    if family == "h3":
        # MiniMax H3: 17n+5 frames, rounded up (so the shot is never shorter than asked), within the limit
        n = max(5, -(-(f - 5) // 17))
        if max_frames:
            n = min(n, (int(max_frames) - 5) // 17)
        return 17 * n + 5
    step = 8 if family in ("ltx", "ltx2") else 4
    return (f - 1) // step * step + 1

def _blank(video):
    """True when the frames are empty (NaN, or one flat colour): a float16 overflow."""
    try:
        import numpy as np
        first = video[0] if isinstance(video, (list, tuple)) else video
        arr = np.asarray(first, dtype="float32")
        return (not np.isfinite(arr).all()) or float(arr.max() - arr.min()) < 1e-3
    except Exception:
        return False

def render_modular(job, out_path, pipe, spec, kind):
    """MiniMax H3: video and its stereo sound in one pass, saved together in one .mp4."""
    from PIL import Image
    W = int(job.get("width") or spec["width"]) // 16 * 16
    H = int(job.get("height") or spec["height"]) // 16 * 16
    frames = _snap(job.get("frames") or spec["frames"], spec["family"], spec.get("maxFrames"))
    steps = int(job.get("steps") or spec["steps"])
    fps = int(spec["fps"])  # the model is trained at 24 fps
    seed = int(job.get("seed") or 0) or int.from_bytes(os.urandom(4), "big") % 2**31
    kw = dict(prompt=job["prompt"], num_frames=frames, height=H, width=W, num_inference_steps=steps,
              generator=torch.Generator("cpu").manual_seed(seed))
    if kind == "i2v" and job.get("image_b64"):
        kw["image"] = _fit_image(Image.open(io.BytesIO(base64.b64decode(job["image_b64"]))), W, H)
    vlog("Rendering %dx%d, %d frames (%.1f s) with sound, %d steps..." % (W, H, frames, frames / float(fps), steps))
    print("@@P@@" + json.dumps({"done": 0, "total": steps, "unit": "steps"}), flush=True)
    _vstate["progress"] = {"done": 0, "total": steps}
    t0 = time.time()
    state = pipe(**kw)
    get = state.get if hasattr(state, "get") else (lambda k: getattr(state, k, None))
    videos, audio, sr = get("videos"), get("audio"), get("sampling_rate")
    video = videos[0] if videos is not None else None
    if video is None:
        raise RuntimeError("MiniMax H3 returned no video frames.")
    if spec.get("lowVram") and _blank(video) and not globals().get("_cc_h3_bf16"):
        # T4s have no fast bfloat16, so free mode runs in float16 first; an empty picture means it overflowed
        vlog("The picture came out empty in float16; loading again in bfloat16 (slower) and making the shot again.")
        globals()["_cc_h3_bf16"] = True
        _models.pop("video::%s::modular" % job["model"], None)
        del pipe, state
        gc.collect()
        torch.cuda.empty_cache()
        pipe2, _ = load_pipe(job["model"], kind)
        return render_modular(job, out_path, pipe2, spec, kind)
    aud = audio[0] if audio is not None and len(audio) else None
    has_sound = False
    try:
        from diffusers.utils import encode_video
        if aud is not None:
            encode_video(video, fps=fps, audio=aud, audio_sample_rate=sr, output_path=out_path)
            has_sound = True
        else:
            encode_video(video, fps=fps, output_path=out_path)
    except Exception as e:
        vlog("Saving with sound failed (%s); saving the picture only." % str(e)[:160])
        from diffusers.utils import export_to_video
        export_to_video(video, out_path, fps=fps)
    secs = time.time() - t0
    vlog("Rendered in %.0f s%s." % (secs, " (with sound)" if has_sound else ""))
    _vstate["progress"] = None
    print("@@P@@" + json.dumps({"done": steps, "total": steps, "unit": "steps"}), flush=True)
    return {"seed": seed, "frames": frames, "fps": fps, "width": W, "height": H, "secs": round(secs, 1), "audio": has_sound}

def render(job, out_path):
    """Renders one shot to an .mp4. job: {model, prompt, negative, image_b64?, width, height, frames, fps, steps, guidance, seed}"""
    from PIL import Image
    import numpy as np
    model_id = job["model"]
    kind = "i2v" if job.get("image_b64") else "t2v"
    pipe, spec = load_pipe(model_id, kind)
    if spec.get("engine") == "modular":
        return render_modular(job, out_path, pipe, spec, kind)
    W = int(job.get("width") or spec["width"]) // 16 * 16
    H = int(job.get("height") or spec["height"]) // 16 * 16
    frames = _snap(job.get("frames") or spec["frames"], spec["family"])
    steps = int(job.get("steps") or spec["steps"])
    fps = int(job.get("fps") or spec["fps"])
    seed = int(job.get("seed") or 0) or int.from_bytes(os.urandom(4), "big") % 2**31
    kw = dict(prompt=job["prompt"], negative_prompt=job.get("negative") or "blurry, low quality, distorted, watermark, text, jitter, deformed",
              width=W, height=H, num_frames=frames, num_inference_steps=steps, generator=torch.Generator("cpu").manual_seed(seed))
    if job.get("guidance") is not None or spec.get("guidance") is not None:
        kw["guidance_scale"] = float(job.get("guidance") if job.get("guidance") is not None else spec["guidance"])
    if kind == "i2v" and job.get("image_b64"):
        kw["image"] = _fit_image(Image.open(io.BytesIO(base64.b64decode(job["image_b64"]))), W, H)

    def on_step(p, i, t, cbk):
        _vstate["progress"] = {"done": i + 1, "total": steps}
        if (i + 1) % max(1, steps // 10) == 0:
            print("@@P@@" + json.dumps({"done": i + 1, "total": steps, "unit": "steps"}), flush=True)
        return cbk
    kw["callback_on_step_end"] = on_step
    sig = inspect.signature(pipe.__call__).parameters
    if "kwargs" not in sig:
        kw = {k: v for k, v in kw.items() if k in sig}
    vlog("Rendering %dx%d, %d frames (%.1f s), %d steps..." % (W, H, frames, frames / float(fps), steps))
    t0 = time.time()
    out = pipe(**kw)
    vid = out.frames[0]

    def _empty(v):
        if not len(v):
            return True
        a = np.asarray(v[len(v) // 2]).astype("float32")
        return bool(np.isnan(a).any() or a.max() < 1e-3)  # float16 overflow gives NaN / black frames
    if _empty(vid):
        if pick_dtype(spec) == torch.float16:
            vlog("The frames came out empty in float16; retrying in bfloat16 (slower)...")
            pipe, spec = load_pipe(model_id, kind, force_bf16=True)
            out = pipe(**kw)
            vid = out.frames[0]
    from diffusers.utils import export_to_video
    export_to_video(vid, out_path, fps=fps)
    secs = time.time() - t0
    vlog("Rendered in %.0f s." % secs)
    _vstate["progress"] = None
    return {"seed": seed, "frames": frames, "fps": fps, "width": W, "height": H, "secs": round(secs, 1)}
`;

/** Colab job: load (warm up) or render one shot; the pipeline stays loaded for the next job. */
const JOB = `
op = REQ.get("op", "render")
if op == "load":
    load_pipe(REQ["job"]["model"], "i2v" if REQ["job"].get("i2v") else "t2v")
    json.dump({"loaded": True}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
else:
    meta = render(REQ["job"], os.path.join(OUTPUT_DIR, "shot.mp4"))
    json.dump(meta, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
`;

/** Kaggle render worker: job server + tunnel; renders one shot at a time; stops when idle. */
const SERVER = `
import http.server, uuid as _uuid
KEY = REQ["key"]
JOBS, QUEUE = {}, []
LOCK = threading.Lock()
STATE = {"last": time.time(), "busy": False, "model": REQ.get("model"), "loaded": False, "stop": False, "error": None}
WORK = "/kaggle/working/cc_video"
os.makedirs(WORK, exist_ok=True)

def worker_loop():
    while not STATE["stop"]:
        job = None
        with LOCK:
            if QUEUE:
                job = QUEUE.pop(0)
        if not job:
            time.sleep(0.5)
            continue
        STATE["busy"] = True
        j = JOBS[job]
        j["status"] = "running"
        j["started"] = time.time()
        try:
            j["meta"] = render(j["spec"], os.path.join(WORK, job + ".mp4"))
            j["status"] = "done"
        except Exception as e:
            import traceback
            traceback.print_exc()
            j["status"] = "error"
            j["error"] = str(e)[-1500:]
        j["spec"].pop("image_b64", None)
        STATE["busy"] = False
        STATE["last"] = time.time()

class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a):
        pass
    def _send(self, code, obj=None, body=None, ctype="application/json"):
        b = body if body is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def _ok(self):
        if self.headers.get("Authorization", "") != "Bearer " + KEY:
            self._send(401, {"error": "unauthorized"})
            return False
        return True
    def do_GET(self):
        if not self._ok():
            return
        STATE["last"] = time.time()
        p = self.path.rstrip("/")
        if p in ("", "/health"):
            n = torch.cuda.device_count()
            return self._send(200, {"ready": True, "model": STATE["model"], "loaded": STATE["loaded"], "busy": STATE["busy"], "queue": len(QUEUE),
                                    "gpu": "%d x %s" % (n, torch.cuda.get_device_name(0)) if n else "none", "progress": _vstate.get("progress"), "error": STATE["error"]})
        m = re.match(r"^/jobs/([\\w-]+)(/video)?$", p)
        if m and m.group(1) in JOBS:
            j = JOBS[m.group(1)]
            if m.group(2):
                f = os.path.join(WORK, m.group(1) + ".mp4")
                if j["status"] != "done" or not os.path.exists(f):
                    return self._send(409, {"error": "not ready"})
                return self._send(200, body=open(f, "rb").read(), ctype="video/mp4")
            pos = QUEUE.index(m.group(1)) + 1 if m.group(1) in QUEUE else 0
            return self._send(200, {"status": j["status"], "error": j.get("error"), "meta": j.get("meta"), "queue_position": pos,
                                    "progress": _vstate.get("progress") if j["status"] == "running" else None})
        self._send(404, {"error": "not found"})
    def do_POST(self):
        if not self._ok():
            return
        STATE["last"] = time.time()
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except Exception:
            return self._send(400, {"error": "bad JSON"})
        p = self.path.rstrip("/")
        if p == "/shutdown":
            STATE["stop"] = True
            return self._send(200, {"ok": True})
        if p == "/jobs":
            jid = _uuid.uuid4().hex[:12]
            JOBS[jid] = {"status": "queued", "spec": body}
            with LOCK:
                QUEUE.append(jid)
            return self._send(200, {"id": jid})
        self._send(404, {"error": "not found"})

def _tunnel(port):
    exe = os.path.join(os.path.expanduser("~"), ".cache", "cc_cloudflared")
    if not os.path.exists(exe):
        import requests
        os.makedirs(os.path.dirname(exe), exist_ok=True)
        with requests.get("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64", stream=True, timeout=120) as r:
            r.raise_for_status()
            with open(exe + ".part", "wb") as f:
                for c in r.iter_content(1 << 20):
                    f.write(c)
        os.replace(exe + ".part", exe)
        os.chmod(exe, 0o755)
    pr = subprocess.Popen([exe, "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:%d" % port], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    url, t0 = None, time.time()
    for line in pr.stdout:
        hit = re.search(r"https://[a-z0-9-]+\\.trycloudflare\\.com", line)
        if hit:
            url = hit.group(0)
            break
        if time.time() - t0 > 120:
            break
    threading.Thread(target=lambda: [None for _ in pr.stdout], daemon=True).start()
    return pr, url

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()
proc, url = _tunnel(srv.server_address[1])
if not url:
    raise RuntimeError("Could not open the secure tunnel for the render worker.")
print("@@VIDEO@@" + json.dumps({"url": url, "model": STATE["model"]}), flush=True)
# load the model right away, so the first shot doesn't wait
try:
    load_pipe(STATE["model"], "t2v")
    STATE["loaded"] = True
    vlog("Render worker ready: %s is loaded." % SPECS[STATE["model"]]["label"])
except Exception as e:
    import traceback
    traceback.print_exc()
    STATE["error"] = str(e)[-1500:]
threading.Thread(target=worker_loop, daemon=True).start()
idle = float(REQ.get("idle_min", 30)) * 60
end = time.time() + float(REQ.get("max_hours", 11)) * 3600
while time.time() < end and not STATE["stop"]:
    time.sleep(5)
    if proc.poll() is not None:
        proc, url = _tunnel(srv.server_address[1])
        if url:
            print("@@VIDEO@@" + json.dumps({"url": url, "model": STATE["model"]}), flush=True)
    if not STATE["busy"] and not QUEUE and time.time() - STATE["last"] > idle:
        vlog("No shots for %d minutes: stopping the render worker to save GPU time." % (idle // 60))
        break
STATE["stop"] = True
print("@@VIDEO_END@@", flush=True)
`;

const specsPayload = () => Object.fromEntries(Object.entries(VIDEO_MODELS).map(([k, v]) => [k, v]));

/** Colab job program (op "load" warms the model up; op "render" renders one shot). */
function videoJobCode(op, job) {
  return CORE.replace('__REQ__', b64({ op, job, specs: specsPayload() })) + JOB;
}

/** Kaggle render-worker program. */
function videoWorkerCode({ model, key, idleMin = 30 }) {
  return CORE.replace('__REQ__', b64({ model, key, idle_min: idleMin, max_hours: 11, specs: specsPayload() })) + SERVER;
}

module.exports = { VIDEO_MODELS, videoJobCode, videoWorkerCode, PACKAGES };
