'use strict';
// The Studio's apps: recipes from Freefield (https://github.com/neuregex/freefield, MIT, see freefield/LICENSE).
// An app is data only: the fields of its form, a ComfyUI workflow, where each field goes in it, and its model files.
// This file turns filled-in fields into a workflow that is ready to run. The rules are Freefield's (server/runner.ts).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE_TYPES = new Set(['image', 'video', 'audio']);
const base = (f) => String(f).split('/').pop();

let cache = null;
/** Every app, read once. @returns {{source:string, commit:string, apps:object[], byId:Map<string,object>}} */
function load() {
  if (!cache) {
    cache = JSON.parse(fs.readFileSync(path.join(__dirname, 'freefield', 'apps.json'), 'utf8'));
    cache.byId = new Map(cache.apps.map((a) => [a.id, a]));
  }
  return cache;
}
function get(id) {
  const a = load().byId.get(String(id));
  if (!a) throw new Error('This Studio app does not exist.');
  return a;
}

// ---- which version of an app, and where it can run
const KAGGLE_RAM = 30; // GB of memory on a free Kaggle machine
const COLAB_FILE = 8; // GB: the biggest model file a free Colab (12 GB of memory) loads without trouble

const hasLite = (app) => app.models.some((m) => !m.optional && m.lite);
/**
 * Does it run on a free 16 GB GPU? From Freefield's estimates, not measured here.
 * @returns {{level:'ok'|'slow'|'tight'|'big', version:'full'|'lite', ram:number, gb:number}}
 */
function fitOf(app) {
  const t = (app.tiers || {})['16'] || {};
  const of = (level, version) => ({ level, version, ram: Math.round((app.ram || {})[version] || 0), gb: ((app.gb || {})[version] || {}).whole || 0 });
  if (t.full === 'fits') return of('ok', 'full');
  if (t.lite === 'fits') return of('ok', 'lite');
  const version = t.lite === 'offload' ? 'lite' : t.full === 'offload' ? 'full' : null;
  if (!version) return of('big', hasLite(app) ? 'lite' : 'full');
  const ram = (app.ram || {})[version] || 0;
  return of(ram <= KAGGLE_RAM ? 'slow' : ram <= KAGGLE_RAM + 6 ? 'tight' : 'big', version);
}

/** The model files of a version: in "lite" some are smaller copies of the same model. */
function modelsOf(app, version) {
  return app.models.map(({ lite, ...m }) => (version === 'lite' && lite ? { ...m, repo: lite.repo, file: lite.file, gb: lite.gb, license: lite.license || m.license, gated: lite.gated != null ? lite.gated : lite.repo === m.repo && !!m.gated } : m));
}

// ---- the form's values
const bad = (input, why) => new Error(`${input.label}: ${why}`);

function picks(input, raw) {
  const list = Array.isArray(raw) ? raw : raw === '' || raw == null ? [] : [raw];
  const out = [];
  for (const r of list) {
    const hit = (input.options || []).find((o) => String(o.value) === String(r));
    if (!hit) throw bad(input, `“${r}” is not one of the choices.`);
    const v = String(hit.value);
    if (v && !out.includes(v)) out.push(v);
  }
  const max = input.multiple.max;
  if (max && out.length > max) throw bad(input, `choose at most ${max}.`);
  return out;
}

/** Defaults filled in, types and limits checked. Files stay paths. */
function resolveValues(app, values = {}) {
  const out = {};
  for (const input of app.inputs) {
    let v = values[input.id];
    const emptyCounts = input.type === 'select' && (!!input.multiple || (input.options || []).some((o) => o.value === ''));
    if (v == null || (v === '' && !emptyCounts)) v = input.default;
    if (input.type === 'seed' && (v === undefined || Number(v) < 0)) v = crypto.randomInt(0, 2 ** 47);
    if (FILE_TYPES.has(input.type)) {
      if (!v) throw bad(input, `add ${{ image: 'a picture', video: 'a clip', audio: 'a sound file' }[input.type]} first.`);
      out[input.id] = String(v);
      continue;
    }
    if (v === undefined) {
      if (input.required) throw bad(input, 'fill this in first.');
      continue;
    }
    if (['number', 'slider', 'seed'].includes(input.type)) {
      const n = Number(v);
      if (!Number.isFinite(n)) throw bad(input, 'a number is needed.');
      if (input.min !== undefined && n < input.min) throw bad(input, `${input.min} or more.`);
      if (input.max !== undefined && n > input.max) throw bad(input, `${input.max} or less.`);
      out[input.id] = input.type === 'seed' ? Math.trunc(n) : n;
    } else if (input.type === 'toggle') out[input.id] = v === true || v === 'true';
    else if (input.type === 'select') {
      if (input.multiple) out[input.id] = picks(input, v);
      else {
        const hit = (input.options || []).find((o) => String(o.value) === String(v));
        if (!hit) throw bad(input, `“${v}” is not one of the choices.`);
        out[input.id] = hit.value;
      }
    } else {
      const text = String(v).slice(0, 8000);
      if (input.required && !text.trim()) throw bad(input, 'fill this in first.');
      out[input.id] = text;
    }
  }
  return out;
}

const PLACE = /\{([a-z][a-z0-9_]*)\}/g;
/** A sentence with {fields} filled in; what an empty field leaves behind (double commas, spaces) is tidied. */
function renderTemplate(template, values) {
  return template
    .replace(PLACE, (_, k) => (values[k] === undefined ? '' : String(values[k])))
    .replace(/\s+,/g, ',')
    .replace(/,\s*,+/g, ',')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/,$/, '');
}

/**
 * A filled-in form → a workflow and the files it needs.
 * @param {object} o
 * @param {object} o.values                   resolveValues(); a file field holds the name the file has in ComfyUI
 * @param {string} [o.preset]
 * @param {'full'|'lite'} [o.version]
 */
function fill(app, { values, preset, version = 'full' }) {
  const graph = JSON.parse(JSON.stringify(app.graph));
  const models = modelsOf(app, version);
  const swap = new Map(app.models.map((m, i) => [base(m.file), base(models[i].file)]));
  const named = (v) => (typeof v === 'string' && swap.has(v) ? swap.get(v) : v);
  const put = (node, field, v) => {
    if (!graph[node]) throw new Error(`This app’s recipe is damaged (${app.id}: ${node}).`);
    graph[node].inputs[field] = v;
  };
  for (const n of Object.values(graph)) for (const [k, v] of Object.entries(n.inputs)) n.inputs[k] = named(v);
  const text = { ...values };
  for (const i of app.inputs) {
    if (!i.multiple || !Array.isArray(text[i.id])) continue;
    const m = i.multiple;
    text[i.id] = text[i.id].length ? `${m.prefix || ''}${text[i.id].join(m.join || ', ')}${m.suffix || ''}` : '';
  }
  const set = (s) => put(s.node, s.field, named(typeof s.value === 'string' && /\{[a-z][a-z0-9_]*\}/.test(s.value) ? renderTemplate(s.value, text) : s.value));
  for (const input of app.inputs) {
    const v = text[input.id];
    if (v === undefined) continue;
    for (const b of input.bind || []) put(b.node, b.field, b.template ? renderTemplate(b.template, text) : named(v));
    const chosen = input.type === 'select' && !input.multiple ? input.options.find((o) => o.value === v) : null;
    for (const s of (chosen && chosen.sets) || []) set(s);
  }
  if (preset) {
    const p = (app.presets || []).find((x) => x.id === preset);
    if (!p) throw new Error('That speed setting is not in this app.');
    p.sets.forEach(set);
  }
  // an app can list many small add-ons (one per effect): only the ones this workflow names are downloaded
  const used = new Set(Object.values(graph).flatMap((n) => Object.values(n.inputs).filter((v) => typeof v === 'string')));
  const files = models.filter((m) => used.has(base(m.file))).map((m) => ({ name: base(m.file), dir: m.dir, repo: m.repo, file: m.file, gb: m.gb, gated: !!m.gated, license: m.license }));
  return { graph, files: [...new Map(files.map((f) => [`${f.dir}/${f.name}`, f])).values()] };
}

/** The apps that answer to some words, best first. For Chat and Code. */
function find(query, max = 8) {
  const stop = new Set(['a', 'an', 'the', 'of', 'to', 'my', 'me', 'with', 'and', 'in', 'on', 'for', 'this', 'that', 'it', 'from', 'your', 'make', 'app', 'studio']);
  const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !stop.has(w)).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w));
  const q = [...new Set(words(query))];
  const phrase = String(query || '').toLowerCase().trim();
  const has = (list, w) => list.some((x) => x === w || (w.length > 3 && x.startsWith(w)));
  return load().apps.map((a) => {
    const name = words(`${a.name} ${a.id}`);
    const line = words(a.tagline);
    const rest = words(a.summary);
    let s = phrase === a.id || phrase === a.name.toLowerCase() ? 100 : 0;
    for (const w of q) s += has(name, w) ? 5 : has(line, w) ? 2 : has(rest, w) ? 1 : 0;
    return { a, s };
  }).filter((x) => x.s > 0).sort((x, y) => y.s - x.s || x.a.name.length - y.a.name.length).slice(0, max).map((x) => x.a);
}

/** An app as the window shows it (without the workflow). */
function card(app) {
  const { graph, inputs, models, tiers, ram, gb, presets, ...rest } = app;
  const list = (version) => modelsOf(app, version).map((m) => ({ name: base(m.file), repo: m.repo, file: m.file, dir: m.dir, gb: m.gb, gated: !!m.gated, license: m.license || '', optional: !!m.optional }));
  return {
    ...rest,
    inputs: inputs.map(({ bind, options, ...i }) => ({ ...i, ...(options ? { options: options.map((o) => ({ value: o.value, label: o.label })) } : {}) })),
    presets: (presets || []).map((p) => ({ id: p.id, label: p.label })),
    models: list('full'), lite: hasLite(app) ? list('lite') : null,
    size: { full: ((gb || {}).full || {}).whole || 0, lite: ((gb || {}).lite || {}).whole || 0 }, ram,
    fit: fitOf(app),
  };
}

module.exports = { FILE_TYPES, KAGGLE_RAM, COLAB_FILE, load, get, fitOf, modelsOf, resolveValues, renderTemplate, fill, find, card };
