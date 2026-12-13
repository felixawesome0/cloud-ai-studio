'use strict';
// Image studio engines (Python programs that run on the Colab / Kaggle GPU).
//
//  generate  — SDXL family: RealVisXL (photos), DreamShaper XL Lightning (art), SDXL-Turbo (drafts)
//  inpaint   — repaint a painted area with something new (SDXL inpainting)
//  remove    — erase a painted object; the background is filled in (SDXL inpainting)
//  outpaint  — extend the picture beyond its edges (SDXL inpainting on a larger canvas)
//  upscale   — ×2 / ×4 sharper resolution (Swin2SR, tiled so big images fit the GPU)
//  bgremove  — cut out the subject, transparent background (rembg, IS-Net)
//
// Pipelines stay loaded between jobs (Colab keeps one Python process), one big image model at a time.
// The request is embedded as base64 JSON: no user text is ever spliced into the code.

const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

const ENGINES = {
  photo: { label: 'Photo', hf: 'SG161222/RealVisXL_V4.0_Lightning', steps: 6, guidance: 1.5, scheduler: 'dpmsde', size: 1024 },
  'photo-hq': { label: 'Photo · best quality', hf: 'SG161222/RealVisXL_V4.0', steps: 28, guidance: 5.5, scheduler: 'dpm2m', size: 1024 },
  art: { label: 'Art & illustration', hf: 'Lykon/dreamshaper-xl-lightning', steps: 6, guidance: 2, scheduler: 'dpmsde', size: 1024 },
  draft: { label: 'Quick draft', hf: 'stabilityai/sdxl-turbo', steps: 4, guidance: 0, scheduler: 'default', size: 768 },
};
const INPAINT_MODEL = 'diffusers/stable-diffusion-xl-1.0-inpainting-0.1';
const UPSCALE_MODEL = 'caidas/swin2SR-realworld-sr-x4-64-bsrgan-psnr';

/** Style presets: words added to the prompt, and things to avoid. */
const STYLES = {
  none: { label: 'None', add: '', neg: '' },
  photo: { label: 'Photo', add: 'professional photograph, natural light, sharp focus, high detail, 35mm', neg: 'cartoon, painting, illustration, 3d render' },
  cinematic: { label: 'Cinematic', add: 'cinematic film still, dramatic lighting, shallow depth of field, color graded, anamorphic', neg: 'cartoon, flat lighting' },
  portrait: { label: 'Portrait', add: 'studio portrait photography, soft key light, 85mm lens, detailed skin, bokeh background', neg: 'deformed face, extra fingers' },
  anime: { label: 'Anime', add: 'anime illustration, clean line art, vibrant colors, detailed background, studio anime style', neg: 'photo, realistic, 3d' },
  digital: { label: 'Digital art', add: 'digital painting, concept art, highly detailed, artstation trending, rich colors', neg: 'photo, blurry' },
  render3d: { label: '3D render', add: '3d render, octane render, global illumination, soft shadows, highly detailed, cute stylized', neg: 'photo, flat, 2d' },
  watercolor: { label: 'Watercolor', add: 'watercolor painting, soft washes, paper texture, delicate brush strokes', neg: 'photo, 3d, harsh lines' },
  oil: { label: 'Oil painting', add: 'oil painting on canvas, visible brush strokes, classical, rich texture', neg: 'photo, 3d' },
  sketch: { label: 'Pencil sketch', add: 'detailed pencil sketch, graphite, cross hatching, white paper', neg: 'color, photo' },
  pixel: { label: 'Pixel art', add: 'pixel art, 16-bit, crisp pixels, limited palette', neg: 'blurry, photo, smooth' },
  logo: { label: 'Flat / logo', add: 'flat vector illustration, minimal, clean shapes, solid colors, centered, white background', neg: 'photo, texture, gradient noise, text' },
  fantasy: { label: 'Fantasy', add: 'epic fantasy art, magical atmosphere, volumetric light, intricate details', neg: 'photo, modern' },
};
const BASE_NEG = 'lowres, blurry, worst quality, low quality, jpeg artifacts, watermark, signature, text, deformed, disfigured, bad anatomy, extra limbs, extra fingers, mutated hands';

const ASPECTS = { '1:1': [1024, 1024], '4:3': [1152, 864], '3:4': [864, 1152], '3:2': [1216, 832], '2:3': [832, 1216], '16:9': [1344, 768], '9:16': [768, 1344] };

/** Width/height for an engine and aspect (SDXL works best around 1 megapixel; drafts smaller). */
function sizeFor(engine, aspect) {
  const [w, h] = ASPECTS[aspect] || ASPECTS['1:1'];
  const e = ENGINES[engine] || ENGINES.photo;
  const s = e.size / 1024;
  const r8 = (x) => Math.max(512, Math.round((x * s) / 8) * 8);
  return [r8(w), r8(h)];
}

/** The final prompt and negative prompt for a style. */
function stylePrompt(prompt, style, negative) {
  const st = STYLES[style] || STYLES.none;
  return {
    prompt: [String(prompt || '').trim(), st.add].filter(Boolean).join(', '),
    negative: [String(negative || '').trim(), st.neg, BASE_NEG].filter(Boolean).join(', '),
  };
}

const COMMON = `import os, io, gc, json, math, base64, time
REQ = json.loads(base64.b64decode("__REQ__").decode("utf-8"))
_models = globals().setdefault("_cc_models", {})
import torch
from PIL import Image, ImageOps, ImageFilter

def _cc_log(m):
    print(m, flush=True)

def _cc_inputs():
    files = sorted(f for f in os.listdir(INPUT_DIR) if f.lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".bmp")))
    img = next((f for f in files if not f.startswith("mask")), None)
    mask = next((f for f in files if f.startswith("mask")), None)
    if not img:
        raise RuntimeError("No image was sent.")
    src = ImageOps.exif_transpose(Image.open(os.path.join(INPUT_DIR, img)))
    m = Image.open(os.path.join(INPUT_DIR, mask)).convert("L").point(lambda v: 255 if v > 32 else 0) if mask else None  # pure black/white
    return src, m

def _cc_free(keep):
    """Free GPU memory for a big image model: drop other image pipelines; drop chat models only if needed."""
    for k in [k for k in list(_models) if k != keep and not type(_models[k]).__name__.startswith("Llama")]:
        try:
            del _models[k]
        except Exception:
            pass
    gc.collect()
    torch.cuda.empty_cache()
    free = torch.cuda.mem_get_info()[0] / 2**30 if torch.cuda.is_available() else 0
    if free < 8.5:
        llms = [k for k in list(_models) if type(_models[k]).__name__.startswith("Llama")]
        if llms:
            _cc_log("Making room on the GPU: unloading the chat model for now (it loads again for the next chat).")
            for k in llms:
                try:
                    _models[k].close()
                except Exception:
                    pass
                del _models[k]
            gc.collect()
            torch.cuda.empty_cache()

def _cc_vae():
    from diffusers import AutoencoderKL
    if "sdxl-vae-fp16" not in _models:
        _models["sdxl-vae-fp16"] = AutoencoderKL.from_pretrained("madebyollin/sdxl-vae-fp16-fix", torch_dtype=torch.float16)
    return _models["sdxl-vae-fp16"]

def _cc_pipe(key, loader):
    if key not in _models:
        _cc_free(key)
        _cc_log("Loading %s (the first time it is downloaded to this GPU machine; then it stays loaded)..." % key.split("::")[-1])
        t0 = time.time()
        _models[key] = loader()
        _cc_log("Loaded in %.0f s." % (time.time() - t0))
    return _models[key]

def _cc_from_pretrained(cls, repo, **kw):
    try:
        return cls.from_pretrained(repo, torch_dtype=torch.float16, variant="fp16", **kw)
    except Exception:
        return cls.from_pretrained(repo, torch_dtype=torch.float16, **kw)

def _cc_to_gpu(p):
    free = torch.cuda.mem_get_info()[0] / 2**30
    if free < 9:
        _cc_log("Low GPU memory (%.1f GB free): running with CPU offload (a bit slower)." % free)
        p.enable_model_cpu_offload()
    else:
        p.to("cuda")
    try:
        p.enable_vae_tiling()
    except Exception:
        pass
    return p

def _cc_gen():
    seed = int(REQ.get("seed") or 0) or int.from_bytes(os.urandom(4), "big") % 2**31
    return seed, torch.Generator("cuda").manual_seed(seed)

def _cc_fit(img, side=1024):
    """Resize so the longest side is about \`side\` and both sides are multiples of 8."""
    w, h = img.size
    s = side / max(w, h)
    W, H = max(256, int(round(w * s / 8)) * 8), max(256, int(round(h * s / 8)) * 8)
    return img.resize((W, H), Image.LANCZOS)

def _cc_fit_mp(img, mp=1.05e6):
    """Resize to about one megapixel (what SDXL works best at), never larger than the original."""
    w, h = img.size
    s = min(1.0, math.sqrt(mp / float(w * h)))
    W, H = max(256, int(w * s) // 8 * 8), max(256, int(h * s) // 8 * 8)
    return img.resize((W, H), Image.LANCZOS)

def _cc_save(images, extra):
    for i, im in enumerate(images):
        im.save(os.path.join(OUTPUT_DIR, "image_%d.png" % i))
    json.dump({"count": len(images), **extra}, open(os.path.join(OUTPUT_DIR, "response.json"), "w"))
    _cc_log("Saved %d image(s)." % len(images))

OP = REQ["op"]
`;

const GENERATE = `
from diffusers import StableDiffusionXLPipeline, AutoPipelineForText2Image
HF = REQ["hf"]
def _load():
    if "turbo" in HF:
        p = _cc_from_pretrained(AutoPipelineForText2Image, HF)
    else:
        p = _cc_from_pretrained(StableDiffusionXLPipeline, HF, vae=_cc_vae())
    sch = REQ.get("scheduler")
    if sch in ("dpmsde", "dpm2m"):
        from diffusers import DPMSolverMultistepScheduler, DPMSolverSinglestepScheduler
        if sch == "dpmsde":
            p.scheduler = DPMSolverSinglestepScheduler.from_config(p.scheduler.config, use_karras_sigmas=True)
        else:
            p.scheduler = DPMSolverMultistepScheduler.from_config(p.scheduler.config, use_karras_sigmas=True, algorithm_type="dpmsolver++")
    p.set_progress_bar_config(disable=True)
    return _cc_to_gpu(p)
pipe = _cc_pipe("gen::" + HF, _load)
seed, g = _cc_gen()
n = max(1, min(4, int(REQ.get("n", 1))))
W, H = int(REQ["width"]), int(REQ["height"])
steps, cfg = int(REQ["steps"]), float(REQ["guidance"])
_cc_log("Drawing %d picture(s) at %dx%d (%d steps)..." % (n, W, H, steps))
kw = dict(prompt=REQ["prompt"], width=W, height=H, num_inference_steps=steps, guidance_scale=cfg, generator=g)
if cfg > 0 and REQ.get("negative"):
    kw["negative_prompt"] = REQ["negative"]
images = []
t0 = time.time()
for i in range(n):  # one at a time: fits the GPU at full size; each picture gets its own seed
    kw["generator"] = torch.Generator("cuda").manual_seed(seed + i)
    images += pipe(**kw).images
    print("@@P@@" + json.dumps({"done": i + 1, "total": n, "unit": "images"}), flush=True)
_cc_save(images, {"seed": seed, "seeds": [seed + i for i in range(n)], "width": W, "height": H, "secs": round(time.time() - t0, 1)})
`;

const INPAINT = `
src, mask = _cc_inputs()
src = src.convert("RGB")
ow, oh = src.size
if OP == "outpaint":
    import numpy as np
    L, T, R, B = [max(0, int(REQ.get(k, 0))) for k in ("left", "top", "right", "bottom")]
    if not (L or T or R or B):
        L = T = R = B = int(max(ow, oh) * 0.25)
    NW, NH = ow + L + R, oh + T + B
    # the new area starts as soft noise around the picture's average colour: the AI draws real detail
    # there (a blurred stretch of the picture would be copied as blur)
    avg = np.asarray(src.resize((1, 1), Image.BOX)).reshape(3).astype("float32")
    noise = np.random.default_rng().normal(0, 40, (NH, NW, 3)) + avg
    canvas = Image.fromarray(np.clip(noise, 0, 255).astype("uint8"))
    canvas.paste(src, (L, T))
    mask = Image.new("L", (NW, NH), 255)
    mask.paste(Image.new("L", (ow, oh), 0), (L, T))
    feather = max(8, min(48, min(ow, oh) // 20))  # overlap a little so the seam disappears
    inner = Image.new("L", (NW, NH), 255)
    inner.paste(Image.new("L", (max(1, ow - 2 * feather), max(1, oh - 2 * feather)), 0), (L + feather, T + feather))
    gen_mask = inner  # the AI may also touch a thin band of the old edge, then it is blended back
    src, (ow, oh) = canvas, (NW, NH)
if mask is None:
    raise RuntimeError("Paint over the area to change first.")
mask = mask.resize((ow, oh), Image.NEAREST)
if OP == "remove":
    mask = mask.filter(ImageFilter.MaxFilter(15))  # cover the object's edges and shadow
if mask.getbbox() is None:
    raise RuntimeError("The painted area is empty: paint over what to change.")
if OP == "outpaint":
    # blend only inward: just outside the old edge stays fully new (the starting noise never shows)
    soft = mask.filter(ImageFilter.MaxFilter((feather // 2) * 2 + 1)).filter(ImageFilter.GaussianBlur(feather // 3))
else:
    soft = mask.filter(ImageFilter.GaussianBlur(4))
seed, g = _cc_gen()
outs = []

# 1. Remove object: LaMa, a model made for erasing things (fills from the surroundings, invents nothing)
if OP == "remove":
    try:
        lama = _models.get("lama")
        if lama is None:
            _cc_log("Loading the object remover (LaMa, first time only)...")
            from simple_lama_inpainting import SimpleLama
            lama = _models["lama"] = SimpleLama()
        _cc_log("Removing the object at %dx%d..." % (ow, oh))
        r = lama(src, mask.point(lambda v: 255 if v > 127 else 0))
        if r.size != (ow, oh):
            r = r.crop((0, 0, ow, oh)) if r.size[0] >= ow and r.size[1] >= oh else r.resize((ow, oh), Image.LANCZOS)
        outs.append(Image.composite(r.convert("RGB"), src, soft))
    except Exception as e:
        _cc_log("LaMa unavailable (%s); using the SDXL inpainting model instead." % str(e)[:160])

# 2. Fill / expand (and the fallback for remove): SDXL inpainting
if not outs:
    from diffusers import AutoPipelineForInpainting

    def _load():
        p = _cc_from_pretrained(AutoPipelineForInpainting, REQ["hf"], vae=_cc_vae())  # fp16-safe VAE (no black images)
        p.set_progress_bar_config(disable=True)
        return _cc_to_gpu(p)
    pipe = _cc_pipe("inpaint::" + REQ["hf"], _load)
    base = src
    if OP == "remove":  # erase first with a classic fill, then let the AI only add texture
        try:
            import cv2
            import numpy as np
            filled = cv2.inpaint(np.array(src)[:, :, ::-1].copy(), (np.array(mask) > 127).astype("uint8") * 255, 15, cv2.INPAINT_TELEA)
            base = Image.fromarray(filled[:, :, ::-1].copy())
        except Exception:
            base = Image.composite(src.filter(ImageFilter.GaussianBlur(30)), src, mask)
    work = _cc_fit_mp(base)  # about 1 megapixel: wide pictures keep their detail
    wmask = (gen_mask if OP == "outpaint" else mask).resize(work.size, Image.LANCZOS)
    if OP == "remove":
        prompt = REQ.get("prompt") or "empty background, seamless natural continuation of the surroundings, nothing there"
        negative = "person, people, object, animal, text, logo, watermark, frame, artifacts, blurry, duplicate"
        strength, cfg = 0.45, 4.0
    elif OP == "outpaint":
        prompt = (REQ.get("prompt") + ", " if REQ.get("prompt") else "") + "seamless continuation of the same scene, same lighting and style, highly detailed, sharp focus"
        negative = REQ.get("negative") or "blurry, frame, border, seam, split screen, collage, text, watermark, low quality"
        strength, cfg = 1.0, 7.0
    else:
        prompt = REQ.get("prompt") or "high quality, detailed, natural, matching the rest of the picture"
        negative = REQ.get("negative") or "blurry, low quality, distorted, watermark, text, seam, border"
        strength, cfg = 0.99, 7.0
    n = max(1, min(4, int(REQ.get("n", 1))))
    _cc_log({"inpaint": "Repainting the area", "remove": "Removing the object", "outpaint": "Extending the picture"}[OP] + " at %dx%d..." % work.size)
    for i in range(n):
        r = pipe(prompt=prompt, negative_prompt=negative, image=work, mask_image=wmask, width=work.size[0], height=work.size[1],
                 num_inference_steps=int(REQ.get("steps", 30)), guidance_scale=float(REQ.get("guidance", cfg)),
                 strength=float(REQ.get("strength", strength)), generator=torch.Generator("cuda").manual_seed(seed + i)).images[0]
        r = r.resize((ow, oh), Image.LANCZOS)
        # keep every unpainted pixel exactly as it was; blend softly at the edge of the painted area
        outs.append(Image.composite(r, src, soft))
_cc_save(outs, {"seed": seed, "width": ow, "height": oh})
`;

const UPSCALE = `
from transformers import AutoImageProcessor, Swin2SRForImageSuperResolution
import numpy as np
src, _ = _cc_inputs()
alpha = src.getchannel("A") if src.mode in ("RGBA", "LA") else None
src = src.convert("RGB")
scale = 2 if int(REQ.get("scale", 4)) == 2 else 4
if max(src.size) > 1280:
    _cc_log("Large picture: working from a 1280 px copy (the result is up to 5120 px).")
    src = _cc_fit(src, 1280)
MID = REQ["hf"]
def _load():
    proc = AutoImageProcessor.from_pretrained(MID)
    m = Swin2SRForImageSuperResolution.from_pretrained(MID).to("cuda").eval()  # small model: full precision, no NaNs
    return (proc, m)
proc, model = _cc_pipe("upscale::" + MID, _load)
W, H = src.size
arr = np.asarray(src).astype(np.float32) / 255.0
out = np.zeros((H * 4, W * 4, 3), dtype=np.float32)
weight = np.zeros((H * 4, W * 4, 1), dtype=np.float32)
TILE, PAD = 256, 16
tiles = [(x, y) for y in range(0, H, TILE) for x in range(0, W, TILE)]
_cc_log("Upscaling %dx%d → %dx%d in %d tiles..." % (W, H, W * scale, H * scale, len(tiles)))
for i, (x, y) in enumerate(tiles):
    x0, y0 = max(0, x - PAD), max(0, y - PAD)
    x1, y1 = min(W, x + TILE + PAD), min(H, y + TILE + PAD)
    tile = torch.from_numpy(arr[y0:y1, x0:x1]).permute(2, 0, 1).unsqueeze(0).cuda()
    th, tw = tile.shape[2], tile.shape[3]
    ph, pw = (8 - th % 8) % 8, (8 - tw % 8) % 8  # the model needs multiples of 8
    if ph or pw:
        tile = torch.nn.functional.pad(tile, (0, pw, 0, ph), mode="reflect")
    with torch.no_grad():
        r = model(pixel_values=tile).reconstruction[:, :, : th * 4, : tw * 4]
    r = r.squeeze(0).float().clamp(0, 1).permute(1, 2, 0).cpu().numpy()
    out[y0 * 4:y1 * 4, x0 * 4:x1 * 4] += r
    weight[y0 * 4:y1 * 4, x0 * 4:x1 * 4] += 1
    if i % 4 == 3:
        print("@@P@@" + json.dumps({"done": i + 1, "total": len(tiles), "unit": "tiles"}), flush=True)
img = Image.fromarray((out / np.maximum(weight, 1) * 255).round().astype(np.uint8))
if scale == 2:
    img = img.resize((W * 2, H * 2), Image.LANCZOS)
if alpha is not None:
    img.putalpha(alpha.resize(img.size, Image.LANCZOS))
_cc_save([img], {"width": img.size[0], "height": img.size[1], "scale": scale})
`;

const BGREMOVE = `
from rembg import remove, new_session
src, _ = _cc_inputs()
sess = _models.get("rembg::isnet")
if sess is None:
    _cc_log("Loading the background remover (first time only)...")
    sess = _models["rembg::isnet"] = new_session("isnet-general-use")
_cc_log("Cutting out the subject...")
img = remove(src.convert("RGB"), session=sess, post_process_mask=True)
_cc_save([img], {"width": img.size[0], "height": img.size[1], "transparent": True})
`;

const OPS = { generate: GENERATE, inpaint: INPAINT, remove: INPAINT, outpaint: INPAINT, upscale: UPSCALE, bgremove: BGREMOVE };
const REQUIREMENTS = { bgremove: ['rembg', 'onnxruntime'], remove: ['--no-deps', 'simple-lama-inpainting'] }; // LaMa without its pinned old dependencies

/** Python program for one Image studio operation. */
function imageStudioCode(req) {
  const op = OPS[req.op] ? req.op : 'generate';
  const payload = { ...req, op };
  if (op === 'generate') {
    const e = ENGINES[req.engine] || ENGINES.photo;
    const [w, h] = sizeFor(req.engine, req.aspect);
    const sp = stylePrompt(req.prompt, req.style, req.negative);
    Object.assign(payload, { hf: e.hf, steps: Number(req.steps) || e.steps, guidance: req.guidance != null && req.guidance !== '' ? Number(req.guidance) : e.guidance, scheduler: e.scheduler, width: w, height: h, prompt: sp.prompt, negative: sp.negative });
  } else if (op === 'upscale') payload.hf = UPSCALE_MODEL;
  else if (op !== 'bgremove') payload.hf = INPAINT_MODEL;
  return COMMON.replace('__REQ__', b64(payload)) + OPS[op];
}

/** GPU memory an operation needs (for picking an account). */
const NEED_GB = { generate: 9, inpaint: 9, remove: 9, outpaint: 9, upscale: 4, bgremove: 2 };

module.exports = { imageStudioCode, ENGINES, STYLES, ASPECTS, sizeFor, stylePrompt, REQUIREMENTS, NEED_GB, INPAINT_MODEL, UPSCALE_MODEL };
