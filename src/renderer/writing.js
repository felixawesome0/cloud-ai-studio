'use strict';
/* global cc, $, el, toast, act, showPage, chat, chatModels, designLoadPreview */
// Writing & research: plagiarism check, academic projects (Word), research-backed presentations (PowerPoint).

const WR = { meta: null, busy: false, lastProject: null };

async function writingShow() {
  if (!WR.meta) {
    try {
      WR.meta = await cc.writingMeta();
    } catch (e) {
      return toast(e.message, true);
    }
    $('ap-type').replaceChildren(...WR.meta.types.map((t) => el('option', { value: t.id }, t.label)));
    $('ap-level').replaceChildren(...WR.meta.levels.map((t) => el('option', { value: t.id }, t.label)));
    $('ap-style').replaceChildren(...WR.meta.styles.map((t) => el('option', { value: t.id }, t.label)));
    $('ap-level').value = 'undergraduate';
  }
  const m = typeof chat !== 'undefined' && chat ? chat.model : null;
  $('ap-model').textContent = m ? `Writes with ${m} (the model selected in Chat).` : 'Pick a chat model in Chat first.';
}

function writingTab(t) {
  document.querySelectorAll('[data-wtab]').forEach((b) => b.classList.toggle('active', b.dataset.wtab === t));
  for (const id of ['plag', 'project', 'deck']) $(`wtab-${id}`).classList.toggle('hidden', id !== t);
}

function writingBusy(on, text = '') {
  WR.busy = on;
  $('wr-status').classList.toggle('hidden', !on);
  $('wr-status-text').textContent = text;
  WR.t0 = on ? Date.now() : null;
  for (const id of ['pl-go', 'ap-go', 'pd-go']) $(id).disabled = on;
}

const fileCard = (file, extra = []) =>
  el('div', { class: 'file-card' },
    el('span', { class: 'file-ic' }, /\.pptx$/i.test(file) ? '📊' : '📄'),
    el('div', { class: 'grow' }, el('b', {}, file.split(/[\\/]/).pop()), el('div', { class: 'muted tiny' }, file)),
    el('button', { class: 'btn primary small', onclick: () => cc.studioOpen(file, false) }, 'Open'),
    el('button', { class: 'btn small', onclick: () => cc.studioOpen(file, true) }, 'Show in folder'),
    el('button', { class: 'btn small', onclick: () => act(null, async () => { const to = await cc.studioSaveAs(file); if (to) toast(`Saved to ${to}`); }) }, 'Save as…'),
    ...extra);

// ---- plagiarism
function plagCount() {
  const n = ($('pl-text').value.match(/[\p{L}\p{N}']+/gu) || []).length;
  $('pl-count').textContent = `${n} word${n === 1 ? '' : 's'}`;
}

function plagRender(r) {
  const box = $('pl-result');
  const level = r.score < 10 ? 'ok' : r.score < 25 ? 'warn' : 'err';
  const verdict = r.score < 10 ? 'Looks original' : r.score < 25 ? 'Some matching text: check the highlighted sentences and cite the sources' : 'A lot of matching text: rewrite those parts in your own words and cite the sources';
  const sentenceEls = r.sentences.map((s) => (s.source ? el('mark', { class: `plag-hit s${((s.source - 1) % 6) + 1}`, title: `Matches source ${s.source} (${Math.round(s.ratio * 100)}% of its word sequences)` }, `${s.text} `, el('sup', {}, String(s.source))) : document.createTextNode(`${s.text} `)));
  box.replaceChildren(
    el('div', { class: 'plag-head' },
      el('div', { class: `plag-score ${level}` }, el('b', {}, `${r.score}%`), el('span', {}, 'similarity')),
      el('div', { class: 'grow' },
        el('h2', { class: 'm0' }, verdict),
        el('p', { class: 'muted small m0' }, `${r.originality}% original · ${r.words} words · ${r.checkedSentences} passages searched · ${r.searchedPages} pages compared · ${Math.round(r.ms / 1000)} s`))),
    r.sources.length
      ? el('div', { class: 'sources' }, el('div', { class: 'sources-h' }, 'Matching sources'),
        ...r.sources.map((s) => el('a', { href: '#', class: 'source', title: s.url, onclick: (e) => { e.preventDefault(); cc.openExternal(s.url); } }, el('span', { class: `source-n s${((s.n - 1) % 6) + 1}` }, String(s.n)), el('span', { class: 'source-t' }, s.title || s.url), el('span', { class: 'source-d' }, `${s.percent}%`))))
      : el('p', { class: 'muted' }, 'No matching pages were found on the web.'),
    el('h3', {}, 'Your text (matching sentences highlighted)'),
    el('div', { class: 'plag-text' }, ...sentenceEls),
    el('p', { class: 'muted tiny' }, 'A match means the same wording appears on that page. Quoting and citing a source is fine; copying without citing is plagiarism. Common phrases and properly quoted text can also match.'));
  box.classList.remove('hidden');
}

async function plagCheck(text) {
  if (WR.busy) return;
  writingBusy(true, 'Starting the check');
  try {
    const r = await cc.writingPlagiarism(text);
    plagRender(r);
    $('pl-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    writingRecord(`Plagiarism check: ${text.replace(/\s+/g, ' ').slice(0, 80)}…`, 'plag', `${r.score}% similarity · ${r.sources.length} sources`, { tab: 'plag', text, r });
  } catch (e) {
    toast(e.message, true);
  } finally {
    writingBusy(false);
  }
}

// ---- academic project
async function projectWrite() {
  const topic = $('ap-topic').value.trim();
  if (!topic) return toast('Enter the project topic first.', true);
  if (typeof chat === 'undefined' || !chat || !chat.model) return toast('Pick a chat model in Chat first.', true);
  const v = (id) => $(id).value.trim();
  const req = {
    topic, type: v('ap-type'), level: v('ap-level'), style: v('ap-style'), length: v('ap-length'), details: v('ap-details'), research: $('ap-research').checked, model: chat.model,
    student: v('ap-student'), matric: v('ap-matric'), department: v('ap-department'), faculty: v('ap-faculty'), institution: v('ap-institution'), supervisor: v('ap-supervisor'), degree: v('ap-degree'), date: v('ap-date'),
  };
  writingBusy(true, 'Starting');
  try {
    const r = await cc.writingProject(req);
    projectRender(r);
    writingRecord(topic, 'project', `${r.project.chapters.length} chapters · ${(r.text.match(/\S+/g) || []).length.toLocaleString()} words`, { tab: 'project', form: writingForm('ap-'), r: { file: r.file, text: r.text, project: r.project } });
  } catch (e) {
    toast(e.message, true);
  } finally {
    writingBusy(false);
  }
}

function projectRender(r) {
  {
    WR.lastProject = r;
    const p = r.project;
    const box = $('ap-result');
    box.replaceChildren(
      el('h2', {}, `✅ ${p.title}`),
      el('p', { class: 'muted small' }, `${p.chapters.length} ${p.essay ? 'sections' : 'chapters'} · ${(r.text.match(/\S+/g) || []).length.toLocaleString()} words · ${p.references.length} references · written in ${Math.round(p.ms / 60000) || 1} min`),
      fileCard(r.file, [el('button', { class: 'btn small', onclick: () => { writingTab('plag'); $('pl-text').value = r.text; plagCount(); plagCheck(r.text); } }, '🔎 Check for plagiarism')]),
      el('h3', {}, 'Contents'),
      el('ol', { class: 'ap-toc' }, ...p.chapters.map((c) => el('li', {}, el('b', {}, c.title), p.essay ? '' : el('span', { class: 'muted small' }, ` — ${c.sections.map((s) => s.heading).join(' · ')}`)))),
      p.abstract ? el('details', {}, el('summary', {}, 'Abstract'), el('p', { class: 'small' }, p.abstract)) : '',
      p.sources.length ? el('details', {}, el('summary', {}, `References (${p.sources.length} real web sources)`), el('ol', { class: 'small' }, ...p.references.map((x) => el('li', {}, x)))) : el('p', { class: 'muted small' }, 'No web sources were used: add your own references before submitting.'),
      el('p', { class: 'muted tiny' }, 'Open it in Word: the table of contents fills in when you allow Word to update fields. Replace the illustrative data in the results chapter with your own findings.'));
    box.classList.remove('hidden');
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ---- presentation
async function deckBuild() {
  const topic = $('pd-topic').value.trim();
  if (!topic) return toast('Enter the presentation topic first.', true);
  writingBusy(true, 'Starting');
  try {
    const r = await cc.writingDeck({ topic, audience: $('pd-audience').value.trim(), slides: Number($('pd-slides').value), tone: $('pd-tone').value, details: $('pd-details').value.trim(), research: $('pd-research').checked, images: $('pd-images').checked, model: typeof chat !== 'undefined' && chat ? chat.model : undefined });
    deckRender(r, topic);
    writingRecord(topic, 'deck', `${r.slides} slides`, { tab: 'deck', form: writingForm('pd-'), r, topic });
  } catch (e) {
    toast(e.message, true);
  } finally {
    writingBusy(false);
  }
}

function deckRender(r, topic) {
  {
    const box = $('pd-result');
    const strip = el('div', { class: 'slide-strip' });
    box.replaceChildren(
      el('h2', {}, `✅ ${r.title || topic}`),
      el('p', { class: 'muted small' }, `${r.slides} slides${r.sources.length ? ` · ${r.sources.length} web sources` : ''}`),
      fileCard(r.file, [el('button', { class: 'btn small', onclick: () => act(null, async () => { const p = await cc.designLoad(r.projectId); showPage('design'); await designLoadPreview(p); }) }, '🎨 Edit in Design studio')]),
      strip,
      r.sources.length ? el('details', {}, el('summary', {}, 'Sources'), el('ol', { class: 'small' }, ...r.sources.map((s) => el('li', {}, el('a', { href: '#', onclick: (e) => { e.preventDefault(); cc.openExternal(s.url); } }, s.title))))) : '');
    box.classList.remove('hidden');
    cc.designLoad(r.projectId).then((p) => cc.designPreview(p)).then((pv) => strip.replaceChildren(...(pv.pages || []).map((src, i) => el('img', { src, alt: `Slide ${i + 1}`, class: 'deck-thumb' })))).catch(() => {});
  }
}

// ---- timeline: each check, project and presentation is a step (form + result)
function writingForm(prefix) {
  const f = {};
  document.querySelectorAll(`[id^="${prefix}"]`).forEach((x) => {
    if (x.tagName === 'INPUT' && x.type === 'checkbox') f[x.id] = x.checked;
    else if (/INPUT|TEXTAREA|SELECT/.test(x.tagName) && x.type !== 'button') f[x.id] = x.value;
  });
  return f;
}
function writingRecord(prompt, kind, reply, snap) {
  if (typeof tlRecord === 'function') tlRecord('writing', { prompt, kind, reply, snap });
}
if (typeof tlStoreProvider === 'function') {
  tlStoreProvider('writing', {
    title: 'Writing & research',
    async restore(e) {
      const s = e.snap;
      if (typeof showPage === 'function' && !document.querySelector('#page-writing.active')) showPage('writing');
      await writingShow();
      writingTab(s.tab);
      for (const [id, v] of Object.entries(s.form || {})) {
        const x = $(id);
        if (!x) continue;
        if (x.type === 'checkbox') x.checked = !!v;
        else x.value = v;
      }
      if (s.tab === 'plag') {
        $('pl-text').value = s.text || '';
        plagCount();
        plagRender(s.r);
      } else if (s.tab === 'project') projectRender(s.r);
      else if (s.tab === 'deck') deckRender(s.r, s.topic);
    },
    onNew() {
      for (const id of ['pl-result', 'ap-result', 'pd-result']) $(id).classList.add('hidden');
    },
  });
}

function writingWire() {
  document.querySelectorAll('[data-wtab]').forEach((b) => b.addEventListener('click', () => writingTab(b.dataset.wtab)));
  $('pl-text').addEventListener('input', plagCount);
  $('pl-open').onclick = () => act($('pl-open'), async () => {
    const d = await cc.writingOpenFile();
    if (!d) return;
    $('pl-text').value = d.text;
    plagCount();
    toast(`Loaded ${d.name}.`);
  });
  $('pl-go').onclick = () => {
    const t = $('pl-text').value.trim();
    if (!t) return toast('Paste the text to check, or open a document.', true);
    plagCheck(t);
  };
  $('ap-go').onclick = projectWrite;
  $('pd-go').onclick = deckBuild;
  cc.onWritingProgress((p) => {
    if (WR.busy && p && p.text) $('wr-status-text').textContent = `${p.text}…`;
  });
  setInterval(() => {
    if (!WR.busy) return;
    const t = $('wr-status-text').textContent.replace(/ · \d+:\d\d$/, '');
    const s = Math.round((Date.now() - WR.t0) / 1000);
    $('wr-status-text').textContent = `${t} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
}

if (window.ccReady) writingWire();
else window.addEventListener('cc-ready', () => writingWire(), { once: true });
