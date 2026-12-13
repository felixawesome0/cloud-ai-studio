'use strict';
/* global cc, $, el, toast, act, showPage, PAGE_SHOW, pendingAttachments, renderChat */
// The ComfyUI page: make pictures and video with workflows, choose where ComfyUI runs, add your own workflows.

const CU = { meta: null, kind: 'image', image: null, job: null, results: [] };

async function comfyShow() {
  try {
    CU.meta = await cc.comfyMeta();
  } catch (e) {
    return toast(e.message, true);
  }
  comfyDraw();
}

const comfyModel = () => CU.meta[CU.kind].find((m) => m.id === $('cu-model').value) || {};

function comfyDraw() {
  const { config, version, workflows } = CU.meta;
  const own = config.where === 'own';
  document.querySelectorAll('[data-cukind]').forEach((b) => b.classList.toggle('active', b.dataset.cukind === CU.kind));
  $('cu-model').replaceChildren(...CU.meta[CU.kind].map((m) => el('option', { value: m.id }, m.label)));
  $('cu-model').value = config[CU.kind];
  $('cu-n-wrap').classList.toggle('hidden', CU.kind === 'video');
  $('cu-secs-wrap').classList.toggle('hidden', CU.kind !== 'video');
  $('cu-where').value = config.where;
  $('cu-own').classList.toggle('hidden', !own);
  if (document.activeElement !== $('cu-address')) $('cu-address').value = config.address;
  $('cu-where-note').textContent = own
    ? 'Everything runs on that ComfyUI, with the models and custom nodes it has.'
    : `ComfyUI ${version} is installed on the GPU machine when it is first needed, and the model is downloaded there (7 to 18 GB). The first result takes several minutes longer. Custom nodes are not available here.`;
  comfyImage();
  $('cu-workflows').replaceChildren(...(workflows.length ? workflows.map(comfyWorkflow) : [el('p', { class: 'muted small' }, 'None yet. In ComfyUI choose File → Export (API), then add that file here.')]));
  comfyBusy();
}

function comfyWorkflow(w) {
  const own = CU.meta.config.where === 'own';
  const missing = w.files.filter((f) => !f.known);
  return el('div', { class: 'cu-wf' },
    el('div', { class: 'row between' },
      el('div', {}, el('b', {}, w.name), el('span', { class: 'muted small' }, ` · makes ${w.kind === 'video' ? 'video' : 'pictures'}${w.needsImage ? ' from a picture' : ''}`)),
      el('button', { class: 'btn ghost small', onclick: (e) => act(e.currentTarget, async () => {
        if (!confirm(`Remove the workflow “${w.name}” from the app?`)) return;
        CU.meta = await cc.comfyRemove(w.id);
        comfyDraw();
      }) }, 'Remove')),
    ...(own ? [] : missing.map((f) => {
      const input = el('input', { value: f.link, placeholder: 'https://huggingface.co/…/resolve/main/….safetensors', 'aria-label': `Link for ${f.name}` });
      return el('label', { class: 'small' }, `Model file ${f.name}`, el('span', { class: 'row' }, input, el('button', { class: 'btn small', onclick: (e) => act(e.currentTarget, async () => {
        CU.meta = await cc.comfyLink(w.id, f.name, input.value);
        toast('Saved.');
      }) }, 'Save')));
    })));
}

function comfyImage() {
  const has = !!CU.image;
  $('cu-image-name').textContent = has ? CU.image.split(/[\\/]/).pop() : comfyModel().needsImage ? 'This workflow needs one' : 'Optional';
  $('cu-image-clear').classList.toggle('hidden', !has);
}

function comfyBusy(stage) {
  const on = !!CU.job;
  $('cu-go').classList.toggle('hidden', on);
  $('cu-stop').classList.toggle('hidden', !on);
  $('cu-busy').classList.toggle('hidden', !on);
  if (stage && on) CU.job.stage = stage;
  if (on) $('cu-busy-text').textContent = `${CU.job.stage} · ${Math.round((Date.now() - CU.job.t0) / 1000)}s`;
  $('cu-empty').classList.toggle('hidden', on || CU.results.length > 0);
}

async function comfyGo() {
  const prompt = $('cu-prompt').value.trim();
  if (!prompt) return toast('Describe what to make first.', true);
  if (CU.job) return undefined;
  CU.job = { id: `comfy-${Date.now().toString(36)}`, t0: Date.now(), stage: 'Waiting for a GPU…' };
  comfyBusy();
  try {
    const r = await cc.comfyRun({ id: CU.job.id, kind: CU.kind, model: $('cu-model').value, prompt, negative: $('cu-neg').value, shape: $('cu-shape').value || undefined, seconds: Number($('cu-secs').value), n: Number($('cu-n').value), seed: Number($('cu-seed').value) || 0, image: CU.image || undefined });
    CU.results.unshift(...r.files.map((f) => ({ ...f, prompt, meta: `${r.model} · ${String(r.account || '').replace(/^kaggle:/, 'Kaggle · ')} · ${Math.round(r.ms / 1000)} s · seed ${r.seed}` })));
    CU.results.splice(24);
    comfyResults();
  } catch (e) {
    toast(e.message, true);
  } finally {
    CU.job = null;
    comfyBusy();
  }
}

function comfyResults() {
  $('cu-results').replaceChildren(...CU.results.map((f) => {
    const video = f.mime.startsWith('video/');
    const media = video ? el('video', { controls: '', loop: '' }) : el('img', { alt: f.prompt });
    (video ? cc.comfyRead(f.path) : cc.studioThumb(f.path, 900)).then((d) => d && (media.src = d)).catch(() => {});
    return el('figure', { class: 'cu-result' }, media,
      el('figcaption', { class: 'muted small' }, f.meta),
      el('div', { class: 'row' },
        el('button', { class: 'btn small', onclick: () => cc.studioOpen(f.path) }, 'Open'),
        el('button', { class: 'btn small', onclick: () => act(null, async () => { const to = await cc.studioSaveAs(f.path); if (to) toast(`Saved to ${to}`); }) }, 'Save as…'),
        ...(video ? [] : [
          el('button', { class: 'btn small', onclick: () => { CU.image = f.path; CU.kind = 'video'; comfyDraw(); toast('Say how it should move, then choose Make.'); $('cu-prompt').focus(); } }, 'Make a video of it'),
          el('button', { class: 'btn small', onclick: () => { pendingAttachments.push({ name: f.name, kind: 'image', path: f.path }); showPage('chat'); renderChat(); } }, 'Use in Chat'),
        ])));
  }));
}

/** Chat → Options: which engine makes pictures and video. */
async function comfyChatOption() {
  const m = await cc.comfyMeta();
  $('media-engine').value = m.config.chat ? 'comfy' : 'builtin';
}

function comfyWire() {
  document.querySelectorAll('[data-cukind]').forEach((b) => b.addEventListener('click', () => { CU.kind = b.dataset.cukind; comfyDraw(); }));
  const set = (patch) => act(null, async () => {
    try {
      CU.meta = await cc.comfyConfig(patch);
    } finally {
      comfyDraw();
    }
  });
  $('cu-model').onchange = (e) => set({ [CU.kind]: e.target.value });
  $('cu-where').onchange = (e) => set({ where: e.target.value });
  $('cu-address').onchange = (e) => set({ address: e.target.value });
  $('cu-test').onclick = () => act($('cu-test'), async () => {
    const r = await cc.comfyTest($('cu-address').value);
    toast(`Connected: ComfyUI ${r.version}${r.device ? ` on ${r.device}` : ''}.`);
  });
  $('cu-editor').onclick = () => act(null, () => cc.comfyEditor());
  $('cu-add').onclick = () => act($('cu-add'), async () => {
    const m = await cc.comfyAdd();
    if (!m) return;
    CU.meta = m;
    comfyDraw();
    toast('Workflow added. Choose it under Model.');
  });
  $('cu-image').onclick = () => act(null, async () => {
    const p = await cc.imagesOpen();
    if (p) CU.image = p;
    comfyImage();
  });
  $('cu-image-clear').onclick = () => { CU.image = null; comfyImage(); };
  $('cu-go').onclick = comfyGo;
  $('cu-stop').onclick = () => CU.job && cc.comfyStop(CU.job.id);
  $('cu-prompt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) comfyGo(); });
  cc.onComfyStage((s) => CU.job && s.id === CU.job.id && comfyBusy(s.stage));
  setInterval(() => CU.job && comfyBusy(), 1000);
  $('media-engine').onchange = (e) => act(null, () => cc.comfyConfig({ chat: e.target.value === 'comfy' }));
  comfyChatOption().catch(() => {});
}

PAGE_SHOW.comfy = () => comfyShow();
if (window.ccReady) comfyWire();
else window.addEventListener('cc-ready', () => comfyWire(), { once: true });
