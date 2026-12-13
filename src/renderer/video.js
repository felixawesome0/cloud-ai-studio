'use strict';
/* global cc, $, el, toast, act, chat, richText, tlData, tlSave, tlRecord, tlNewSession, tlStoreProvider, tlRefresh, TL */
// Video studio: projects (each with its own chat and timeline) → sources (idea, script, manga, picture
// gallery) → storyboard → render farm → voices, sound effects, subtitles → final video.

const VID = { meta: null, src: 'idea', type: 'auto', autoType: null, shots: [], cast: {}, music: null, rendering: false, farm: null, t0: null, chatBusy: false, lastResult: null };

const TYPE_TIPS = {
  realistic: 'Real-looking footage: real people, places and camera work.',
  anim3d: 'Animated-film look with stylized 3D characters.',
  anim2d: 'Hand-drawn cartoon or anime look with clean lines and flat colours.',
  motion: 'Shapes, icons and charts that move on clean backgrounds (best for explainers).',
};
const PITCHES = [[0.78, 'Very deep'], [0.88, 'Deep'], [1, 'Normal'], [1.12, 'High'], [1.3, 'Child-like']];

/** The text "Auto" decides from. */
const videoTypeText = () => [VID.src === 'script' ? $('vs-script').value : $('vs-idea').value, $('vs-style').value].join('\n');

function videoType(t, quiet) {
  VID.type = t;
  document.querySelectorAll('[data-vtype]').forEach((b) => {
    b.classList.toggle('on', b.dataset.vtype === t);
    b.setAttribute('aria-checked', String(b.dataset.vtype === t));
  });
  videoTypeNote();
  if (!quiet) videoAutosave();
}

let typeTimer = null;
function videoTypeNote() {
  videoRealismNote();
  if (VID.type !== 'auto') return ($('vs-type-note').textContent = TYPE_TIPS[VID.type] || '');
  clearTimeout(typeTimer);
  typeTimer = setTimeout(async () => {
    const text = videoTypeText().trim();
    if (!text && VID.src !== 'manga') {
      VID.autoType = null;
      return ($('vs-type-note').textContent = 'Auto picks the look from your idea or script.');
    }
    try {
      const r = await cc.videoDetectType(text, VID.src);
      VID.autoType = r.type;
      $('vs-type-note').textContent = `Auto will use: ${r.label}. ${TYPE_TIPS[r.type] || ''}`;
      videoRealismNote();
    } catch (_) {}
  }, 250);
}

async function videoShow() {
  if (!VID.meta) {
    try {
      VID.meta = await cc.videoMeta();
    } catch (e) {
      return toast(e.message, true);
    }
    $('vs-model').replaceChildren(...VID.meta.models.map((m) => el('option', { value: m.id }, m.label)));
    // Wan 2.2 looks far more real than LTX-Video 2B and still runs on the free T4 GPUs
    $('vs-model').value = 'wan22';
    videoModelCards();
    $('vs-voice').replaceChildren(...(VID.meta.voices.length ? VID.meta.voices.map((v) => el('option', { value: v.id }, v.label)) : [el('option', { value: '' }, 'No Windows voices found')]));
    videoModelNote();
    await videoProjectOpen();
  }
  videoFarmRefresh();
  videoRenderShots();
  videoProjects();
}

const vmodel = () => VID.meta.models.find((m) => m.id === $('vs-model').value) || VID.meta.models[0];

// ------------------------------------------------------------------ model picker (cards, grouped by GPU)
const NEW_MODELS = new Set(['minimaxh3', 'minimaxh3free']);
const isBig = (m) => !!(m.minGpuGb && m.minGpuGb > 30);
const modelName = (m) => m.label.split(' · ')[0];
const modelSub = (m) => m.label.split(' · ').slice(1).join(' · ').replace(/\s*\(.*\)\s*$/, '');

function modelBadges(m) {
  const b = [];
  if (m.audio) b.push(['🔊 Sound', 'sound']);
  b.push([m.i2v ? 'Text + picture' : 'Text only', '']);
  b.push([`up to ${m.maxSeconds} s`, '']);
  b.push([m.size, '']);
  b.push(isBig(m) ? [`${m.minGpuGb >= 70 ? '80' : '40'} GB GPU`, 'big'] : m.lowVram ? ['Kaggle 2 × T4 · 4-bit', ''] : [m.kaggle ? 'T4 · Colab / Kaggle' : 'Colab', '']);
  return b;
}

let modelFilter = 'all';
function videoModelCards() {
  if (!VID.meta) return;
  const cur = $('vs-model').value;
  const show = (m) => modelFilter === 'all' || (modelFilter === 'free' && !isBig(m)) || (modelFilter === 'big' && isBig(m)) || (modelFilter === 'audio' && m.audio);
  const card = (m) => {
    const b = el('button', { class: `vs-mcard${m.id === cur ? ' on' : ''}`, role: 'radio', 'aria-checked': String(m.id === cur), title: m.label, onclick: () => {
      $('vs-model').value = m.id;
      $('vs-model').dispatchEvent(new Event('change'));
    } },
    el('div', { class: 'vs-mcard-top' }, el('b', {}, modelName(m)), el('span', { class: 'muted' }, modelSub(m)), NEW_MODELS.has(m.id) ? el('span', { class: 'new' }, 'NEW') : ''),
    el('div', { class: 'vs-badges' }, ...modelBadges(m).map(([t, c]) => el('span', { class: `vs-badge ${c}` }, t))));
    return b;
  };
  const groups = [['Free GPUs (Colab T4, Kaggle)', VID.meta.models.filter((m) => !isBig(m) && show(m))], ['Big GPUs (Colab Pro A100 / H100)', VID.meta.models.filter((m) => isBig(m) && show(m))]];
  const kids = groups.filter(([, list]) => list.length).flatMap(([t, list]) => [el('div', { class: 'vs-mgroup' }, t), ...list.map(card)]);
  $('vs-model-cards').replaceChildren(...(kids.length ? kids : [el('p', { class: 'muted small' }, 'No model matches this filter.')]));
}

// ------------------------------------------------------------------ steps bar, settings tabs, render summary
function videoTab(t) {
  document.querySelectorAll('[data-vtab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.vtab === t);
    b.setAttribute('aria-selected', String(b.dataset.vtab === t));
  });
  for (const id of ['model', 'sound', 'gpus']) $(`vtab-${id}`).classList.toggle('hidden', id !== t);
}

function videoGoto(step) {
  const target = { story: 'vs-sec-story', board: 'vs-sec-board', settings: 'vs-sec-settings', render: 'vs-sec-render' }[step];
  if (step === 'settings') videoTab('model');
  const node = $(target);
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'start' });
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

/** The step bar shows where the project stands: story → storyboard → model & sound → render. */
function videoSteps() {
  if (!VID.meta) return;
  videoRealismNote();
  const m = vmodel();
  const story = VID.src === 'script' ? $('vs-script').value.trim() : VID.src === 'idea' ? $('vs-idea').value.trim() : '';
  const hasStory = !!story || ((VID.src === 'manga' || VID.src === 'photos') && VID.shots.some((s) => s.image)) || (VID.src === 'import' && n > 0);
  const n = VID.shots.length;
  const set = (k, done, text) => {
    const b = document.querySelector(`[data-vstep="${k}"]`);
    b.classList.toggle('done', done);
    $(`vs-step-${k}`).textContent = text;
  };
  set('story', hasStory || n > 0, hasStory ? ({ idea: 'Idea', script: 'Script', manga: 'Manga / PDF', photos: 'Pictures', import: 'Imported storyboard' }[VID.src] || 'Ready') + (story ? `: ${story.slice(0, 40)}` : '') : 'Idea, script or pictures');
  set('board', n > 0, n ? $('vs-total').textContent || `${n} shots` : 'No shots yet');
  set('settings', n > 0, `${modelName(m)}${m.audio ? ' · with sound' : $('vs-voice-on').checked ? ' · voice-over' : ''}`);
  set('render', !!VID.lastResult, VID.rendering ? 'Rendering…' : VID.lastResult ? `Ready · ${VID.lastResult.seconds} s` : n ? 'Ready to render' : 'Not rendered yet');
  const now = VID.rendering ? 'render' : !hasStory && !n ? 'story' : !n ? 'board' : VID.lastResult ? null : 'render';
  document.querySelectorAll('[data-vstep]').forEach((b) => b.classList.toggle('now', b.dataset.vstep === now));
  videoSummary();
}

function videoSummary() {
  if (!VID.meta) return;
  const m = vmodel();
  const ai = VID.shots.filter((s) => s.mode !== 'motion').length;
  const chips = [modelName(m), $('vs-aspect').value, `${$('vs-output').value}p`, VID.shots.length ? `${VID.shots.length} shot${VID.shots.length === 1 ? '' : 's'}${ai !== VID.shots.length ? ` (${ai} AI)` : ''}` : 'no shots', m.audio ? '🔊 model sound' : '', $('vs-voice-on').checked ? '🗣 voice' : '', $('vs-subs').checked ? 'CC' : '', VID.music ? '🎵 music' : ''].filter(Boolean);
  $('vs-summary').replaceChildren(...chips.map((c) => el('span', { class: 'vs-badge' }, c)));
}

function videoModelNote() {
  const m = vmodel();
  videoModelCards();
  $('vs-model-note').textContent = `${m.speed}. ${m.i2v ? 'Animates pictures (image-to-video) and text.' : 'Text only: picture shots use pan & zoom.'} Up to ${m.maxSeconds} s at once; longer shots (up to 60 s) are made in parts that continue each other.`;
  // models with distilled guidance (MiniMax H3) take no negative prompt
  $('vs-neg-box').classList.toggle('hidden', !!m.noNegative);
  $('vs-model-sound-box').classList.toggle('hidden', !m.audio);
  if (VID.farm) videoFarmRefresh(VID.farm);
  else videoFarmWarn();
  const hd = $('vs-detail');
  hd.querySelector('[value="hd"]').disabled = !m.hd;
  if (!m.hd && hd.value === 'hd') hd.value = '';
  $('vs-detail-note').textContent = m.hd ? `Renders at ${m.size} (standard) or ${m.hd} (HD); the output size is the size of the final video file.` : `This model renders at ${m.size}; the output size is the size of the final video file.`;
  videoRealismNote();
  videoTotal();
}

/** Tells what holds realism back with the current choices (small model, standard detail, drawn pictures). */
function videoRealismNote() {
  const box = $('vs-realism-note');
  if (!box || !VID.meta) return;
  const t = VID.type === 'auto' ? VID.autoType || 'realistic' : VID.type;
  const id = $('vs-model').value;
  const m = vmodel();
  const tips = [];
  if (t === 'realistic') {
    if (['ltxv', 'cogvideox2b'].includes(id)) tips.push(`${m.label.split(' ·')[0]} is a small, fast model and looks the least real. For realistic video pick Wan 2.2 (free T4 GPUs) or LTX-2 / MiniMax H3 (big Colab Pro GPUs).`);
    if (m.hd && $('vs-detail').value !== 'hd') tips.push('Detail → HD gives sharper faces and textures (2–3× slower).');
    if (VID.shots.some((s) => s.image && s.mode !== 'motion')) tips.push('Shots made from drawn pictures (manga, cartoons) keep their drawn look: the model animates the picture you give it.');
  } else if (VID.type === 'auto' && VID.autoType) {
    tips.push(`Auto chose the ${VID.autoType === 'anim2d' ? '2D animation' : VID.autoType === 'anim3d' ? '3D animation' : 'motion graphics'} look. Pick "Realistic video" as the video type for live-action footage.`);
  }
  box.textContent = tips.join(' ');
  box.classList.toggle('hidden', !tips.length);
}

function videoSrc(s, quiet) {
  VID.src = s;
  document.querySelectorAll('[data-vsrc]').forEach((b) => b.classList.toggle('active', b.dataset.vsrc === s));
  for (const id of ['idea', 'script', 'manga', 'photos', 'import']) $(`vsrc-${id}`).classList.toggle('hidden', id !== s);
  const pics = s === 'manga' || s === 'photos';
  $('vs-board').classList.toggle('hidden', pics || s === 'import');
  $('vs-story-opts').classList.toggle('hidden', !pics);
  $('vs-rtl').value = s === 'manga' ? 'rtl' : $('vs-rtl').value;
  videoTypeNote();
  videoSteps();
  if (!quiet) videoAutosave();
}

// ------------------------------------------------------------------ storyboard
function videoTotal() {
  if (!VID.meta) return;
  const m = vmodel();
  const secs = VID.shots.reduce((t, s) => t + (Number(s.seconds) || m.defSeconds), 0);
  const ai = VID.shots.filter((s) => s.mode !== 'motion').length;
  const talk = VID.shots.filter((s) => (s.lines || []).length).length;
  $('vs-total').textContent = VID.shots.length ? `${VID.shots.length} shots · about ${secs >= 90 ? `${Math.round(secs / 6) / 10} min` : `${Math.round(secs)} s`} · ${ai} on the GPUs${talk ? ` · ${talk} with dialogue` : ''}` : '';
  videoSteps();
}

const linesText = (lines) => (lines || []).map((l) => `${l.speaker}: ${l.text}`).join('\n');
function parseLines(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf(':');
    return i > 0 && i < 40 ? { speaker: l.slice(0, i).trim(), text: l.slice(i + 1).trim() } : { speaker: 'Narrator', text: l };
  }).filter((l) => l.text);
}

function videoRenderShots() {
  const box = $('vs-shots');
  videoCast();
  if (!VID.shots.length) return box.replaceChildren(el('p', { class: 'muted small' }, 'Make a storyboard above, add shots by hand, or just describe your video in the project chat below.'));
  const m = VID.meta ? vmodel() : { maxSeconds: 6, i2v: true, defSeconds: 4 };
  box.replaceChildren(...VID.shots.map((s, i) => {
    const thumb = el('div', { class: 'vs-thumb' }, s.image ? '' : '🎬');
    if (s.image) cc.videoThumb(s.image).then((d) => d && thumb.replaceChildren(el('img', { src: d, alt: '' }))).catch(() => {});
    const st = s.status ? el('span', { class: `pill ${s.status.state === 'done' ? 'ok' : s.status.state === 'error' ? 'err' : s.status.state === 'rendering' ? 'run' : ''}`, title: s.status.error || s.status.stage || '' }, s.status.state === 'rendering' ? `${s.status.progress != null ? Math.round(s.status.progress * 100) + '% · ' : ''}${String(s.status.account || '').replace(/^kaggle:/, 'Kaggle · ')}` : s.status.state) : '';
    const prompt = el('textarea', { rows: '2', placeholder: s.image ? 'What should move? e.g. hair blowing in the wind, slow camera push-in' : 'What the camera sees' });
    prompt.value = s.prompt || '';
    prompt.oninput = () => {
      s.prompt = prompt.value;
      videoAutosave();
    };
    const voice = el('input', { placeholder: 'Narration for this shot (optional)' });
    voice.value = s.narration || '';
    voice.oninput = () => {
      s.narration = voice.value;
      videoAutosave();
    };
    const secs = el('input', { type: 'number', min: '1', max: '60', step: '1', class: 'num', title: `Seconds (up to 60; longer than ${m.maxSeconds} s is made in parts). Longer dialogue extends the shot.` });
    secs.value = s.seconds || '';
    secs.placeholder = String(m.defSeconds || 3);
    secs.oninput = () => {
      s.seconds = Number(secs.value) || null;
      videoTotal();
      videoAutosave();
    };
    const mode = el('select', { title: 'How this shot is made' }, el('option', { value: 'ai' }, 'AI video'), el('option', { value: 'motion' }, 'Pan & zoom (no GPU)'));
    mode.value = s.mode || 'ai';
    mode.disabled = !s.image;
    mode.onchange = () => {
      s.mode = mode.value;
      videoTotal();
      videoAutosave();
    };
    const action = el('select', { title: 'Kind of scene (fights get faster motion, camera shake and hit sounds)' }, ...[['', 'Scene'], ['calm', 'Calm'], ['talk', 'Talking'], ['fight', 'Fight'], ['run', 'Running'], ['dramatic', 'Dramatic']].map(([v, t]) => el('option', { value: v }, t)));
    action.value = s.action || '';
    action.onchange = () => {
      s.action = action.value || null;
      videoAutosave();
    };
    const dialog = el('textarea', { rows: String(Math.max(2, Math.min(6, (s.lines || []).length + 1))), placeholder: 'Dialogue, one line each:\nHero: You will not win!\nVillain: We will see.' });
    dialog.value = linesText(s.lines);
    dialog.onchange = () => {
      s.lines = parseLines(dialog.value);
      videoRenderShots();
      videoAutosave();
    };
    const sfx = el('input', { placeholder: 'Sound effects, e.g. punch, whoosh, explosion', list: 'vs-sfx-list' });
    sfx.value = (s.sfx || []).join(', ');
    sfx.onchange = () => {
      s.sfx = sfx.value.split(',').map((x) => x.trim().toLowerCase()).filter((x) => VID.meta && VID.meta.sfx.includes(x));
      sfx.value = s.sfx.join(', ');
      videoAutosave();
    };
    const extra = el('details', { class: 'vs-extra' }, el('summary', {}, `💬 Dialogue & sounds${(s.lines || []).length ? ` (${s.lines.length} line${s.lines.length === 1 ? '' : 's'})` : ''}${(s.sfx || []).length ? ` · 🔊 ${s.sfx.join(', ')}` : ''}`), dialog, sfx);
    if ((s.lines || []).length || (s.sfx || []).length) extra.open = true;
    const move = (d) => {
      const j = i + d;
      if (j < 0 || j >= VID.shots.length) return;
      [VID.shots[i], VID.shots[j]] = [VID.shots[j], VID.shots[i]];
      videoRenderShots();
      videoAutosave();
    };
    return el('div', { class: 'vs-shot' },
      el('div', { class: 'vs-shot-n' }, String(i + 1)),
      thumb,
      el('div', { class: 'vs-shot-body' }, prompt, voice, extra, el('div', { class: 'row' }, el('label', { class: 'inline small' }, 'Seconds ', secs), mode, action, st)),
      el('div', { class: 'vs-shot-acts' },
        el('button', { class: 'icon-btn', title: 'Move up', onclick: () => move(-1) }, '▲'),
        el('button', { class: 'icon-btn', title: 'Move down', onclick: () => move(1) }, '▼'),
        el('button', { class: 'icon-btn', title: 'Remove', onclick: () => { VID.shots.splice(i, 1); videoRenderShots(); videoAutosave(); } }, '✕')));
  }));
  videoTotal();
}

/** Character voices: every speaker in the dialogue gets a voice and a pitch (auto-assigned, changeable). */
function videoCast() {
  const names = [...new Set(VID.shots.flatMap((s) => (s.lines || []).map((l) => l.speaker)).filter((n) => n && !/^narrator$/i.test(n)))];
  $('vs-cast-box').classList.toggle('hidden', !names.length);
  if (!names.length || !VID.meta) return $('vs-cast').replaceChildren();
  const voices = VID.meta.voices;
  names.forEach((n, i) => {
    if (!VID.cast[n]) VID.cast[n] = { voice: voices.length ? voices[i % voices.length].id : '', pitch: [1, 0.88, 1.12, 0.78, 1.3][Math.floor(i / Math.max(1, voices.length)) % 5], rate: 0 };
  });
  $('vs-cast').replaceChildren(...names.map((n) => {
    const c = VID.cast[n];
    const v = el('select', { 'aria-label': `Voice for ${n}` }, ...(voices.length ? voices.map((x) => el('option', { value: x.id }, x.label.replace(/\s*\(.*$/, ''))) : [el('option', { value: '' }, 'Default')]));
    v.value = c.voice || '';
    v.onchange = () => {
      c.voice = v.value;
      videoAutosave();
    };
    const p = el('select', { 'aria-label': `Pitch for ${n}` }, ...PITCHES.map(([k, t]) => el('option', { value: String(k) }, t)));
    p.value = String(PITCHES.reduce((a, b) => (Math.abs(b[0] - (c.pitch || 1)) < Math.abs(a[0] - (c.pitch || 1)) ? b : a))[0]);
    p.onchange = () => {
      c.pitch = Number(p.value);
      videoAutosave();
    };
    const play = el('button', { class: 'icon-btn', title: `Hear ${n}`, onclick: () => act(play, async () => {
      const line = VID.shots.flatMap((s) => s.lines || []).find((l) => l.speaker === n);
      const d = await cc.videoSpeakTest(c.voice, 0, c.pitch, line ? line.text : `Hello, I am ${n}.`);
      new Audio(d).play();
    }) }, '▶');
    return el('div', { class: 'vs-cast-row' }, el('b', { class: 'grow' }, n), v, p, play);
  }));
}

async function videoBoard(textOverride) {
  const text = textOverride || (VID.src === 'script' ? $('vs-script').value.trim() : $('vs-idea').value.trim());
  if (!text) return toast(VID.src === 'script' ? 'Paste a script first.' : 'Describe your video idea first.', true);
  if (typeof chat === 'undefined' || !chat || !chat.model) return toast('Pick a chat model in Chat first (it writes the storyboard).', true);
  await act($('vs-board'), async () => {
    $('vs-board').textContent = 'Writing the storyboard…';
    try {
      const maxShots = Number($('vs-length').value);
      const r = await cc.videoStoryboard({ script: VID.src === 'script' ? text : `A video about: ${text}. Write the narration too.`, style: $('vs-style').value.trim(), type: VID.type, maxShots, chatModel: chat.model });
      VID.shots = r.shots.map((s) => ({ prompt: s.prompt, narration: s.narration, seconds: s.seconds, mode: 'ai' }));
      if (VID.type === 'auto') {
        VID.autoType = r.type;
        $('vs-type-note').textContent = `Auto chose: ${r.typeLabel}. ${TYPE_TIPS[r.type] || ''}`;
      }
      videoRenderShots();
      videoRecord(text, 'board', `Storyboard: ${r.shots.length} shots in ${r.typeLabel} style.`);
      toast(`Storyboard ready: ${r.shots.length} shots in ${r.typeLabel} style. Edit anything, then render.`);
    } finally {
      $('vs-board').textContent = '🎬 Make storyboard';
    }
  });
}

/** Pictures or manga pages: as a story (panels, speech, voices, sounds) or as simple animated shots. */
async function videoPictures(paths, kind) {
  if (!paths.length) return;
  if (!$('vs-story-on').checked) return addImageShots(paths, kind);
  videoBusy(true, 'Reading the story');
  try {
    const r = await cc.videoStory({ images: paths, split: $('vs-split').checked, rtl: $('vs-rtl').value === 'rtl', narrate: $('vs-narrate').checked, model: $('vs-model').value, chatModel: typeof chat !== 'undefined' && chat ? chat.model : undefined, animate: true });
    VID.shots = r.shots;
    VID.cast = { ...VID.cast, ...r.cast };
    if (kind === 'manga' && VID.type === 'auto') VID.autoType = 'anim2d';
    videoRenderShots();
    const lines = r.shots.reduce((t, s) => t + s.lines.length, 0);
    const msg = `${r.panels} shots from ${r.pages} picture${r.pages === 1 ? '' : 's'} · ${lines} spoken line${lines === 1 ? '' : 's'} · ${Object.keys(r.cast).length} character voice${Object.keys(r.cast).length === 1 ? '' : 's'}${r.unread ? ` · ${r.unread} could not be read` : ''}${r.usedChat ? '' : ' · no chat model: names and narration not polished'}`;
    videoRecord(`Story from ${r.pages} ${kind === 'manga' ? 'manga page' : 'picture'}${r.pages === 1 ? '' : 's'}`, 'story', msg);
    toast(`${msg}. Check the dialogue, then render.`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    videoBusy(false);
  }
}

/** Imports a script that already has a storyboard (the template, a CSV sheet, JSON, or SHOT lines). */
async function videoImportBoard() {
  const r = await cc.videoImportBoard();
  if (!r) return;
  if (!r.shots.length) {
    // a plain script: the AI makes the storyboard from it
    videoSrc('script');
    $('vs-script').value = r.script || '';
    videoAutosave();
    $('vs-import-note').textContent = `${r.name}: no shots found, so it was put in the Script box. Press “Make storyboard”, or use the template to give each shot yourself.`;
    return toast(`${r.name} has no SHOT sections: it is now in the Script box. Press “Make storyboard” to let the AI split it into shots.`);
  }
  if (VID.shots.length && !window.confirm(`Replace the ${VID.shots.length} shots of this project with the ${r.shots.length} shots from ${r.name}?`)) return;
  VID.shots = r.shots.map((s) => ({ ...s, mode: 'ai' }));
  if (r.style) $('vs-style').value = r.style;
  if (r.script) $('vs-script').value = r.script;
  if (r.title && !$('vs-idea').value.trim()) $('vs-idea').value = r.title;
  if (r.type) videoType(r.type, true);
  if (r.aspect && [...$('vs-aspect').options].some((o) => o.value === r.aspect)) $('vs-aspect').value = r.aspect;
  if (r.voice != null) $('vs-voice-on').checked = r.voice;
  if (r.shots.some((s) => s.narration || (s.lines || []).length)) $('vs-voice-on').checked = r.voice !== false;
  videoRenderShots();
  videoModelNote();
  const lines = r.shots.reduce((n, s) => n + (s.lines || []).length, 0);
  const secs = Math.round(r.shots.reduce((n, s) => n + (Number(s.seconds) || 4), 0));
  const msg = `Imported ${r.shots.length} shot${r.shots.length === 1 ? '' : 's'} (about ${secs} s) from ${r.name}${lines ? ` · ${lines} spoken line${lines === 1 ? '' : 's'}` : ''}${r.warnings.length ? ` · ${r.warnings.join(' · ')}` : ''}`;
  $('vs-import-note').textContent = msg;
  await videoRecord(`Imported storyboard: ${r.name}`, 'import', `${msg}. Check the shots, then render.`);
  toast(`${msg}. Check the shots, then render.`);
  videoGoto('board');
}

async function videoTemplate(kind) {
  const f = await cc.videoSaveTemplate(kind);
  if (f) toast(`Template saved: ${f}. Fill it in, then use “Import script / storyboard”.`);
}

function addImageShots(paths, kind) {
  const m = vmodel();
  const motionWords = { realistic: 'subtle natural motion, gentle cinematic camera movement', anim3d: 'characters come alive with smooth animated motion, gentle camera move', anim2d: 'subtle character motion, hair and clothes moving, gentle camera push-in', motion: 'elements slide and morph smoothly, clean animated transitions' };
  const t = VID.type === 'auto' ? (kind === 'manga' ? 'anim2d' : 'realistic') : VID.type;
  for (const p of paths) VID.shots.push({ image: p, prompt: motionWords[t], narration: '', seconds: kind === 'manga' ? 4 : null, mode: m.i2v && kind !== 'manga' ? 'ai' : 'motion' });
  videoRenderShots();
  videoRecord(`Added ${paths.length} ${kind === 'manga' ? 'page' : 'picture'}${paths.length === 1 ? '' : 's'}`, 'shots', '');
  toast(`Added ${paths.length} ${kind === 'manga' ? 'page' : 'picture'} shot${paths.length === 1 ? '' : 's'}. Type a narration line for each if you want a voice-over.`);
}

// ------------------------------------------------------------------ projects, project chat, timeline
/** Everything about the project as it is now (saved with each step and as the project's working state). */
function videoSnap() {
  return {
    src: VID.src, type: VID.type, autoType: VID.autoType, idea: $('vs-idea').value, script: $('vs-script').value, style: $('vs-style').value, length: $('vs-length').value,
    model: $('vs-model').value, aspect: $('vs-aspect').value, steps: $('vs-steps').value, detail: $('vs-detail').value, output: $('vs-output').value, neg: $('vs-neg').value, modelVol: $('vs-model-vol').value, enhance: $('vs-enhance').checked,
    voiceOn: $('vs-voice-on').checked, voice: $('vs-voice').value, rate: $('vs-rate').value, subs: $('vs-subs').checked, sfxOn: $('vs-sfx-on').checked, music: VID.music, musicVol: $('vs-music-vol').value,
    story: { on: $('vs-story-on').checked, split: $('vs-split').checked, narrate: $('vs-narrate').checked, rtl: $('vs-rtl').value },
    shots: VID.shots.map(({ status, ...s }) => s), cast: VID.cast, result: VID.lastResult,
  };
}

function videoApply(s) {
  if (!s) return;
  const set = (id, v) => v != null && $(id) && ($(id).value = v);
  set('vs-idea', s.idea);
  set('vs-script', s.script);
  set('vs-style', s.style);
  set('vs-length', s.length);
  if (s.model && [...$('vs-model').options].some((o) => o.value === s.model)) $('vs-model').value = s.model;
  set('vs-aspect', s.aspect);
  set('vs-steps', s.steps);
  set('vs-detail', s.detail);
  set('vs-output', s.output);
  set('vs-neg', s.neg);
  if (s.voice && [...$('vs-voice').options].some((o) => o.value === s.voice)) $('vs-voice').value = s.voice;
  set('vs-rate', s.rate);
  set('vs-music-vol', s.musicVol);
  set('vs-model-vol', s.modelVol);
  $('vs-enhance').checked = s.enhance !== false;
  if (s.voiceOn != null) $('vs-voice-on').checked = s.voiceOn;
  if (s.subs != null) $('vs-subs').checked = s.subs;
  if (s.sfxOn != null) $('vs-sfx-on').checked = s.sfxOn;
  if (s.story) {
    $('vs-story-on').checked = s.story.on !== false;
    $('vs-split').checked = s.story.split !== false;
    $('vs-narrate').checked = s.story.narrate !== false;
    set('vs-rtl', s.story.rtl);
  }
  VID.music = s.music || null;
  $('vs-music-name').textContent = VID.music ? VID.music.split(/[\\/]/).pop() : 'none';
  VID.shots = (s.shots || []).map((x) => ({ ...x }));
  VID.cast = { ...(s.cast || {}) };
  VID.autoType = s.autoType || null;
  VID.lastResult = s.result || null;
  videoSrc(s.src || 'idea', true);
  videoType(s.type || 'auto', true);
  videoModelNote();
  videoRenderShots();
  if (VID.lastResult) videoShowResult(VID.lastResult, true);
  else $('vs-result').classList.add('hidden');
}

let saveTimer = null;
/** The project's working state is saved as you edit (so switching projects never loses changes). */
function videoAutosave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const d = await tlData('video');
    let s = d.sessions.find((x) => x.id === d.current);
    if (!s) {
      if (!VID.shots.length && !$('vs-idea').value.trim() && !$('vs-script').value.trim()) return;
      s = await tlNewSession('video', { title: ($('vs-idea').value || $('vs-script').value || 'Video project').trim().slice(0, 50) || 'Video project' });
    }
    s.state = videoSnap();
    s.updated = Date.now();
    tlSave('video');
    videoProjects();
  }, 600);
}

async function videoRecord(prompt, kind, reply) {
  const d = await tlData('video');
  if (!d.current) await tlNewSession('video', { title: String(prompt).slice(0, 50) || 'Video project' });
  const snap = videoSnap();
  await tlRecord('video', { prompt, kind, reply, snap });
  const s = (await tlData('video')).sessions.find((x) => x.id === (TL.data.video || {}).current);
  if (s) s.state = snap;
  videoChatRender();
  videoProjects();
}

async function videoProjects() {
  const d = await tlData('video');
  const sel = $('vs-proj');
  sel.replaceChildren(...(d.sessions.length ? d.sessions.map((s) => el('option', { value: s.id }, `${s.title || 'Video project'} · ${s.entries.length} step${s.entries.length === 1 ? '' : 's'}`)) : [el('option', { value: '' }, 'New project (starts when you make something)')]));
  sel.value = d.current || '';
  videoChatList();
}

async function videoProjectOpen(id) {
  const d = await tlData('video');
  if (id) d.current = id;
  const s = d.sessions.find((x) => x.id === d.current);
  if (s) videoApply(s.state || (s.entries.length ? s.entries[s.entries.length - 1].snap : null));
  videoChatRender();
  videoProjects();
}

function videoClearProject() {
  for (const id of ['vs-idea', 'vs-script', 'vs-style']) $(id).value = '';
  VID.shots = [];
  VID.cast = {};
  VID.music = null;
  VID.lastResult = null;
  $('vs-music-name').textContent = 'none';
  $('vs-result').classList.add('hidden');
  videoType('auto', true);
  videoSrc('idea', true);
  videoRenderShots();
}

/** The project chat: your messages and the AI's answers, each with a rewind button. */
async function videoChatRender() {
  const d = await tlData('video');
  const s = d.sessions.find((x) => x.id === d.current);
  const box = $('vs-chat-log');
  const entries = s ? s.entries : [];
  $('vs-cp-name').textContent = s ? s.title || 'Video project' : 'New project';
  $('vs-cp-sub').textContent = s ? `${entries.length} prompt${entries.length === 1 ? '' : 's'} · last ${new Date(s.updated || s.created || Date.now()).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : 'Starts with your first prompt';
  videoChatList();
  if (!entries.length) {
    box.replaceChildren(el('p', { class: 'muted small' }, 'Describe the video you want here (or use the boxes above). Then keep talking: ask for changes to the shots, the story, the length or the look. Every step is saved, so you can come back to this project any time and rewind to any point.'));
    return;
  }
  box.replaceChildren(...entries.map((e, i) => {
    const last = i === entries.length - 1;
    return el('div', { class: 'vs-chat-step', 'data-eid': e.id },
      el('div', { class: 'msg user' }, el('div', { class: 'bubble' }, `${{ board: '🎬 ', story: '📖 ', render: '🎞 ', shots: '🖼 ' }[e.kind] || ''}${e.prompt}`)),
      e.reply ? el('div', { class: 'msg assistant' }, el('div', { class: 'bubble md' }, typeof richText === 'function' ? richText(e.reply) : e.reply)) : '',
      el('div', { class: 'vs-chat-meta muted tiny' }, new Date(e.time).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }),
        last ? el('span', { class: 'pill' }, 'Now') : el('button', { class: 'link', title: 'Go back to the project as it was right after this step (later steps are removed)', onclick: (ev) => act(ev.currentTarget, async () => { await TL.providers.video.rewind(e.id); videoChatRender(); videoProjects(); }) }, '↺ Back to here')));
  }));
  box.scrollTop = box.scrollHeight;
}

const VCHAT_ICON = { board: '🎬', story: '📖', render: '🎞', shots: '🖼', import: '📋', chat: '💬' };

/** The chats side panel: every project with its prompts (newest project first); search across all of them. */
async function videoChatList() {
  const d = await tlData('video');
  const q = $('vs-cp-search').value.trim().toLowerCase();
  const list = d.sessions.slice().sort((a, b) => (b.id === d.current) - (a.id === d.current) || (b.updated || b.created || 0) - (a.updated || a.created || 0));
  const total = list.reduce((n, s) => n + s.entries.length, 0);
  $('vs-cp-all-sub').textContent = `${list.length} project${list.length === 1 ? '' : 's'} · ${total} prompt${total === 1 ? '' : 's'}`;
  $('vs-chat-count').textContent = list.length ? String(list.length) : '';
  const rows = [];
  for (const s of list) {
    const hits = q ? s.entries.filter((e) => `${e.prompt} ${e.reply || ''}`.toLowerCase().includes(q)) : s.entries;
    if (q && !hits.length && !String(s.title || '').toLowerCase().includes(q)) continue;
    const cur = s.id === d.current;
    const prompts = hits.slice().reverse().map((e) => el('button', { class: 'vs-cp-prompt', title: `${e.prompt}${e.reply ? `\n→ ${e.reply}` : ''}`, onclick: () => videoChatJump(s.id, e.id) },
      el('span', {}, `${VCHAT_ICON[e.kind] || '💬'} ${e.prompt}`),
      el('span', { class: 'muted tiny' }, new Date(e.time).toLocaleDateString([], { month: 'short', day: 'numeric' }))));
    const go = el('button', { class: 'btn small vs-cp-go', onclick: () => videoChatJump(s.id, null) }, cur ? '✎ Continue here' : '↪ Open & continue this chat');
    const det = el('details', { class: `vs-cp-proj${cur ? ' current' : ''}` },
      el('summary', {}, el('b', {}, s.title || 'Video project'), el('span', { class: 'muted tiny' }, `${s.entries.length} · ${new Date(s.updated || s.created || Date.now()).toLocaleDateString([], { month: 'short', day: 'numeric' })}`)),
      el('div', { class: 'vs-cp-prompts' }, ...(prompts.length ? prompts : [el('span', { class: 'muted tiny' }, 'No prompts yet')]), go));
    det.open = cur || !!q;
    rows.push(det);
  }
  $('vs-cp-list').replaceChildren(...(rows.length ? rows : [el('p', { class: 'muted small m0' }, q ? 'No prompt matches.' : 'Your video projects and their prompts appear here.')]));
}

/** Opens a project (if needed), shows the chosen prompt in its conversation, and puts the cursor in the chat box. */
async function videoChatJump(projectId, entryId) {
  if (VID.rendering) return toast('Wait for the render to finish before switching projects.', true);
  const d = await tlData('video');
  if (d.current !== projectId) {
    await videoProjectOpen(projectId);
    if (typeof tlRefresh === 'function') tlRefresh('video');
  } else await videoChatRender();
  videoChatOpen(true);
  const node = entryId && $('vs-chat-log').querySelector(`[data-eid="${CSS.escape(entryId)}"]`);
  if (node) {
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.add('hit');
    setTimeout(() => node.classList.remove('hit'), 1800);
  }
  $('vs-chat-text').focus();
}

/** Shows or hides the chats panel (remembered). */
function videoChatOpen(open) {
  $('page-video').querySelector('.vs').classList.toggle('chat-closed', !open);
  $('vs-chat-toggle').setAttribute('aria-expanded', String(open));
  $('vs-chat-toggle').classList.toggle('active', open);
  try {
    localStorage.setItem('vsChatOpen', open ? '1' : '0');
  } catch (_) {}
}

async function videoChatSend() {
  const text = $('vs-chat-text').value.trim();
  if (!text || VID.chatBusy) return;
  if (/^(please\s+)?(render|make|create|build|export)\s+(it|the video|this|the film|now)\b|^render\b/i.test(text)) {
    $('vs-chat-text').value = '';
    return videoRender();
  }
  if (!VID.shots.length) {
    // nothing yet: the message is the idea
    $('vs-chat-text').value = '';
    videoSrc('idea');
    $('vs-idea').value = text;
    return videoBoard(text);
  }
  if (typeof chat === 'undefined' || !chat || !chat.model) return toast('Pick a chat model in Chat first.', true);
  VID.chatBusy = true;
  $('vs-chat-send').disabled = true;
  const wait = el('div', { class: 'typing' }, el('div', { class: 'spinner' }), el('span', {}, 'Changing the storyboard…'));
  $('vs-chat-log').append(el('div', { class: 'msg user' }, el('div', { class: 'bubble' }, text)), wait);
  $('vs-chat-log').scrollTop = $('vs-chat-log').scrollHeight;
  try {
    const r = await cc.videoRevise({ shots: VID.shots.map(({ status, ...s }) => s), instruction: text, type: VID.type === 'auto' ? VID.autoType : VID.type, title: ($('vs-idea').value || $('vs-script').value).slice(0, 120), chatModel: chat.model });
    $('vs-chat-text').value = '';
    if (r.shots) {
      VID.shots = r.shots;
      videoRenderShots();
    }
    await videoRecord(text, 'chat', r.note);
  } catch (e) {
    wait.remove();
    toast(e.message, true);
  } finally {
    VID.chatBusy = false;
    $('vs-chat-send').disabled = false;
  }
}

if (typeof tlStoreProvider === 'function') {
  tlStoreProvider('video', {
    title: 'Video studio',
    rewindHint: 'Go back to the project as it was right after this step: storyboard, settings and video. Later steps are removed.',
    async restore(e) {
      if (typeof showPage === 'function' && !document.querySelector('#page-video.active')) showPage('video');
      await videoShow();
      videoApply(e.snap);
      const d = await tlData('video');
      const s = d.sessions.find((x) => x.id === d.current);
      if (s) s.state = e.snap;
      videoChatRender();
    },
    async onSwitch(s) {
      if (typeof showPage === 'function' && !document.querySelector('#page-video.active')) showPage('video');
      await videoShow();
      await videoProjectOpen(s.id);
    },
    onNew() {
      videoClearProject();
      videoChatRender();
      videoProjects();
    },
  });
}

// ------------------------------------------------------------------ render farm panel
async function videoFarmRefresh(data) {
  const f = data || (await cc.videoFarm().catch(() => null));
  if (!f) return;
  VID.farm = f;
  const sel = f.config.accounts;
  $('vs-ksessions').value = String(f.config.kaggleSessions);
  $('vs-accounts').replaceChildren(...(f.accounts.length ? f.accounts.map((a) => {
    const cb = el('input', { type: 'checkbox' });
    cb.checked = !sel || sel.includes(a.id);
    cb.onchange = () => act(null, async () => {
      const all = f.accounts.map((x) => x.id);
      const cur = new Set(sel || all);
      if (cb.checked) cur.add(a.id);
      else cur.delete(a.id);
      videoFarmRefresh(await cc.videoFarmConfig({ accounts: cur.size === all.length ? null : [...cur] }));
    });
    const unfit = a.provider === 'kaggle' && VID.meta && !vmodel().kaggle;
    const note = unfit ? `too small for ${modelName(vmodel())} (skipped)` : a.provider === 'kaggle' ? `${a.gpuLeftH != null ? `${a.gpuLeftH} h GPU left · ` : ''}2 × T4 per session` : a.health === 'ready' || a.health === 'busy' ? 'runtime on' : 'runtime off: click Run all in Colab';
    return el('label', { class: `check vs-acct${unfit ? ' unfit' : ''}` }, cb, el('span', {}, el('b', {}, a.label), el('span', { class: 'muted tiny' }, ` ${note}`)));
  }) : [el('p', { class: 'muted small' }, 'Add Colab or Kaggle accounts in Settings → Accounts.')]));
  videoWorkers(f.workers);
  videoFarmWarn();
}

/** Big models (LTX-2, MiniMax H3) cannot run on Kaggle's 2 × T4: say so on the GPUs tab. */
function videoFarmWarn() {
  if (!VID.meta) return;
  const m = vmodel();
  const box = $('vs-farm-warn');
  box.classList.toggle('hidden', !isBig(m) && !m.lowVram);
  box.textContent = m.lowVram
    ? `ℹ ${modelName(m)} in free mode: the model is shrunk to 4-bit and spread over both T4 GPUs of a Kaggle “GPU T4 ×2” machine, so each Kaggle account can run it (and every ticked account renders different shots at the same time). It makes 480p parts of up to 4.4 s, and it is very slow: often an hour or more per part, plus a long first download (about 115 GB, loaded one part at a time; each session needs ~70 GB of free disk). Free Colab T4s are too small and are skipped. Detail is a little lower than the full model on an 80 GB GPU.`
    : isBig(m) ? `⚠ ${modelName(m)} needs a GPU with about ${m.minGpuGb >= 70 ? 80 : 40} GB of memory. It renders only on Colab accounts running a big GPU (Colab Pro A100${m.minGpuGb >= 70 ? ' 80 GB' : ''} / H100); Kaggle accounts are skipped.${m.audio ? ' On free GPUs, pick “MiniMax H3 · free GPUs” instead (4-bit on Kaggle 2 × T4).' : ''}` : '';
}

function videoWorkers(list) {
  const icon = { starting: '⏳', waiting: '⏳', loading: '📦', ready: '✅', busy: '🎬', error: '⚠', stopped: '■' };
  const live = (list || []).filter((w) => w.state !== 'stopped');
  const ready = live.filter((w) => w.state === 'ready' || w.state === 'busy').length;
  $('vs-gpu-badge').textContent = ready ? String(ready) : '';
  $('vs-workers').replaceChildren(...live.map((w) => el('div', { class: `vs-worker ${w.state}`, title: w.error || '' },
    el('span', {}, icon[w.state] || '•'),
    el('div', { class: 'grow' }, el('b', {}, `${w.kind === 'kaggle' ? `Kaggle · ${w.account.replace(/^kaggle:/, '')} #${w.slot}` : w.account}`), el('div', { class: 'muted tiny' }, w.state === 'busy' ? `Shot ${w.shot}${w.progress != null ? ` · ${Math.round(w.progress * 100)}%` : ''}` : w.error ? w.error.split('\n').pop().slice(0, 140) : w.stage || w.state)),
    w.done ? el('span', { class: 'pill' }, `${w.done} done`) : '')));
}

// ------------------------------------------------------------------ rendering
function videoBusy(on, text = '') {
  $('vs-render').disabled = on;
  $('vs-status').classList.toggle('hidden', !on);
  $('vs-status-text').textContent = on ? `${text}…` : '';
  VID.t0 = on ? Date.now() : null;
  VID.busy = on;
  videoSteps();
}

function videoShowResult(r, quiet) {
  const box = $('vs-result');
  const player = el('video', { controls: '', class: 'vs-player' });
  cc.videoRead(r.file).then((d) => (d ? (player.src = d) : player.replaceWith(el('p', { class: 'muted small' }, 'Too large to preview here: use Open.')))).catch(() => player.replaceWith(el('p', { class: 'muted small' }, 'This video file was moved or deleted.')));
  box.replaceChildren(
    el('h2', {}, '✅ Your video is ready'),
    el('p', { class: 'muted small' }, `${r.shots} shots · ${r.seconds >= 90 ? `${Math.round(r.seconds / 6) / 10} min` : `${r.seconds} s`}${r.size ? ` · ${r.size}` : ''}${r.subtitles ? ' · subtitles' : ''}${r.minutes ? ` · made in ${r.minutes} min` : ''}`),
    player,
    el('div', { class: 'row' },
      el('button', { class: 'btn primary small', onclick: () => cc.studioOpen(r.file, false) }, 'Open'),
      el('button', { class: 'btn small', onclick: () => cc.studioOpen(r.file, true) }, 'Show in folder'),
      el('button', { class: 'btn small', onclick: () => act(null, async () => { const to = await cc.studioSaveAs(r.file); if (to) toast(`Saved to ${to}`); }) }, 'Save as…')));
  box.classList.remove('hidden');
  if (!quiet) box.scrollIntoView({ behavior: 'smooth' });
  videoSteps();
}

async function videoRender() {
  if (VID.rendering) return;
  if (!VID.shots.length) return toast('Make a storyboard or add shots first.', true);
  VID.rendering = true;
  videoBusy(true, 'Starting');
  VID.shots.forEach((s) => (s.status = null));
  try {
    const out = $('vs-output').value;
    const r = await cc.videoRender({
      title: (VID.src === 'script' ? $('vs-script').value : $('vs-idea').value).split('\n')[0].slice(0, 60) || (VID.shots[0] && VID.shots[0].prompt) || 'video',
      model: $('vs-model').value, aspect: $('vs-aspect').value, stepsMul: Number($('vs-steps').value) || undefined, detail: $('vs-detail').value, output: out, style: $('vs-style').value.trim(), negative: $('vs-neg').value.trim(), type: VID.type === 'auto' && VID.autoType ? VID.autoType : VID.type, source: VID.src,
      enhance: $('vs-enhance').checked, chatModel: typeof chat !== 'undefined' && chat ? chat.model : undefined,
      voice: { on: $('vs-voice-on').checked, id: $('vs-voice').value, rate: Number($('vs-rate').value) },
      cast: VID.cast, sfx: $('vs-sfx-on').checked,
      subtitles: $('vs-subs').checked, music: VID.music, musicVolume: Number($('vs-music-vol').value) / 100, modelAudioVolume: Number($('vs-model-vol').value) / 100,
      shots: VID.shots.map(({ status, ...s }) => s),
    });
    const res = { file: r.file, shots: r.shots, seconds: r.seconds, subtitles: r.subtitles, size: `${out}p`, minutes: Math.round((Date.now() - VID.t0) / 60000) || 1 };
    VID.lastResult = res;
    videoShowResult(res);
    videoRecord('Render the video', 'render', `Video ready: ${res.shots} shots, ${res.seconds >= 90 ? `${Math.round(res.seconds / 6) / 10} min` : `${res.seconds} s`}, ${res.size}, made in ${res.minutes} min.`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    VID.rendering = false;
    videoBusy(false);
  }
}

function videoWire() {
  document.querySelectorAll('[data-vsrc]').forEach((b) => b.addEventListener('click', () => videoSrc(b.dataset.vsrc)));
  document.querySelectorAll('[data-vtype]').forEach((b) => b.addEventListener('click', () => videoType(b.dataset.vtype)));
  for (const id of ['vs-idea', 'vs-script', 'vs-style']) $(id).addEventListener('input', () => {
    if (VID.type === 'auto') videoTypeNote();
    videoSteps();
    videoAutosave();
  });
  for (const id of ['vs-enhance', 'vs-length', 'vs-aspect', 'vs-steps', 'vs-detail', 'vs-output', 'vs-neg', 'vs-voice', 'vs-rate', 'vs-subs', 'vs-sfx-on', 'vs-voice-on', 'vs-music-vol', 'vs-model-vol', 'vs-story-on', 'vs-split', 'vs-narrate', 'vs-rtl']) $(id).addEventListener('change', () => {
    videoSteps();
    videoAutosave();
  });
  // organised layout: steps bar, settings tabs, model filter
  document.querySelectorAll('[data-vstep]').forEach((b) => b.addEventListener('click', () => videoGoto(b.dataset.vstep)));
  document.querySelectorAll('[data-vtab]').forEach((b) => b.addEventListener('click', () => videoTab(b.dataset.vtab)));
  document.querySelectorAll('[data-vmf]').forEach((b) => b.addEventListener('click', () => {
    modelFilter = b.dataset.vmf;
    document.querySelectorAll('[data-vmf]').forEach((x) => x.classList.toggle('active', x === b));
    videoModelCards();
  }));
  $('vs-model').onchange = () => {
    videoModelNote();
    videoAutosave();
  };
  $('vs-board').onclick = () => videoBoard();
  $('vs-add').onclick = () => {
    VID.shots.push({ prompt: '', narration: '', seconds: null, mode: 'ai' });
    videoRenderShots();
    videoAutosave();
  };
  $('vs-pdf').onclick = () => act($('vs-pdf'), async () => {
    const r = await cc.videoImportPdf();
    if (!r) return;
    if (r.total > r.pages.length) toast(`Using the first ${r.pages.length} of ${r.total} pages.`);
    await videoPictures(r.pages, 'manga');
  });
  $('vs-photos').onclick = () => act($('vs-photos'), async () => videoPictures(await cc.videoImportGallery(), 'photos'));
  $('vs-voice-test').onclick = () => act($('vs-voice-test'), async () => {
    const d = await cc.videoSpeakTest($('vs-voice').value, Number($('vs-rate').value));
    new Audio(d).play();
  });
  $('vs-music').onclick = () => act(null, async () => {
    const f = await cc.videoPickMusic();
    VID.music = f || null;
    $('vs-music-name').textContent = f ? f.split(/[\\/]/).pop() : 'none';
    videoSteps();
    videoAutosave();
  });
  $('vs-ksessions').onchange = () => act(null, async () => videoFarmRefresh(await cc.videoFarmConfig({ kaggleSessions: Number($('vs-ksessions').value) })));
  $('vs-farm-refresh').onclick = () => videoFarmRefresh();
  $('vs-prepare').onclick = () => act($('vs-prepare'), async () => {
    const r = await cc.videoPrepare($('vs-model').value);
    const skipped = r.skippedKaggle ? ` ${r.skippedKaggle} Kaggle account(s) skipped: this model needs a bigger GPU.` : '';
    toast(r.started ? `Starting render workers on ${r.started} account(s). The model downloads once per worker, then stays loaded.${skipped}` : r.skippedKaggle ? `${modelName(vmodel())} needs a big GPU (Colab Pro A100 / H100); Kaggle sessions are too small. Tick a Colab account.` : 'Tick at least one GPU account.', !r.started);
    setTimeout(videoFarmRefresh, 800);
  });
  $('vs-stop').onclick = () => act($('vs-stop'), async () => {
    await cc.videoStopWorkers();
    videoFarmRefresh();
    toast('Render workers stopped.');
  });
  $('vs-render').onclick = videoRender;
  $('vs-proj').onchange = () => act(null, async () => {
    if (VID.rendering) throw new Error('Wait for the render to finish before switching projects.');
    await videoProjectOpen($('vs-proj').value);
    tlRefresh('video');
  });
  $('vs-proj-new').onclick = () => act(null, async () => {
    if (VID.rendering) throw new Error('Wait for the render to finish first.');
    await TL.providers.video.newSession();
    tlRefresh('video');
    $('vs-idea').focus();
  });
  $('vs-chat-send').onclick = () => videoChatSend();
  // chats side panel
  let open = window.innerWidth > 1500;
  try {
    const v = localStorage.getItem('vsChatOpen');
    if (v != null) open = v === '1';
  } catch (_) {}
  videoChatOpen(open);
  $('vs-chat-toggle').onclick = () => videoChatOpen($('page-video').querySelector('.vs').classList.contains('chat-closed'));
  $('vs-chat-close').onclick = () => videoChatOpen(false);
  $('vs-cp-search').addEventListener('input', () => videoChatList());
  // storyboard import + templates
  $('vs-import-board').onclick = () => act($('vs-import-board'), videoImportBoard);
  $('vs-tpl-txt').onclick = () => act($('vs-tpl-txt'), async () => videoTemplate('txt'));
  $('vs-tpl-csv').onclick = () => act($('vs-tpl-csv'), async () => videoTemplate('csv'));
  $('vs-chat-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      videoChatSend();
    }
  });
  cc.onVideoFarm((list) => {
    if (VID.farm) videoWorkers(list);
  });
  cc.onVideoProgress((p) => {
    if (!p) return;
    if (p.text && VID.busy) $('vs-status-text').textContent = `${p.text}…`;
    if (p.shots && VID.rendering) {
      p.shots.forEach((s, i) => VID.shots[i] && (VID.shots[i].status = s.state === 'waiting' || s.state === 'motion' ? null : s));
      videoRenderShots();
    }
  });
  setInterval(() => {
    if (!VID.busy || !VID.t0) return;
    const t = $('vs-status-text').textContent.replace(/ · \d+:\d\d$/, '');
    const s = Math.round((Date.now() - VID.t0) / 1000);
    $('vs-status-text').textContent = `${t} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 1000);
  // sound effect names for the shot editor
  if (!$('vs-sfx-list')) document.body.append(el('datalist', { id: 'vs-sfx-list' }, ...['punch', 'kick', 'impact', 'whoosh', 'sword', 'explosion', 'gunshot', 'magic', 'thunder', 'rain', 'wind', 'footsteps', 'heartbeat'].map((n) => el('option', { value: n }))));
}

if (window.ccReady) videoWire();
else window.addEventListener('cc-ready', () => videoWire(), { once: true });
