'use strict';
/* global cc, $, el, toast, act, chat */
/* Design studio page: presentations, Word documents, graphics, websites and logos. */

const DESIGN_KINDS = {
  deck: {
    title: 'New presentation',
    placeholder: 'What is the presentation about? e.g. “Pitch deck for a solar-panel start-up: problem, solution, market size, business model, team, funding ask”',
    outline: '# Slide title\n- point\n- point\n# Next slide\n- point',
    exports: [['pptx', '⬇ PowerPoint (.pptx)'], ['pdf', 'PDF'], ['png', 'Slides as PNG']],
    images: true,
  },
  doc: {
    title: 'New document',
    placeholder: 'What should the document say? e.g. “Business proposal for a cleaning company offering monthly office cleaning to a law firm”',
    outline: '# Document title\n## Section heading\nParagraph text…\n- bullet point',
    exports: [['docx', '⬇ Word (.docx)']],
    images: false,
  },
  graphic: {
    title: 'New graphic',
    placeholder: 'Describe the design, e.g. “Instagram post announcing our bakery’s grand opening on Saturday 14 June, 20% off all cakes”',
    outline: 'Headline\nSub-headline\nBody text\nButton text\nDetail 1\nDetail 2',
    exports: [['png', '⬇ PNG image'], ['pdf', 'PDF (print)'], ['svg', 'SVG (vector)']],
    images: true,
  },
  site: {
    title: 'New website',
    placeholder: 'Describe the website, e.g. “Landing page for a yoga studio in Lagos with classes, prices, teacher bios, FAQ and contact”',
    outline: 'Brand name\nHero headline\nHero sub-text\nFeature: description\nFeature: description',
    exports: [['html', '⬇ Website files (.html)']],
    images: true,
  },
  logo: {
    title: 'New logo',
    placeholder: 'Style and industry, e.g. “modern, friendly, for an organic juice bar; fresh green and orange”',
    outline: 'Style and industry (optional)',
    exports: [],
    images: false,
  },
};

let designMeta = null;
let designKind = 'deck';
let designTheme = 'aurora';
let designProject = null;
let designPreviewData = null;
let designSource = null;
let designBusy = false;
let designRequest = null;
let designSelected = 0;

async function designShow() {
  if (!designMeta) {
    try {
      designMeta = await cc.designMeta();
    } catch (e) {
      toast(e.message, true);
      return;
    }
    wireDesign();
    designSetKind('deck');
  }
  $('design-model-note').textContent = `Writes with the model selected in Chat (${(chat && chat.model) || 'default model'}) on your Colab/Kaggle GPUs. Layouts, fonts and colours are designed by the app, so results look professional even with small models.`;
  designRecent();
}

function wireDesign() {
  document.querySelectorAll('.kind').forEach((b) => b.addEventListener('click', () => !designBusy && designSetKind(b.dataset.kind)));
  $('design-go').addEventListener('click', designCreate);
  $('design-stop').addEventListener('click', designStop);
  $('design-apply').addEventListener('click', designApply);
  $('design-change').addEventListener('keydown', (e) => e.key === 'Enter' && designApply());
  $('design-folder').addEventListener('click', () => act(null, () => cc.designOutDir()));
  $('design-source').addEventListener('click', () => act($('design-source'), async () => {
    const s = await cc.designSource();
    if (!s) return;
    if (!s.text) throw new Error(`Couldn't read text from ${s.name}.`);
    designSource = s;
    const chip = $('design-source-chip');
    chip.replaceChildren(`📎 ${s.name} `, el('button', { class: 'icon-btn', 'aria-label': 'Remove source file', onclick: () => { designSource = null; chip.classList.add('hidden'); } }, '✕'));
    chip.classList.remove('hidden');
  }));
  document.querySelectorAll('input[name="design-mode"]').forEach((r) => r.addEventListener('change', designPlaceholder));
  cc.onDesignProgress((p) => {
    if (designBusy) $('design-status').textContent = p.text;
  });
}

function designMode() {
  return (document.querySelector('input[name="design-mode"]:checked') || {}).value || 'ai';
}
function designPlaceholder() {
  const k = DESIGN_KINDS[designKind];
  $('design-brief').placeholder = designMode() === 'outline' ? k.outline : k.placeholder;
}

function themeSwatches(container, current, onPick) {
  container.replaceChildren(
    ...designMeta.themes.map((t) => {
      const b = el('button', { class: `swatch${t.id === current ? ' active' : ''}`, role: 'radio', 'aria-checked': String(t.id === current), title: t.name, 'aria-label': `${t.name} theme` });
      const bar = el('span', { class: 'sw-colors' });
      t.colors.slice(0, 4).forEach((c) => {
        const s = el('i');
        s.style.background = `#${c}`;
        bar.append(s);
      });
      b.append(bar, el('span', { class: 'sw-name' }, t.name));
      b.addEventListener('click', () => onPick(t.id));
      return b;
    })
  );
}

function designSetKind(kind) {
  designKind = kind;
  document.querySelectorAll('.kind').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
  const k = DESIGN_KINDS[kind];
  $('design-title').textContent = k.title;
  designPlaceholder();
  $('design-images-wrap').classList.toggle('hidden', !k.images);
  if (kind === 'graphic' && designTheme === 'aurora') designTheme = 'sunset';
  const opts = [];
  const sel = (id, label, items, value) => {
    const s = el('select', { id });
    items.forEach(([v, t]) => s.append(el('option', { value: v }, t)));
    if (value != null) s.value = value;
    return el('label', { class: 'inline small' }, `${label} `, s);
  };
  if (kind === 'deck') {
    opts.push(sel('do-slides', 'Slides', [6, 8, 10, 12, 15, 20].map((n) => [n, String(n)]), 10));
    opts.push(sel('do-tone', 'Tone', [['professional', 'Professional'], ['persuasive', 'Persuasive (pitch)'], ['friendly', 'Friendly'], ['academic', 'Academic'], ['inspiring', 'Inspiring']]));
  } else if (kind === 'doc') {
    opts.push(sel('do-doctype', 'Type', designMeta.docTypes.map((d) => [d.id, d.label])));
    opts.push(sel('do-length', 'Length', [['short', 'Short (1-2 pages)'], ['medium', 'Medium (3-4 pages)'], ['long', 'Long (5+ pages)']], 'medium'));
    opts.push(sel('do-tone', 'Tone', [['professional', 'Professional'], ['formal', 'Formal'], ['friendly', 'Friendly'], ['persuasive', 'Persuasive']]));
  } else if (kind === 'graphic') {
    opts.push(sel('do-format', 'Size', designMeta.formats.map((f) => [f.id, f.label])));
    opts.push(sel('do-layout', 'Layout', designMeta.layouts.map((l) => [l.id, l.label])));
  } else if (kind === 'site') {
    opts.push(sel('do-sitemode', 'Style', [['template', 'Designed template (fast, recommended)'], ['code', 'AI writes all the code (slow, free-form)']]));
  } else if (kind === 'logo') {
    opts.push(el('label', { class: 'inline small' }, 'Brand name ', el('input', { id: 'do-brand', placeholder: 'e.g. FreshSip' })));
    opts.push(el('label', { class: 'inline small' }, 'Slogan ', el('input', { id: 'do-slogan', placeholder: 'optional' })));
  }
  $('design-opts').replaceChildren(...opts);
  const pick = (id) => {
    designTheme = id;
    themeSwatches($('design-themes'), designTheme, pick);
  };
  themeSwatches($('design-themes'), designTheme, pick);
}

function designOptions() {
  const v = (id) => ($(id) ? $(id).value : undefined);
  return {
    theme: designTheme,
    slides: Number(v('do-slides')) || undefined,
    tone: v('do-tone'),
    docType: v('do-doctype'),
    length: v('do-length'),
    format: v('do-format'),
    layout: v('do-layout'),
    siteMode: v('do-sitemode'),
    brand: v('do-brand'),
    slogan: v('do-slogan'),
    images: DESIGN_KINDS[designKind].images && $('design-images').checked,
    model: chat && chat.model ? chat.model : undefined,
  };
}

function designSetBusy(on, text = '') {
  designBusy = on;
  $('design-go').disabled = on;
  $('design-apply').disabled = on;
  $('design-stop').classList.toggle('hidden', !on);
  $('design-status').textContent = text;
  $('nav-design-dot').className = `dot ${on ? 'ok' : 'hidden'}`;
}

const newRequestId = () => `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function designCreate() {
  const brief = $('design-brief').value.trim();
  if (designKind === 'logo' && !($('do-brand').value.trim() || brief)) return toast('Type the brand name first.', true);
  if (!brief && !designSource && designKind !== 'logo') return toast('Describe what you want to make first.', true);
  designRequest = newRequestId();
  designSetBusy(true, 'Starting…');
  const t0 = Date.now();
  try {
    const o = { ...designOptions(), requestId: designRequest };
    const p = await cc.designGenerate({ kind: designKind, brief: brief || ($('do-brand') && $('do-brand').value) || '', source: designSource ? designSource.text : '', mode: designMode(), options: o });
    designSelected = 0;
    await designLoadPreview(p);
    designRecord(brief || ($('do-brand') && $('do-brand').value) || DESIGN_KINDS[designKind].title, 'create', `${DESIGN_KINDS[designKind].title.replace(/^New /, '')} made in ${Math.round((Date.now() - t0) / 1000)} s`);
    toast(`Ready in ${Math.round((Date.now() - t0) / 1000)}s.`);
    designRecent();
  } catch (e) {
    if (!/cancel|stopped|499/i.test(e.message)) toast(e.message, true);
  } finally {
    designSetBusy(false);
    designRequest = null;
  }
}

async function designStop() {
  if (designRequest) await cc.chatStop(designRequest).catch(() => {});
  designSetBusy(false, 'Stopped.');
}

async function designApply() {
  const text = $('design-change').value.trim();
  if (!designProject || !text || designBusy) return;
  designRequest = newRequestId();
  designSetBusy(true, 'Applying your changes with AI…');
  try {
    const p = await cc.designRevise(designProject, text, { model: chat && chat.model ? chat.model : undefined, requestId: designRequest });
    $('design-change').value = '';
    await designLoadPreview(p);
    designRecord(text, 'revise', 'Changes applied');
    toast('Updated.');
  } catch (e) {
    if (!/cancel|stopped|499/i.test(e.message)) toast(e.message, true);
  } finally {
    designSetBusy(false);
    designRequest = null;
  }
}

/** Instant restyles (theme / layout / size) don't need the AI: just redraw. */
async function designRestyle(patch) {
  if (!designProject) return;
  await act(null, () => designLoadPreview({ ...designProject, ...patch }));
}

// ---- timeline: each new design and each change is a step you can go back to
function designRecord(prompt, kind, reply) {
  if (typeof tlRecord === 'function' && designProject) tlRecord('design', { prompt, kind, reply, snap: { project: designProject, kind: designProject.kind, theme: designTheme } });
}
if (typeof tlStoreProvider === 'function') {
  tlStoreProvider('design', {
    title: 'Design studio',
    async restore(e) {
      if (typeof showPage === 'function' && !document.querySelector('#page-design.active')) showPage('design');
      await designShow();
      if (e.snap.kind && e.snap.kind !== designKind) designSetKind(e.snap.kind);
      if (e.kind === 'revise') $('design-change').value = e.prompt;
      else $('design-brief').value = e.prompt;
      designSelected = 0;
      await designLoadPreview(e.snap.project);
    },
    onNew() {
      designProject = null;
      $('design-result').classList.add('hidden');
      $('design-brief').value = '';
    },
  });
}

async function designLoadPreview(project) {
  const r = await cc.designPreview(project);
  designProject = r.project;
  designPreviewData = r;
  designRenderResult();
}

function designRenderResult() {
  const p = designProject;
  const r = designPreviewData;
  const k = DESIGN_KINDS[p.kind];
  $('design-result').classList.remove('hidden');
  $('design-result-title').textContent = (p.spec && (p.spec.title || p.spec.headline || p.spec.name || p.spec.brand)) || k.title;
  const warn = $('design-warn');
  warn.textContent = (p.warnings || []).join(' ');
  warn.classList.toggle('hidden', !(p.warnings || []).length);

  // export buttons
  const exp = (format, label, extra) =>
    el('button', { class: `btn ${label.startsWith('⬇') ? 'primary' : ''} small`, onclick: (e) => act(e.currentTarget, async () => {
      $('design-status').textContent = 'Saving…';
      const file = await cc.designExport(designProject, format, extra);
      $('design-status').textContent = '';
      designSaved(file);
    }) }, label);
  const exports = p.kind === 'logo' ? [exp('png', '⬇ PNG (1024 px)', { index: designSelected }), exp('svg', 'SVG (vector)', { index: designSelected })] : k.exports.map(([f, l]) => exp(f, l));
  $('design-export').replaceChildren(...exports);

  // instant tools
  const tools = [];
  if (p.kind === 'graphic') {
    const fmt = el('select', { 'aria-label': 'Size', onchange: (e) => designRestyle({ format: e.target.value }) });
    designMeta.formats.forEach((f) => fmt.append(el('option', { value: f.id }, f.label)));
    fmt.value = p.format;
    const lay = el('select', { 'aria-label': 'Layout', onchange: (e) => designRestyle({ layout: e.target.value }) });
    designMeta.layouts.forEach((l) => lay.append(el('option', { value: l.id }, l.label)));
    lay.value = p.layout;
    tools.push(el('label', { class: 'inline small' }, 'Size ', fmt), el('label', { class: 'inline small' }, 'Layout ', lay));
  }
  if (p.kind === 'doc') {
    const dt = el('select', { 'aria-label': 'Document type', onchange: (e) => designRestyle({ docType: e.target.value }) });
    designMeta.docTypes.forEach((d) => dt.append(el('option', { value: d.id }, d.label)));
    dt.value = p.docType;
    tools.push(el('label', { class: 'inline small' }, 'Style as ', dt));
  }
  if (DESIGN_KINDS[p.kind].images && !(p.kind === 'site' && p.html)) {
    const n = Object.keys(p.images || {}).length;
    tools.push(el('span', { class: 'muted small' }, n ? `🖼 ${n} AI picture(s)` : 'No AI pictures (tick “Add AI pictures” before creating)'));
    if (n) tools.push(el('button', { class: 'btn ghost small', onclick: () => designRestyle({ images: {} }) }, 'Remove pictures'));
  }
  $('design-tools').replaceChildren(...tools);
  themeSwatches($('design-result-themes'), p.theme, (id) => designRestyle({ theme: id }));
  $('design-change').placeholder = {
    deck: 'Change with AI, e.g. “add a slide about pricing”, “make it more persuasive”, “shorten every slide”',
    doc: 'Change with AI, e.g. “make it more formal”, “add a risks section”, “add a budget table”',
    graphic: 'Change with AI, e.g. “shorter headline”, “make it about a summer sale”, “add the phone number 0801 234 5678”',
    site: 'Change with AI, e.g. “add a pricing section”, “make the tone more playful”, “rename the brand to Nova”',
    logo: 'Change with AI, e.g. “more minimal”, “use a leaf symbol”, “blue and gold colours”',
  }[p.kind];

  const box = $('design-preview');
  if (p.kind === 'deck') {
    designSelected = Math.min(designSelected, r.pages.length - 1);
    const big = el('img', { class: 'slide-big', alt: 'Selected slide', src: r.pages[designSelected] });
    const strip = el('div', { class: 'slide-strip' }, ...r.pages.map((src, i) => {
      const t = el('button', { class: `slide-thumb${i === designSelected ? ' active' : ''}`, 'aria-label': `Slide ${i + 1}`, onclick: () => {
        designSelected = i;
        big.src = src;
        strip.querySelectorAll('.slide-thumb').forEach((x, j) => x.classList.toggle('active', j === i));
        notes.textContent = (p.spec.slides[i] && p.spec.slides[i].notes) ? `Speaker notes: ${p.spec.slides[i].notes}` : '';
      } }, el('img', { alt: '', src }), el('span', {}, String(i + 1)));
      return t;
    }));
    const notes = el('p', { class: 'muted small' }, (p.spec.slides[designSelected] && p.spec.slides[designSelected].notes) ? `Speaker notes: ${p.spec.slides[designSelected].notes}` : '');
    box.replaceChildren(big, notes, strip);
  } else if (p.kind === 'graphic') {
    box.replaceChildren(el('img', { class: 'graphic-img', alt: 'Design preview', src: r.pages[0] }));
  } else if (p.kind === 'site') {
    box.replaceChildren(el('div', { class: 'site-frame' }, el('div', { class: 'site-bar' }, el('i'), el('i'), el('i'), el('span', {}, 'Preview')), el('img', { alt: 'Website preview', src: r.pages[0] })));
  } else if (p.kind === 'logo') {
    designSelected = Math.min(designSelected, r.pages.length - 1);
    box.replaceChildren(el('div', { class: 'logo-grid' }, ...r.pages.map((src, i) => el('button', { class: `logo-card${i === designSelected ? ' active' : ''}`, onclick: () => {
      designSelected = i;
      designRenderResult();
    } }, el('img', { alt: r.names[i], src }), el('span', {}, `${r.names[i]}${p.logos[i].source === 'ai' ? ' · AI' : ''}`)))));
  } else {
    box.replaceChildren(docPreview(p.spec, r.theme, p.docType));
  }
}

function docPreview(doc, th, docType) {
  const page = el('div', { class: 'doc-page' });
  const set = (k, v) => page.style.setProperty(k, `#${v}`);
  set('--d-accent', th.accent);
  set('--d-text', th.text);
  set('--d-muted', th.muted);
  set('--d-surface', th.surface);
  page.style.setProperty('--d-on', ['FFFFFF', '111827'][Number(lumOf(th.accent) > 0.45)]);
  page.style.setProperty('--d-head', `'${th.head.replace(/ (Semibold|Black)$/, '')}', 'Segoe UI', sans-serif`);
  if (docType !== 'letter') {
    page.append(el('div', { class: 'doc-cover' }, el('div', { class: 'doc-kicker' }, docType === 'resume' ? '' : (designMeta.docTypes.find((d) => d.id === docType) || {}).label || ''), el('h1', {}, doc.title), doc.subtitle ? el('p', {}, doc.subtitle) : '', doc.author ? el('small', {}, doc.author) : ''));
  } else {
    page.append(el('h1', { class: 'doc-letter-h' }, doc.title), doc.subtitle ? el('p', { class: 'doc-muted' }, doc.subtitle) : '');
  }
  for (const s of doc.sections) {
    if (s.heading) page.append(el(s.level === 2 ? 'h3' : 'h2', {}, s.heading));
    for (const b of s.blocks) {
      if (b.type === 'paragraph') page.append(el('p', {}, b.text));
      else if (b.type === 'bullets') page.append(el('ul', {}, ...b.items.map((x) => el('li', {}, x))));
      else if (b.type === 'numbered') page.append(el('ol', {}, ...b.items.map((x) => el('li', {}, x))));
      else if (b.type === 'table') page.append(el('table', { class: 'doc-table' }, el('thead', {}, el('tr', {}, ...b.columns.map((c) => el('th', {}, c)))), el('tbody', {}, ...b.rows.map((row) => el('tr', {}, ...row.map((c) => el('td', {}, c)))))));
      else if (b.type === 'callout') page.append(el('div', { class: 'doc-callout' }, b.title ? el('b', {}, b.title) : '', el('p', {}, b.text)));
      else if (b.type === 'quote') page.append(el('blockquote', {}, `“${b.text}”`, b.author ? el('cite', {}, `— ${b.author}`) : ''));
    }
  }
  return page;
}
function lumOf(c) {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(String(c).slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function designSaved(file) {
  const t = $('toast');
  t.replaceChildren(`Saved: ${file.split(/[\\/]/).pop()} `, el('button', { class: 'btn small', onclick: () => cc.studioOpen(file, false) }, 'Open'), ' ', el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(file, true) }, 'Show in folder'));
  t.className = 'toast';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 12000);
}

async function designRecent() {
  const list = await cc.designList().catch(() => []);
  const icon = { deck: '📊', doc: '📄', graphic: '🎨', site: '🌐', logo: '✒️' };
  $('design-recent').replaceChildren(
    ...(list.length
      ? list.map((d) => el('div', { class: `recent-item${designProject && designProject.id === d.id ? ' active' : ''}` },
          el('button', { class: 'recent-open', title: new Date(d.updated).toLocaleString(), onclick: () => act(null, async () => {
            designSelected = 0;
            await designLoadPreview(await cc.designLoad(d.id));
            designRecent();
          }) }, `${icon[d.kind] || '•'} ${d.title || d.kind}`),
          el('button', { class: 'icon-btn', 'aria-label': 'Delete design', onclick: () => act(null, async () => {
            if (!confirm(`Delete “${d.title || d.kind}” from recent designs? Files you saved stay in your Designs folder.`)) return;
            await cc.designRemove(d.id);
            if (designProject && designProject.id === d.id) {
              designProject = null;
              $('design-result').classList.add('hidden');
            }
            designRecent();
          }) }, '✕')))
      : [el('p', { class: 'muted tiny' }, 'Your designs will appear here.')])
  );
}
