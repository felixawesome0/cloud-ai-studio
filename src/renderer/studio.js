'use strict';
/* global cc, $, el, toast, act, showPage, PAGE_SHOW, pendingAttachments, renderChat, CS */
// The Studio: ready-made apps for pictures, video and sound. Layout after Freefield (https://github.com/neuregex/freefield, MIT).
// Explore → an app's form → results; the library keeps what was made. The work runs on your GPU accounts or your own ComfyUI.

const ST = { meta: null, byId: new Map(), view: 'explore', app: null, tab: 'results', q: '', cat: '', freeOnly: false, kind: '', jobs: [], lib: [], forms: {}, media: new Map(), menu: null, access: null };

const ST_CATS = [
  ['create', 'Create', 'From a prompt or a single image.', 'create-image cinema-studio cinema-video z-image moss-image moodboard styles video-t2v video h3-video h3-photo music sfx'],
  ['identity', 'Face & identity', 'Keep a character, make it talk, lend it a movement.', 'character character-3 speak talking motion-transfer genjutsu dub'],
  ['camera', 'Camera & motion', 'Direct a move, copy one, reshoot from a new angle.', 'camera-moves camera-copy reshoot reframe extend-video transitions angles shots zooms whats-next bullet-time-scene bullet-time-white bullet-time-splash'],
  ['style', 'Enhance & style', 'Light, resolution, motion and looks.', 'relight style-reference mixed-media upscale upscale-video sdr-hdr smooth remove-bg video-remove-bg depth-map expand-image'],
  ['vfx', 'VFX & editing', 'Change what is in the shot.', 'effects morph edit inpaint vfx-clean-plate vfx-day-to-night vfx-water'],
  ['ads', 'Ads & products', 'Product photography without a studio.', 'product-shot poster packshot macro-scene macro-product giant-product billboard graffiti-ad fridge-ad ugc-shot asmr-product chameleon magic-button truck-ad kick-ad volcano-ad'],
  ['portraits', 'Portraits & looks', 'Headshots, campaigns and outfits from one selfie.', 'ai-influencer ai-influencer-photo photodump headshot commercial-faces style-snap skin-enhancer outfit-vending glitter-sticker fashion-factory try-on outfit-swap outfit-shot'],
  ['clips', 'Video templates', 'Your photo in a ready-made clip.', 'behind-the-scenes asmr-whisper asmr-host roller-coaster storm-creature cloud-surf mukbang melting-doodle rap-video idol'],
  ['play', 'Toys & games', 'Your photo as a plushie, a figure, pixel art, a meme.', 'game-styles plushie render-3d figure-3d pixel-game brick-toy sketch-to-real paint-app mural micro-beasts meme'],
  ['templates', 'Templates', 'One-click looks: magazine covers, paintings, comics.', 'j-magazine cafe-60s victory-card j-poster mascot burning-sunset comic-book giallo renaissance japanese-show breakdown edit-text image-effects color-grade'],
].map(([id, name, text, apps]) => ({ id, name, text, apps: apps.split(' ') }));
const ST_HERO = ['effects', 'bullet-time-scene', 'style-reference', 'motion-transfer', 'speak', 'camera-moves', 'talking', 'transitions', 'vfx-day-to-night', 'video-t2v', 'relight', 'styles'];
const ST_START = ['z-image', 'remove-bg', 'upscale', 'bullet-time-scene', 'sfx', 'style-reference'];
const ST_MODELS = [['ltx-2.5-22b', 'LTX-2.5 22B'], ['minimax_h3_', 'MiniMax H3'], ['wan2.1_i2v', 'Wan 2.1 I2V 14B'], ['wan2.2_fun_camera', 'Wan 2.2 Fun Camera'], ['wan_animate', 'Wan Animate 2'], ['seedvr2', 'SeedVR2 3B'], ['minimax_music3', 'MiniMax Music 3'], ['stable_audio_3', 'Stable Audio 3'], ['qwen_image_edit', 'Qwen-Image-Edit'], ['krea2_turbo', 'Krea 2 Turbo'], ['moss_image', 'MOSS-Image'], ['z_image_turbo', 'Z-Image Turbo'], ['flux3-image-klein', 'FLUX 3 Klein']];

const ST_ICONS = {
  image: 'M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zM4.5 17l4.5-4.5 3.5 3 3-2.5 4 4M9 9.5h.01',
  video: 'M4 7.5A1.5 1.5 0 0 1 5.5 6h9A1.5 1.5 0 0 1 16 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 16.5zM16 10.5l4.5-2.5v8L16 13.5z',
  audio: 'M9 17.5V6l10-2v11.5M9 17.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 15.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z',
  spark: 'M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z', upload: 'M12 16V5M7.5 9.5 12 5l4.5 4.5M5 19h14', x: 'M6.5 6.5l11 11M17.5 6.5l-11 11', dice: 'M5 5h14v14H5zM9 9h.01M15 15h.01M12 12h.01', search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM20 20l-4.5-4.5',
};
/** A line icon. */
function stIcon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'st-i');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ST_ICONS[name] || ST_ICONS.spark);
  s.append(p);
  return s;
}

const stIsFile = (i) => ['image', 'video', 'audio'].includes(i.type);
const stKindOf = (f) => String(f.mime || '').split('/')[0];
const stOwn = () => ST.meta.where === 'own';
const stKeyed = (a) => a.models.some((m) => m.gated && !m.optional);
const stModel = (a) => (ST_MODELS.find(([f]) => a.models.some((m) => m.name.includes(f))) || [])[1] || '';
const stAccount = (s) => String(s || '').replace(/^kaggle:/, 'Kaggle · ');
const stTime = (s) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);

/** Where an app runs, in a few words: [text, colour class, longer explanation]. */
function stFit(a) {
  if (stOwn()) return ['On your ComfyUI', 'ok', 'Runs on your own ComfyUI. It needs the model files listed under “How it works”.'];
  const { level, ram } = a.fit;
  if (level === 'ok') return ['Free GPU', 'ok', 'Should fit a free Kaggle GPU.'];
  if (level === 'slow') return ['Free GPU, slow', 'slow', `Should run on a free Kaggle GPU, but slowly: part of the model waits in main memory (about ${ram} GB).`];
  if (level === 'tight') return ['May not fit', 'tight', `Needs about ${ram} GB of main memory; a free Kaggle machine has 30. It may stop with an out-of-memory error.`];
  return ['Bigger GPU', 'big', 'Too big for the free GPUs. Run it on your own ComfyUI with a GPU of 24 GB or more.'];
}
const stFitTag = (a) => { const [text, cls, title] = stFit(a); return el('span', { class: `st-tag ${cls}`, title }, text); };

// ---- pictures and clips
/** Plays a loop while the pointer is on it (or all the time with `auto`). */
function stLoop(host, src, auto) {
  let v = null;
  const on = () => {
    if (v) return;
    v = el('video', { src, loop: '', playsinline: '', preload: 'auto', 'aria-hidden': 'true' });
    v.muted = true;
    host.append(v);
    v.play().catch(() => {});
  };
  const off = () => { if (v) { v.pause(); v.remove(); v = null; } };
  if (auto) {
    new IntersectionObserver((list) => (list[0].isIntersecting ? on() : off()), { threshold: 0.3 }).observe(host);
  } else {
    const at = host.closest('button') || host;
    at.addEventListener('pointerenter', on);
    at.addEventListener('pointerleave', off);
  }
}
function stPic(ex, section, { auto = false } = {}) {
  const host = el('div', { class: `st-media${section === 'audio' ? ' audio' : ''}` });
  const still = ex && (ex.poster || (/\.mp4$/.test(ex.card || '') ? null : ex.card));
  if (still) host.append(el('img', { src: still, alt: '', loading: 'lazy' }));
  else host.append(stIcon(section));
  if (ex && /\.mp4$/.test(ex.card || '')) setTimeout(() => stLoop(host, ex.card, auto));
  return host;
}
/** A file on this PC as something the window can show. */
function stSrc(file, big) {
  const key = `${file.path}|${big ? 1 : 0}`;
  if (!ST.media.has(key)) {
    ST.media.set(key, (stKindOf(file) === 'image' ? cc.studioThumb(file.path, big ? 1600 : 640) : cc.comfyRead(file.path)).catch(() => null));
    if (ST.media.size > 120) ST.media.delete(ST.media.keys().next().value);
  }
  return ST.media.get(key);
}
function stFile(file, { big = false, controls = false } = {}) {
  const kind = stKindOf(file);
  const n = kind === 'image' ? el('img', { alt: file.name || '' }) : el(kind, { ...(controls || kind === 'audio' ? { controls: '' } : {}), loop: '', preload: 'metadata' });
  if (kind === 'video' && !controls) {
    n.muted = true;
    n.addEventListener('pointerenter', () => n.play().catch(() => {}));
    n.addEventListener('pointerleave', () => n.pause());
  }
  const start = () => stSrc(file, big).then((d) => {
    if (d) n.src = d;
    else n.replaceWith(el('p', { class: 'st-dim st-pad' }, 'Too big to show here. Use Open.'));
  });
  if (big) start();
  else {
    const o = new IntersectionObserver((l) => { if (l[0].isIntersecting) { o.disconnect(); start(); } }, { rootMargin: '300px' });
    o.observe(n);
  }
  return n;
}
const ST_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', m4v: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', opus: 'audio/ogg' };
const stAsFile = (p) => ({ path: p, name: String(p).split(/[\\/]/).pop(), mime: ST_MIME[String(p).split('.').pop().toLowerCase()] || '' });

// ---- moving around
async function stShow() {
  try {
    ST.meta = await cc.stMeta();
    ST.byId = new Map(ST.meta.apps.map((a) => [a.id, a]));
    ST.lib = await cc.stLibrary();
  } catch (e) {
    return toast(e.message, true);
  }
  return stDraw();
}
function stGo(view, app) {
  ST.view = view;
  if (app && app !== ST.app) ST.tab = 'results';
  if (app) ST.app = app;
  stMenu(null);
  stDraw();
  $('st-view').scrollTop = 0;
}
const stOpen = (id) => stGo('app', id);
/** Opens an app with its fields filled in (from Chat, the library or another result). */
function stOpenWith(id, values = {}, extra = {}) {
  const f = stForm(ST.byId.get(id));
  Object.assign(f.values, values);
  Object.assign(f, extra);
  stOpen(id);
}

const stKindOfApp = (a) => (a.section === 'utility' ? a.outputs[0].type : a.section);
function stDraw() {
  const tab = ST.view === 'app' && ST.byId.get(ST.app) ? stKindOfApp(ST.byId.get(ST.app)) : ST.view;
  document.querySelectorAll('[data-st-nav]').forEach((b) => b.setAttribute('aria-current', String(b.dataset.stNav === tab)));
  $('st-gpu').replaceChildren(el('i', { class: 'st-dot' }), stOwn() ? 'My ComfyUI' : 'My GPU accounts');
  $('st-key').classList.toggle('need', !ST.meta.hasKey);
  const view = { explore: stExplore, app: stWorkspace, library: stLibrary, setup: stSetup }[ST.view];
  $('st-view').className = `st-view v-${ST.view}`;
  $('st-view').replaceChildren(...view());
}

/** The panel under Image, Video and Audio: every app of that kind, in groups. */
function stMenu(kind) {
  const box = $('st-menu');
  ST.menu = kind;
  box.classList.toggle('hidden', !kind);
  document.querySelectorAll('[data-st-nav]').forEach((b) => b.setAttribute('aria-expanded', String(b.dataset.stNav === kind)));
  if (!kind) return;
  const groups = ST_CATS.map((c) => ({ name: c.name, apps: c.apps.map((id) => ST.byId.get(id)).filter((a) => a && stKindOfApp(a) === kind) })).filter((g) => g.apps.length);
  box.replaceChildren(el('div', { class: 'st-mcols' }, ...groups.map((g) => el('div', { class: 'st-mgroup' }, el('h5', {}, g.name), ...g.apps.map((a) => el('button', { class: 'st-mitem', onclick: () => stOpen(a.id) }, stPic({ card: a.example && a.example.card, poster: a.example && a.example.poster }, a.section), el('span', {}, el('b', {}, a.name), el('small', {}, a.tagline))))))));
}

// ---- Explore
const stTitle = (text, em) => el('h2', { class: 'st-display' }, text, ...(em ? [' ', el('em', {}, em)] : []));
function stCard(a) {
  return el('button', { class: 'st-card', onclick: () => stOpen(a.id) }, stPic(a.example, a.section),
    el('span', { class: 'st-card-t' }, a.name), el('span', { class: 'st-card-s' }, a.tagline),
    el('span', { class: 'st-tags' }, stFitTag(a), ...(!stOwn() && stKeyed(a) ? [el('span', { class: 'st-tag', title: 'Its model has a license: you accept it once on Hugging Face and import your own free key.' }, 'Key')] : []), ...(a.status === 'draft' ? [el('span', { class: 'st-tag' }, 'Draft')] : [])));
}
function stExplore() {
  const rank = (a) => ['ok', 'slow', 'tight', 'big'].indexOf(a.fit.level); // what your GPUs can run comes first
  const hero = el('div', { class: 'st-hero' }, ...ST_HERO.map((id) => ST.byId.get(id)).filter(Boolean).sort((x, y) => (stOwn() ? 0 : rank(x) - rank(y))).map((a) => el('button', { class: 'st-hcard', onclick: () => stOpen(a.id) }, stPic(a.example, a.section, { auto: true }), el('span', { class: 'st-htxt' }, el('span', { class: 'st-tags' }, stFitTag(a)), el('b', { class: 'st-display' }, a.name), el('span', {}, a.tagline)))));
  const arrow = (dir, label) => el('button', { class: `st-arrow ${dir < 0 ? 'prev' : 'next'}`, 'aria-label': label, onclick: () => hero.scrollBy({ left: dir * hero.clientWidth * 0.8, behavior: 'smooth' }) }, dir < 0 ? '‹' : '›');
  const tool = (icon, name, text, go) => el('button', { class: 'st-tool', onclick: go }, el('span', { class: 'st-ic' }, stIcon(icon)), el('b', {}, name), el('span', {}, text));
  const start = ST_START.map((id) => ST.byId.get(id)).filter(Boolean);
  const list = el('div', { class: 'st-lists' });
  const draw = () => {
    const q = ST.q.trim().toLowerCase();
    const ok = (a) => (!ST.freeOnly || (stOwn() ? true : ['ok', 'slow'].includes(a.fit.level))) && (!q || `${a.name} ${a.tagline} ${a.summary} ${stModel(a)}`.toLowerCase().includes(q));
    const known = new Set(ST_CATS.flatMap((c) => c.apps));
    const cats = [...ST_CATS, { id: 'more', name: 'More', text: '', apps: ST.meta.apps.filter((a) => !known.has(a.id)).map((a) => a.id) }];
    const rows = cats.filter((c) => !ST.cat || c.id === ST.cat).map((c) => ({ ...c, list: c.apps.map((id) => ST.byId.get(id)).filter((a) => a && ok(a)) })).filter((c) => c.list.length);
    list.replaceChildren(...(rows.length ? rows.map((c) => el('section', {}, el('div', { class: 'st-sec' }, el('h3', { class: 'st-display' }, c.name), el('p', {}, c.text)), el('div', { class: 'st-grid' }, ...c.list.map(stCard)))) : [el('p', { class: 'st-empty' }, 'No app matches. Try another word, or show every app.')]));
    pills.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cat === ST.cat)));
  };
  const pills = el('div', { class: 'st-pills' }, ...[{ id: '', name: 'All' }, ...ST_CATS].map((c) => el('button', { 'data-cat': c.id, onclick: () => { ST.cat = c.id; draw(); } }, c.name)));
  const search = el('input', { type: 'search', placeholder: 'Search the apps', 'aria-label': 'Search the apps', value: ST.q, oninput: (e) => { ST.q = e.target.value; draw(); } });
  const free = el('input', { type: 'checkbox', onchange: (e) => { ST.freeOnly = e.target.checked; draw(); } });
  free.checked = ST.freeOnly;
  draw();
  return [el('div', { class: 'st-page' },
    el('div', { class: 'st-herowrap' }, arrow(-1, 'Back'), hero, arrow(1, 'More')),
    el('div', { class: 'st-promo' },
      el('div', { class: 'st-lead' }, stTitle(`${ST.meta.apps.length} apps,`, 'your own GPUs'), el('p', {}, 'Pictures, video and sound with open models. They run on your Kaggle and Colab accounts, or on your own ComfyUI. No subscription and no credits.'), el('div', { class: 'st-row' }, el('button', { class: 'st-btn lime', onclick: () => stOpen('z-image') }, 'Make a picture'), el('button', { class: 'st-btn', onclick: () => stGo('setup') }, 'Models & key'))),
      el('div', { class: 'st-tools' },
        tool('video', 'Story to video', 'Write a story; get shots, voice and one finished film.', () => showPage('video')),
        tool('image', 'Image studio', 'Paint over, expand, upscale and retouch a picture.', () => showPage('images')),
        tool('spark', 'My workflows', 'Run the ComfyUI workflows you made yourself.', () => showPage('comfy')),
        ...start.slice(0, 3).map((a) => tool(stKindOfApp(a), a.name, a.tagline, () => stOpen(a.id))))),
    el('div', { class: 'st-sec big' }, stTitle('All', 'apps')),
    el('div', { class: 'st-bar' }, pills, el('label', { class: 'st-check' }, free, stOwn() ? 'Every app' : 'Fits a free GPU'), el('label', { class: 'st-search' }, stIcon('search'), search)),
    list,
    el('p', { class: 'st-credit' }, 'The app recipes and example pictures come from ', el('button', { class: 'st-link', onclick: () => cc.openExternal(ST.meta.source) }, 'Freefield'), ' by neuregex (MIT license). “Free GPU” is an estimate from the size of the models.'))];
}

// ---- an app: the form
function stForm(a) {
  if (!ST.forms[a.id]) {
    ST.forms[a.id] = { values: Object.fromEntries(a.inputs.map((i) => [i.id, stIsFile(i) ? '' : i.default !== undefined ? i.default : i.type === 'seed' ? -1 : i.type === 'toggle' ? false : i.multiple ? [] : ''])), preset: '', version: 'auto', count: 1 };
  }
  return ST.forms[a.id];
}

function stField(a, i, f, redraw) {
  const set = (v) => { f.values[i.id] = v; };
  const head = (extra) => el('span', { class: 'st-lbl' }, i.label, ...(extra ? [extra] : []));
  const help = i.help ? [el('small', { class: 'st-help' }, i.help)] : [];
  const v = f.values[i.id];
  if (stIsFile(i)) return stDrop(a, i, f, redraw);
  if (i.type === 'textarea' || i.type === 'text') {
    const n = i.type === 'textarea' ? el('textarea', { rows: i.required ? 4 : 2 }) : el('input', { type: 'text' });
    n.value = v;
    n.id = i.required ? 'st-prompt' : '';
    n.oninput = () => set(n.value);
    return el('label', { class: `st-field${i.type === 'textarea' ? ' text' : ''}` }, head(), n, ...help);
  }
  if (i.type === 'slider' || i.type === 'number') {
    const n = el('input', { type: i.type === 'slider' ? 'range' : 'number', min: i.min ?? '', max: i.max ?? '', step: i.step || 'any', 'aria-label': i.label });
    n.value = v;
    const out = el('b', {}, i.type === 'slider' ? String(v) : '');
    const paint = () => n.style.setProperty('--p', `${((n.value - (i.min || 0)) / ((i.max ?? 100) - (i.min || 0))) * 100}%`);
    n.oninput = () => { set(Number(n.value)); if (i.type === 'slider') { out.textContent = n.value; paint(); } };
    paint();
    return el('div', { class: 'st-field' }, head(out), n, ...help);
  }
  if (i.type === 'toggle') {
    const n = el('input', { type: 'checkbox', role: 'switch' });
    n.checked = v === true;
    n.onchange = () => set(n.checked);
    return el('label', { class: 'st-field st-tog' }, el('span', {}, head(), ...help), n);
  }
  if (i.type === 'seed') {
    const n = el('input', { type: 'number', min: -1, 'aria-label': i.label });
    n.value = v;
    n.oninput = () => set(n.value === '' ? -1 : Number(n.value));
    return el('div', { class: 'st-field' }, head(), el('span', { class: 'st-row' }, n, el('button', { class: 'st-btn small', title: 'A new one each time', onclick: () => { n.value = -1; set(-1); } }, stIcon('dice'), 'Random')), el('small', { class: 'st-help' }, '-1 is a new one each time. The same number gives the same result.'));
  }
  // select
  if (i.multiple) {
    const box = el('div', { class: 'st-chips' });
    const draw = () => box.replaceChildren(...i.options.filter((o) => o.value !== '').map((o) => {
      const at = f.values[i.id].indexOf(String(o.value));
      return el('button', { 'aria-pressed': String(at >= 0), onclick: () => {
        const list = f.values[i.id].slice();
        if (at >= 0) list.splice(at, 1);
        else if (i.multiple.max && list.length >= i.multiple.max) return toast(`Choose at most ${i.multiple.max}.`, true);
        else list.push(String(o.value));
        set(list);
        return draw();
      } }, at >= 0 && i.multiple.ordered ? `${at + 1} · ${o.label}` : o.label);
    }));
    if (!Array.isArray(f.values[i.id])) set([]);
    draw();
    return el('div', { class: 'st-field' }, head(i.multiple.max ? el('small', {}, `up to ${i.multiple.max}`) : null), box, ...help);
  }
  const shots = a.example && a.example.options && a.example.options[i.id];
  if (i.gallery || shots) {
    const box = el('div', { class: 'st-gallery' }, ...i.options.map((o) => el('button', { 'aria-pressed': String(String(o.value) === String(v)), onclick: (e) => {
      set(o.value);
      box.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget)));
    } }, ...(shots ? [stPic(shots[o.value], a.section)] : []), el('span', {}, o.label))));
    return el('div', { class: 'st-field' }, head(), box, ...help);
  }
  if (i.options.length <= 4 && i.options.every((o) => o.label.length < 16)) {
    const box = el('div', { class: 'st-seg' }, ...i.options.map((o) => el('button', { 'aria-pressed': String(String(o.value) === String(v)), onclick: (e) => {
      set(o.value);
      box.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget)));
    } }, o.label)));
    return el('div', { class: 'st-field' }, head(), box, ...help);
  }
  const n = el('select', { 'aria-label': i.label }, ...i.options.map((o, k) => el('option', { value: k }, o.label)));
  n.selectedIndex = Math.max(0, i.options.findIndex((o) => String(o.value) === String(v)));
  n.onchange = () => set(i.options[n.selectedIndex].value);
  return el('label', { class: 'st-field' }, head(), n, ...help);
}

/** A place for a picture, a clip or a sound file. */
function stDrop(a, i, f, redraw) {
  const p = f.values[i.id];
  const what = { image: 'a picture', video: 'a clip', audio: 'a sound file' }[i.type];
  const take = (file) => {
    f.values[i.id] = file;
    for (const m of a.inputs) if (m.paint === i.id) f.values[m.id] = ''; // another picture: the painted area no longer fits
    redraw();
  };
  if (i.paint) {
    const photo = f.values[i.paint];
    return el('div', { class: `st-drop${p ? ' has' : ''}` }, ...(p ? [stFile(stAsFile(p))] : [el('b', {}, i.label), el('small', {}, i.help || 'Paint over the part to change.')]),
      el('button', { class: 'st-btn small', onclick: () => (photo ? act(null, async () => { const m = await stPaint(photo); if (m) { f.values[i.id] = m; redraw(); } }) : toast('Add the picture first.', true)) }, p ? 'Paint again' : 'Paint the area'));
  }
  const sample = a.example && a.example.inputs.find((x) => x.id === i.id);
  const pick = () => act(null, async () => { const file = await cc.stPick(i.type); if (file) take(file); });
  const box = el('div', { class: `st-drop${p ? ' has' : ''}`, 'data-input': i.id },
    ...(p ? [stFile(stAsFile(p)), el('span', { class: 'st-fname' }, stAsFile(p).name), el('button', { class: 'st-mini', 'aria-label': `Remove ${i.label}`, onclick: () => take('') }, stIcon('x'))]
      : [el('span', { class: 'st-ic' }, stIcon('upload')), el('b', {}, i.label), el('small', {}, i.help || `Drop ${what} here`),
        el('span', { class: 'st-row' }, el('button', { class: 'st-btn small', onclick: pick }, 'Choose…'), ...(sample ? [el('button', { class: 'st-btn small ghost', onclick: () => act(null, async () => take(await cc.stSample(sample.src))) }, 'Use the example')] : []))]));
  box.addEventListener('dragover', (e) => { e.preventDefault(); box.classList.add('over'); });
  box.addEventListener('dragleave', () => box.classList.remove('over'));
  box.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    box.classList.remove('over');
    act(null, async () => {
      const file = e.dataTransfer.files[0] && cc.pathForFile(e.dataTransfer.files[0]);
      if (!file) return;
      if ((await cc.stKind(file)) !== i.type) throw new Error(`Drop ${what} here.`);
      take(file);
    });
  });
  return box;
}

/** Paint over a photo. Gives the file of a black picture with the painted area in white, or null. */
async function stPaint(photo) {
  const src = await cc.studioThumb(photo, 1600);
  const img = new Image();
  await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('This picture could not be read.')); img.src = src; });
  const [w, h] = [img.naturalWidth, img.naturalHeight];
  const layer = el('canvas', { width: w, height: h });
  const g = layer.getContext('2d', { willReadFrequently: true });
  const undo = [];
  let [size, erase, last] = [Math.round(Math.min(w, h) * 0.08), false, null];
  const view = el('canvas', { width: w, height: h, class: 'st-canvas' });
  const vg = view.getContext('2d');
  const tint = el('canvas', { width: w, height: h });
  const draw = () => {
    const t = tint.getContext('2d');
    t.globalCompositeOperation = 'copy';
    t.drawImage(layer, 0, 0);
    t.globalCompositeOperation = 'source-in';
    t.fillStyle = 'rgba(232,255,90,.6)';
    t.fillRect(0, 0, w, h);
    vg.drawImage(img, 0, 0);
    vg.drawImage(tint, 0, 0);
  };
  const at = (e) => { const r = view.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * w, ((e.clientY - r.top) / r.height) * h]; };
  const line = (p, q) => {
    Object.assign(g, { globalCompositeOperation: erase ? 'destination-out' : 'source-over', strokeStyle: '#fff', lineWidth: size, lineCap: 'round' });
    g.beginPath();
    g.moveTo(...p);
    g.lineTo(q[0] + 0.01, q[1]);
    g.stroke();
    draw();
  };
  view.onpointerdown = (e) => { view.setPointerCapture(e.pointerId); undo.push(g.getImageData(0, 0, w, h)); if (undo.length > 12) undo.shift(); last = at(e); line(last, last); };
  view.onpointermove = (e) => { if (last) { const p = at(e); line(last, p); last = p; } };
  view.onpointerup = view.onpointercancel = () => { last = null; };
  draw();
  return new Promise((done) => {
    const brush = el('input', { type: 'range', min: 4, max: Math.round(Math.min(w, h) * 0.3), value: size, 'aria-label': 'Brush size', oninput: (e) => { size = Number(e.target.value); } });
    const rub = el('button', { class: 'st-btn', 'aria-pressed': 'false', onclick: () => { erase = !erase; rub.setAttribute('aria-pressed', String(erase)); } }, 'Eraser');
    const close = (r) => { box.remove(); done(r); };
    const box = el('div', { class: 'st-over', role: 'dialog', 'aria-label': 'Paint the area' }, el('div', { class: 'st-paint' }, el('div', { class: 'st-pstage' }, view),
      el('div', { class: 'st-row' }, el('span', { class: 'st-dim' }, 'Brush'), brush, rub, el('button', { class: 'st-btn', onclick: () => { const u = undo.pop(); if (u) { g.putImageData(u, 0, 0); draw(); } } }, 'Undo'),
        el('button', { class: 'st-btn', onclick: () => close(null) }, 'Cancel'),
        el('button', { class: 'st-btn lime', onclick: () => {
          if (!g.getImageData(0, 0, w, h).data.some((x, k) => k % 4 === 3 && x > 0)) return toast('Paint over the part to change first.', true);
          const out = el('canvas', { width: w, height: h });
          const o = out.getContext('2d');
          o.fillRect(0, 0, w, h);
          o.drawImage(layer, 0, 0);
          return cc.stMask(out.toDataURL('image/png')).then(close, (e) => toast(e.message, true));
        } }, 'Use this area'))));
    $('page-studio').append(box);
  });
}

// ---- an app: the page
function stSide(a) {
  const f = stForm(a);
  const side = el('aside', { class: 'st-side' });
  const redraw = () => {
    const at = side.querySelector('.st-scroll');
    const y = at ? at.scrollTop : 0;
    const extra = (i) => i.type === 'seed' || /negative/.test(i.id);
    const more = a.inputs.filter(extra).map((i) => stField(a, i, f, redraw));
    const kind = stKindOfApp(a);
    const swap = el('select', { class: 'st-swap', 'aria-label': 'Change the app', onchange: (e) => stOpen(e.target.value) }, ...ST_CATS.map((c) => {
      const g = el('optgroup', { label: c.name }, ...c.apps.map((id) => ST.byId.get(id)).filter((x) => x && stKindOfApp(x) === kind).map((x) => el('option', { value: x.id }, x.name)));
      return g;
    }).filter((g) => g.children.length));
    swap.value = a.id;
    const modes = (a.modes || []).map((id) => ST.byId.get(id)).filter(Boolean);
    const speed = el('select', { onchange: (e) => { f.preset = e.target.value; } }, el('option', { value: '' }, 'Best quality'), ...a.presets.map((p) => el('option', { value: p.id }, p.label)));
    speed.value = f.preset;
    const version = el('select', { onchange: (e) => { f.version = e.target.value; note(); } }, el('option', { value: 'auto' }, 'Automatic'), el('option', { value: 'full' }, `Full · ${a.size.full} GB`), ...(a.lite ? [el('option', { value: 'lite' }, `Lite · ${a.size.lite} GB`)] : []));
    version.value = f.version;
    const count = el('select', { 'aria-label': 'How many', title: 'Several at once run on several GPU accounts', onchange: (e) => { f.count = Number(e.target.value); } }, ...[1, 2, 3, 4].map((n) => el('option', { value: n }, `×${n}`)));
    count.value = f.count;
    const line = el('p', { class: 'st-note' });
    const note = () => {
      const need = !stOwn() && stKeyed(a) && !ST.meta.hasKey;
      line.className = `st-note${need || (!stOwn() && ['tight', 'big'].includes(a.fit.level)) ? ' warn' : ''}`;
      line.replaceChildren(need ? 'This app’s model needs your own free Hugging Face key. ' : stFit(a)[2], ...(need ? [el('button', { class: 'st-link', onclick: () => stGo('setup') }, 'Import it')] : []));
    };
    note();
    side.replaceChildren(
      el('div', { class: 'st-scroll' },
        el('div', { class: 'st-model' }, stPic(a.example, a.section), el('div', {}, el('h3', { class: 'st-display' }, a.name), el('p', {}, a.tagline)), swap),
        ...(modes.length > 1 ? [el('div', { class: 'st-seg' }, ...modes.map((m) => el('button', { 'aria-pressed': String(m.id === a.id), onclick: () => stOpen(m.id) }, m.modeLabel || m.name)))] : []),
        ...a.inputs.filter((i) => !extra(i)).map((i) => stField(a, i, f, redraw)),
        ...(a.presets.length ? [el('label', { class: 'st-field' }, el('span', { class: 'st-lbl' }, 'Speed'), speed)] : []),
        el('details', { class: 'st-adv' }, el('summary', {}, 'More options'), ...more, ...(a.lite ? [el('label', { class: 'st-field' }, el('span', { class: 'st-lbl' }, 'Model size'), version, el('small', { class: 'st-help' }, 'Lite loads smaller copies of the same models. Automatic picks what fits the GPU.'))] : []))),
      el('div', { class: 'st-foot' }, line, el('div', { class: 'st-row' }, count, el('button', { class: 'st-gen', id: 'st-go', onclick: () => stGenerate(a) }, 'Generate', stIcon('spark')))));
    side.querySelector('.st-scroll').scrollTop = y;
  };
  redraw();
  return side;
}

async function stGenerate(a) {
  const f = stForm(a);
  for (const i of a.inputs) {
    const v = f.values[i.id];
    if ((stIsFile(i) && !v) || (i.required && typeof v === 'string' && !v.trim())) return toast(`${i.label}: ${stIsFile(i) ? `add ${{ image: 'a picture', video: 'a clip', audio: 'a sound file' }[i.type]}` : 'fill this in'} first.`, true);
  }
  const seed = a.inputs.find((i) => i.type === 'seed');
  for (let n = 0; n < f.count; n++) {
    const values = JSON.parse(JSON.stringify(f.values));
    if (seed && values[seed.id] >= 0) values[seed.id] += n;
    stRun({ app: a.id, values, preset: f.preset || undefined, version: f.version });
  }
  ST.tab = 'results';
  return stMain();
}

async function stRun(req) {
  const job = { id: `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, t0: Date.now(), stage: stOwn() ? 'Sending it to your ComfyUI…' : 'Waiting for a GPU…', req };
  ST.jobs.unshift(job);
  stMain();
  try {
    const item = await cc.stRun({ ...req, id: job.id });
    ST.jobs = ST.jobs.filter((j) => j !== job);
    ST.lib.unshift(item);
    if (!$('page-studio').classList.contains('active')) toast(`Studio: ${item.name} is ready.`);
  } catch (e) {
    if (/Stopped\.$/.test(e.message)) ST.jobs = ST.jobs.filter((j) => j !== job);
    else job.error = e.message;
  }
  stMain();
}

/** Draws the results again without touching the form that is being filled in. */
function stMain() {
  $('st-count').textContent = ST.jobs.filter((j) => !j.error).length || '';
  if (ST.view === 'library') return stDraw();
  const m = $('st-main');
  if (ST.view === 'app' && m) m.replaceWith(stMainEl(ST.byId.get(ST.app)));
  return undefined;
}

function stJobCard(j) {
  const a = ST.byId.get(j.req.app);
  if (j.error) {
    const key = /Hugging Face/.test(j.error);
    return el('div', { class: 'st-fail' }, el('b', {}, `${a.name} didn’t work`), el('pre', {}, j.error),
      el('div', { class: 'st-row' }, el('button', { class: 'st-btn small', onclick: () => { ST.jobs = ST.jobs.filter((x) => x !== j); stRun(j.req); } }, 'Try again'), ...(key ? [el('button', { class: 'st-btn small', onclick: () => stGo('setup') }, 'Models & key')] : []), el('button', { class: 'st-btn small ghost', onclick: () => { ST.jobs = ST.jobs.filter((x) => x !== j); stMain(); } }, 'Remove')));
  }
  return el('div', { class: 'st-pending', 'data-job': j.id }, el('button', { class: 'st-btn small', onclick: () => cc.stStop(j.id) }, 'Stop'), el('div', {}, el('b', {}, a.name), el('small', { class: 'st-stage' }, stStage(j)), el('span', { class: 'st-prog' }, el('i', {}))));
}
const stStage = (j) => `${j.stage} · ${stTime((Date.now() - j.t0) / 1000)}`;

function stItemCard(item, list) {
  const f = item.files[0];
  return el('div', { class: `st-rcard k-${stKindOf(f)}`, role: 'button', tabindex: 0, onclick: (e) => { if (!e.target.closest('audio')) stViewer(list, item); }, onkeydown: (e) => { if (e.key === 'Enter') stViewer(list, item); } }, stFile(f),
    el('span', { class: 'st-cap' }, el('b', {}, item.name), ...(item.files.length > 1 ? [el('small', {}, `${item.files.length} files`)] : [])));
}

function stMainEl(a) {
  const tabs = [['results', 'Results'], ['example', 'Example'], ['how', 'How it works']];
  const body = { results: stResults, example: stExample, how: stHow }[ST.tab](a);
  return el('div', { class: 'st-main', id: 'st-main' }, el('div', { class: 'st-tabs', role: 'tablist' }, ...tabs.map(([id, name]) => el('button', { role: 'tab', 'aria-selected': String(ST.tab === id), onclick: () => { ST.tab = id; stMain(); } }, name))), ...body);
}
function stWorkspace() {
  const a = ST.byId.get(ST.app);
  if (!a) return stExplore();
  return [stSide(a), stMainEl(a)];
}

function stResults(a) {
  const mine = ST.lib.filter((i) => i.app === a.id);
  const jobs = ST.jobs.filter((j) => j.req.app === a.id);
  if (!mine.length && !jobs.length) {
    const ex = a.example;
    return [el('div', { class: 'st-blank' }, el('div', { class: 'st-glass' }, stPic(ex, a.section, { auto: true })), el('h2', { class: 'st-display' }, a.name), el('p', {}, a.summary || a.tagline), ...(ex ? [el('button', { class: 'st-btn', onclick: () => stFromExample(a) }, 'Fill in the example')] : []))];
  }
  return [el('div', { class: 'st-feed' }, ...jobs.map(stJobCard), ...mine.map((i) => stItemCard(i, mine)))];
}

/** Puts the example's own settings and pictures in the form. */
const stFromExample = (a) => act(null, async () => {
  const values = {};
  for (const i of a.inputs) if (!stIsFile(i) && a.example.values && a.example.values[i.id] !== undefined) values[i.id] = a.example.values[i.id];
  for (const i of a.example.inputs) values[i.id] = await cc.stSample(i.src);
  stOpenWith(a.id, values);
});

function stValueRows(a, values) {
  return a.inputs.filter((i) => values[i.id] !== undefined && values[i.id] !== '' && !stIsFile(i)).map((i) => {
    const label = (v) => ((i.options || []).find((o) => String(o.value) === String(v)) || { label: String(v) }).label;
    const v = values[i.id];
    return el('div', {}, el('dt', {}, i.label), el('dd', {}, i.type === 'toggle' ? (v ? 'On' : 'Off') : Array.isArray(v) ? v.map(label).join(', ') || 'None' : i.options ? label(v) : String(v)));
  });
}

function stExample(a) {
  const ex = a.example;
  if (!ex) return [el('p', { class: 'st-empty' }, 'This app has no example.')];
  return [el('div', { class: 'st-ex' },
    el('div', { class: 'st-exflow' }, ...ex.inputs.map((i) => el('figure', {}, /\.mp4$/.test(i.src) ? el('video', { src: i.src, controls: '' }) : /\.(mp3|wav)$/.test(i.src) ? el('audio', { src: i.src, controls: '' }) : el('img', { src: i.src, alt: '' }), el('figcaption', {}, (a.inputs.find((x) => x.id === i.id) || {}).label || 'Yours'))),
      ...(ex.inputs.length ? [el('span', { class: 'st-to' }, '→')] : []), el('figure', { class: 'out' }, stPic(ex, a.section, { auto: true }), el('figcaption', {}, 'Result'))),
    el('button', { class: 'st-btn lime', onclick: () => stFromExample(a) }, 'Fill in this example'),
    el('dl', { class: 'st-rows' }, ...stValueRows(a, ex.values || {})),
    ...(ex.seconds ? [el('p', { class: 'st-dim' }, `Freefield made this in ${stTime(ex.seconds)} on an ${ex.gpu}. A free GPU is many times slower, and the first run also downloads the models.`)] : []))];
}

function stHow(a) {
  const list = stForm(a).version === 'lite' || (stForm(a).version === 'auto' && !stOwn() && a.fit.version === 'lite') ? a.lite || a.models : a.models;
  const need = list.filter((m) => !m.optional);
  const licenses = [...new Set(need.map((m) => m.license).filter(Boolean))];
  return [el('div', { class: 'st-how' },
    el('p', {}, a.summary || a.tagline),
    el('div', { class: 'st-facts' }, ...[['Where', stFit(a)[0], stFit(a)[2]], ['Model', stModel(a) || 'Small tools', `${need.reduce((n, m) => n + (m.gb || 0), 0).toFixed(1)} GB to download to the GPU machine the first time`], ['License', licenses.join(', ') || 'See the model pages', 'Read it before you use results for business']].map(([k, v, t]) => el('div', {}, el('small', {}, k), el('b', {}, v), el('span', {}, t)))),
    el('h4', {}, 'Model files'),
    el('table', { class: 'st-table' }, el('tbody', {}, ...list.map((m) => el('tr', {}, el('td', {}, el('button', { class: 'st-link', onclick: () => cc.openExternal(`https://huggingface.co/${m.repo}`) }, m.name), el('small', {}, `models/${m.dir}`)), el('td', {}, m.license || ''), el('td', {}, m.gated ? 'Key' : ''), el('td', {}, m.optional ? 'when chosen' : ''), el('td', { class: 'num' }, m.gb < 0.1 ? '<0.1 GB' : `${m.gb} GB`))))),
    ...(stOwn() ? [el('p', { class: 'st-dim' }, 'Your ComfyUI needs these files in the folders shown. It also needs a recent version of ComfyUI.')] : []),
    ...((a.nodes || []).length ? [el('h4', {}, 'Custom nodes'), ...a.nodes.map((n) => el('p', { class: 'st-dim' }, `${n.repo.split('/').pop()}, version ${n.commit.slice(0, 7)}. ${stOwn() ? 'Install it in your ComfyUI.' : 'Installed on the GPU machine for this app only.'}`))] : []),
    ...(a.notes ? [el('h4', {}, 'Good to know'), el('p', {}, a.notes)] : []),
    el('h4', {}, 'Credits'), el('ul', {}, ...(a.credits || []).map((c) => el('li', {}, c)), el('li', {}, 'App recipe and example by Freefield (neuregex), MIT license')))];
}

// ---- one result, large
function stViewer(list, item) {
  const old = document.querySelector('.st-viewer');
  if (old) old.remove();
  const a = ST.byId.get(item.app);
  const at = list.indexOf(item);
  let f = item.files[0];
  const close = () => { box.remove(); document.removeEventListener('keydown', keys); };
  const go = (d) => { const n = list[at + d]; if (n) { close(); stViewer(list, n); } };
  const keys = (e) => { if (e.target.closest && e.target.closest('input, textarea, select')) return; if (e.key === 'Escape') close(); else if (e.key === 'ArrowLeft') go(-1); else if (e.key === 'ArrowRight') go(1); };
  const stage = el('div', { class: 'st-vstage' });
  const show = () => stage.replaceChildren(stFile(f, { big: true, controls: true }));
  show();
  const before = a && a.inputs.find((i) => i.type === 'image' && !i.paint && item.values[i.id]);
  const compare = () => {
    const top = stFile(stAsFile(item.values[before.id]), { big: true });
    const cut = el('input', { type: 'range', min: 0, max: 100, value: 50, 'aria-label': 'Before and after', oninput: (e) => { top.style.clipPath = `inset(0 ${100 - e.target.value}% 0 0)`; line.style.left = `${e.target.value}%`; } });
    const line = el('i', {});
    top.style.clipPath = 'inset(0 50% 0 0)';
    stage.replaceChildren(el('div', { class: 'st-compare' }, stFile(f, { big: true }), top, line, cut));
  };
  const useIn = () => {
    const kind = stKindOf(f);
    const fits = ST.meta.apps.filter((x) => x.id !== item.app && x.inputs.some((i) => i.type === kind && !i.paint));
    const pick = el('select', { 'aria-label': 'Use in another app', onchange: (e) => {
      const to = ST.byId.get(e.target.value);
      close();
      stOpenWith(to.id, { [to.inputs.find((i) => i.type === kind && !i.paint).id]: f.path });
    } }, el('option', { value: '' }, 'Use in another app…'), ...ST_CATS.map((c) => el('optgroup', { label: c.name }, ...fits.filter((x) => c.apps.includes(x.id)).map((x) => el('option', { value: x.id }, x.name)))).filter((g) => g.children.length));
    return fits.length ? [pick] : [];
  };
  const btn = (text, fn, cls = '') => el('button', { class: `st-btn ${cls}`, onclick: fn }, text);
  const box = el('div', { class: 'st-over st-viewer', role: 'dialog', 'aria-label': item.name, onclick: (e) => { if (e.target === box) close(); } },
    stage,
    el('aside', {}, el('div', { class: 'st-row between' }, el('h3', { class: 'st-display' }, item.name), el('button', { class: 'st-mini', 'aria-label': 'Close', onclick: close }, stIcon('x'))),
      el('p', { class: 'st-dim' }, `${new Date(item.at).toLocaleString()} · ${stAccount(item.account)} · ${stTime(item.ms / 1000)}${item.version === 'lite' ? ' · lite' : ''}`),
      ...(item.note ? [el('p', { class: 'st-note' }, item.note)] : []),
      ...(item.files.length > 1 ? [el('div', { class: 'st-seg' }, ...item.files.map((x, n) => el('button', { onclick: () => { f = x; show(); } }, (a && a.outputs[n] && a.outputs[n].label) || `File ${n + 1}`)))] : []),
      el('div', { class: 'st-acts' },
        btn('Make again', () => { close(); stOpenWith(item.app, item.values, { preset: item.preset || '' }); }, 'lime'),
        btn('Save as…', () => act(null, async () => { const to = await cc.studioSaveAs(f.path); if (to) toast(`Saved to ${to}`); })),
        btn('Open', () => cc.studioOpen(f.path)),
        btn('Show in folder', () => cc.studioOpen(f.path, true)),
        ...(stKindOf(f) === 'image' && before ? [btn('Before / after', compare)] : []),
        ...(stKindOf(f) === 'image' ? [btn('Use in Chat', () => { close(); pendingAttachments.push({ name: f.name, kind: 'image', path: f.path }); showPage('chat'); renderChat(); })] : []),
        ...useIn()),
      el('dl', { class: 'st-rows' }, ...(a ? stValueRows(a, item.values) : [])),
      btn('Delete', () => act(null, async () => {
        if (!confirm(`Delete this result? Its ${item.files.length > 1 ? 'files go' : 'file goes'} to the Recycle Bin.`)) return;
        ST.lib = await cc.stRemove(item.id);
        close();
        stMain();
      }), 'danger')));
  document.addEventListener('keydown', keys);
  $('page-studio').append(box);
}

// ---- Library
function stLibrary() {
  const all = ST.lib.filter((i) => !ST.kind || stKindOf(i.files[0]) === ST.kind);
  const pill = (id, name) => el('button', { 'aria-pressed': String(ST.kind === id), onclick: () => { ST.kind = id; stDraw(); } }, name);
  return [el('div', { class: 'st-page' }, el('div', { class: 'st-sec big' }, stTitle('Your', 'library')), el('div', { class: 'st-pills' }, pill('', 'All'), pill('image', 'Pictures'), pill('video', 'Video'), pill('audio', 'Sound')),
    all.length || ST.jobs.length ? el('div', { class: 'st-feed' }, ...ST.jobs.map(stJobCard), ...all.map((i) => stItemCard(i, all))) : el('p', { class: 'st-empty' }, 'What you make in the Studio appears here.'))];
}

// ---- Models & key
function stSetup() {
  const repos = new Map();
  for (const a of ST.meta.apps) for (const m of [...a.models, ...(a.lite || [])]) if (m.gated) { if (!repos.has(m.repo)) repos.set(m.repo, { license: m.license, apps: new Set() }); repos.get(m.repo).apps.add(a); }
  const link = (text, url) => el('button', { class: 'st-link', onclick: () => cc.openExternal(url) }, text);
  const key = el('input', { type: 'password', placeholder: 'hf_…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Hugging Face key' });
  const save = (v) => act(null, async () => {
    const r = await cc.stKey(v);
    ST.meta.hasKey = r.hasKey;
    ST.access = null;
    toast(r.hasKey ? 'Your key is saved on this PC.' : 'The key was removed.');
    stDraw();
  });
  const check = (e) => act(e.currentTarget, async () => {
    const out = {};
    for (const [repo, r] of repos) for (const x of await cc.stAccess([...r.apps][0].id)) if (x.repo === repo) out[repo] = x;
    ST.access = out;
    stDraw();
  });
  const free = ST.meta.apps.filter((a) => !stKeyed(a)).length;
  return [el('div', { class: 'st-page narrow' }, el('div', { class: 'st-sec big' }, stTitle('Models', '& key')),
    el('section', { class: 'st-panel' }, el('h3', {}, 'Where the work runs'), el('p', {}, stOwn() ? 'On your own ComfyUI.' : 'On your Kaggle and Colab accounts. Choose them in the GPU menu above the chat.'), el('button', { class: 'st-btn', onclick: () => showPage('comfy') }, 'Change')),
    el('section', { class: 'st-panel' }, el('h3', {}, 'Your Hugging Face key'),
      el('p', {}, `${free} apps need no key. The others use models whose makers want you to accept their license, with your own free account.`),
      el('ol', {}, el('li', {}, 'Sign in at ', link('huggingface.co', 'https://huggingface.co/join'), ' (free).'), el('li', {}, 'Open each model page below and accept its license.'), el('li', {}, 'Make a key of the type “Read” on the ', link('Access Tokens', 'https://huggingface.co/settings/tokens'), ' page and paste it here.')),
      ST.meta.hasKey ? el('div', { class: 'st-row' }, el('span', { class: 'st-tag ok' }, 'Key saved'), el('button', { class: 'st-btn small', onclick: check }, 'Check my access'), el('button', { class: 'st-btn small ghost', onclick: () => save('') }, 'Remove the key'))
        : el('div', { class: 'st-row' }, key, el('button', { class: 'st-btn lime', onclick: () => save(key.value) }, 'Save')),
      el('p', { class: 'st-dim' }, 'The key is stored encrypted on this PC. GPU machines never get it, only download links that work for an hour.')),
    el('section', { class: 'st-panel' }, el('h3', {}, 'Licensed models'), el('table', { class: 'st-table' }, el('tbody', {}, ...[...repos].sort((x, y) => y[1].apps.size - x[1].apps.size).map(([repo, r]) => {
      const ok = ST.access && ST.access[repo];
      return el('tr', {}, el('td', {}, link(repo, `https://huggingface.co/${repo}`), el('small', {}, r.license || '')), el('td', {}, `${r.apps.size} app${r.apps.size > 1 ? 's' : ''}`), el('td', {}, ...(ok ? [el('span', { class: `st-tag ${ok.ok ? 'ok' : 'tight'}`, title: ok.why || '' }, ok.ok ? 'Ready' : 'Not accepted yet')] : [])));
    })))))];
}

function stWire() {
  document.querySelectorAll('[data-st-nav]').forEach((b) => {
    const id = b.dataset.stNav;
    const menu = ['image', 'video', 'audio'].includes(id);
    b.onclick = () => (menu ? stMenu(ST.menu === id ? null : id) : stGo(id));
  });
  $('st-gpu').onclick = () => showPage('comfy');
  $('st-key').onclick = () => stGo('setup');
  document.addEventListener('pointerdown', (e) => { if (ST.menu && !e.target.closest('#st-menu, [data-st-nav]')) stMenu(null); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ST.menu) stMenu(null);
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && ST.view === 'app' && $('page-studio').classList.contains('active') && e.target.closest('.st-side')) stGenerate(ST.byId.get(ST.app));
  });
  const tick = (j) => { const n = document.querySelector(`[data-job="${j.id}"] .st-stage`); if (n) n.textContent = stStage(j); };
  cc.onStStage((s) => { const j = ST.jobs.find((x) => x.id === s.id); if (j) { j.stage = s.stage; tick(j); } else if (s.id.startsWith('chat-')) CS.stage = s.stage; });
  setInterval(() => ST.jobs.forEach((j) => j.error || tick(j)), 1000);
}

PAGE_SHOW.studio = () => stShow();
if (window.ccReady) stWire();
else window.addEventListener('cc-ready', () => stWire(), { once: true });
