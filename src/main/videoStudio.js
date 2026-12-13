'use strict';
// Video studio, the parts that run on this PC:
//   storyboard   a script (or idea) → shots: what to show, the narration line, how long
//   pdfPages     a manga / comic PDF → page pictures (MuPDF)
//   voices/speak voice-over with the Windows voices (offline)
//   assemble     shots + narration + music + subtitles → one .mp4 (ffmpeg)
//   motion shots pictures animated with slow pan & zoom (no GPU needed), for motion comics

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

/** ffmpeg (unpacked from the app archive when installed). */
function ffmpegPath() {
  let p = require('ffmpeg-static');
  if (p && p.includes('app.asar') && !p.includes('app.asar.unpacked')) p = p.replace('app.asar', 'app.asar.unpacked');
  return p;
}

function ffmpeg(args, { cwd, onProgress = () => {}, timeoutMs = 60 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), ['-hide_banner', '-y', ...args], { cwd, windowsHide: true });
    let err = '';
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stderr.on('data', (d) => {
      err += d;
      if (err.length > 200_000) err = err.slice(-100_000);
      const m = /time=(\d+):(\d+):([\d.]+)/.exec(String(d));
      if (m) onProgress(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    });
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(err);
      else reject(new Error(`ffmpeg failed: ${err.split('\n').filter(Boolean).slice(-4).join(' | ')}`));
    });
  });
}

/** Duration of a media file in seconds (from ffmpeg's own report). */
async function duration(file) {
  const out = await new Promise((resolve) => {
    const p = spawn(ffmpegPath(), ['-hide_banner', '-i', file], { windowsHide: true });
    let e = '';
    p.stderr.on('data', (d) => (e += d));
    p.on('close', () => resolve(e));
    p.on('error', () => resolve(''));
  });
  const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(out);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

/** Whether a media file has a sound track (from ffmpeg's own report). */
async function hasAudio(file) {
  const out = await new Promise((resolve) => {
    const p = spawn(ffmpegPath(), ['-hide_banner', '-i', file], { windowsHide: true });
    let e = '';
    p.stderr.on('data', (d) => (e += d));
    p.on('close', () => resolve(e));
    p.on('error', () => resolve(''));
  });
  return /Stream #\d+:\d+.*: Audio:/.test(out);
}

// ------------------------------------------------------------------ storyboard
/** Shots from a model reply in "SHOT … | VOICE … | SECONDS …" lines (robust for small models). */
function parseStoryboard(text) {
  const shots = [];
  for (const raw of String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').split('\n')) {
    const l = raw.trim().replace(/^\d+[.)]\s*/, '').replace(/\*\*/g, '');
    const m = /^SHOT\s*\d*\s*[:\-]\s*(.+?)(?:\s*\|\s*VOICE\s*[:\-]\s*(.*?))?(?:\s*\|\s*SECONDS?\s*[:\-]\s*([\d.]+))?\s*$/i.exec(l);
    if (!m || m[1].length < 4) continue;
    shots.push({ prompt: m[1].trim().replace(/^["“]|["”]$/g, ''), narration: (m[2] || '').trim().replace(/^["“]|["”]$/g, ''), seconds: m[3] ? Math.max(1, Math.min(12, Number(m[3]))) : null });
  }
  return shots;
}

// ------------------------------------------------------------------ video types
/** Looks the AI video should have. `prompt` is added to every shot; `negative` keeps other looks out. */
const VIDEO_TYPES = {
  realistic: {
    label: 'Realistic video',
    prompt: 'photorealistic live-action footage, real people with natural skin texture, physically accurate light and shadows, natural motion with real weight, shot on an ARRI Alexa with a 35mm lens, shallow depth of field, subtle film grain, sharp focus, true-to-life colours',
    negative: 'cartoon, anime, illustration, drawing, painting, 3d render, cgi, video game, plastic skin, waxy skin, doll, airbrushed, oversaturated, morphing, warped face, deformed hands, extra fingers, extra limbs, flicker, frozen frame, slow motion',
    board: 'Realistic live-action film: describe real people, real places and real camera work (lens, lighting, camera moves).',
  },
  anim3d: {
    label: '3D animation',
    prompt: 'high quality 3D animated film, stylized CGI characters, soft global illumination, subsurface scattering, smooth expressive animation, animated feature film look',
    negative: 'photorealistic, live action, real person, 2d, flat drawing, sketch, anime lineart',
    board: '3D animated feature film: describe stylized CGI characters (shape, colours, outfit), a rendered world, and lively, expressive acting.',
  },
  anim2d: {
    label: '2D animation',
    prompt: '2D hand-drawn animation, clean line art, flat cel shading, vibrant colours, traditional animated cartoon style',
    negative: 'photorealistic, live action, 3d render, cgi, realistic skin, photo',
    board: '2D hand-drawn cartoon or anime: describe characters with clear outlines and flat colours, and simple, readable backgrounds.',
  },
  motion: {
    label: 'Motion graphics',
    prompt: 'clean motion graphics animation, flat vector shapes, smooth geometric transitions, minimal modern design, bold colour palette, simple icons, plain background',
    negative: 'people, faces, photorealistic, live action, cluttered, noisy, readable text, letters, words',
    board: 'Motion graphics explainer: describe simple shapes, icons, charts and abstract elements that move, morph and slide on clean backgrounds. No people and no written words.',
  },
};

// Only words about the LOOK switch away from realistic: what the video is about (a dragon, a chart, a
// toy, a talking dog) can be filmed realistically too, so those words no longer pick an animated look.
const TYPE_WORDS = {
  motion: /\b(motion graphics?|explainer|infographic|kinetic typography|logo (reveal|animation)|lower thirds?|ui animation|flat vector)\b/i,
  anim2d: /\b(2d|anime|cartoon|hand[- ]drawn|cel[- ]shaded|doodle|ghibli[- ]like|line art|storybook)\b/i,
  anim3d: /\b(3d animat\w*|cgi|pixar|animated (film|movie|feature)|claymation|low[- ]poly)\b/i,
  realistic: /\b(realistic|photorealistic|real[- ]life|live[- ]action|documentary|cinematic|footage|vlog|drone shot|interview|news|commercial for|travel|nature film|wildlife)\b/i,
};

/** Which look fits a request best ("Auto"). Rules only: fast, and the same answer every time. */
function detectVideoType(text, { source } = {}) {
  if (source === 'manga') return 'anim2d';
  const t = String(text || '');
  const score = {};
  for (const [k, re] of Object.entries(TYPE_WORDS)) score[k] = (t.match(new RegExp(re.source, 'gi')) || []).length;
  // explicit "2d"/"3d" beat everything else
  if (/\b3d\b/i.test(t) && !/\b2d\b/i.test(t)) return 'anim3d';
  if (/\b2d\b/i.test(t) && !/\b3d\b/i.test(t)) return 'anim2d';
  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  if (best && best[1] > 0) return best[0];
  return 'realistic';
}

/** The type to use: the user's choice, or the detected one for "auto". */
function resolveVideoType(type, text, opts) {
  return VIDEO_TYPES[type] ? type : detectVideoType(text, opts);
}

const BOARD_SYSTEM = `You are a film director who turns scripts into storyboards for an AI video generator.
Reply ONLY with lines in exactly this format, one line per shot, nothing else:
SHOT: <vivid visual description of what the camera sees: subject, action, setting, lighting, camera movement> | VOICE: <the narration or dialogue spoken during this shot, or empty> | SECONDS: <3-8>
Rules: each visual description must stand alone (repeat character looks and setting in every shot, because each shot is generated separately); write 40-80 words per description with concrete physical detail (age, clothing, materials, weather, time of day, light direction); one clear, simple, physically plausible action per shot (slow, natural movements look far more real than fast or complex ones); no text or logos in the picture.`;

const ENHANCE_SYSTEM = `You rewrite short shot descriptions into detailed prompts for an AI video generator, so the video looks as real as possible.
For EACH shot write ONE paragraph of 60-110 words, in this order: the main action first; then how the subject moves (slow, natural, physically plausible motion); the subject's exact appearance (age, face, hair, clothing, materials); the setting and background; the lighting (source, direction, time of day) and colours; the camera (shot size, lens, angle, how it moves).
Keep everything the original says (characters, setting, action). Do not add text, logos, captions or new characters. Write plain present-tense description, no lists, no quotes, no camera brand names.
Reply ONLY with one line per shot in exactly this format: <shot number>. <paragraph>`;

/**
 * Turns short storyboard lines into the long, concrete descriptions video models are trained on (they
 * look far more real with them). Returns one prompt per shot; any shot the model skips keeps its own text.
 */
async function enhanceShotPrompts({ prompts, type = '', style = '', complete }) {
  const vt = VIDEO_TYPES[type];
  const list = prompts.map((p, i) => `${i + 1}. ${String(p || '').replace(/\s+/g, ' ').trim()}`).join('\n');
  const text = await complete([
    { role: 'system', content: ENHANCE_SYSTEM },
    { role: 'user', content: `${vt ? `Look of the whole video: ${vt.board}\n` : ''}${style ? `Visual style: ${style}\n` : ''}Rewrite these ${prompts.length} shots:\n\n${list}` },
  ], Math.min(6000, 400 + prompts.length * 220));
  const out = prompts.slice();
  String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').split('\n').forEach((l) => {
    const m = /^\s*(?:shot\s*)?(\d+)\s*[.):\-]\s*(.+)$/i.exec(l);
    if (!m) return;
    const i = Number(m[1]) - 1;
    const t = m[2].replace(/^["']|["']$/g, '').trim();
    // a real rewrite is longer than the original; anything shorter is a refusal or a stray line
    if (i >= 0 && i < out.length && t.split(/\s+/).length >= Math.max(12, String(prompts[i] || '').split(/\s+/).length)) out[i] = t;
  });
  return out;
}

/** Long videos: the script is first split into parts, then each part gets its own shots (small models stay on track). */
async function storyboard({ script, style = '', type = '', maxShots = 12, complete, onPart = () => {} }) {
  const vt = VIDEO_TYPES[type];
  if (maxShots > 16) {
    const parts = Math.min(12, Math.ceil(maxShots / 12));
    const outline = await complete([
      { role: 'system', content: 'You split stories into parts for a video. Reply ONLY with one line per part: PART: <what happens in this part, with the characters and setting>' },
      { role: 'user', content: `Split this into exactly ${parts} parts in story order:\n\n${String(script).slice(0, 12000)}` },
    ], 1200);
    const list = String(outline || '').replace(/<think>[\s\S]*?<\/think>/g, '').split('\n').map((l) => /^\s*(?:\d+[.)]\s*)?PART\s*\d*\s*[:\-]\s*(.+)$/i.exec(l)).filter(Boolean).map((m) => m[1].trim());
    if (list.length >= 2) {
      const per = Math.max(2, Math.ceil(maxShots / list.length));
      const all = [];
      for (let i = 0; i < list.length && all.length < maxShots; i++) {
        onPart(i + 1, list.length);
        const shots = await storyboardOnce({ script: `Part ${i + 1} of ${list.length}: ${list[i]}\n\nWhole story for context: ${String(script).slice(0, 3000)}`, style, vt, maxShots: per, complete }).catch(() => []);
        all.push(...shots);
      }
      if (all.length) return all.slice(0, maxShots);
    }
  }
  return storyboardOnce({ script, style, vt, maxShots, complete });
}

async function storyboardOnce({ script, style, vt, maxShots, complete }) {
  const text = await complete(
    [
      { role: 'system', content: BOARD_SYSTEM },
      { role: 'user', content: `${vt ? `Video type: ${vt.board}\n` : ''}${style ? `Visual style for every shot: ${style}\n` : ''}Make at most ${maxShots} shots from this script or idea:\n\n${String(script).slice(0, 12000)}` },
    ],
    2500
  );
  const shots = parseStoryboard(text).slice(0, maxShots);
  if (!shots.length) throw new Error('The model did not return a storyboard. Try again or use a larger model.');
  return shots;
}

// ------------------------------------------------------------------ importing a script that has a storyboard
const STORYBOARD_TEMPLATE = `# VIDEO STORYBOARD TEMPLATE (Colab Connect · Video studio)
# Fill this in, save it, then use: Video studio → Story → Import storyboard.
# Lines starting with # are notes and are ignored. Delete the example shots and write your own.
#
# TYPE: auto, realistic, 3d, 2d or motion   ·   ASPECT: 16:9, 9:16 or 1:1   ·   VOICE: on or off
# Each shot starts with "SHOT" and a number. Inside a shot:
#   SECONDS:   how long the shot lasts (1-60)
#   SHOW:      what the camera sees (who, what they do, where, light, camera move). Be concrete.
#   NARRATION: what the narrator says during the shot (optional)
#   DIALOGUE:  one line per speaker as "Name: what they say" (optional; each name gets its own voice)
#   SOUND:     sound effects, comma separated (optional): punch, kick, impact, whoosh, sword,
#              explosion, gunshot, magic, thunder, rain, wind, footsteps, heartbeat

TITLE: The Lighthouse Keeper
TYPE: realistic
STYLE: cold blue night light, gentle film grain
ASPECT: 16:9
VOICE: on

SHOT 1
SECONDS: 6
SHOW: A lonely white lighthouse on a rocky cliff at night, waves crashing below, its beam sweeping slowly across a dark stormy sea. Slow drone shot moving towards the lighthouse.
NARRATION: For forty years, one man kept the light burning.
SOUND: wind, rain

SHOT 2
SECONDS: 5
SHOW: Inside the lamp room, an old keeper with a grey beard and a thick wool sweater wipes the big glass lens with a cloth, warm lamp light on his face. Close-up, handheld.
DIALOGUE:
Keeper: Not tonight. No ship goes down tonight.
SOUND: footsteps

SHOT 3
SECONDS: 6
SHOW: Far out at sea, a small fishing boat rocks on huge waves, its crew looking up as the lighthouse beam passes over them. Wide shot.
DIALOGUE:
Captain: There! The light! Steer for the light!
SOUND: thunder
`;

const STORYBOARD_CSV = [
  'shot,seconds,show,narration,dialogue,sound',
  '1,6,"A lonely white lighthouse on a rocky cliff at night, waves crashing below, its beam sweeping across a stormy sea. Slow drone shot.","For forty years, one man kept the light burning.",,"wind, rain"',
  '2,5,"Inside the lamp room, an old keeper with a grey beard wipes the big glass lens, warm lamp light on his face. Close-up.",,"Keeper: Not tonight. No ship goes down tonight.",footsteps',
  '3,6,"Far out at sea, a small fishing boat rocks on huge waves as the lighthouse beam passes over it. Wide shot.",,"Captain: There! The light!; Mate: Steer for the light!",thunder',
].join('\r\n') + '\r\n';

const TYPE_ALIASES = [
  ['auto', /^auto/i],
  ['realistic', /real|live|photo|film|documentary/i],
  ['anim3d', /3d|cgi|pixar/i],
  ['anim2d', /2d|anime|cartoon|hand|cel/i],
  ['motion', /motion|graphic|explainer/i],
];
const typeFrom = (v) => (TYPE_ALIASES.find(([, re]) => re.test(String(v || '').trim())) || [null])[0];

/** "wind, rain, BOOM" → sound effect names the app has (other words are matched like comic sound words). */
function soundsFrom(text, warnings) {
  const out = [];
  for (const raw of String(text || '').split(/[,;/]+/)) {
    const w = raw.trim().toLowerCase();
    if (!w || w === 'none' || w === '-') continue;
    const hit = SFX[w] ? [w] : sfxFor(w);
    if (!hit.length) warnings.add(`unknown sound "${raw.trim()}" skipped`);
    for (const h of hit) if (!out.includes(h)) out.push(h);
  }
  return out.slice(0, 4);
}

/** "Keeper: hi; Anna: hello" or one "Name: text" per line → [{speaker, text}]. */
function dialogueFrom(text) {
  const out = [];
  for (const part of String(text || '').split(/\r?\n|;(?=\s*[^;:]{1,40}:)/)) {
    const m = /^\s*[-•*]?\s*([^:]{1,40}?)\s*:\s*(.+?)\s*$/.exec(part);
    if (m && m[2]) out.push({ speaker: m[1].replace(/^["“]|["”]$/g, '').trim(), text: m[2].replace(/^["“]|["”]$/g, '').trim() });
  }
  return out;
}

function csvRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  const t = String(text || '').replace(/^﻿/, '');
  // Excel in some regions saves with ";" between cells
  const first = t.split(/\r?\n/)[0] || '';
  const sep = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows.filter((r) => r.some((x) => x.trim()));
}

const FIELD = {
  show: /^(show|visual|visuals|prompt|description|picture|image|action|camera)$/i,
  narration: /^(narration|narrator|voice|voice ?over|vo)$/i,
  dialogue: /^(dialogue|dialog|lines?|speech|characters?)$/i,
  sound: /^(sounds?|sfx|sound ?effects?|effects?)$/i,
  seconds: /^(seconds?|secs?|duration|length|time)$/i,
};
const fieldOf = (k) => Object.keys(FIELD).find((f) => FIELD[f].test(String(k || '').trim())) || null;
const secsFrom = (v) => {
  const n = parseFloat(String(v || '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(60, Math.round(n * 10) / 10)) : null;
};

/**
 * Reads a script that already has its storyboard: the app's template (SHOT blocks), a CSV sheet (one row per
 * shot), JSON, or "SHOT: … | VOICE: … | SECONDS: …" lines. Returns { title, type, style, aspect, voice, shots,
 * warnings, script }; shots is empty for a plain script (the AI then makes the storyboard from `script`).
 */
function parseStoryboardFile(text, { ext = '' } = {}) {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const warnings = new Set();
  const res = { title: '', type: null, style: '', aspect: null, voice: null, shots: [], script: '' };
  const finish = () => {
    res.shots = res.shots
      .filter((s) => s.prompt || s.narration || s.lines.length)
      .map((s) => ({ prompt: s.prompt.trim(), narration: s.narration.trim(), lines: s.lines, sfx: s.sfx, seconds: s.seconds || null }));
    const noShow = res.shots.filter((s) => !s.prompt).length;
    if (noShow) warnings.add(`${noShow} shot${noShow === 1 ? ' has' : 's have'} no SHOW text yet`);
    res.script = res.script || res.shots.map((s) => [s.narration, ...s.lines.map((l) => `${l.speaker}: ${l.text}`)].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
    res.warnings = [...warnings];
    return res;
  };
  const shot = () => ({ prompt: '', narration: '', lines: [], sfx: [], seconds: null });

  // JSON: {title, type, style, shots:[{show|prompt, narration, dialogue, sound, seconds}]}
  if (/json$/i.test(ext) || /^\s*[[{]/.test(src)) {
    try {
      const j = JSON.parse(src);
      const list = Array.isArray(j) ? j : j.shots || j.storyboard || [];
      if (!Array.isArray(j)) Object.assign(res, { title: String(j.title || ''), type: typeFrom(j.type), style: String(j.style || ''), aspect: j.aspect || null, voice: j.voice == null ? null : !/^(off|no|false)$/i.test(String(j.voice)) });
      for (const x of list) {
        const s = shot();
        s.prompt = String(x.show || x.prompt || x.visual || x.description || '');
        s.narration = String(x.narration || x.voice || '');
        s.lines = Array.isArray(x.dialogue) ? x.dialogue.filter((l) => l && l.text).map((l) => ({ speaker: String(l.speaker || l.name || 'Character'), text: String(l.text) })) : dialogueFrom(x.dialogue || x.lines || '');
        s.sfx = soundsFrom(Array.isArray(x.sound) ? x.sound.join(',') : x.sound || x.sfx || '', warnings);
        s.seconds = secsFrom(x.seconds || x.duration);
        res.shots.push(s);
      }
      return finish();
    } catch (_) {
      /* not JSON after all */
    }
  }

  // CSV: a header row naming the columns, then one row per shot
  const rows = /csv$/i.test(ext) || /^[^\n]*\b(show|prompt|visual|description)\b[^\n]*[,;]/i.test(src) ? csvRows(src) : [];
  if (rows.length >= 2) {
    const cols = rows[0].map(fieldOf);
    if (cols.includes('show') || cols.includes('narration')) {
      for (const r of rows.slice(1)) {
        const s = shot();
        cols.forEach((f, i) => {
          const v = String(r[i] || '').trim();
          if (!f || !v) return;
          if (f === 'show') s.prompt = v;
          else if (f === 'narration') s.narration = v;
          else if (f === 'dialogue') s.lines = dialogueFrom(v);
          else if (f === 'sound') s.sfx = soundsFrom(v, warnings);
          else if (f === 'seconds') s.seconds = secsFrom(v);
        });
        res.shots.push(s);
      }
      return finish();
    }
  }

  // the template: header lines, then SHOT / SCENE blocks with "FIELD: value" lines
  let cur = null;
  let field = null;
  const loose = [];
  for (const raw of src.split('\n')) {
    const line = raw.replace(/\*\*/g, '').trimEnd();
    const t = line.trim();
    // "SHOT 3", "Shot 3: …", "## Scene 3" start a shot ("SCENE" needs its number: "Scene: …" is not a shot)
    const isStart = /^(?:#+\s*)?(?:SHOT\b|SCENE\s*#?\s*\d)/i.test(t);
    if (!t || (/^(#|\/\/)/.test(t) && !isStart)) {
      if (!t && field !== 'dialogue') field = null;
      continue;
    }
    // one-line form: SHOT: what to show | VOICE: narration | SECONDS: 5
    if (/^SHOT\b[^|]*\|/i.test(t)) {
      const one = parseStoryboard(t)[0];
      if (one) {
        cur = null;
        res.shots.push({ ...shot(), prompt: one.prompt, narration: one.narration, seconds: one.seconds });
        continue;
      }
    }
    const start = isStart && /^(?:#+\s*)?(?:SHOT|SCENE)\s*(?:#?\s*\d+)?\s*[:.\-–]?\s*(.*)$/i.exec(t);
    if (start) {
      cur = shot();
      res.shots.push(cur);
      field = null;
      const rest = start[1].trim();
      if (rest) cur.prompt = rest;
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z ]{0,20}?)\s*:\s*(.*)$/.exec(t);
    const key = kv ? kv[1].trim() : '';
    if (!cur) {
      if (kv && /^title$/i.test(key)) res.title = kv[2].trim();
      else if (kv && /^(type|look)$/i.test(key)) res.type = typeFrom(kv[2]);
      else if (kv && /^style$/i.test(key)) res.style = kv[2].trim();
      else if (kv && /^aspect|^shape|^format/i.test(key)) res.aspect = (/(16:9|9:16|1:1)/.exec(kv[2]) || [])[1] || null;
      else if (kv && /^voice/i.test(key)) res.voice = !/^(off|no|false|none)$/i.test(kv[2].trim());
      else loose.push(t);
      continue;
    }
    const f = kv ? fieldOf(key) : null;
    if (f) {
      field = f;
      const v = kv[2].trim();
      if (f === 'show') cur.prompt = [cur.prompt, v].filter(Boolean).join(' ');
      else if (f === 'narration') cur.narration = [cur.narration, v].filter(Boolean).join(' ');
      else if (f === 'dialogue') cur.lines.push(...dialogueFrom(v));
      else if (f === 'sound') cur.sfx = soundsFrom(v, warnings);
      else if (f === 'seconds') cur.seconds = secsFrom(v);
      continue;
    }
    // a line without a known field: a dialogue line after DIALOGUE, otherwise more of the last field
    if (field === 'dialogue' && kv) cur.lines.push(...dialogueFrom(t));
    else if (field === 'narration') cur.narration += ` ${t}`;
    else if (field === 'dialogue' && cur.lines.length) cur.lines[cur.lines.length - 1].text += ` ${t}`;
    else cur.prompt = [cur.prompt, t].filter(Boolean).join(' ');
  }
  if (!res.shots.length) res.script = src.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n').trim();
  else if (loose.length) res.script = loose.join('\n');
  return finish();
}

// ------------------------------------------------------------------ project chat (edit the storyboard by asking)
const shotLine = (s) => `SHOT: ${String(s.prompt || '').replace(/\|/g, '/')} | VOICE: ${[s.narration, ...(s.lines || []).map((l) => `${l.speaker}: ${l.text}`)].filter(Boolean).join(' ').replace(/\|/g, '/')} | SECONDS: ${Number(s.seconds) || 4}`;

/**
 * Changes the storyboard the way the user asks ("make shot 2 a close-up", "add a fight after shot 3").
 * Returns { note, shots|null }: shots is null when the model only answered a question.
 */
async function reviseStoryboard({ shots, instruction, type = '', title = '', complete }) {
  const vt = VIDEO_TYPES[type];
  const current = shots.map((s, i) => `${i + 1}. ${shotLine(s)}`).join('\n');
  const text = await complete([
    { role: 'system', content: `${BOARD_SYSTEM}
You are editing an existing storyboard together with the user. First write ONE line starting with "NOTE:" that says in plain words what you changed (or answers their question). Then, if anything changes, write the COMPLETE new storyboard (every shot, changed or not, in order) in the SHOT format. If nothing should change, write only the NOTE line.` },
    { role: 'user', content: `${title ? `Video: ${title}\n` : ''}${vt ? `Video type: ${vt.board}\n` : ''}Current storyboard:\n${current || '(empty)'}\n\nRequest: ${String(instruction).slice(0, 2000)}` },
  ], 3000);
  const clean = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const note = ((/NOTE\s*:\s*(.+)/i.exec(clean) || [])[1] || '').trim();
  const next = parseStoryboard(clean);
  if (!next.length) return { note: note || clean.trim().slice(0, 600) || 'No change.', shots: null };
  // keep pictures, dialogue and sounds of shots whose description did not change
  const merged = next.map((n) => {
    const old = shots.find((s) => s.prompt && s.prompt.trim() === n.prompt.trim());
    return old ? { ...old, seconds: n.seconds || old.seconds } : { ...n, mode: 'ai' };
  });
  return { note: note || `Storyboard updated: ${merged.length} shots.`, shots: merged };
}

// ------------------------------------------------------------------ stories from pictures (manga, comics, galleries)
/** Vision prompt for one panel or picture. */
const PANEL_QUESTION = `This picture is one panel of an illustrated story (manga, comic or photo story). Read it carefully and reply in EXACTLY this format, one item per line, nothing else:
SCENE: <one sentence: who is there, what they do, where>
ACTION: <one word: calm, talk, fight, run, dramatic, sad or happy>
MOTION: <how this picture should move in an animation, e.g. "he swings the sword, cape flapping, camera shakes">
CHARACTER: <name or short label> | <male, female or child> | <short look description>
TEXT: <every word written anywhere in the picture (speech bubbles, sound words like BOOM, signs), or none>
LINE: <who speaks> | <the exact words in the speech bubble>
SOUND: <sound effects written in the picture or clearly implied, comma separated, or none>
Write one CHARACTER line per character and one LINE line per speech bubble, in reading order. Only write LINE for words that are really written in a speech bubble; if there is no speech bubble, write no LINE.`;

const SFX_WORDS = [
  ['punch', /\b(punch|pow|wham|bam|smack|thud|hit|fist|bash|slam)\b/i],
  ['kick', /\b(kick|stomp)\b/i],
  ['sword', /\b(sword|slash|clang|clash|blade|shing|katana|steel|schwing)\b/i],
  ['explosion', /\b(boom|explo|blast|kaboom|bomb|fire ?ball|kaboom|dodo+n)\b/i],
  ['gunshot', /\b(bang|gun|shot|blam|rifle|pistol)\b/i],
  ['whoosh', /\b(whoosh|swish|swoosh|dash|zoom|fwoosh|woosh|fly|jump|leap|run|speed)\b/i],
  ['impact', /\b(crash|crack|smash|break|rumble|thump|impact|ka-?ra|doka|dogo)\b/i],
  ['magic', /\b(magic|spell|glow|power|energy|aura|charge|sparkle|beam|shine)\b/i],
  ['thunder', /\b(thunder|lightning|storm)\b/i],
  ['rain', /\b(rain|drizzle|downpour)\b/i],
  ['wind', /\b(wind|breeze|gust|howl)\b/i],
  ['footsteps', /\b(step|walk|footstep|tap tap|clack)\b/i],
  ['heartbeat', /\b(heart ?beat|ba-?dump|thump thump|doki)\b/i],
];

/** Sound-effect names (from the SFX library) for free text like "BOOM!, wind howling". */
function sfxFor(text) {
  const t = String(text || '');
  if (!t || /^\s*none\s*$/i.test(t)) return [];
  const out = [];
  for (const [name, re] of SFX_WORDS) if (re.test(t) && !out.includes(name)) out.push(name);
  return out.slice(0, 4);
}

/** Parses the vision model's answer for one panel. */
function parsePanel(text) {
  const r = { scene: '', action: 'calm', motion: '', characters: [], lines: [], sounds: [], text: '' };
  for (const raw of String(text || '').replace(/\*\*/g, '').split('\n')) {
    const l = raw.trim().replace(/^[-•]\s*/, '');
    const t = /^TEXT\s*:\s*(.*)$/i.exec(l);
    if (t) {
      r.text = /^\s*none\.?\s*$/i.test(t[1]) ? '' : t[1].trim();
      continue;
    }
    const m = /^(SCENE|ACTION|MOTION|CHARACTER|LINE|SOUND)S?\s*:\s*(.*)$/i.exec(l);
    if (!m) continue;
    const k = m[1].toUpperCase();
    const v = m[2].trim();
    if (k === 'SCENE') r.scene = v;
    else if (k === 'ACTION') r.action = (/(calm|talk|fight|run|dramatic|sad|happy)/i.exec(v) || ['calm'])[0].toLowerCase();
    else if (k === 'MOTION') r.motion = v;
    else if (k === 'CHARACTER') {
      const [name, gender, look] = v.split('|').map((x) => (x || '').trim());
      if (name) r.characters.push({ name, gender: (/(female|male|child)/i.exec(gender || '') || ['male'])[0].toLowerCase(), look: look || '' });
    } else if (k === 'LINE') {
      const i = v.indexOf('|');
      const speaker = i > 0 ? v.slice(0, i).trim() : '';
      const words = (i > 0 ? v.slice(i + 1) : v).trim().replace(/^["“'‘]|["”'’]$/g, '');
      if (words && !/^(none|n\/a|-)$/i.test(words)) r.lines.push({ speaker, text: words });
    } else if (k === 'SOUND') r.sounds.push(...sfxFor(v));
  }
  // a line without a speaker belongs to the character in the panel (the first one if several)
  r.lines.forEach((x) => (x.speaker = x.speaker || (r.characters[0] && r.characters[0].name) || 'Narrator'));
  // the words written in the picture: sound words (BOOM, CLANG…) become effects, and a "speech" line whose
  // words appear nowhere in the picture was made up by the model, so it is dropped
  if (r.text) {
    const said = r.lines.map((x) => x.text).join(' ');
    r.sounds.push(...sfxFor(r.text.replace(said, ' ')));
    const seen = new Set(r.text.toLowerCase().match(/[a-z0-9']+/g) || []);
    r.lines = r.lines.filter((x) => {
      const w = x.text.toLowerCase().match(/[a-z0-9']+/g) || [];
      return !w.length || w.filter((y) => seen.has(y)).length / w.length >= 0.5;
    });
  }
  r.sounds = [...new Set(r.sounds)];
  if (r.action === 'fight' && !r.sounds.length) r.sounds.push('punch', 'whoosh');
  return r;
}

/** Second pass with the chat model: one consistent cast and a short narration that ties the panels together. */
const STORY_SYSTEM = `You turn panel-by-panel notes of an illustrated story into an animated video script.
Give every character ONE consistent name across all panels (use names from the speech when they appear; otherwise short labels like "Hero", "Old man").
Reply ONLY with lines in these formats, nothing else:
CAST: <name> | <male, female or child>
PANEL <n> | NARRATION: <one short sentence for the narrator, or empty>
PANEL <n> | LINE: <name> | <words they say>
PANEL <n> | SFX: <comma separated: punch, kick, sword, explosion, gunshot, whoosh, impact, magic, thunder, rain, wind, footsteps, heartbeat, or none>
Copy every speech line from the notes word for word, in the same order, with the speaker's consistent name. Never write new dialogue; a panel without speech gets no LINE. The narration must not repeat what a character says.`;

function parseStoryPass(text, n) {
  const cast = {};
  const panels = Array.from({ length: n }, () => ({ narration: '', lines: [], sfx: null }));
  for (const raw of String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/\*\*/g, '').split('\n')) {
    const l = raw.trim();
    let m = /^CAST\s*:\s*([^|]+)\|\s*(\w+)/i.exec(l);
    if (m) {
      cast[m[1].trim()] = (/(female|male|child)/i.exec(m[2]) || ['male'])[0].toLowerCase();
      continue;
    }
    m = /^PANEL\s*(\d+)\s*\|\s*(NARRATION|LINE|SFX)\s*:\s*(.*)$/i.exec(l);
    if (!m) continue;
    const p = panels[Number(m[1]) - 1];
    if (!p) continue;
    const kind = m[2].toUpperCase();
    const v = m[3].trim();
    if (kind === 'NARRATION') p.narration = v.replace(/^["“]|["”]$/g, '');
    else if (kind === 'SFX') p.sfx = sfxFor(v);
    else {
      const i = v.indexOf('|');
      if (i > 0 && v.slice(i + 1).trim()) p.lines.push({ speaker: v.slice(0, i).trim(), text: v.slice(i + 1).trim().replace(/^["“]|["”]$/g, '') });
    }
  }
  return { cast, panels };
}

const ACTION_MOTION = {
  fight: 'fast dynamic fight action, powerful strike, impact, motion blur, camera shake',
  run: 'running fast, speed lines, camera tracking the movement',
  dramatic: 'dramatic slow push-in, wind blowing hair and clothes',
  talk: 'characters talking with subtle head and mouth movement, small gestures',
  sad: 'slow gentle movement, soft camera drift',
  happy: 'lively cheerful movement, bouncy energy',
  calm: 'subtle natural motion, gentle camera movement',
};

/** Builds the storyboard shots for a set of panel pictures from the two analysis passes. */
function storyShots(images, analyses, pass, { i2v = true } = {}) {
  const words = (t) => new Set(String(t || '').toLowerCase().match(/[a-z0-9']+/g) || []);
  const same = (x, y) => {
    const a = words(x);
    const b = words(y);
    if (!a.size || !b.size) return false;
    let n = 0;
    a.forEach((w) => b.has(w) && n++);
    return n / Math.min(a.size, b.size) >= 0.6;
  };
  return images.map((image, i) => {
    const a = analyses[i] || parsePanel('');
    const p = (pass && pass.panels[i]) || { narration: '', lines: [], sfx: null };
    // the words in the bubbles are final (as read from the picture); the story pass only gives the
    // speakers consistent names and may add a narrator line that is not a repeat of the dialogue
    const lines = a.lines.map((l, j) => ({ speaker: (p.lines[j] && p.lines[j].speaker) || l.speaker, text: l.text }));
    if (p.narration && lines.some((l) => same(l.text, p.narration))) p.narration = '';
    const sfx = [...new Set([...a.sounds, ...(p.sfx || []), ...sfxFor(`${a.scene} ${a.motion}`).filter((x) => ['explosion', 'thunder', 'gunshot', 'sword'].includes(x))])].slice(0, 4);
    const words = [p.narration, ...lines.map((l) => l.text)].join(' ').split(/\s+/).filter(Boolean).length;
    const seconds = Math.max(a.action === 'fight' ? 3 : 4, Math.min(20, Math.round(words / 2.6) + 1.5));
    return {
      image,
      prompt: [a.motion || ACTION_MOTION[a.action] || ACTION_MOTION.calm, a.scene].filter(Boolean).join('. '),
      narration: p.narration || '',
      lines,
      sfx,
      action: a.action,
      seconds,
      mode: i2v ? 'ai' : 'motion',
    };
  });
}

/** One distinct voice per character: Windows voices by gender, then pitch variants so no two sound alike. */
function autoCast(names, genders, voiceList) {
  const list = voiceList || [];
  const isF = (v) => /female|zira|hazel|susan|eva|aria|jenny|catherine|heera|linda|helena/i.test(`${v.label} ${v.id}`);
  const female = list.filter(isF);
  const male = list.filter((v) => !isF(v));
  const pick = (arr, i) => (arr.length ? arr[i % arr.length].id : list[0] ? list[0].id : '');
  const PITCH = { male: [1, 0.86, 1.1, 0.78], female: [1, 1.12, 0.92, 1.2], child: [1.3, 1.4, 1.22] };
  const used = { male: 0, female: 0, child: 0 };
  const cast = {};
  for (const name of names) {
    if (cast[name]) continue;
    if (/^narrator$/i.test(name)) continue;
    const g = genders[name] || 'male';
    const n = used[g]++;
    const arr = g === 'male' ? male : female;
    const pitches = PITCH[g];
    cast[name] = { voice: pick(arr.length ? arr : list, n), pitch: pitches[Math.floor(n / Math.max(1, arr.length || 1)) % pitches.length], rate: g === 'child' ? 1 : 0, gender: g };
  }
  return cast;
}

/**
 * Panels of a manga / comic page from its pixels (white gutters): recursive cuts along empty rows and
 * columns. bmp: { width, height, data: BGRA/RGBA bytes }. Returns rectangles in reading order.
 */
function panelRects(bmp, { rtl = true, minFrac = 0.035 } = {}) {
  const { width: W, height: H, data } = bmp;
  const light = (x, y) => {
    const i = (y * W + x) * 4;
    return data[i] > 225 && data[i + 1] > 225 && data[i + 2] > 225;
  };
  const step = Math.max(1, Math.floor(Math.min(W, H) / 400));
  const rowEmpty = (y, x0, x1) => {
    let n = 0;
    let dark = 0;
    for (let x = x0; x < x1; x += step) {
      n++;
      if (!light(x, y)) dark++;
    }
    return dark / Math.max(1, n) < 0.02;
  };
  const colEmpty = (x, y0, y1) => {
    let n = 0;
    let dark = 0;
    for (let y = y0; y < y1; y += step) {
      n++;
      if (!light(x, y)) dark++;
    }
    return dark / Math.max(1, n) < 0.02;
  };
  const minGap = Math.max(4, Math.round(Math.min(W, H) * 0.006));
  const runs = (len, empty) => {
    // content bands between empty runs
    const bands = [];
    let start = null;
    let gap = 0;
    for (let i = 0; i < len; i++) {
      if (empty(i)) {
        gap++;
        if (start !== null && gap >= minGap) {
          bands.push([start, i - gap + 1]);
          start = null;
        }
      } else {
        if (start === null) start = i;
        gap = 0;
      }
    }
    if (start !== null) bands.push([start, len]);
    return bands.filter(([a, b]) => b - a > minGap * 2);
  };
  const out = [];
  const cut = (r, depth, horizontal) => {
    const bands = horizontal
      ? runs(r.h, (i) => rowEmpty(r.y + i, r.x, r.x + r.w)).map(([a, b]) => ({ x: r.x, y: r.y + a, w: r.w, h: b - a }))
      : runs(r.w, (i) => colEmpty(r.x + i, r.y, r.y + r.h)).map(([a, b]) => ({ x: r.x + a, y: r.y, w: b - a, h: r.h }));
    if (bands.length <= 1 || depth > 4) {
      const b = bands[0] || r;
      if (depth <= 4 && bands.length === 1 && (b.w < r.w * 0.97 || b.h < r.h * 0.97)) return cut(b, depth + 1, !horizontal);
      if (depth <= 1 && horizontal) return cut(b, depth + 1, false);
      out.push(b);
      return;
    }
    const ordered = horizontal ? bands : rtl ? bands.slice().reverse() : bands;
    for (const b of ordered) cut(b, depth + 1, !horizontal);
  };
  cut({ x: 0, y: 0, w: W, h: H }, 0, true);
  const min = W * H * minFrac;
  const panels = out.filter((r) => r.w * r.h >= min && r.w > W * 0.12 && r.h > H * 0.06);
  return panels.length >= 2 ? panels : [{ x: 0, y: 0, w: W, h: H }];
}

// ------------------------------------------------------------------ sound effects (made on this PC)
/** Each sound: [ffmpeg lavfi source, seconds]. Synthesised, so no downloads and no licences. */
const SFX = {
  punch: ['anoisesrc=d=0.35:c=brown:a=1,lowpass=f=700,afade=t=out:st=0.02:d=0.32,volume=3[n];sine=f=70:d=0.35,afade=t=out:st=0:d=0.3,volume=2[s];[n][s]amix=inputs=2:normalize=0', 0.35],
  kick: ['anoisesrc=d=0.5:c=brown:a=1,lowpass=f=450,afade=t=out:st=0.03:d=0.45,volume=3.5[n];sine=f=52:d=0.5,afade=t=out:st=0:d=0.45,volume=2.5[s];[n][s]amix=inputs=2:normalize=0', 0.5],
  impact: ['anoisesrc=d=0.9:c=brown:a=1,lowpass=f=900,afade=t=out:st=0.05:d=0.85,volume=3[n];sine=f=45:d=0.9,afade=t=out:st=0:d=0.8,volume=2.5[s];[n][s]amix=inputs=2:normalize=0', 0.9],
  whoosh: ['anoisesrc=d=0.7:c=pink:a=0.9,highpass=f=500,lowpass=f=4000,afade=t=in:st=0:d=0.3,afade=t=out:st=0.32:d=0.38,volume=4', 0.7],
  sword: ["aevalsrc='(sin(2*PI*2400*t)+0.7*sin(2*PI*3730*t)+0.5*sin(2*PI*5230*t)+0.3*sin(2*PI*6810*t))*exp(-5*t)*0.35':d=1.4:s=44100[r];anoisesrc=d=0.08:c=white:a=0.8,highpass=f=2000[n];[r][n]amix=inputs=2:normalize=0", 1.4],
  explosion: ['anoisesrc=d=2.8:c=brown:a=1,lowpass=f=380,afade=t=out:st=0.15:d=2.6,volume=5[n];sine=f=38:d=2,afade=t=out:st=0:d=1.9,volume=2[s];[n][s]amix=inputs=2:normalize=0', 2.8],
  gunshot: ['anoisesrc=d=0.6:c=white:a=1,highpass=f=300,afade=t=out:st=0.01:d=0.55,volume=2.5[n];sine=f=90:d=0.25,afade=t=out:st=0:d=0.2,volume=2[s];[n][s]amix=inputs=2:normalize=0', 0.6],
  magic: ["aevalsrc='0.25*(sin(2*PI*(300+900*t)*t)+0.6*sin(2*PI*(600+1500*t)*t))*min(1,t*5)*exp(-0.9*t)':d=1.8:s=44100,volume=2.5", 1.8],
  thunder: ['anoisesrc=d=4:c=brown:a=1,lowpass=f=220,afade=t=in:st=0:d=0.15,afade=t=out:st=0.6:d=3.4,volume=6', 4],
  rain: ['anoisesrc=d=6:c=pink:a=0.35,highpass=f=900,lowpass=f=7000,afade=t=in:st=0:d=0.8,afade=t=out:st=5:d=1,volume=5', 6],
  wind: ['anoisesrc=d=5:c=brown:a=0.7,bandpass=f=420:w=380,tremolo=f=0.4:d=0.6,afade=t=in:st=0:d=1,afade=t=out:st=3.8:d=1.2,volume=40', 5],
  footsteps: ["aevalsrc='0.9*sin(2*PI*85*t)*exp(-28*mod(t,0.48))+0.15*sin(2*PI*1900*t)*exp(-90*mod(t,0.48))':d=2.4:s=44100", 2.4],
  heartbeat: ["aevalsrc='sin(2*PI*55*t)*(exp(-25*mod(t,0.9))+0.8*exp(-25*mod(t-0.22,0.9))*gte(mod(t,0.9),0.22))':d=2.7:s=44100,volume=2", 2.7],
};

async function makeSfx(name, outWav) {
  const s = SFX[name];
  if (!s) throw new Error(`Unknown sound effect "${name}".`);
  if (fs.existsSync(outWav)) return outWav;
  fs.mkdirSync(path.dirname(outWav), { recursive: true });
  const graph = `${s[0]},aresample=44100,aformat=channel_layouts=stereo,alimiter=limit=0.8:attack=1:release=30:level=false[o]`;
  await ffmpeg(['-filter_complex', graph, '-map', '[o]', '-t', String(s[1]), outWav]);
  return outWav;
}

/** Speech for one character: a Windows voice, then a pitch change (same speed) so characters sound different. */
async function speakAs(text, outWav, { voice = '', rate = 0, pitch = 1 } = {}) {
  const p = Math.max(0.6, Math.min(1.6, Number(pitch) || 1));
  if (Math.abs(p - 1) < 0.01) return speak(text, outWav, { voice, rate });
  const raw = outWav.replace(/\.wav$/i, '-raw.wav');
  await speak(text, raw, { voice, rate });
  await ffmpeg(['-i', raw, '-af', `aresample=44100,asetrate=${Math.round(44100 * p)},aresample=44100,atempo=${(1 / p).toFixed(4)}`, outWav]);
  fs.rmSync(raw, { force: true });
  return outWav;
}

/**
 * One shot's sound: narration and dialogue lines one after another, sound effects on top.
 * parts: [{ wav, text, speaker }], sfx: [{ wav, at }]. Returns { file, dur, subs: [{start, end, text}] }.
 */
async function mixShotAudio({ parts = [], sfx = [], minDur = 0, out }) {
  const items = [];
  const subs = [];
  let t = 0.15;
  for (const p of parts) {
    const d = await duration(p.wav);
    items.push({ wav: p.wav, at: t });
    subs.push({ start: t, end: t + d, text: p.speaker && !/^narrator$/i.test(p.speaker) ? `${p.speaker}: ${p.text}` : p.text });
    t += d + 0.25;
  }
  let end = t;
  for (const s of sfx) {
    items.push({ wav: s.wav, at: s.at, vol: s.vol || 0.8 });
    end = Math.max(end, s.at + (await duration(s.wav)));
  }
  const dur = Math.max(end, minDur);
  if (!items.length) return { file: null, dur: 0, subs };
  const inputs = items.flatMap((x) => ['-i', x.wav]);
  const chains = items.map((x, i) => `[${i}:a]aresample=44100,aformat=channel_layouts=stereo,volume=${x.vol || 1},adelay=${Math.round(x.at * 1000)}|${Math.round(x.at * 1000)}[a${i}]`);
  const graph = `${chains.join(';')};${items.map((_, i) => `[a${i}]`).join('')}amix=inputs=${items.length}:normalize=0:duration=longest,apad,atrim=0:${dur.toFixed(2)}[o]`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[o]', '-ar', '44100', out]);
  return { file: out, dur, subs };
}

/** Last frame of a clip as a picture (the start of the next part of a long shot). */
async function lastFrame(clip, outPng) {
  await ffmpeg(['-sseof', '-0.25', '-i', clip, '-update', '1', '-frames:v', '1', outPng]);
  if (!fs.existsSync(outPng)) await ffmpeg(['-i', clip, '-vf', 'reverse', '-frames:v', '1', outPng]);
  return outPng;
}

/** Joins the parts of a long shot; parts after the first drop their first frame (it repeats the last one). */
async function joinClips(files, out, { audio = false } = {}) {
  if (files.length === 1) {
    fs.copyFileSync(files[0], out);
    return out;
  }
  const inputs = files.flatMap((f) => ['-i', f]);
  const chains = files.map((_, i) => `[${i}:v]${i ? 'trim=start_frame=1,setpts=PTS-STARTPTS,' : ''}setsar=1[v${i}]`);
  // models that make sound (MiniMax H3): the parts' sound tracks are joined too
  const withSound = audio && (await Promise.all(files.map(hasAudio))).every(Boolean);
  if (withSound) {
    const achains = files.map((_, i) => `[${i}:a]aresample=44100,asetpts=PTS-STARTPTS[a${i}]`);
    await ffmpeg([...inputs, '-filter_complex', `${chains.join(';')};${achains.join(';')};${files.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${files.length}:v=1:a=1[v][a]`, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', out]);
    return out;
  }
  await ffmpeg([...inputs, '-filter_complex', `${chains.join(';')};${files.map((_, i) => `[v${i}]`).join('')}concat=n=${files.length}:v=1:a=0[v]`, '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', out]);
  return out;
}

// ------------------------------------------------------------------ PDF (manga / comics)
async function pdfPages(pdfFile, outDir, { maxPages = 60, width = 1400, onPage = () => {} } = {}) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(fs.readFileSync(pdfFile), 'application/pdf');
  const n = Math.min(doc.countPages(), maxPages);
  fs.mkdirSync(outDir, { recursive: true });
  const files = [];
  for (let i = 0; i < n; i++) {
    const page = doc.loadPage(i);
    const [x0, , x1] = page.getBounds();
    const s = width / Math.max(1, x1 - x0);
    const pix = page.toPixmap(mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceRGB, false, true);
    const f = path.join(outDir, `page-${String(i + 1).padStart(3, '0')}.png`);
    fs.writeFileSync(f, pix.asPNG());
    files.push(f);
    onPage(i + 1, n);
  }
  return { pages: files, total: doc.countPages() };
}

// ------------------------------------------------------------------ voice-over (Windows voices)
function ps(script) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop() || `PowerShell exit ${code}`))));
    p.on('error', reject);
  });
}

async function voices() {
  try {
    const out = await ps('Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name + "|" + $_.VoiceInfo.Gender + "|" + $_.VoiceInfo.Culture }');
    return out.split(/\r?\n/).filter(Boolean).map((l) => {
      const [name, gender, culture] = l.split('|');
      return { id: name, label: `${name.replace(/^Microsoft /, '').replace(/ Desktop$/, '')} (${gender}, ${culture})` };
    });
  } catch (_) {
    return [];
  }
}

/** Speaks text to a .wav file with a Windows voice; rate -5…5. */
async function speak(text, outWav, { voice = '', rate = 0 } = {}) {
  const txt = path.join(os.tmpdir(), `cc-tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);
  fs.writeFileSync(txt, String(text), 'utf8');
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  try {
    await ps(`Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${voice ? `try { $s.SelectVoice(${q(voice)}) } catch {}; ` : ''}$s.Rate = ${Math.max(-10, Math.min(10, Number(rate) || 0))}; $s.SetOutputToWaveFile(${q(outWav)}); $s.Speak([IO.File]::ReadAllText(${q(txt)}, [Text.Encoding]::UTF8)); $s.Dispose()`);
  } finally {
    fs.rmSync(txt, { force: true });
  }
  return outWav;
}

// ------------------------------------------------------------------ assembly
const srtTime = (t) => {
  const ms = Math.round(t * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};

/** Subtitle lines: long narration split into ~2-line chunks spread over the shot. */
function buildSrt(segments) {
  let n = 0;
  const out = [];
  for (const s of segments) {
    if (s.subs && s.subs.length) {
      // timed lines (dialogue): each line on screen while it is spoken
      for (const l of s.subs) {
        const words = l.text.split(/\s+/);
        const chunks = [];
        for (let i = 0; i < words.length; i += 14) chunks.push(words.slice(i, i + 14).join(' '));
        const span = (l.end - l.start) / chunks.length;
        chunks.forEach((c, i) => out.push(`${++n}\n${srtTime(s.start + l.start + i * span)} --> ${srtTime(Math.min(s.start + s.dur, s.start + l.start + (i + 1) * span))}\n${c}\n`));
      }
      continue;
    }
    if (!s.narration) continue;
    const words = s.narration.split(/\s+/);
    const chunks = [];
    for (let i = 0; i < words.length; i += 12) chunks.push(words.slice(i, i + 12).join(' '));
    const span = (s.voiceDur || s.dur) / chunks.length;
    chunks.forEach((c, i) => out.push(`${++n}\n${srtTime(s.start + i * span + 0.05)} --> ${srtTime(Math.min(s.start + s.dur, s.start + (i + 1) * span))}\n${c}\n`));
  }
  return out.join('\n');
}

/**
 * Joins the shots into one video.
 * shots: [{ file?: clip.mp4, image?: picture (motion shot), seconds, narration, voiceWav? }]
 */
async function assemble({ shots, out, width = 1280, height = 720, fps = 24, music = null, musicVolume = 0.15, subtitles = true, work }, { onStage = () => {} } = {}) {
  fs.mkdirSync(work, { recursive: true });
  const W = Math.round(width / 2) * 2;
  const H = Math.round(height / 2) * 2;
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p`;
  const segs = [];
  let t = 0;
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    onStage(`Preparing shot ${i + 1} of ${shots.length}`);
    const voiceDur = s.voiceWav ? await duration(s.voiceWav) : 0;
    const clipDur = s.file ? await duration(s.file) : 0;
    const dur = Math.max(s.file ? clipDur : Number(s.seconds) || 4, voiceDur ? voiceDur + 0.4 : 0, 1);
    const seg = path.join(work, `seg-${String(i).padStart(3, '0')}.mp4`);
    const audioIn = s.voiceWav ? ['-i', s.voiceWav] : ['-f', 'lavfi', '-t', String(dur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100'];
    let vin;
    let vf;
    if (s.file) {
      vin = ['-i', s.file];
      // hold the last frame if the narration is longer than the clip
      vf = `${fit}${dur > clipDur + 0.05 ? `,tpad=stop_mode=clone:stop_duration=${(dur - clipDur).toFixed(2)}` : ''}`;
    } else {
      // motion shot: slow push-in (alternating direction) over the picture
      const frames = Math.ceil(dur * fps);
      const zin = i % 2 === 0;
      vin = ['-loop', '1', '-framerate', String(fps), '-i', s.image];
      // fights: quick punch-in and camera shake; everything else: slow push-in (alternating direction)
      const fight = s.action === 'fight';
      const z = fight ? `min(1.08+0.22*on/${frames},1.3)` : zin ? `min(1+0.12*on/${frames},1.12)` : `max(1.12-0.12*on/${frames},1)`;
      const shake = fight ? `+${Math.round(W * 0.012)}*sin(on*1.9)*exp(-mod(on,${Math.round(fps * 0.8)})/6)` : '';
      // the picture sits on a blurred, enlarged copy of itself (no black bars for tall manga pages)
      vf = `split[pa][pb];[pa]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},boxblur=30:2[pbg];[pb]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=decrease[pfg];[pbg][pfg]overlay=(W-w)/2:(H-h)/2,zoompan=z='${z}':x='iw/2-(iw/zoom/2)${shake}':y='ih/2-(ih/zoom/2)${shake.replace('sin', 'cos')}':d=1:s=${W}x${H}:fps=${fps},setsar=1,format=yuv420p`;
    }
    // the clip's own sound (models such as MiniMax H3 make it): kept, and lowered under narration / dialogue
    const clipSound = s.file && s.keepAudio && (await hasAudio(s.file));
    const base = s.modelAudioVolume != null && Number.isFinite(Number(s.modelAudioVolume)) ? Number(s.modelAudioVolume) : 1;
    const mv = Math.round(Math.max(0, Math.min(1, base)) * (s.voiceWav ? 0.45 : 1) * 100) / 100;
    const af = !clipSound ? '[1:a]aresample=44100,apad[a]'
      : s.voiceWav ? `[0:a]aresample=44100,volume=${mv}[ca];[1:a]aresample=44100[va];[ca][va]amix=inputs=2:duration=longest:normalize=0,apad[a]`
        : `[0:a]aresample=44100,volume=${mv},apad[a]`;
    await ffmpeg([...vin, ...audioIn, '-filter_complex', `[0:v]${vf}[v];${af}`, '-map', '[v]', '-map', '[a]', '-t', dur.toFixed(2), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2', seg], { cwd: work });
    segs.push({ file: seg, start: t, dur, voiceDur, narration: s.narration || '', subs: s.subs || null });
    t += dur;
  }
  onStage('Joining the shots');
  const list = path.join(work, 'list.txt');
  fs.writeFileSync(list, segs.map((s) => `file '${path.basename(s.file)}'`).join('\n'));
  const joined = path.join(work, 'joined.mp4');
  await ffmpeg(['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', 'joined.mp4'], { cwd: work });
  const srt = subtitles ? buildSrt(segs) : '';
  if (srt) fs.writeFileSync(path.join(work, 'subs.srt'), srt, 'utf8');
  const filters = [];
  const inputs = ['-i', 'joined.mp4'];
  let vmap = '0:v';
  let amap = '0:a';
  if (srt) {
    filters.push(`[0:v]subtitles=subs.srt:force_style='FontName=Segoe UI,FontSize=20,Outline=2,Shadow=0,MarginV=28'[v]`);
    vmap = '[v]';
  }
  if (music && fs.existsSync(music)) {
    inputs.push('-stream_loop', '-1', '-i', music);
    filters.push(`[1:a]volume=${Math.max(0, Math.min(1, Number(musicVolume) || 0.15))}[m];[0:a][m]amix=inputs=2:duration=first:dropout_transition=2[a]`);
    amap = '[a]';
  }
  onStage(srt || music ? 'Adding subtitles and music' : 'Finishing');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (filters.length) {
    await ffmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', vmap, '-map', amap, '-c:v', srt ? 'libx264' : 'copy', ...(srt ? ['-preset', 'veryfast', '-crf', '20'] : []), '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', path.resolve(out)], { cwd: work, onProgress: (s) => onStage(`Finishing · ${Math.round((s / t) * 100)}%`) });
  } else fs.copyFileSync(joined, out);
  return { file: out, seconds: Math.round(t * 10) / 10, shots: segs.length, subtitles: !!srt };
}

module.exports = {
  ffmpegPath, ffmpeg, duration, hasAudio, VIDEO_TYPES, detectVideoType, resolveVideoType, parseStoryboard, storyboard, enhanceShotPrompts, parseStoryboardFile, STORYBOARD_TEMPLATE, STORYBOARD_CSV, reviseStoryboard, shotLine,
  PANEL_QUESTION, STORY_SYSTEM, parsePanel, parseStoryPass, storyShots, sfxFor, autoCast, panelRects, SFX, makeSfx, speakAs, mixShotAudio, lastFrame, joinClips,
  pdfPages, voices, speak, buildSrt, assemble,
};
