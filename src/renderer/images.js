'use strict';
/* global cc, $, el, toast, act, showPage, pendingAttachments, renderChat */
// Image studio: create pictures, edit them on the GPU (describe a change, paint to fill/remove, expand,
// upscale, cut out) or instantly on this PC (brightness, crop, rotate…), with undo/redo and a gallery.

const IS = {
  meta: null,
  style: 'none',
  aspect: '1:1',
  hist: [], // picture paths, newest last
  idx: -1,
  img: null, // HTMLImageElement of the current picture
  brush: false,
  painted: false,
  busy: false,
  rot: 0,
  flipH: false,
  flipV: false,
};

async function imagesShow() {
  if (!IS.meta) {
    try {
      IS.meta = await cc.imagesMeta();
    } catch (e) {
      toast(e.message, true);
      return;
    }
    $('ig-engine').replaceChildren(...IS.meta.engines.map((e) => el('option', { value: e.id, title: e.model }, e.label)));
    $('ig-styles').replaceChildren(...IS.meta.styles.map((s) => el('button', { class: `chip-btn${s.id === IS.style ? ' on' : ''}`, 'data-style': s.id, onclick: () => { IS.style = s.id; document.querySelectorAll('#ig-styles .chip-btn').forEach((b) => b.classList.toggle('on', b.dataset.style === s.id)); if (s.id === 'anime' || s.id === 'digital' || s.id === 'watercolor' || s.id === 'oil' || s.id === 'sketch' || s.id === 'pixel' || s.id === 'fantasy' || s.id === 'render3d' || s.id === 'logo') $('ig-engine').value = 'art'; else if (s.id === 'photo' || s.id === 'portrait' || s.id === 'cinematic') $('ig-engine').value = 'photo'; } }, s.label)));
    $('ig-aspects').replaceChildren(...IS.meta.aspects.map((a) => el('button', { class: `chip-btn${a === IS.aspect ? ' on' : ''}`, 'data-aspect': a, onclick: () => { IS.aspect = a; document.querySelectorAll('#ig-aspects .chip-btn').forEach((b) => b.classList.toggle('on', b.dataset.aspect === a)); } }, a)));
  }
  imagesGallery();
  imagesEditState();
}

function imagesTab(t) {
  document.querySelectorAll('[data-itab]').forEach((b) => b.classList.toggle('active', b.dataset.itab === t));
  $('itab-create').classList.toggle('hidden', t !== 'create');
  $('itab-edit').classList.toggle('hidden', t !== 'edit');
}

const curPath = () => (IS.idx >= 0 ? IS.hist[IS.idx] : null);

function imagesEditState() {
  const has = !!curPath();
  $('ie-none').classList.toggle('hidden', has);
  document.querySelectorAll('#itab-edit .ie-group').forEach((g) => g.classList.toggle('disabled', !has || IS.busy));
  $('is-undo').disabled = IS.idx <= 0 || IS.busy;
  $('is-redo').disabled = IS.idx >= IS.hist.length - 1 || IS.busy;
  $('is-compare').disabled = IS.idx <= 0;
  for (const id of ['is-save', 'is-chat']) $(id).disabled = !has;
  $('ig-go').disabled = IS.busy;
  $('is-busy').classList.toggle('hidden', !IS.busy);
  $('ie-brush').classList.toggle('primary', IS.brush);
  $('is-mask').classList.toggle('painting', IS.brush);
}

/** Shows a picture on the stage (and adds it to the undo history unless told not to). */
async function imagesOpenPath(p, { push = true } = {}) {
  const data = await cc.imagesRead(p);
  await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      IS.img = img;
      resolve();
    };
    img.onerror = () => reject(new Error('This picture could not be opened.'));
    img.src = data;
  });
  if (push) {
    IS.hist = IS.hist.slice(0, IS.idx + 1);
    IS.hist.push(p);
    IS.idx = IS.hist.length - 1;
  }
  imagesDraw();
  imagesResetAdjust(false);
  imagesClearMask();
  $('is-empty').classList.add('hidden');
  $('is-wrap').classList.remove('hidden');
  $('is-status').textContent = `${IS.img.naturalWidth} × ${IS.img.naturalHeight}`;
  imagesEditState();
}

function imagesDraw(img = IS.img) {
  const c = $('is-canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  c.getContext('2d').drawImage(img, 0, 0);
  const m = $('is-mask');
  if (m.width !== c.width || m.height !== c.height) {
    m.width = c.width;
    m.height = c.height;
  }
}

// ---- painting the area to change
function imagesClearMask() {
  const m = $('is-mask');
  m.getContext('2d').clearRect(0, 0, m.width, m.height);
  IS.painted = false;
}

function imagesWireBrush() {
  const m = $('is-mask');
  let down = false;
  let last = null;
  const pos = (e) => {
    const r = m.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * m.width, y: ((e.clientY - r.top) / r.height) * m.height, k: m.width / r.width };
  };
  const dab = (p) => {
    const ctx = m.getContext('2d');
    const size = Number($('ie-size').value) * p.k;
    ctx.fillStyle = 'rgba(255, 60, 90, 0.55)';
    ctx.strokeStyle = 'rgba(255, 60, 90, 0.55)';
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.globalCompositeOperation = 'source-over';
    if (last) {
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, size / 2, 0, Math.PI * 2);
    ctx.fill();
    last = p;
    IS.painted = true;
  };
  m.addEventListener('pointerdown', (e) => {
    if (!IS.brush || IS.busy) return;
    down = true;
    last = null;
    m.setPointerCapture(e.pointerId);
    dab(pos(e));
  });
  m.addEventListener('pointermove', (e) => {
    if (down) dab(pos(e));
  });
  const up = () => {
    down = false;
    last = null;
  };
  m.addEventListener('pointerup', up);
  m.addEventListener('pointercancel', up);
}

/** The painted area as a black/white PNG (white = change), the size of the picture. */
function imagesMaskPng() {
  const m = $('is-mask');
  const t = document.createElement('canvas');
  t.width = m.width;
  t.height = m.height;
  const tc = t.getContext('2d');
  tc.drawImage(m, 0, 0);
  // painted strokes are see-through on screen; the mask itself is pure black / pure white
  const d = tc.getImageData(0, 0, t.width, t.height);
  const px = d.data;
  for (let i = 0; i < px.length; i += 4) {
    const on = px[i + 3] > 0 ? 255 : 0;
    px[i] = px[i + 1] = px[i + 2] = on;
    px[i + 3] = 255;
  }
  tc.putImageData(d, 0, 0);
  return t.toDataURL('image/png');
}

// ---- instant adjustments (this PC)
function imagesFilter() {
  const b = Number($('ia-bright').value);
  const c = Number($('ia-contrast').value);
  const s = Number($('ia-sat').value);
  const w = Number($('ia-warm').value);
  const warm = w > 0 ? ` sepia(${w / 100}) saturate(${1 + w / 200})` : w < 0 ? ` hue-rotate(${w / 4}deg) saturate(${1 + w / 300})` : '';
  return `brightness(${b}%) contrast(${c}%) saturate(${s}%)${warm}`;
}
function imagesPreviewAdjust() {
  const c = $('is-canvas');
  c.style.filter = imagesFilter();
  c.style.transform = `rotate(${IS.rot}deg) scale(${IS.flipH ? -1 : 1}, ${IS.flipV ? -1 : 1})`;
}
function imagesResetAdjust(preview = true) {
  for (const [id, v] of [['ia-bright', 100], ['ia-contrast', 100], ['ia-sat', 100], ['ia-warm', 0]]) $(id).value = v;
  $('ia-crop').value = '';
  IS.rot = 0;
  IS.flipH = IS.flipV = false;
  if (preview) imagesPreviewAdjust();
  else {
    $('is-canvas').style.filter = '';
    $('is-canvas').style.transform = '';
  }
}
async function imagesApplyAdjust() {
  const img = IS.img;
  if (!img) return;
  const filter = imagesFilter();
  const rot = ((IS.rot % 360) + 360) % 360;
  const sw = rot % 180 ? img.naturalHeight : img.naturalWidth;
  const sh = rot % 180 ? img.naturalWidth : img.naturalHeight;
  // rotate / flip / filter
  const a = document.createElement('canvas');
  a.width = sw;
  a.height = sh;
  const ac = a.getContext('2d');
  ac.filter = filter;
  ac.translate(sw / 2, sh / 2);
  ac.rotate((rot * Math.PI) / 180);
  ac.scale(IS.flipH ? -1 : 1, IS.flipV ? -1 : 1);
  ac.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  // centre crop to an aspect ratio
  let out = a;
  const crop = $('ia-crop').value;
  if (crop) {
    const [cw, ch] = crop.split(':').map(Number);
    let w = sw;
    let h = Math.round((sw * ch) / cw);
    if (h > sh) {
      h = sh;
      w = Math.round((sh * cw) / ch);
    }
    out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d').drawImage(a, (sw - w) / 2, (sh - h) / 2, w, h, 0, 0, w, h);
  }
  const p = await cc.imagesSaveDataUrl(out.toDataURL('image/png'), 'adjusted');
  await imagesOpenPath(p);
  imagesRecord('Adjusted (brightness, colour, crop or rotation)', 'adjust');
  imagesGallery();
}

// ---- timeline: every result is a step; rewinding brings that picture (and its undo history) back
function imagesRecord(prompt, kind, reply = '', extra = {}) {
  if (typeof tlRecord !== 'function' || !curPath()) return;
  tlRecord('images', { prompt, kind, reply, snap: { path: curPath(), hist: IS.hist.slice(0, IS.idx + 1), tab: kind === 'generate' ? 'create' : 'edit', ...extra } });
}

if (typeof tlStoreProvider === 'function') {
  tlStoreProvider('images', {
    title: 'Image studio',
    async restore(e) {
      const s = e.snap;
      if (typeof showPage === 'function' && !document.querySelector('#page-images.active')) showPage('images');
      await imagesShow();
      IS.hist = (s.hist && s.hist.length ? s.hist : [s.path]).slice();
      IS.idx = IS.hist.length - 1;
      await imagesOpenPath(s.path, { push: false });
      if (s.files && s.files.length > 1) imagesResults(s.files.map((p) => ({ path: p })), {});
      else $('is-results').classList.add('hidden');
      if (e.kind === 'generate') $('ig-prompt').value = e.prompt;
      else if (['edit', 'restyle'].includes(e.kind)) $('ie-prompt').value = e.prompt;
      imagesTab(s.tab || 'edit');
    },
    onNew() {
      IS.hist = [];
      IS.idx = -1;
      IS.img = null;
      $('is-wrap').classList.add('hidden');
      $('is-empty').classList.remove('hidden');
      $('is-results').classList.add('hidden');
      $('is-status').textContent = '';
      imagesEditState();
    },
  });
}

// ---- GPU operations
let imgActivity = null;
function imagesBusy(on, text = 'Working…') {
  IS.busy = on;
  $('is-busy-text').textContent = text;
  imgActivity = on ? { t0: Date.now(), base: text } : null;
  imagesEditState();
}

async function imagesRunOp(req, { pick = false } = {}) {
  if (IS.busy) return;
  const label = { generate: 'Generating', inpaint: 'Filling the area', remove: 'Removing the object', outpaint: 'Expanding the picture', upscale: 'Upscaling', bgremove: 'Removing the background', edit: 'Editing', restyle: 'Re-imagining' }[req.op] || 'Working';
  imagesBusy(true, `${label}…`);
  try {
    let r;
    if (req.op === 'edit' || req.op === 'restyle' || req.op === 'auto-edit') {
      r = await cc.studioEditImage({ image: req.image, prompt: req.prompt, mode: req.op === 'auto-edit' ? undefined : req.op, n: 1 });
      // keep a copy with the studio's pictures
      const d = await cc.imagesRead(r.files[0].path);
      r.files = [{ path: await cc.imagesSaveDataUrl(d, 'edit') }];
    } else r = await cc.imagesRun(req);
    if (!r.files.length) throw new Error('No picture came back.');
    if (pick && r.files.length > 1) imagesResults(r.files, r);
    else $('is-results').classList.add('hidden');
    await imagesOpenPath(r.files[0].path);
    imagesRecord(req.prompt || label.replace(/ing\b.*$/, 'ed'), req.op === 'auto-edit' ? 'edit' : req.op, `${label.replace(/ing\b.*$/, 'ed')} in ${Math.round(r.ms / 1000)} s`, { files: r.files.map((f) => f.path) });
    toast(`${label.replace(/ing\b.*$/, 'ed')} in ${Math.round(r.ms / 1000)} s on ${String(r.account || 'GPU').replace(/^kaggle:/, 'Kaggle · ')}.`);
    imagesGallery();
    return r;
  } catch (e) {
    toast(e.message, true);
  } finally {
    imagesBusy(false);
  }
}

function imagesResults(files, r) {
  const box = $('is-results');
  box.replaceChildren(
    el('div', { class: 'muted small' }, `${files.length} pictures · click one to edit it${r.meta && r.meta.secs ? ` · ${r.meta.secs}s on the GPU` : ''}`),
    el('div', { class: 'img-results-grid' }, ...files.map((f, i) => {
      const im = el('img', { alt: `Result ${i + 1}`, title: f.seed ? `Seed ${f.seed} (use it to get this picture again)` : '' });
      cc.studioThumb(f.path, 400).then((d) => d && (im.src = d)).catch(() => {});
      return el('button', { class: `img-result${i === 0 ? ' on' : ''}`, onclick: (e) => act(null, async () => { box.querySelectorAll('.img-result').forEach((b) => b.classList.remove('on')); e.currentTarget.classList.add('on'); await imagesOpenPath(f.path); }) }, im, f.seed ? el('span', { class: 'seed' }, `#${f.seed}`) : '');
    }))
  );
  box.classList.remove('hidden');
}

async function imagesGallery() {
  let list = [];
  try {
    list = await cc.imagesList();
  } catch (_) {
    return;
  }
  const g = $('is-gallery');
  if (!list.length) {
    g.replaceChildren(el('p', { class: 'muted small' }, 'Pictures you create and edit appear here.'));
    return;
  }
  g.replaceChildren(...list.slice(0, 60).map((f) => {
    const im = el('img', { alt: f.name, loading: 'lazy' });
    cc.studioThumb(f.path, 260).then((d) => d && (im.src = d)).catch(() => {});
    return el('button', { class: 'img-thumb', title: f.name, onclick: () => act(null, async () => { await imagesOpenPath(f.path); imagesTab('edit'); }) }, im);
  }));
}

function imagesExpandReq() {
  const amt = Number($('ie-expand-amt').value);
  const on = (d) => document.querySelector(`#ie-dirs [data-dir="${d}"]`).classList.contains('on');
  const w = IS.img.naturalWidth;
  const h = IS.img.naturalHeight;
  const req = { op: 'outpaint', image: curPath(), prompt: $('ie-expand-prompt').value.trim() };
  for (const d of ['left', 'right']) req[d] = on(d) ? Math.round((w * amt) / ((on('left') && on('right')) ? 2 : 1)) : 0;
  for (const d of ['top', 'bottom']) req[d] = on(d) ? Math.round((h * amt) / ((on('top') && on('bottom')) ? 2 : 1)) : 0;
  if (!req.left && !req.right && !req.top && !req.bottom) throw new Error('Pick at least one side to expand.');
  return req;
}

function imagesWire() {
  document.querySelectorAll('[data-itab]').forEach((b) => b.addEventListener('click', () => imagesTab(b.dataset.itab)));
  $('ig-go').onclick = () => {
    const prompt = $('ig-prompt').value.trim();
    if (!prompt) return toast('Describe the picture first.', true);
    imagesRunOp({ op: 'generate', prompt, negative: $('ig-neg').value, engine: $('ig-engine').value, style: IS.style, aspect: IS.aspect, n: Number($('ig-n').value), seed: Number($('ig-seed').value) || 0, steps: Number($('ig-steps').value) || undefined, guidance: $('ig-cfg').value }, { pick: true });
  };
  $('ig-prompt').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('ig-go').click();
  });
  $('ie-apply').onclick = () => {
    const prompt = $('ie-prompt').value.trim();
    if (!prompt) return toast('Say what to change.', true);
    const m = $('ie-mode').value;
    imagesRunOp({ op: m === 'auto' ? 'auto-edit' : m, image: curPath(), prompt });
  };
  $('ie-brush').onclick = () => {
    IS.brush = !IS.brush;
    imagesEditState();
    if (IS.brush) toast('Paint over the area to change, then choose Fill area or Remove object.');
  };
  $('ie-clear').onclick = imagesClearMask;
  const needPaint = () => {
    if (!IS.painted) throw new Error('Paint over the area first (🖌 Paint).');
  };
  $('ie-fill').onclick = () => act(null, async () => {
    needPaint();
    const prompt = $('ie-fill-prompt').value.trim();
    if (!prompt) throw new Error('Say what should be in the painted area.');
    await imagesRunOp({ op: 'inpaint', image: curPath(), mask: imagesMaskPng(), prompt });
  });
  $('ie-remove').onclick = () => act(null, async () => {
    needPaint();
    await imagesRunOp({ op: 'remove', image: curPath(), mask: imagesMaskPng() });
  });
  document.querySelectorAll('#ie-dirs .chip-btn').forEach((b) => b.addEventListener('click', () => b.classList.toggle('on')));
  $('ie-expand').onclick = () => act(null, () => imagesRunOp(imagesExpandReq()));
  $('ie-up2').onclick = () => imagesRunOp({ op: 'upscale', image: curPath(), scale: 2 });
  $('ie-up4').onclick = () => imagesRunOp({ op: 'upscale', image: curPath(), scale: 4 });
  $('ie-bg').onclick = () => imagesRunOp({ op: 'bgremove', image: curPath() });
  for (const id of ['ia-bright', 'ia-contrast', 'ia-sat', 'ia-warm']) $(id).addEventListener('input', imagesPreviewAdjust);
  $('ia-rotl').onclick = () => { IS.rot -= 90; imagesPreviewAdjust(); };
  $('ia-rotr').onclick = () => { IS.rot += 90; imagesPreviewAdjust(); };
  $('ia-fliph').onclick = () => { IS.flipH = !IS.flipH; imagesPreviewAdjust(); };
  $('ia-flipv').onclick = () => { IS.flipV = !IS.flipV; imagesPreviewAdjust(); };
  $('ia-apply').onclick = () => act($('ia-apply'), imagesApplyAdjust);
  $('ia-reset').onclick = () => imagesResetAdjust();
  $('is-open').onclick = () => act(null, async () => {
    const p = await cc.imagesOpen();
    if (p) {
      await imagesOpenPath(p);
      imagesTab('edit');
      imagesRecord(`Opened ${p.split(/[\\/]/).pop()}`, 'open');
    }
  });
  $('is-undo').onclick = () => act(null, async () => {
    if (IS.idx > 0) {
      IS.idx--;
      await imagesOpenPath(IS.hist[IS.idx], { push: false });
    }
  });
  $('is-redo').onclick = () => act(null, async () => {
    if (IS.idx < IS.hist.length - 1) {
      IS.idx++;
      await imagesOpenPath(IS.hist[IS.idx], { push: false });
    }
  });
  // hold Compare to see the previous version
  const cmp = $('is-compare');
  let prev = null;
  const showPrev = async () => {
    if (IS.idx <= 0) return;
    const data = await cc.imagesRead(IS.hist[IS.idx - 1]);
    prev = new Image();
    prev.onload = () => prev && imagesDraw(prev);
    prev.src = data;
  };
  const hidePrev = () => {
    prev = null;
    if (IS.img) imagesDraw(IS.img);
  };
  cmp.addEventListener('pointerdown', showPrev);
  cmp.addEventListener('pointerup', hidePrev);
  cmp.addEventListener('pointerleave', hidePrev);
  $('is-save').onclick = () => act(null, async () => {
    const to = await cc.studioSaveAs(curPath());
    if (to) toast(`Saved to ${to}`);
  });
  $('is-chat').onclick = () => {
    const p = curPath();
    if (!p) return;
    pendingAttachments.push({ name: p.split(/[\\/]/).pop(), kind: 'image', path: p });
    showPage('chat');
    renderChat();
    $('chat-text').focus();
    toast('Picture attached: ask about it or say what to change.');
  };
  $('is-folder').onclick = () => cc.imagesFolder();
  document.addEventListener('keydown', (e) => {
    if (!document.querySelector('#page-images.active') || /INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') $('is-undo').click();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') $('is-redo').click();
  });
  // live stage of the running GPU job
  cc.onActivity((a) => {
    if (!imgActivity || !/^Image studio|^Chat · (edit|re-imagine)/.test(a.title || '')) return;
    const secs = Math.round((Date.now() - imgActivity.t0) / 1000);
    $('is-busy-text').textContent = `${a.stage || imgActivity.base}${a.detail ? ` — ${a.detail}` : ''} · ${secs}s`;
  });
  setInterval(() => {
    if (!imgActivity) return;
    const t = $('is-busy-text').textContent.replace(/ · \d+s$/, '');
    $('is-busy-text').textContent = `${t} · ${Math.round((Date.now() - imgActivity.t0) / 1000)}s`;
  }, 1000);
  imagesWireBrush();
}

/** Opens a picture from elsewhere (chat) in the editor. */
async function imagesEdit(p) {
  showPage('images');
  await imagesShow();
  await imagesOpenPath(p);
  imagesTab('edit');
  imagesRecord(`Opened ${p.split(/[\\/]/).pop()} from chat`, 'open');
}

if (window.ccReady) imagesWire();
else window.addEventListener('cc-ready', () => imagesWire(), { once: true });
