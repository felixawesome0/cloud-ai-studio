'use strict';
// Starter jobs. Each one is plain Python that runs inside the Colab runtime.
// Available globals in every job: OUTPUT_DIR (files saved here come back to your PC), INPUT_DIR, JOB_ID.
// Jobs share one long-lived Python process, so models cached in _cc_models stay loaded between runs.

const TEMPLATES = [
  {
    id: 'text-generation',
    name: 'Chat / text generation (LLM)',
    description: 'Run an open-weights chat model from Hugging Face. The model stays loaded, so follow-up prompts are fast.',
    requirements: [],
    code: `# Chat with an open LLM from Hugging Face.
MODEL_ID = "Qwen/Qwen2.5-1.5B-Instruct"   # try "meta-llama/Llama-3.2-3B-Instruct" (needs HF access) etc.
PROMPT = "Explain in three sentences what a GPU does for AI."
MAX_NEW_TOKENS = 300

import torch
from transformers import AutoTokenizer, AutoModelForCausalLM

_models = globals().setdefault("_cc_models", {})
if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID} (first run downloads the weights)...")
    tok = AutoTokenizer.from_pretrained(MODEL_ID)
    model = AutoModelForCausalLM.from_pretrained(MODEL_ID, dtype="auto", device_map="auto")
    _models[MODEL_ID] = (tok, model)
tok, model = _models[MODEL_ID]

messages = [{"role": "user", "content": PROMPT}]
inputs = tok.apply_chat_template(messages, add_generation_prompt=True, return_tensors="pt", return_dict=True).to(model.device)
with torch.no_grad():
    out = model.generate(**inputs, max_new_tokens=MAX_NEW_TOKENS, do_sample=True, temperature=0.7)
answer = tok.decode(out[0][inputs["input_ids"].shape[-1]:], skip_special_tokens=True)

print("\\n=== Answer ===\\n" + answer)
open(f"{OUTPUT_DIR}/answer.txt", "w", encoding="utf-8").write(answer)
`,
  },
  {
    id: 'image-generation',
    name: 'Image generation (Stable Diffusion)',
    description: 'Generate an image with a diffusion model on the Colab GPU. The PNG is saved back to your PC.',
    requirements: [],
    code: `# Text-to-image with Hugging Face diffusers (needs a GPU runtime).
MODEL_ID = "stabilityai/sd-turbo"
PROMPT = "a cozy wooden cabin in a snowy forest at night, warm window light, photorealistic"
STEPS = 2          # sd-turbo is tuned for 1-4 steps
SEED = 42

import torch
from diffusers import AutoPipelineForText2Image

_models = globals().setdefault("_cc_models", {})
if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...")
    pipe = AutoPipelineForText2Image.from_pretrained(MODEL_ID, torch_dtype=torch.float16, variant="fp16")
    _models[MODEL_ID] = pipe.to("cuda")
pipe = _models[MODEL_ID]

image = pipe(prompt=PROMPT, num_inference_steps=STEPS, guidance_scale=0.0,
             generator=torch.Generator("cuda").manual_seed(SEED)).images[0]
image.save(f"{OUTPUT_DIR}/image.png")
print("Saved image.png")
`,
  },
  {
    id: 'speech-to-text',
    name: 'Speech to text (Whisper)',
    description: 'Transcribe audio files you attach with "Add input files".',
    requirements: [],
    code: `# Transcribe attached audio/video files with Whisper.
MODEL_ID = "openai/whisper-small"

import os, torch
from transformers import pipeline

files = sorted(os.listdir(INPUT_DIR))
if not files:
    raise RuntimeError("Attach one or more audio files with 'Add input files' first.")

_models = globals().setdefault("_cc_models", {})
if MODEL_ID not in _models:
    print(f"Loading {MODEL_ID}...")
    _models[MODEL_ID] = pipeline("automatic-speech-recognition", model=MODEL_ID,
                                 device=0 if torch.cuda.is_available() else -1)
asr = _models[MODEL_ID]

for name in files:
    print(f"Transcribing {name}...")
    text = asr(os.path.join(INPUT_DIR, name), return_timestamps=True)["text"].strip()
    print(text, "\\n")
    open(os.path.join(OUTPUT_DIR, os.path.splitext(name)[0] + ".txt"), "w", encoding="utf-8").write(text)
`,
  },
  {
    id: 'system-info',
    name: 'Runtime info (GPU, RAM, packages)',
    description: 'Check what hardware and library versions the connected Colab runtime has.',
    requirements: [],
    code: `import subprocess, platform, shutil
print("Python", platform.python_version())
print(subprocess.run(["nvidia-smi"], capture_output=True, text=True).stdout or "No GPU attached (CPU runtime).")
for pkg in ["torch", "transformers", "diffusers", "accelerate"]:
    try:
        print(f"{pkg:13s}", __import__(pkg).__version__)
    except Exception:
        print(f"{pkg:13s} not installed")
print("Free disk:", round(shutil.disk_usage("/content").free / 1e9, 1), "GB")
`,
  },
  {
    id: 'free-memory',
    name: 'Unload models / free GPU memory',
    description: 'Drop every model cached by earlier jobs.',
    requirements: [],
    code: `import gc
_models = globals().get("_cc_models", {})
print("Unloading:", list(_models) or "nothing loaded")
_models.clear()
gc.collect()
try:
    import torch
    torch.cuda.empty_cache()
    print(f"GPU memory in use: {torch.cuda.memory_allocated() / 1e9:.2f} GB")
except Exception:
    pass
`,
  },
  {
    id: 'blank',
    name: 'Custom Python',
    description: 'Write any Python. Save files to OUTPUT_DIR to get them back on your PC.',
    requirements: [],
    code: `# Any Python runs here, on the Colab runtime.
# OUTPUT_DIR: files you save here are downloaded to your PC.  INPUT_DIR: your attached files.
print("Hello from Colab!")
`,
  },
];

module.exports = { TEMPLATES };
