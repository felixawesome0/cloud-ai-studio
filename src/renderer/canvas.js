'use strict';
// Canvas: a whiteboard for diagrams, mind maps and plans. Boxes, ellipses, sticky notes, text, arrows that
// stay attached to shapes, freehand drawing; pan (Space / middle mouse) and zoom (wheel); undo / redo;
// export to SVG or PNG; and "✨ Generate": the chat model draws a diagram from a description.
// Boards are saved in <data folder>\Canvas. Shares globals with app.js: el, $, cc, act, toast, chat, chatModels.

const SVGNS = 'http://www.w3.org/2000/svg';
const CV = { board: null, boards: [], tool: 'select', sel: null, undo: [], redo: [], saveT: null, svg: null, world: null, drag: null, space: false };
const FILLS = ['#ede9fe', '#dbeafe', '#dcfce7', '#fef3c7', '#fee2e2', '#ffffff', '#1e1b4b'];
const svgEl = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v));
  for (const c of kids) n.append(c);
  return n;
};
const uid = () => Math.random().toString(36).slice(2, 9);

// ------------------------------------------------------------ geometry
function center(s) {
  return { x: s.x + s.w / 2, y: s.y + s.h / 2 };
}
/** Where the line from the shape's centre towards (tx, ty) leaves the shape. */
function edgePoint(s, tx, ty) {
  const c = center(s);
  const dx = tx - c.x;
  const dy = ty - c.y;
  if (!dx && !dy) return c;
  if (s.type === 'ellipse') {
    const a = s.w / 2;
    const b = s.h / 2;
    const t = 1 / Math.sqrt((dx * dx) / (a * a) + (dy * dy) / (b * b));
    return { x: c.x + dx * t, y: c.y + dy * t };
  }
  const t = Math.min(Math.abs(s.w / 2 / (dx || 1e-9)), Math.abs(s.h / 2 / (dy || 1e-9)));
  return { x: c.x + dx * t, y: c.y + dy * t };
}
/** Text split into lines that fit a width (about 7.4 px per character at 14 px). */
function wrap(text, width, size = 14) {
  const per = Math.max(4, Math.floor(width / (size * 0.53)));
  const out = [];
  for (const para of String(text || '').split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/)) {
      if (!w) continue;
      if ((line + ' ' + w).trim().length > per && line) {
        out.push(line);
        line = w;
      } else line = line ? `${line} ${w}` : w;
    }
    out.push(line);
  }
  return out;
}

// ------------------------------------------------------------ board state
function snapshot() {
  return JSON.stringify({ shapes: CV.board.shapes, edges: CV.board.edges });
}
function pushUndo() {
  CV.undo.push(snapshot());
  if (CV.undo.length > 60) CV.undo.shift();
  CV.redo = [];
}
function restore(json) {
  const j = JSON.parse(json);
  CV.board.shapes = j.shapes;
  CV.board.edges = j.edges;
  CV.sel = null;
  cvRender();
  scheduleSave();
}
function scheduleSave() {
  clearTimeout(CV.saveT);
  CV.saveT = setTimeout(() => cc.canvasSave(CV.board.id, CV.board).catch((e) => toast(`Couldn't save the board: ${e.message}`, true)), 600);
}
const shapeAt = (id) => CV.board.shapes.find((s) => s.id === id);

// ------------------------------------------------------------ drawing
function cvRender() {
  if (!CV.world) return;
  const b = CV.board;
  const v = b.view;
  CV.world.setAttribute('transform', `translate(${v.x} ${v.y}) scale(${v.z})`);
  const edges = b.edges.map((e) => {
    const a = shapeAt(e.from);
    const c = shapeAt(e.to);
    if (!a || !c) return null;
    const p1 = edgePoint(a, center(c).x, center(c).y);
    const p2 = edgePoint(c, center(a).x, center(a).y);
    const g = svgEl('g', { 'data-edge': e.id, class: `cv-edge${CV.sel === e.id ? ' sel' : ''}` },
      svgEl('line', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, class: 'cv-hit' }),
      svgEl('line', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, 'marker-end': 'url(#cv-arrow)', class: 'cv-line' }));
    if (e.label) {
      const t = svgEl('text', { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 - 6, class: 'cv-elabel', 'text-anchor': 'middle' });
      t.textContent = e.label;
      g.append(t);
    }
    return g;
  }).filter(Boolean);
  const shapes = b.shapes.map((s) => {
    const g = svgEl('g', { 'data-shape': s.id, class: `cv-shape cv-${s.type}${CV.sel === s.id ? ' sel' : ''}` });
    const fill = s.fill || (s.type === 'note' ? '#fef3c7' : s.type === 'text' || s.type === 'pen' ? 'none' : '#ede9fe');
    const dark = fill === '#1e1b4b';
    if (s.type === 'rect' || s.type === 'note') g.append(svgEl('rect', { x: s.x, y: s.y, width: s.w, height: s.h, rx: s.type === 'note' ? 4 : 12, fill, class: 'cv-body' }));
    else if (s.type === 'ellipse') g.append(svgEl('ellipse', { cx: s.x + s.w / 2, cy: s.y + s.h / 2, rx: s.w / 2, ry: s.h / 2, fill, class: 'cv-body' }));
    else if (s.type === 'pen') g.append(svgEl('path', { d: (s.points || []).map((p, i) => `${i ? 'L' : 'M'}${s.x + p[0]} ${s.y + p[1]}`).join(' '), class: 'cv-pen', fill: 'none' }));
    else if (s.type === 'text') g.append(svgEl('rect', { x: s.x, y: s.y, width: s.w, height: s.h, fill: 'transparent', class: 'cv-textbox' }));
    if (s.text && s.type !== 'pen') {
      const size = s.size || (s.type === 'text' ? 18 : 14);
      const lines = wrap(s.text, s.w - 16, size);
      const lh = size * 1.3;
      const top = s.y + s.h / 2 - ((lines.length - 1) * lh) / 2;
      const t = svgEl('text', { x: s.x + s.w / 2, y: top, 'text-anchor': 'middle', 'dominant-baseline': 'middle', class: 'cv-text', 'font-size': size, 'font-weight': s.bold ? 700 : 500, fill: dark ? '#ffffff' : '#1e1b4b' });
      lines.forEach((l, i) => {
        const ts = svgEl('tspan', { x: s.x + s.w / 2, dy: i ? lh : 0 });
        ts.textContent = l;
        t.append(ts);
      });
      g.append(t);
    }
    if (CV.sel === s.id) g.append(svgEl('rect', { x: s.x + s.w - 6, y: s.y + s.h - 6, width: 12, height: 12, class: 'cv-handle', 'data-handle': s.id }));
    return g;
  });
  CV.world.replaceChildren(...edges, ...shapes);
  if (CV.drag && CV.drag.kind === 'arrow' && CV.drag.to) {
    const a = shapeAt(CV.drag.from);
    if (a) {
      const p1 = center(a);
      CV.world.append(svgEl('line', { x1: p1.x, y1: p1.y, x2: CV.drag.to.x, y2: CV.drag.to.y, class: 'cv-line cv-ghost', 'marker-end': 'url(#cv-arrow)' }));
    }
  }
  drawSelectionBar();
}

function toWorld(ev) {
  const r = CV.svg.getBoundingClientRect();
  const v = CV.board.view;
  return { x: (ev.clientX - r.left - v.x) / v.z, y: (ev.clientY - r.top - v.y) / v.z };
}
const targetShape = (ev) => {
  const g = ev.target.closest && ev.target.closest('[data-shape]');
  return g ? shapeAt(g.dataset.shape) : null;
};

// ------------------------------------------------------------ pointer and keys
function onDown(ev) {
  if (!CV.board) return;
  CV.svg.setPointerCapture(ev.pointerId);
  const p = toWorld(ev);
  if (ev.button === 1 || CV.space || CV.tool === 'hand' || (ev.button === 0 && CV.tool === 'select' && !targetShape(ev) && !ev.target.closest('[data-edge]') && ev.altKey)) {
    CV.drag = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, vx: CV.board.view.x, vy: CV.board.view.y };
    return;
  }
  const handle = ev.target.dataset && ev.target.dataset.handle;
  if (handle) {
    pushUndo();
    CV.drag = { kind: 'resize', id: handle };
    return;
  }
  const hit = targetShape(ev);
  if (CV.tool === 'select') {
    const edge = ev.target.closest && ev.target.closest('[data-edge]');
    if (hit) {
      CV.sel = hit.id;
      pushUndo();
      CV.drag = { kind: 'move', id: hit.id, dx: p.x - hit.x, dy: p.y - hit.y, moved: false };
    } else if (edge) CV.sel = edge.dataset.edge;
    else {
      CV.sel = null;
      CV.drag = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, vx: CV.board.view.x, vy: CV.board.view.y };
    }
    return cvRender();
  }
  if (CV.tool === 'arrow') {
    if (hit) CV.drag = { kind: 'arrow', from: hit.id, to: p };
    return;
  }
  pushUndo();
  const s = { id: uid(), type: CV.tool, x: p.x, y: p.y, w: 1, h: 1, text: CV.tool === 'text' ? 'Text' : CV.tool === 'note' ? 'Note' : '' };
  if (CV.tool === 'pen') s.points = [[0, 0]];
  CV.board.shapes.push(s);
  CV.sel = s.id;
  CV.drag = { kind: CV.tool === 'pen' ? 'pen' : 'create', id: s.id, ox: p.x, oy: p.y };
  cvRender();
}

function onMove(ev) {
  const d = CV.drag;
  if (!d) return;
  const p = toWorld(ev);
  if (d.kind === 'pan') {
    CV.board.view.x = d.vx + (ev.clientX - d.sx);
    CV.board.view.y = d.vy + (ev.clientY - d.sy);
  } else if (d.kind === 'move') {
    const s = shapeAt(d.id);
    s.x = Math.round(p.x - d.dx);
    s.y = Math.round(p.y - d.dy);
    d.moved = true;
  } else if (d.kind === 'resize') {
    const s = shapeAt(d.id);
    s.w = Math.max(30, Math.round(p.x - s.x));
    s.h = Math.max(24, Math.round(p.y - s.y));
  } else if (d.kind === 'create') {
    const s = shapeAt(d.id);
    s.x = Math.min(d.ox, p.x);
    s.y = Math.min(d.oy, p.y);
    s.w = Math.abs(p.x - d.ox);
    s.h = Math.abs(p.y - d.oy);
  } else if (d.kind === 'pen') {
    const s = shapeAt(d.id);
    s.points.push([p.x - s.x, p.y - s.y]);
  } else if (d.kind === 'arrow') d.to = p;
  cvRender();
}

function onUp(ev) {
  const d = CV.drag;
  CV.drag = null;
  if (!d) return;
  if (d.kind === 'create') {
    const s = shapeAt(d.id);
    if (s.w < 12 && s.h < 12) {
      const def = { rect: [160, 80], ellipse: [150, 90], note: [170, 130], text: [180, 40] }[s.type] || [160, 80];
      s.w = def[0];
      s.h = def[1];
      s.x -= def[0] / 2;
      s.y -= def[1] / 2;
    }
    CV.tool = s.type === 'text' || s.type === 'note' ? 'select' : CV.tool;
    if (s.type === 'text' || s.type === 'note') setTimeout(() => editText(s), 0);
    drawToolbar();
  } else if (d.kind === 'pen') {
    const s = shapeAt(d.id);
    const xs = s.points.map((q) => q[0]);
    const ys = s.points.map((q) => q[1]);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    s.points = s.points.map((q) => [q[0] - minX, q[1] - minY]);
    s.x += minX;
    s.y += minY;
    s.w = Math.max(4, Math.max(...xs) - minX);
    s.h = Math.max(4, Math.max(...ys) - minY);
  } else if (d.kind === 'arrow') {
    const hit = document.elementFromPoint(ev.clientX, ev.clientY);
    const g = hit && hit.closest && hit.closest('[data-shape]');
    if (g && g.dataset.shape !== d.from) {
      pushUndo();
      CV.board.edges.push({ id: uid(), from: d.from, to: g.dataset.shape, label: '' });
    }
  } else if (d.kind === 'move' && !d.moved) CV.undo.pop();
  cvRender();
  scheduleSave();
}

function onWheel(ev) {
  ev.preventDefault();
  const r = CV.svg.getBoundingClientRect();
  const v = CV.board.view;
  const mx = ev.clientX - r.left;
  const my = ev.clientY - r.top;
  const z = Math.max(0.2, Math.min(4, v.z * (ev.deltaY < 0 ? 1.1 : 1 / 1.1)));
  v.x = mx - ((mx - v.x) * z) / v.z;
  v.y = my - ((my - v.y) * z) / v.z;
  v.z = z;
  cvRender();
  scheduleSave();
}

function onKey(ev) {
  if (mainPage !== 'canvas' || !CV.board || /input|textarea|select/i.test((document.activeElement || {}).tagName || '')) return;
  if (ev.code === 'Space') {
    CV.space = ev.type === 'keydown';
    return;
  }
  if (ev.type !== 'keydown') return;
  const k = ev.key.toLowerCase();
  if ((ev.ctrlKey || ev.metaKey) && k === 'z') {
    ev.preventDefault();
    if (ev.shiftKey) return redoIt();
    return undoIt();
  }
  if ((ev.ctrlKey || ev.metaKey) && k === 'y') return redoIt();
  if ((k === 'delete' || k === 'backspace') && CV.sel) return deleteSel();
  if ((ev.ctrlKey || ev.metaKey) && k === 'd' && CV.sel) {
    ev.preventDefault();
    return duplicateSel();
  }
  const tools = { v: 'select', r: 'rect', o: 'ellipse', n: 'note', t: 'text', a: 'arrow', p: 'pen', h: 'hand' };
  if (!ev.ctrlKey && tools[k]) {
    CV.tool = tools[k];
    drawToolbar();
  }
}
function undoIt() {
  if (!CV.undo.length) return;
  CV.redo.push(snapshot());
  restore(CV.undo.pop());
}
function redoIt() {
  if (!CV.redo.length) return;
  CV.undo.push(snapshot());
  restore(CV.redo.pop());
}
function deleteSel() {
  pushUndo();
  CV.board.shapes = CV.board.shapes.filter((s) => s.id !== CV.sel);
  CV.board.edges = CV.board.edges.filter((e) => e.id !== CV.sel && e.from !== CV.sel && e.to !== CV.sel);
  CV.sel = null;
  cvRender();
  scheduleSave();
}
function duplicateSel() {
  const s = shapeAt(CV.sel);
  if (!s) return;
  pushUndo();
  const c = { ...JSON.parse(JSON.stringify(s)), id: uid(), x: s.x + 24, y: s.y + 24 };
  CV.board.shapes.push(c);
  CV.sel = c.id;
  cvRender();
  scheduleSave();
}

/** Double-click: type into a shape (or an arrow's label). */
function editText(s) {
  const r = CV.svg.getBoundingClientRect();
  const v = CV.board.view;
  const isEdge = !s.type;
  const at = isEdge ? (() => {
    const a = shapeAt(s.from);
    const b = shapeAt(s.to);
    return { x: (center(a).x + center(b).x) / 2 - 80, y: (center(a).y + center(b).y) / 2 - 16, w: 160, h: 32 };
  })() : s;
  const ta = el('textarea', { class: 'cv-edit', spellcheck: 'true' });
  ta.value = isEdge ? s.label || '' : s.text || '';
  Object.assign(ta.style, { left: `${r.left + v.x + at.x * v.z}px`, top: `${r.top + v.y + at.y * v.z}px`, width: `${Math.max(80, at.w * v.z)}px`, height: `${Math.max(32, at.h * v.z)}px`, fontSize: `${Math.max(11, 14 * v.z)}px` });
  const done = () => {
    pushUndo();
    if (isEdge) s.label = ta.value.trim();
    else s.text = ta.value;
    ta.remove();
    cvRender();
    scheduleSave();
  };
  ta.addEventListener('blur', done);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || isEdge))) {
      e.preventDefault();
      ta.blur();
    }
  });
  document.body.append(ta);
  ta.focus();
  ta.select();
}

// ------------------------------------------------------------ toolbars
const TOOLS = [['select', '↖', 'Select / move (V)'], ['hand', '✋', 'Pan (H, or hold Space)'], ['rect', '▭', 'Box (R)'], ['ellipse', '◯', 'Ellipse (O)'], ['note', '🗒', 'Sticky note (N)'], ['text', 'T', 'Text (T)'], ['arrow', '➝', 'Arrow: drag from one shape to another (A)'], ['pen', '✎', 'Draw (P)']];
function drawToolbar() {
  const bar = $('cv-tools');
  if (!bar) return;
  bar.replaceChildren(...TOOLS.map(([t, ic, tip]) => el('button', { class: `cv-tool${CV.tool === t ? ' active' : ''}`, title: tip, 'aria-label': tip, onclick: () => { CV.tool = t; drawToolbar(); } }, ic)));
  if (CV.svg) CV.svg.dataset.tool = CV.tool;
}
function drawSelectionBar() {
  const bar = $('cv-selbar');
  if (!bar) return;
  const s = CV.sel && shapeAt(CV.sel);
  const e = CV.sel && !s && CV.board.edges.find((x) => x.id === CV.sel);
  if (!s && !e) return bar.replaceChildren(el('span', { class: 'muted tiny' }, 'Double-click a shape to type in it · Delete removes · Ctrl+D duplicates · Ctrl+Z undoes'));
  if (e) return bar.replaceChildren(el('button', { class: 'btn small ghost', onclick: () => editText(e) }, 'Label'), el('button', { class: 'btn small ghost', onclick: deleteSel }, 'Delete arrow'));
  bar.replaceChildren(
    ...(s.type !== 'pen' && s.type !== 'text' ? FILLS.map((f) => el('button', { class: `cv-fill${s.fill === f ? ' active' : ''}`, style: `background:${f}`, title: 'Fill colour', 'aria-label': `Fill ${f}`, onclick: () => { pushUndo(); s.fill = f; cvRender(); scheduleSave(); } })) : []),
    el('button', { class: 'btn small ghost', onclick: () => { pushUndo(); s.bold = !s.bold; cvRender(); scheduleSave(); } }, s.bold ? 'Normal' : 'Bold'),
    el('button', { class: 'btn small ghost', onclick: () => editText(s) }, 'Edit text'),
    el('button', { class: 'btn small ghost', onclick: duplicateSel }, 'Duplicate'),
    el('button', { class: 'btn small ghost', onclick: deleteSel }, 'Delete'));
}

// ------------------------------------------------------------ export
function exportSvgString() {
  const b = CV.board;
  if (!b.shapes.length) throw new Error('The board is empty.');
  const xs = b.shapes.flatMap((s) => [s.x, s.x + s.w]);
  const ys = b.shapes.flatMap((s) => [s.y, s.y + s.h]);
  const pad = 40;
  const x0 = Math.min(...xs) - pad;
  const y0 = Math.min(...ys) - pad;
  const w = Math.max(...xs) - x0 + pad;
  const h = Math.max(...ys) - y0 + pad;
  const clone = CV.world.cloneNode(true);
  clone.removeAttribute('transform');
  clone.querySelectorAll('.cv-handle, .cv-hit').forEach((n) => n.remove());
  const style = '.cv-line{stroke:#6d5dfc;stroke-width:2.2}.cv-body{stroke:#6d5dfc;stroke-width:1.6}.cv-note .cv-body{stroke:#d6b35a}.cv-pen{stroke:#4338ca;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}.cv-text,.cv-elabel{font-family:Segoe UI,Arial,sans-serif}.cv-elabel{font-size:12px;fill:#4b5563}.cv-textbox{fill:none;stroke:none}';
  return `<svg xmlns="${SVGNS}" viewBox="${x0} ${y0} ${w} ${h}" width="${Math.round(w)}" height="${Math.round(h)}"><style>${style}</style><defs><marker id="cv-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#6d5dfc"/></marker></defs><rect x="${x0}" y="${y0}" width="${w}" height="${h}" fill="#ffffff"/>${clone.innerHTML}</svg>`;
}
async function exportBoard(kind) {
  const svg = exportSvgString();
  if (kind === 'svg') {
    const p = await cc.canvasExport(CV.board.name, svg, 'svg');
    if (p) toast(`Saved ${p}`);
    return;
  }
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  const img = new Image();
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = () => rej(new Error('Could not draw the board as a picture.'));
    img.src = url;
  });
  const c = document.createElement('canvas');
  c.width = img.width * 2;
  c.height = img.height * 2;
  const g = c.getContext('2d');
  g.scale(2, 2);
  g.drawImage(img, 0, 0);
  URL.revokeObjectURL(url);
  const p = await cc.canvasExport(CV.board.name, c.toDataURL('image/png'), 'png');
  if (p) toast(`Saved ${p}`);
}

// ------------------------------------------------------------ ✨ the AI draws a diagram
const DIAGRAM_SYSTEM = `You turn a request into a diagram for a whiteboard. Reply with JSON only:
{"title": "<short title>", "nodes": [{"id": "n1", "label": "<short text, use \\n for lines>", "shape": "rect|ellipse|note", "color": "violet|blue|green|amber|red|white"}], "edges": [{"from": "n1", "to": "n2", "label": "<optional>"}]}
Rules: 4-18 nodes; one root node (the topic) first; labels under 60 characters; group related items in one node as lines ("Goals\\n• Modern UI\\n• Faster"); edges go from parent to child.`;
const COLOR = { violet: '#ede9fe', blue: '#dbeafe', green: '#dcfce7', amber: '#fef3c7', red: '#fee2e2', white: '#ffffff' };

/** Places a tree left to right (root in the middle of its children). */
function layoutTree(nodes, edges) {
  const kids = new Map(nodes.map((n) => [n.id, []]));
  const hasParent = new Set();
  for (const e of edges) if (kids.has(e.from) && kids.has(e.to) && !hasParent.has(e.to)) kids.get(e.from).push(e.to), hasParent.add(e.to);
  const roots = nodes.filter((n) => !hasParent.has(n.id)).map((n) => n.id);
  const pos = new Map();
  let row = 0;
  const place = (id, depth, seen) => {
    if (seen.has(id)) return 0;
    seen.add(id);
    const ch = kids.get(id) || [];
    if (!ch.length) {
      pos.set(id, { x: depth * 280, y: row * 150 });
      row++;
      return pos.get(id).y;
    }
    const ys = ch.map((c) => place(c, depth + 1, seen));
    const y = ys.length ? (Math.min(...ys) + Math.max(...ys)) / 2 : row * 150;
    pos.set(id, { x: depth * 280, y });
    return y;
  };
  const seen = new Set();
  for (const r of roots) place(r, 0, seen);
  for (const n of nodes) if (!pos.has(n.id)) pos.set(n.id, { x: 0, y: row++ * 150 });
  return pos;
}

async function generateDiagram() {
  const what = typeof askName === 'function' ? await askName('Describe the diagram (e.g. “a mind map for a website redesign: goals, tasks, resources, timeline”):', '') : null;
  if (!what) return;
  const models = typeof chatModels === 'function' ? chatModels() : [];
  const model = (chat && chat.model) || (models[0] && models[0].id);
  if (!model) throw new Error('Pick a chat model first (Models page).');
  toast('Drawing the diagram… (the model is thinking)');
  const r = await cc.chatSend({ model, messages: [{ role: 'system', content: DIAGRAM_SYSTEM }, { role: 'user', content: what }], temperature: 0.3, maxTokens: 1800 });
  const text = String(r.content || '');
  const j = JSON.parse((text.match(/\{[\s\S]*\}/) || [])[0] || 'null');
  if (!j || !Array.isArray(j.nodes) || !j.nodes.length) throw new Error('The model did not return a diagram. Try again, or a larger model.');
  const nodes = j.nodes.slice(0, 40).map((n, i) => ({ id: String(n.id || `n${i}`), label: String(n.label || '').slice(0, 300), shape: ['rect', 'ellipse', 'note'].includes(n.shape) ? n.shape : 'rect', color: n.color }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (j.edges || []).filter((e) => ids.has(String(e.from)) && ids.has(String(e.to))).map((e) => ({ from: String(e.from), to: String(e.to), label: String(e.label || '').slice(0, 60) }));
  const pos = layoutTree(nodes, edges);
  pushUndo();
  const b = CV.board;
  const ox = b.shapes.length ? Math.max(...b.shapes.map((s) => s.x + s.w)) + 120 : 0;
  const map = new Map();
  nodes.forEach((n, i) => {
    const lines = wrap(n.label, 200).length;
    const s = { id: uid(), type: n.shape, x: ox + pos.get(n.id).x, y: pos.get(n.id).y, w: 220, h: Math.max(70, 26 + lines * 19), text: n.label, fill: COLOR[n.color] || (i === 0 ? '#1e1b4b' : '#ede9fe'), bold: i === 0 };
    map.set(n.id, s.id);
    b.shapes.push(s);
  });
  for (const e of edges) b.edges.push({ id: uid(), from: map.get(e.from), to: map.get(e.to), label: e.label });
  if (j.title && b.name.startsWith('Board')) {
    b.name = String(j.title).slice(0, 60);
    const box = $('cv-namebox') && $('cv-namebox').firstChild;
    if (box) box.value = b.name;
  }
  fitView();
  cvRender();
  scheduleSave();
  drawBoardList();
  toast(`Drew ${nodes.length} shapes.`);
}

function fitView() {
  const b = CV.board;
  if (!b.shapes.length || !CV.svg) return;
  const r = CV.svg.getBoundingClientRect();
  const xs = b.shapes.flatMap((s) => [s.x, s.x + s.w]);
  const ys = b.shapes.flatMap((s) => [s.y, s.y + s.h]);
  const w = Math.max(...xs) - Math.min(...xs) + 120;
  const h = Math.max(...ys) - Math.min(...ys) + 120;
  const z = Math.max(0.2, Math.min(1.4, Math.min(r.width / w, r.height / h)));
  b.view = { z, x: (r.width - (Math.max(...xs) + Math.min(...xs)) * z) / 2, y: (r.height - (Math.max(...ys) + Math.min(...ys)) * z) / 2 };
}

// ------------------------------------------------------------ boards
async function drawBoardList() {
  const box = $('cv-boards');
  if (!box) return;
  CV.boards = await cc.canvasList().catch(() => []);
  box.replaceChildren(...CV.boards.map((b) => el('div', { class: `cv-board${CV.board && CV.board.id === b.id ? ' active' : ''}` },
    el('button', { class: 'cv-board-name', onclick: () => act(null, () => openBoard(b.id)) }, b.name, el('span', { class: 'muted tiny' }, ` · ${b.shapes}`)),
    el('button', { class: 'icon-btn', title: 'Delete board', 'aria-label': `Delete ${b.name}`, onclick: () => act(null, async () => { if (!confirm(`Delete the board “${b.name}”?`)) return; await cc.canvasDelete(b.id); if (CV.board && CV.board.id === b.id) CV.board = null; await drawBoardList(); if (!CV.board) await openFirst(); }) }, '×'))));
}
async function newBoard() {
  const b = { id: `b${Date.now().toString(36)}`, name: `Board ${new Date().toLocaleDateString()}`, shapes: [], edges: [], view: { x: 80, y: 80, z: 1 } };
  await cc.canvasSave(b.id, b);
  CV.board = b;
  CV.undo = [];
  CV.redo = [];
  mountBoard();
  drawBoardList();
}
async function openBoard(id) {
  const b = await cc.canvasLoad(id);
  CV.board = { id, name: b.name || 'Board', shapes: b.shapes || [], edges: b.edges || [], view: b.view || { x: 80, y: 80, z: 1 } };
  CV.sel = null;
  CV.undo = [];
  CV.redo = [];
  mountBoard();
  drawBoardList();
}
async function openFirst() {
  const list = await cc.canvasList().catch(() => []);
  if (list.length) await openBoard(list[0].id);
  else await newBoard();
}

function mountBoard() {
  const stage = $('cv-stage');
  const name = el('input', { class: 'cv-name', value: CV.board.name, 'aria-label': 'Board name', onchange: (e) => { CV.board.name = e.target.value.trim() || 'Board'; scheduleSave(); drawBoardList(); } });
  $('cv-namebox').replaceChildren(name);
  CV.svg = svgEl('svg', { class: 'cv-svg', 'data-tool': CV.tool },
    svgEl('defs', {}, svgEl('marker', { id: 'cv-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8, orient: 'auto-start-reverse' }, svgEl('path', { d: 'M0 0L10 5L0 10z', class: 'cv-arrowhead' })),
      svgEl('pattern', { id: 'cv-grid', width: 24, height: 24, patternUnits: 'userSpaceOnUse' }, svgEl('circle', { cx: 1, cy: 1, r: 1, class: 'cv-dot' }))),
    svgEl('rect', { width: '100%', height: '100%', fill: 'url(#cv-grid)', class: 'cv-bg' }));
  CV.world = svgEl('g', { class: 'cv-world' });
  CV.svg.append(CV.world);
  CV.svg.addEventListener('pointerdown', onDown);
  CV.svg.addEventListener('pointermove', onMove);
  CV.svg.addEventListener('pointerup', onUp);
  CV.svg.addEventListener('wheel', onWheel, { passive: false });
  CV.svg.addEventListener('dblclick', (ev) => {
    const s = targetShape(ev);
    const eg = ev.target.closest && ev.target.closest('[data-edge]');
    if (s) editText(s);
    else if (eg) editText(CV.board.edges.find((x) => x.id === eg.dataset.edge));
    else if (CV.tool === 'select') {
      // double-click on empty space: a new box there
      const p = toWorld(ev);
      pushUndo();
      const n = { id: uid(), type: 'rect', x: p.x - 80, y: p.y - 40, w: 160, h: 80, text: '' };
      CV.board.shapes.push(n);
      CV.sel = n.id;
      cvRender();
      editText(n);
    }
  });
  stage.replaceChildren(CV.svg);
  drawToolbar();
  cvRender();
}

if (typeof PAGE_SHOW !== 'undefined') PAGE_SHOW.canvas = () => {
  const root = $('canvas-root');
  if (!root.dataset.built) {
    root.dataset.built = '1';
    root.append(
      el('aside', { class: 'cv-side' },
        el('div', { class: 'row between' }, el('b', {}, 'Boards'), el('button', { class: 'btn small', onclick: () => act(null, newBoard) }, '＋ New')),
        el('div', { id: 'cv-boards', class: 'cv-boards' })),
      el('div', { class: 'cv-main' },
        el('div', { class: 'cv-top row between' },
          el('div', { class: 'row' }, el('div', { id: 'cv-namebox' }), el('div', { id: 'cv-tools', class: 'cv-tools', role: 'toolbar', 'aria-label': 'Drawing tools' })),
          el('div', { class: 'row' },
            el('button', { class: 'btn small primary', title: 'The AI draws a diagram from your description', onclick: () => act(null, generateDiagram) }, '✨ Generate'),
            el('button', { class: 'icon-btn', title: 'Undo (Ctrl+Z)', onclick: undoIt }, '↶'),
            el('button', { class: 'icon-btn', title: 'Redo (Ctrl+Y)', onclick: redoIt }, '↷'),
            el('button', { class: 'icon-btn', title: 'Fit to screen', onclick: () => { fitView(); cvRender(); scheduleSave(); } }, '⤢'),
            el('button', { class: 'btn small ghost', onclick: () => act(null, () => exportBoard('png')) }, 'PNG'),
            el('button', { class: 'btn small ghost', onclick: () => act(null, () => exportBoard('svg')) }, 'SVG'))),
        el('div', { id: 'cv-stage', class: 'cv-stage' }),
        el('div', { id: 'cv-selbar', class: 'cv-selbar row' })));
    document.addEventListener('keydown', onKey);
    document.addEventListener('keyup', onKey);
  }
  if (!CV.board) act(null, openFirst);
  else {
    mountBoard();
    drawBoardList();
  }
};

if (typeof module !== 'undefined') module.exports = { layoutTree, wrap, edgePoint };
