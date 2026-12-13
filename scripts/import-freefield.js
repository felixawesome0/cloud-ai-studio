'use strict';
// Copies the app recipes of Freefield (https://github.com/neuregex/freefield, MIT) into this project as data:
//   node scripts/import-freefield.js <folder of a Freefield checkout>
// Makes src/main/freefield/{apps.json,LICENSE} and the example pictures in src/renderer/studio/. None of its code runs here.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FROM = path.resolve(process.argv[2] || '');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'src', 'main', 'freefield');
const PICS = path.join(ROOT, 'src', 'renderer', 'studio');

// Not copied: the three apps that put one person's face or body in another person's picture or clip, and two self-tests.
const LEFT_OUT = new Set(['face-swap', 'character-swap', 'recast', 'smoke', 'smoke-invert']);

const git = (args, o = {}) => execFileSync('git', ['-C', FROM, ...args], { maxBuffer: 64 * 1024 * 1024, ...o });
const show = (file) => git(['show', `HEAD:${file}`]);
const json = (file) => JSON.parse(show(file).toString('utf8'));
const safe = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

const lite = json('lite/variants.json').variants;
const fit = new Map(json('docs/vram-map.json').apps.map((a) => [a.id, a]));
const examples = json('web/examples/index.json').apps;
const taglines = Object.fromEntries([...show('web/js/catalog.js').toString('utf8').matchAll(/^  "?([a-z0-9-]+)"?: \["((?:[^"\\]|\\.)+)", "/gm)].map((m) => [m[1], m[2]]));

fs.rmSync(DATA, { recursive: true, force: true });
fs.rmSync(PICS, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

/** Copies one example file and returns its address inside the window. */
function pic(src, to) {
  if (!src) return undefined;
  const rel = `${to}${path.extname(src)}`;
  const dest = path.join(PICS, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, show(`web/${src}`));
  return `studio/${rel}`;
}

const apps = [];
for (const id of git(['ls-tree', '--name-only', 'HEAD:apps']).toString().split('\n').filter(Boolean).sort()) {
  if (LEFT_OUT.has(id)) continue;
  const m = json(`apps/${id}/app.json`);
  const graph = json(`apps/${id}/${m.workflow || 'workflow.api.json'}`);
  for (const n of Object.values(graph)) delete n._meta;
  const ex = examples[id];
  const f = fit.get(id) || {};
  const example = ex && {
    type: ex.type,
    card: pic(ex.card, `${id}/card`),
    poster: pic(ex.poster, `${id}/poster`),
    values: ex.values,
    inputs: (ex.inputs || []).filter((i) => i.src).map((i) => ({ id: i.id, type: i.type, src: pic(i.src, `${id}/in-${safe(i.id)}`) })),
    seconds: ex.seconds,
    gpu: String(ex.gpu || '').split(',')[0],
    options: ex.options && Object.fromEntries(Object.entries(ex.options).map(([input, list]) => [input, Object.fromEntries(Object.entries(list).map(([v, o], i) => [v, { card: pic(o.card, `${id}/${safe(input)}-${i}`), poster: pic(o.poster, `${id}/${safe(input)}-${i}-p`) }]))])),
  };
  apps.push({
    id, name: m.name, section: m.section, tagline: taglines[id], summary: m.summary, status: m.status, modes: m.modes, modeLabel: m.mode_label,
    inputs: m.inputs, presets: m.presets, outputs: m.outputs, credits: m.credits, notes: m.notes, nodes: m.custom_nodes,
    models: m.models.map((x) => ({ ...x, lite: lite[path.posix.basename(x.file)] })),
    ram: f.ram_gb, tiers: f.tiers, gb: f.versions && Object.fromEntries(Object.entries(f.versions).map(([k, v]) => [k, { whole: v.whole_gb, peak: v.largest_phase_gb }])),
    example, graph,
  });
}
fs.writeFileSync(path.join(DATA, 'apps.json'), JSON.stringify({ source: 'https://github.com/neuregex/freefield', commit: git(['rev-parse', 'HEAD']).toString().trim(), apps }));
fs.writeFileSync(path.join(DATA, 'LICENSE'), show('LICENSE'));
console.log(`${apps.length} apps`);
