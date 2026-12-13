'use strict';
/**
 * Design studio.
 *
 * The AI model (on Colab/Kaggle) only writes the *content* as a small JSON brief: slide titles and
 * bullets, document sections, poster headline, website sections. The look comes from the
 * hand-made themes and layouts in this file, so results are consistently well designed even with
 * small models, and generation stays fast (a few hundred tokens instead of thousands of lines of code).
 *
 * One layout engine produces "primitives" (rectangles, circles, text boxes, images, charts, tables).
 * The same primitives are drawn as SVG (previews, PNG/PDF export) and as native PowerPoint shapes,
 * so the preview matches the .pptx file.
 */

// ------------------------------------------------------------------ themes
const THEMES = {
  aurora: { name: 'Aurora', bg: 'FFFFFF', surface: 'F1F2FB', text: '1E1B4B', muted: '5B5F7A', accent: '4F46E5', accent2: 'EC4899', accent3: '06B6D4', head: 'Segoe UI Semibold', body: 'Segoe UI', style: 'geometric' },
  midnight: { name: 'Midnight', bg: '0B1020', surface: '172036', text: 'F5F7FF', muted: 'A3ACCB', accent: '38BDF8', accent2: 'F472B6', accent3: 'A78BFA', head: 'Segoe UI Semibold', body: 'Segoe UI', style: 'geometric' },
  corporate: { name: 'Corporate', bg: 'FFFFFF', surface: 'EEF2F7', text: '0F172A', muted: '475569', accent: '1D4ED8', accent2: '0EA5E9', accent3: 'F59E0B', head: 'Segoe UI Semibold', body: 'Segoe UI', style: 'bold' },
  ember: { name: 'Ember', bg: 'FFF8F1', surface: 'FCE9DA', text: '3B1D0F', muted: '7C5A47', accent: 'EA580C', accent2: 'B91C1C', accent3: 'F59E0B', head: 'Georgia', body: 'Segoe UI', style: 'bold' },
  forest: { name: 'Forest', bg: 'F4F7F2', surface: 'E2EBDC', text: '14281D', muted: '4F6455', accent: '2F7D4F', accent2: '8BA33A', accent3: 'D9A441', head: 'Georgia', body: 'Segoe UI', style: 'minimal' },
  ocean: { name: 'Ocean', bg: 'F0F9FF', surface: 'DBEEFA', text: '0C2A43', muted: '4A6B85', accent: '0369A1', accent2: '14B8A6', accent3: 'F97316', head: 'Segoe UI Semibold', body: 'Segoe UI', style: 'bold' },
  noir: { name: 'Noir', bg: '111111', surface: '1F1F1F', text: 'FFFFFF', muted: 'A3A3A3', accent: 'FACC15', accent2: 'F97316', accent3: 'FFFFFF', head: 'Segoe UI Black', body: 'Segoe UI', style: 'minimal' },
  blush: { name: 'Blush', bg: 'FFF5F7', surface: 'FBE3EA', text: '4A1D2C', muted: '8A5A68', accent: 'BE185D', accent2: 'D97706', accent3: '7C3AED', head: 'Georgia', body: 'Segoe UI', style: 'minimal' },
  sunset: { name: 'Sunset', bg: '1F1235', surface: '2E1C4F', text: 'FFF7ED', muted: 'D6C3E8', accent: 'FB923C', accent2: 'F43F5E', accent3: 'FACC15', head: 'Segoe UI Semibold', body: 'Segoe UI', style: 'geometric' },
  mint: { name: 'Mint', bg: 'F3FBF8', surface: 'DDF3EA', text: '0F2E25', muted: '4C6B60', accent: '0F9D74', accent2: '6366F1', accent3: 'F59E0B', head: 'Segoe UI Semibold', body: 'Segoe UI', style: 'geometric' },
};
const theme = (id) => THEMES[id] || THEMES.aurora;

const FORMATS = {
  'instagram-post': { label: 'Instagram post (1080×1080)', w: 1080, h: 1080 },
  'instagram-story': { label: 'Story / Reel cover (1080×1920)', w: 1080, h: 1920 },
  poster: { label: 'Poster (A4)', w: 1240, h: 1754, pdf: { w: 8.27, h: 11.69 } },
  flyer: { label: 'Flyer (Letter)', w: 1275, h: 1650, pdf: { w: 8.5, h: 11 } },
  'youtube-thumbnail': { label: 'YouTube thumbnail (1280×720)', w: 1280, h: 720 },
  'facebook-cover': { label: 'Facebook cover (1640×624)', w: 1640, h: 624 },
  'linkedin-banner': { label: 'LinkedIn banner (1584×396)', w: 1584, h: 396 },
  'business-card': { label: 'Business card (3.5×2 in)', w: 1050, h: 600, pdf: { w: 3.5, h: 2 } },
  invitation: { label: 'Invitation card (5×7 in)', w: 1500, h: 2100, pdf: { w: 5, h: 7 } },
};
const GRAPHIC_LAYOUTS = { bold: 'Bold colour', split: 'Picture + text', centered: 'Centred', frame: 'Elegant frame' };
const DOC_TYPES = { report: 'Report', proposal: 'Business proposal', plan: 'Business plan', letter: 'Letter', resume: 'Résumé / CV', guide: 'Guide / manual', essay: 'Essay / article', brochure: 'Brochure' };
const SLIDE_LAYOUTS = ['title', 'section', 'bullets', 'cards', 'two_column', 'stats', 'quote', 'timeline', 'image', 'table', 'chart', 'closing'];

// ------------------------------------------------------------------ small helpers
const S = (v, max = 400) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, max));
const arr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const hex = (c) => `#${String(c).replace('#', '')}`;
function lum(c) {
  const h = String(c).replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** Readable text colour on top of a background colour. */
const onColor = (bg) => (lum(bg) > 0.45 ? '111827' : 'FFFFFF');
const isDark = (t) => lum(t.bg) < 0.3;

// ------------------------------------------------------------------ reading the model's answer
function stripThink(t) {
  return String(t || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '');
}
/** Pulls the first JSON object out of a model reply, repairing the usual small mistakes. */
function extractJson(text) {
  let t = stripThink(text).replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1].includes('{')) t = fence[1];
  const start = t.indexOf('{');
  if (start < 0) return null;
  t = t.slice(start);
  const tries = [t, t.slice(0, t.lastIndexOf('}') + 1)];
  for (const c of tries) {
    try {
      return JSON.parse(c);
    } catch (_) {
      /* repaired below */
    }
  }
  // repair: trailing commas, then close whatever brackets a cut-off reply left open
  let s = t.slice(0, t.lastIndexOf('}') + 1 || t.length).replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(s);
  } catch (_) {
    /* try closing */
  }
  s = t.replace(/,\s*([}\]])/g, '$1');
  const stack = [];
  let inStr = false;
  let lastSafe = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') stack.pop();
    if (!inStr && (ch === '}' || ch === ']' || ch === ',')) lastSafe = i;
  }
  let cut = s.slice(0, lastSafe + 1).replace(/,\s*$/, '');
  const st = [];
  inStr = false;
  for (let i = 0; i < cut.length; i++) {
    const ch = cut[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') st.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') st.pop();
  }
  cut = cut.replace(/,\s*$/, '') + st.reverse().join('');
  try {
    return JSON.parse(cut.replace(/,\s*([}\]])/g, '$1'));
  } catch (_) {
    return null;
  }
}

/** Removes anything that could run code from an SVG the model wrote. */
function sanitizeSvg(svg) {
  let s = String(svg || '');
  const m = s.match(/<svg[\s\S]*?<\/svg>/i);
  if (!m) return null;
  s = m[0]
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<script[^>]*\/>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<(iframe|object|embed|audio|video)[\s\S]*?(<\/\1>|\/>)/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(xlink:)?href\s*=\s*("|')(?!#|data:image\/(png|jpe?g|gif|webp);)[^"']*\2/gi, '')
    .replace(/javascript:/gi, '');
  if (!/\sxmlns=/.test(s.slice(0, 300))) s = s.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  if (!/viewBox=/i.test(s.slice(0, 400))) {
    const w = (s.match(/\swidth="(\d+)/) || [])[1] || 512;
    const h = (s.match(/\sheight="(\d+)/) || [])[1] || 512;
    s = s.replace(/<svg/i, `<svg viewBox="0 0 ${w} ${h}"`);
  }
  return s;
}
const extractSvgs = (text) => (stripThink(text).match(/<svg[\s\S]*?<\/svg>/gi) || []).map(sanitizeSvg).filter(Boolean);

function extractHtml(text) {
  const t = stripThink(text);
  const fence = t.match(/```(?:html)?\s*([\s\S]*?)(```|$)/i);
  const body = fence && /<(html|body|div|section)/i.test(fence[1]) ? fence[1] : t;
  const i = body.search(/<!doctype html|<html/i);
  if (i < 0) return /<(body|div|section)/i.test(body) ? `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>${body}</body></html>` : null;
  let html = body.slice(i);
  if (!/<\/html>/i.test(html)) html += '\n</body></html>';
  return html.slice(0, html.search(/<\/html>/i) + 7);
}

// ------------------------------------------------------------------ text measuring and fitting
function charW(c) {
  if (/[\u{1F300}-\u{1FAFF}☀-➿]/u.test(c)) return 1.15;
  if (c === ' ') return 0.28;
  if (/[iljI.,:;'!|()\[\]]/.test(c)) return 0.3;
  if (/[ftr-]/.test(c)) return 0.38;
  if (/[mwMW]/.test(c)) return 0.85;
  if (/[A-Z]/.test(c)) return 0.66;
  if (/[0-9]/.test(c)) return 0.56;
  return 0.53;
}
function fontScale(font = '', bold) {
  let k = /georgia|times|garamond|serif/i.test(font) ? 1.04 : 1;
  if (/black/i.test(font)) k *= 1.16;
  else if (bold || /semibold|bold/i.test(font)) k *= 1.06;
  return k;
}
/** Line height of the font compared with its size, as Office lays out "single" spacing. */
const officeLine = (font = '') => (/georgia/i.test(font) ? 1.14 : 1.33);
function textWidth(str, size, font, bold) {
  let w = 0;
  for (const c of str) w += charW(c);
  return w * size * fontScale(font, bold);
}
function wrapText(text, maxW, size, font, bold) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (let word of words) {
    while (textWidth(word, size, font, bold) > maxW && word.length > 1) {
      // break a very long word
      let k = word.length - 1;
      while (k > 1 && textWidth(word.slice(0, k), size, font, bold) > maxW) k--;
      if (cur) {
        lines.push(cur);
        cur = '';
      }
      lines.push(word.slice(0, k));
      word = word.slice(k);
    }
    const next = cur ? `${cur} ${word}` : word;
    if (textWidth(next, size, font, bold) <= maxW) cur = next;
    else {
      if (cur) lines.push(cur);
      cur = word;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}
/** Finds the biggest font size (max..min) at which all paragraphs fit the box. */
function fitText(paras, w, h, o) {
  const lh = o.lh || 1.2;
  const gapEm = o.gapEm ?? 0.5;
  const max = Math.max(o.min, o.max);
  const layout = (s) => {
    const lines = paras.map((p) => wrapText(o.upper ? p.text.toUpperCase() : p.text, w - (p.bullet ? s * 1.2 : 0), s, o.font, o.bold));
    const n = lines.reduce((a, l) => a + Math.max(1, l.length), 0);
    return { lines, height: n * s * lh + Math.max(0, paras.length - 1) * s * gapEm };
  };
  for (let s = max; s >= o.min; s = s > 14 ? Math.min(s - 1, Math.floor(s * 0.95)) : s - 1) {
    const r = layout(s);
    if (r.height <= h + 0.5) return { size: s, lines: r.lines };
  }
  // still too long at the smallest size: keep what fits and end with "…"
  const s = o.min;
  const r = layout(s);
  const maxLines = Math.max(1, Math.floor((h + s * gapEm) / (s * lh)));
  let used = 0;
  const lines = r.lines.map((l) => {
    const room = Math.max(0, maxLines - used);
    const keep = l.slice(0, room);
    used += keep.length + (room ? gapEm / lh : 0);
    if (keep.length < l.length && keep.length) keep[keep.length - 1] = `${keep[keep.length - 1].replace(/\s+\S*$/, '')}…`;
    return keep;
  });
  return { size: s, lines };
}

/** Builds a fitted text box primitive. */
function textBox(x, y, w, h, paras, o) {
  const P = arr(paras)
    .map((p) => (typeof p === 'string' ? { text: p } : p))
    .map((p) => ({ ...p, text: S(p.text, 1200) }))
    .filter((p) => p.text);
  if (!P.length || w <= 4 || h <= 4) return null;
  const fit = fitText(P, w, h, o);
  return {
    t: 'text', x, y, w, h,
    paras: P.map((p, i) => ({ ...p, lines: fit.lines[i] })).filter((p) => p.lines.length),
    size: fit.size, color: o.color, font: o.font, bold: !!o.bold, italic: !!o.italic,
    align: o.align || 'left', valign: o.valign || 'top', lh: o.lh || 1.2, gap: fit.size * (o.gapEm ?? 0.5),
    bulletColor: o.bulletColor || o.color, upper: !!o.upper, spacing: o.spacing || 0,
  };
}
const textHeight = (it) => (it ? it.paras.reduce((a, p) => a + p.lines.length, 0) * it.size * it.lh + Math.max(0, it.paras.length - 1) * it.gap : 0);
const rect = (x, y, w, h, fill, o = {}) => ({ t: 'rect', x, y, w, h, fill, alpha: o.alpha ?? 1, radius: o.radius || 0, stroke: o.stroke, strokeW: o.strokeW });
const circle = (cx, cy, r, fill, o = {}) => ({ t: 'ellipse', x: cx - r, y: cy - r, w: r * 2, h: r * 2, fill, alpha: o.alpha ?? 1, stroke: o.stroke, strokeW: o.strokeW });

// ------------------------------------------------------------------ cleaning up the briefs
function normDeck(spec, fallbackTitle = 'Presentation') {
  const d = spec && typeof spec === 'object' ? spec : {};
  const slides = arr(d.slides).filter((s) => s && typeof s === 'object').slice(0, 30).map((s) => {
    let layout = String(s.layout || s.type || 'bullets').toLowerCase().replace(/[\s-]+/g, '_');
    if (layout === 'two_columns' || layout === 'comparison') layout = 'two_column';
    if (layout === 'title_slide' || layout === 'cover') layout = 'title';
    if (layout === 'end' || layout === 'thank_you' || layout === 'conclusion_slide') layout = 'closing';
    if (!SLIDE_LAYOUTS.includes(layout)) layout = 'bullets';
    const out = { layout, title: S(s.title || s.heading, 140), subtitle: S(s.subtitle, 240), notes: S(s.notes || s.speaker_notes, 1500) };
    out.bullets = arr(s.bullets || s.points || s.content).map((b) => S(typeof b === 'object' ? b.text || b.title : b, 260)).filter(Boolean).slice(0, 8);
    out.cards = arr(s.cards || s.items).filter((c) => c && typeof c === 'object').map((c) => ({ icon: S(c.icon, 4), title: S(c.title || c.heading, 60), text: S(c.text || c.description, 220) })).filter((c) => c.title || c.text).slice(0, 4);
    out.stats = arr(s.stats).filter((c) => c && typeof c === 'object').map((c) => ({ value: S(c.value, 12), label: S(c.label || c.text, 80) })).filter((c) => c.value).slice(0, 4);
    out.steps = arr(s.steps || s.timeline).map((c) => (typeof c === 'object' ? { label: S(c.label || c.date || c.title, 30), text: S(c.text || c.description, 120) } : { label: '', text: S(c, 120) })).filter((c) => c.label || c.text).slice(0, 6);
    const col = (c) => (c && typeof c === 'object' ? { heading: S(c.heading || c.title, 60), bullets: arr(c.bullets || c.points).map((b) => S(b, 200)).filter(Boolean).slice(0, 6) } : { heading: '', bullets: [] });
    out.left = col(s.left);
    out.right = col(s.right);
    out.quote = S(s.quote, 300);
    out.author = S(s.author, 80);
    out.image_prompt = S(s.image_prompt, 300);
    const cols = arr(s.columns).map((c) => S(c, 40)).slice(0, 6);
    out.columns = cols;
    out.rows = arr(s.rows).filter(Array.isArray).slice(0, 10).map((r) => cols.map((_, i) => S(r[i], 60)));
    const ch = s.chart && typeof s.chart === 'object' ? s.chart : null;
    if (ch) {
      const labels = arr(ch.labels).map((l) => S(l, 24)).slice(0, 10);
      const series = arr(ch.series || (ch.values ? [{ name: ch.name || 'Value', values: ch.values }] : []))
        .filter((x) => x && typeof x === 'object')
        .map((x) => ({ name: S(x.name, 30) || 'Series', values: labels.map((_, i) => Number(String(arr(x.values)[i]).replace(/[^0-9.-]/g, '')) || 0) }))
        .slice(0, 4);
      out.chart = labels.length && series.length ? { type: ['bar', 'line', 'pie', 'doughnut'].includes(ch.type) ? ch.type : 'bar', labels, series } : null;
    }
    // a layout without the data it needs falls back to bullets
    if (layout === 'cards' && out.cards.length < 2) out.layout = 'bullets';
    if (layout === 'stats' && !out.stats.length) out.layout = 'bullets';
    if (layout === 'timeline' && out.steps.length < 2) out.layout = 'bullets';
    if (layout === 'table' && (!out.columns.length || !out.rows.length)) out.layout = 'bullets';
    if (layout === 'chart' && !out.chart) out.layout = 'bullets';
    if (layout === 'quote' && !out.quote) out.layout = 'bullets';
    if (layout === 'two_column' && !out.left.bullets.length && !out.right.bullets.length) out.layout = 'bullets';
    if (out.layout === 'bullets' && !out.bullets.length) {
      out.bullets = [...out.cards.map((c) => `${c.title}${c.text ? ` — ${c.text}` : ''}`), ...out.stats.map((c) => `${c.value} ${c.label}`), ...out.steps.map((c) => `${c.label} ${c.text}`)].filter(Boolean);
      if (!out.bullets.length && out.subtitle) out.bullets = [out.subtitle];
    }
    return out;
  });
  const title = S(d.title, 140) || (slides[0] && slides[0].title) || fallbackTitle;
  if (!slides.length || slides[0].layout !== 'title') slides.unshift({ layout: 'title', title, subtitle: S(d.subtitle, 240), bullets: [], cards: [], stats: [], steps: [], left: { bullets: [] }, right: { bullets: [] }, columns: [], rows: [] });
  return { title, subtitle: S(d.subtitle, 240) || slides[0].subtitle, slides };
}

function normDoc(spec, fallbackTitle = 'Document') {
  const d = spec && typeof spec === 'object' ? spec : {};
  const block = (b) => {
    if (typeof b === 'string') return { type: 'paragraph', text: S(b, 4000) };
    if (!b || typeof b !== 'object') return null;
    const type = String(b.type || (b.items ? 'bullets' : b.rows ? 'table' : 'paragraph')).toLowerCase();
    if (type === 'bullets' || type === 'numbered' || type === 'list') return { type: type === 'numbered' ? 'numbered' : 'bullets', items: arr(b.items || b.bullets).map((x) => S(x, 600)).filter(Boolean).slice(0, 20) };
    if (type === 'table') {
      const columns = arr(b.columns).map((c) => S(c, 60)).slice(0, 8);
      return columns.length ? { type: 'table', columns, rows: arr(b.rows).filter(Array.isArray).slice(0, 40).map((r) => columns.map((_, i) => S(r[i], 300))) } : null;
    }
    if (type === 'callout' || type === 'note' || type === 'highlight') return { type: 'callout', title: S(b.title, 80), text: S(b.text, 1200) };
    if (type === 'quote') return { type: 'quote', text: S(b.text, 800), author: S(b.author, 80) };
    return { type: 'paragraph', text: S(b.text || b.content, 4000) };
  };
  const sections = arr(d.sections).filter((s) => s && typeof s === 'object').slice(0, 40).map((s) => ({
    heading: S(s.heading || s.title, 140),
    level: Number(s.level) === 2 ? 2 : 1,
    blocks: arr(s.blocks || s.content || s.paragraphs).map(block).filter((b) => b && (b.text || (b.items && b.items.length) || (b.rows && b.rows.length))),
  })).filter((s) => s.heading || s.blocks.length);
  return { title: S(d.title, 160) || fallbackTitle, subtitle: S(d.subtitle, 300), author: S(d.author, 100), date: S(d.date, 40), sections };
}

function normGraphic(spec) {
  const g = spec && typeof spec === 'object' ? spec : {};
  return {
    headline: S(g.headline || g.title || g.name, 120),
    subheadline: S(g.subheadline || g.subtitle || g.role, 200),
    body: S(g.body || g.text || g.description, 500),
    cta: S(g.cta || g.button, 40),
    tag: S(g.tag || g.label || g.eyebrow, 40),
    details: arr(g.details || g.info || g.contact).map((x) => S(x, 80)).filter(Boolean).slice(0, 4),
    brand: S(g.brand || g.company, 60),
    icon: S(g.icon || g.emoji, 4),
    image_prompt: S(g.image_prompt, 400),
  };
}

function normSite(spec) {
  const d = spec && typeof spec === 'object' ? spec : {};
  const list = (v, f, n) => arr(v).filter((x) => x && typeof x === 'object').map(f).slice(0, n);
  const hero = d.hero && typeof d.hero === 'object' ? d.hero : {};
  return {
    name: S(d.name || d.brand || d.title, 60) || 'My site',
    tagline: S(d.tagline, 160),
    hero: { headline: S(hero.headline || d.headline, 140) || S(d.name, 60), sub: S(hero.sub || hero.subheadline || d.subheadline, 300), cta: S(hero.cta, 30) || 'Get started', cta2: S(hero.cta2, 30), image_prompt: S(hero.image_prompt || d.image_prompt, 300) },
    features: list(d.features || d.services, (f) => ({ icon: S(f.icon, 4), title: S(f.title, 60), text: S(f.text || f.description, 260) }), 6),
    about: d.about && typeof d.about === 'object' ? { heading: S(d.about.heading, 100), text: S(d.about.text, 1200) } : null,
    stats: list(d.stats, (s) => ({ value: S(s.value, 12), label: S(s.label, 60) }), 4).filter((s) => s.value),
    steps: list(d.steps || d.process, (s) => ({ title: S(s.title, 60), text: S(s.text, 200) }), 4),
    testimonials: list(d.testimonials, (t) => ({ quote: S(t.quote || t.text, 400), name: S(t.name, 60), role: S(t.role, 80) }), 3).filter((t) => t.quote),
    pricing: list(d.pricing || d.plans, (p) => ({ name: S(p.name, 40), price: S(p.price, 20), period: S(p.period, 20), features: arr(p.features).map((x) => S(x, 80)).filter(Boolean).slice(0, 8), highlight: !!p.highlight, cta: S(p.cta, 24) }), 3),
    faq: list(d.faq, (q) => ({ q: S(q.q || q.question, 200), a: S(q.a || q.answer, 800) }), 8).filter((q) => q.q),
    contact: d.contact && typeof d.contact === 'object' ? { heading: S(d.contact.heading, 100), text: S(d.contact.text, 400), email: S(d.contact.email, 80), phone: S(d.contact.phone, 40), address: S(d.contact.address, 160) } : null,
    footer: S(d.footer, 200),
  };
}

/** Turns a plain outline ("# Slide title" + "- bullet") into a deck, without using AI. */
function outlineToDeck(text, title = 'Presentation') {
  const slides = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const h = line.match(/^#{1,3}\s+(.*)$/) || line.match(/^(?:slide\s*\d+[:.)-]\s*)(.*)$/i);
    if (h) {
      cur = { layout: 'bullets', title: h[1], bullets: [] };
      slides.push(cur);
      continue;
    }
    const b = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (!cur) {
      cur = { layout: 'bullets', title: b ? title : line, bullets: [] };
      slides.push(cur);
      if (!b) continue;
    }
    cur.bullets.push(b ? b[1] : line);
  }
  if (slides.length && slides[0].bullets.length === 0) slides[0].layout = 'title';
  return normDeck({ title: slides[0] && slides[0].layout === 'title' ? slides[0].title : title, slides });
}
/** Plain text with "# headings" → document. */
function outlineToDoc(text, title = 'Document') {
  const sections = [];
  let cur = null;
  let docTitle = title;
  let list = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      list = null;
      continue;
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      if (h[1].length === 1 && !sections.length && !cur) {
        docTitle = h[2];
        continue;
      }
      cur = { heading: h[2], level: h[1].length >= 3 ? 2 : 1, blocks: [] };
      sections.push(cur);
      list = null;
      continue;
    }
    if (!cur) {
      cur = { heading: '', blocks: [] };
      sections.push(cur);
    }
    const b = line.match(/^([-*•]|\d+[.)])\s+(.*)$/);
    if (b) {
      if (!list) {
        list = { type: /\d/.test(b[1]) ? 'numbered' : 'bullets', items: [] };
        cur.blocks.push(list);
      }
      list.items.push(b[2]);
    } else {
      list = null;
      cur.blocks.push({ type: 'paragraph', text: line });
    }
  }
  return normDoc({ title: docTitle, sections });
}

// ------------------------------------------------------------------ prompts for the model
const JSON_RULES = 'Reply with ONLY the JSON object: no explanations, no markdown fences, no comments. Use plain double quotes. Keep every text short and punchy.';

function deckPrompt({ brief, source, slides = 10, tone }) {
  const n = clamp(Number(slides) || 10, 4, 25);
  return [
    { role: 'system', content: `You are an expert presentation designer and writer. You plan slide decks as JSON. ${JSON_RULES}` },
    { role: 'user', content: `Create a ${n}-slide presentation.\nTopic / brief: ${brief}\n${tone ? `Tone: ${tone}\n` : ''}${source ? `\nUse this source material:\n"""\n${source.slice(0, 12000)}\n"""\n` : ''}
JSON shape:
{"title":"...","subtitle":"...","slides":[ SLIDE, ... ]}
Each SLIDE has "layout" and the fields for that layout, plus optional "notes" (speaker notes, 1-3 sentences):
- {"layout":"title","title":"...","subtitle":"...","image_prompt":"optional photo description"}
- {"layout":"section","title":"...","subtitle":"..."}
- {"layout":"bullets","title":"...","bullets":["3-5 short points"],"image_prompt":"optional"}
- {"layout":"cards","title":"...","cards":[{"icon":"one emoji","title":"2-4 words","text":"one sentence"}]}  (3 or 4 cards)
- {"layout":"two_column","title":"...","left":{"heading":"...","bullets":["..."]},"right":{"heading":"...","bullets":["..."]}}
- {"layout":"stats","title":"...","stats":[{"value":"87%","label":"short label"}]}  (2-4 stats)
- {"layout":"quote","quote":"...","author":"..."}
- {"layout":"timeline","title":"...","steps":[{"label":"2024 or Step 1","text":"short"}]}  (3-5 steps)
- {"layout":"image","title":"...","bullets":["..."],"image_prompt":"photo description"}
- {"layout":"table","title":"...","columns":["A","B","C"],"rows":[["..","..",".."]]}
- {"layout":"chart","title":"...","chart":{"type":"bar|line|pie","labels":["..."],"series":[{"name":"...","values":[1,2,3]}]}}
- {"layout":"closing","title":"Thank you","subtitle":"contact or call to action"}
Start with "title", end with "closing", and mix at least 5 different layouts so the deck looks designed, not like a list of bullet slides.` },
  ];
}

function docPrompt({ brief, source, docType = 'report', tone, length = 'medium' }) {
  const words = { short: '500-800', medium: '1000-1600', long: '2000-3000' }[length] || '1000-1600';
  return [
    { role: 'system', content: `You are an expert business writer and document designer. You write complete documents as JSON. ${JSON_RULES.replace('Keep every text short and punchy.', 'Write full, well-developed paragraphs.')}` },
    { role: 'user', content: `Write a ${DOC_TYPES[docType] || docType} of about ${words} words.\nBrief: ${brief}\n${tone ? `Tone: ${tone}\n` : ''}${source ? `\nUse this source material:\n"""\n${source.slice(0, 14000)}\n"""\n` : ''}
JSON shape:
{"title":"...","subtitle":"...","author":"optional","sections":[{"heading":"...","level":1,"blocks":[ BLOCK, ... ]}]}
BLOCK is one of:
{"type":"paragraph","text":"..."}
{"type":"bullets","items":["..."]}
{"type":"numbered","items":["..."]}
{"type":"table","columns":["..."],"rows":[["..."]]}
{"type":"callout","title":"Key point","text":"..."}
{"type":"quote","text":"...","author":"..."}
Use level 2 for sub-sections. Include at least one table and one callout where they make sense.${docType === 'letter' ? ' For a letter use sections without headings for the body paragraphs.' : ''}${docType === 'resume' ? ' For a résumé: title = full name, subtitle = role and contact line; sections Profile, Experience, Education, Skills.' : ''}` },
  ];
}

function graphicPrompt({ brief, format }) {
  const f = FORMATS[format] || FORMATS['instagram-post'];
  return [
    { role: 'system', content: `You are a senior graphic designer and copywriter writing the text for a ${f.label}. ${JSON_RULES}` },
    { role: 'user', content: `Design brief: ${brief}
JSON shape (leave a field empty "" if it does not fit the brief):
{"tag":"short label above the headline, 1-3 words","headline":"3-7 words, the big text","subheadline":"one short line","body":"one or two sentences","cta":"button text, 1-3 words","details":["date / place / phone / website"],"brand":"brand or organiser name","icon":"one emoji that matches the theme","image_prompt":"description of a photo or illustration that would suit this design"}${format === 'business-card' ? '\nFor a business card: headline = person name, subheadline = job title, details = phone, email, website, address.' : ''}` },
  ];
}

function sitePrompt({ brief }) {
  return [
    { role: 'system', content: `You are a senior web designer and conversion copywriter. You plan landing pages as JSON. ${JSON_RULES}` },
    { role: 'user', content: `Website brief: ${brief}
JSON shape (leave out sections that do not fit):
{"name":"brand","tagline":"...","hero":{"headline":"...","sub":"...","cta":"...","cta2":"secondary button","image_prompt":"hero image description"},
"features":[{"icon":"emoji","title":"...","text":"..."}],
"about":{"heading":"...","text":"2-4 sentences"},
"stats":[{"value":"10k+","label":"..."}],
"steps":[{"title":"...","text":"..."}],
"testimonials":[{"quote":"...","name":"...","role":"..."}],
"pricing":[{"name":"...","price":"$19","period":"/month","features":["..."],"highlight":false,"cta":"..."}],
"faq":[{"q":"...","a":"..."}],
"contact":{"heading":"...","text":"...","email":"...","phone":"...","address":"..."},
"footer":"..."}
Use 3-6 features.` },
  ];
}

function siteCodePrompt({ brief }) {
  return [
    { role: 'system', content: 'You are a world-class front-end developer and designer. Reply with ONE complete, self-contained HTML file (inline <style>, optional small inline <script>), modern and responsive, with a polished visual design: CSS variables, a strong colour palette, good typography, generous spacing, cards, subtle shadows and gradients. No external images: use CSS shapes, gradients and emoji. Reply with only the HTML.' },
    { role: 'user', content: brief },
  ];
}

function logoPrompt({ brand, slogan, brief, colors }) {
  return [
    { role: 'system', content: 'You are an award-winning logo designer who draws clean flat vector logos as SVG code. Reply with only SVG code blocks.' },
    { role: 'user', content: `Design 3 different logo concepts for "${brand}"${slogan ? ` (slogan: "${slogan}")` : ''}.\n${brief ? `Style / industry: ${brief}\n` : ''}${colors ? `Use these colours: ${colors}\n` : ''}Rules: each logo is a separate <svg viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">…</svg>; a simple memorable symbol plus the brand name as <text>; flat colours, at most 3; font-family "Segoe UI, Arial, sans-serif"; no images, no scripts, no external links; centred with padding.` },
  ];
}

function revisePrompt(kind, spec, instruction) {
  return [
    { role: 'system', content: `You edit design briefs written as JSON. Keep the same JSON shape and change only what the request asks for. ${JSON_RULES}` },
    { role: 'user', content: `Current ${kind} JSON:\n${JSON.stringify(spec)}\n\nChange request: ${instruction}\n\nReply with the full updated JSON.` },
  ];
}

// ------------------------------------------------------------------ slide layouts (960 × 540 points)
const SW = 960;
const SH = 540;
const M = 60;

function decorations(th, kind, i) {
  const items = [];
  const a = th.accent;
  if (th.style === 'geometric') {
    if (kind === 'cover') {
      items.push(circle(SW - 90, 70, 300, a, { alpha: 0.12 }), circle(SW - 40, SH - 40, 150, th.accent2, { alpha: 0.85 }), circle(SW - 250, SH - 110, 26, th.accent3, { alpha: 0.9 }), circle(SW - 90, 70, 190, null, { stroke: a, strokeW: 2, alpha: 0.5 }));
    } else {
      items.push(circle(SW + 20, -30, 110, a, { alpha: 0.1 }), circle(SW - 30, 40, 14, th.accent2, { alpha: 0.85 }));
    }
  } else if (th.style === 'bold') {
    if (kind === 'cover') items.push(rect(0, 0, 560, SH, a), rect(560, 0, 14, SH, th.accent2), circle(780, 270, 150, th.accent2, { alpha: 0.18 }), circle(860, 420, 70, th.accent3, { alpha: 0.85 }));
    else items.push(rect(0, 0, 14, SH, a), rect(14, 0, 4, SH, th.accent2));
  } else if (kind === 'cover') {
    items.push(rect(M, SH - 90, SW - M * 2, 1.5, th.muted, { alpha: 0.5 }), rect(M, 80, 60, 4, a));
  }
  void i;
  return items;
}

function footer(th, deck, i, n) {
  return [
    textBox(M, SH - 36, 500, 18, [deck.title], { max: 10, min: 8, font: th.body, color: th.muted }),
    textBox(SW - M - 60, SH - 36, 60, 18, [`${i + 1} / ${n}`], { max: 10, min: 8, font: th.body, color: th.muted, align: 'right' }),
  ];
}

function slideTitle(th, title, y = 46, w = SW - M * 2) {
  const t = textBox(M, y, w, 74, [title], { max: 34, min: 20, font: th.head, bold: /black|semibold/i.test(th.head) ? false : true, color: th.text, lh: 1.1, valign: 'bottom' });
  return [t, rect(M, y + 84, 56, 5, th.accent, { radius: 2.5 })];
}

function imageItem(x, y, w, h, img, th, o = {}) {
  if (img) return { t: 'image', x, y, w, h, data: img.data, iw: img.w, ih: img.h, radius: o.radius ?? 16, circle: !!o.circle };
  // no picture: a designed placeholder panel
  return [
    rect(x, y, w, h, th.accent, { radius: o.radius ?? 16 }),
    circle(x + w * 0.78, y + h * 0.22, Math.min(w, h) * 0.32, th.accent2, { alpha: 0.55 }),
    circle(x + w * 0.25, y + h * 0.8, Math.min(w, h) * 0.22, th.accent3, { alpha: 0.6 }),
    circle(x + w * 0.5, y + h * 0.5, Math.min(w, h) * 0.12, 'FFFFFF', { alpha: 0.85 }),
  ];
}

function bulletsBox(th, x, y, w, h, bullets, max = 24) {
  return textBox(x, y, w, h, bullets.map((b) => ({ text: b, bullet: true })), { max, min: 13, font: th.body, color: th.text, lh: 1.25, gapEm: 0.7, bulletColor: th.accent });
}

function layoutSlide(s, th, deck, i, n, images) {
  const items = [];
  const push = (...xs) => xs.flat().forEach((x) => x && items.push(x));
  const img = images[i];
  const headBold = !/black|semibold/i.test(th.head);
  const dark = isDark(th);
  let bg = th.bg;
  switch (s.layout) {
    case 'title':
    case 'closing': {
      const cover = s.layout === 'title';
      if (th.style === 'bold') {
        push(decorations(th, 'cover', i));
        const fg = onColor(th.accent);
        if (img) push(imageItem(600, 60, 300, SH - 120, img, th, { radius: 20 }));
        push(textBox(M, 150, 450, 190, [s.title || deck.title], { max: cover ? 50 : 46, min: 24, font: th.head, bold: headBold, color: fg, lh: 1.08, valign: 'bottom' }));
        push(rect(M, 356, 70, 5, fg, { alpha: 0.9 }));
        push(textBox(M, 376, 440, 90, [s.subtitle || (cover ? deck.subtitle : '')], { max: 20, min: 13, font: th.body, color: fg, lh: 1.3 }));
      } else if (th.style === 'geometric') {
        push(decorations(th, 'cover', i));
        if (img) push(imageItem(560, 70, 340, 400, img, th, { radius: 200 }));
        push(rect(M, 150, 80, 6, th.accent, { radius: 3 }));
        push(textBox(M, 172, img ? 470 : 600, 180, [s.title || deck.title], { max: cover ? 54 : 48, min: 24, font: th.head, bold: headBold, color: th.text, lh: 1.08 }));
        push(textBox(M, 360, img ? 460 : 560, 90, [s.subtitle || (cover ? deck.subtitle : '')], { max: 22, min: 13, font: th.body, color: th.muted, lh: 1.3 }));
      } else {
        if (img) {
          push({ ...imageItem(0, 0, SW, SH, img, th, { radius: 0 }) }, rect(0, 0, SW, SH, '000000', { alpha: 0.55 }));
        }
        push(decorations(th, 'cover', i));
        const fg = img ? 'FFFFFF' : th.text;
        push(textBox(M, 150, SW - M * 2, 190, [s.title || deck.title], { max: cover ? 58 : 50, min: 24, font: th.head, bold: headBold, color: fg, lh: 1.08, align: 'center', valign: 'bottom' }));
        push(textBox(M + 80, 356, SW - M * 2 - 160, 80, [s.subtitle || (cover ? deck.subtitle : '')], { max: 22, min: 13, font: th.body, color: img ? 'E5E7EB' : th.muted, align: 'center', lh: 1.3 }));
      }
      break;
    }
    case 'section': {
      bg = th.style === 'minimal' ? th.surface : th.accent;
      const fg = onColor(bg);
      push(circle(SW - 140, SH / 2, 230, fg, { alpha: 0.07 }), circle(SW - 140, SH / 2, 150, fg, { alpha: 0.07 }));
      const num = deck.slides.slice(0, i + 1).filter((x) => x.layout === 'section').length;
      push(textBox(M, 120, 300, 120, [String(num).padStart(2, '0')], { max: 96, min: 40, font: th.head, bold: true, color: fg, lh: 1 }));
      push(textBox(M, 250, 640, 120, [s.title], { max: 44, min: 24, font: th.head, bold: headBold, color: fg, lh: 1.1 }));
      push(textBox(M, 380, 600, 70, [s.subtitle], { max: 20, min: 13, font: th.body, color: fg, lh: 1.3 }));
      break;
    }
    case 'cards': {
      push(decorations(th, 'inner', i), slideTitle(th, s.title));
      const k = s.cards.length;
      const gap = 22;
      const cw = (SW - M * 2 - gap * (k - 1)) / k;
      s.cards.forEach((c, j) => {
        const x = M + j * (cw + gap);
        const y = 170;
        const h = 290;
        const col = [th.accent, th.accent2, th.accent3, th.accent][j];
        push(rect(x, y, cw, h, th.surface, { radius: 16 }), rect(x, y, cw, 6, col, { radius: 3 }));
        push(circle(x + 44, y + 58, 26, col, { alpha: 0.16 }));
        push(textBox(x + 18, y + 40, 52, 36, [c.icon || String(j + 1)], { max: 24, min: 14, font: th.body, color: col, align: 'center', bold: true, valign: 'middle' }));
        push(textBox(x + 22, y + 100, cw - 44, 54, [c.title], { max: 20, min: 13, font: th.head, bold: headBold, color: th.text, lh: 1.15 }));
        push(textBox(x + 22, y + 160, cw - 44, h - 180, [c.text], { max: 15, min: 10, font: th.body, color: th.muted, lh: 1.35 }));
      });
      break;
    }
    case 'two_column': {
      push(decorations(th, 'inner', i), slideTitle(th, s.title));
      const cw = (SW - M * 2 - 24) / 2;
      [s.left, s.right].forEach((c, j) => {
        const x = M + j * (cw + 24);
        const col = j ? th.accent2 : th.accent;
        push(rect(x, 168, cw, 300, th.surface, { radius: 16 }), rect(x, 168, 6, 300, col, { radius: 3 }));
        push(textBox(x + 28, 186, cw - 50, 40, [c.heading], { max: 22, min: 14, font: th.head, bold: headBold, color: col }));
        push(bulletsBox(th, x + 28, 236, cw - 50, 216, c.bullets, 18));
      });
      break;
    }
    case 'stats': {
      push(decorations(th, 'inner', i), slideTitle(th, s.title));
      const k = s.stats.length;
      const gap = 24;
      const cw = (SW - M * 2 - gap * (k - 1)) / k;
      s.stats.forEach((st, j) => {
        const x = M + j * (cw + gap);
        const col = [th.accent, th.accent2, th.accent3, th.accent][j];
        push(rect(x, 190, cw, 230, th.surface, { radius: 18 }));
        push(textBox(x + 16, 222, cw - 32, 90, [st.value], { max: 64, min: 26, font: th.head, bold: true, color: col, align: 'center', valign: 'middle', lh: 1 }));
        push(rect(x + cw / 2 - 20, 324, 40, 3, col, { alpha: 0.6 }));
        push(textBox(x + 20, 340, cw - 40, 66, [st.label], { max: 17, min: 11, font: th.body, color: th.muted, align: 'center', lh: 1.3 }));
      });
      break;
    }
    case 'quote': {
      bg = dark ? th.surface : th.surface;
      push(circle(120, 120, 180, th.accent, { alpha: 0.1 }));
      push(textBox(M + 10, 50, 160, 150, ['“'], { max: 160, min: 60, font: 'Georgia', bold: true, color: th.accent, lh: 1 }));
      push(textBox(M + 90, 150, SW - M * 2 - 180, 230, [s.quote], { max: 36, min: 18, font: /georgia/i.test(th.head) ? th.head : 'Georgia', italic: true, color: th.text, lh: 1.3, align: 'center', valign: 'middle' }));
      push(rect(SW / 2 - 30, 396, 60, 4, th.accent, { radius: 2 }));
      push(textBox(M, 412, SW - M * 2, 34, [s.author ? `— ${s.author}` : ''], { max: 18, min: 12, font: th.body, color: th.muted, align: 'center', bold: true }));
      break;
    }
    case 'timeline': {
      push(decorations(th, 'inner', i), slideTitle(th, s.title));
      const k = s.steps.length;
      const y = 300;
      push(rect(M, y - 2, SW - M * 2, 4, th.accent, { alpha: 0.35, radius: 2 }));
      const step = (SW - M * 2) / k;
      s.steps.forEach((st, j) => {
        const cx = M + step * (j + 0.5);
        const col = [th.accent, th.accent2, th.accent3][j % 3];
        push(circle(cx, y, 20, col), circle(cx, y, 30, col, { alpha: 0.18 }));
        push(textBox(cx - 12, y - 11, 24, 22, [String(j + 1)], { max: 14, min: 10, font: th.body, bold: true, color: onColor(col), align: 'center', valign: 'middle' }));
        push(textBox(cx - step / 2 + 8, y - 96, step - 16, 50, [st.label], { max: 20, min: 12, font: th.head, bold: headBold, color: col, align: 'center', valign: 'bottom', lh: 1.1 }));
        push(textBox(cx - step / 2 + 8, y + 46, step - 16, 140, [st.text], { max: 15, min: 10, font: th.body, color: th.muted, align: 'center', lh: 1.35 }));
      });
      break;
    }
    case 'image': {
      push(imageItem(0, 0, SW * 0.46, SH, img, th, { radius: 0 }));
      push(textBox(SW * 0.46 + 50, 70, SW * 0.54 - 100, 100, [s.title], { max: 34, min: 20, font: th.head, bold: headBold, color: th.text, lh: 1.1, valign: 'bottom' }));
      push(rect(SW * 0.46 + 50, 182, 56, 5, th.accent, { radius: 2.5 }));
      push(bulletsBox(th, SW * 0.46 + 50, 210, SW * 0.54 - 100, 270, s.bullets, 20));
      break;
    }
    case 'table': {
      push(decorations(th, 'inner', i), slideTitle(th, s.title));
      push({ t: 'table', x: M, y: 168, w: SW - M * 2, h: Math.min(310, 52 * (s.rows.length + 1)), columns: s.columns, rows: s.rows, th });
      break;
    }
    case 'chart': {
      push(decorations(th, 'inner', i), slideTitle(th, s.title));
      const side = s.bullets.length > 0;
      push({ t: 'chart', x: M, y: 160, w: side ? 560 : SW - M * 2, h: 320, chart: s.chart, th });
      if (side) push(rect(M + 590, 170, SW - M * 2 - 590, 300, th.surface, { radius: 16 }), bulletsBox(th, M + 612, 190, SW - M * 2 - 634, 260, s.bullets, 17));
      break;
    }
    default: {
      // bullets
      push(decorations(th, 'inner', i));
      if (img) {
        push(slideTitle(th, s.title, 46, 480));
        push(bulletsBox(th, M, 160, 470, 320, s.bullets));
        push(imageItem(580, 60, 320, 420, img, th, { radius: 18 }));
      } else {
        push(slideTitle(th, s.title));
        push(bulletsBox(th, M, 162, SW - M * 2 - (s.bullets.length > 4 ? 0 : 140), 320, s.bullets));
      }
    }
  }
  if (!['title', 'closing', 'section'].includes(s.layout)) push(footer(th, deck, i, n));
  return { w: SW, h: SH, bg, items, notes: s.notes };
}

function deckPages(deck, themeId, images = {}) {
  const th = theme(themeId);
  return deck.slides.map((s, i) => layoutSlide(s, th, deck, i, deck.slides.length, images));
}

// ------------------------------------------------------------------ graphics (posters, social posts, cards)
function textStack(area, g, th, o) {
  const { x, y, w, h } = area;
  const u = Math.min(w, h * 1.3) / 1000;
  const align = o.align || 'left';
  const fg = o.fg;
  const head = o.headFont || th.head;
  const entries = [
    g.tag && { key: 'tag', text: g.tag, weight: 0.5, max: 30 * u + 8, font: th.body, bold: true, upper: true, spacing: 2 },
    g.headline && { key: 'headline', text: g.headline, weight: 3.2, max: 150 * u + 16, font: head, bold: !/black|semibold/i.test(head), lh: 1.04 },
    g.subheadline && { key: 'sub', text: g.subheadline, weight: 1.1, max: 54 * u + 8, font: th.body, lh: 1.2 },
    g.body && { key: 'body', text: g.body, weight: 1.4, max: 36 * u + 7, font: th.body, lh: 1.35 },
    g.details.length && { key: 'details', text: g.details.join('   •   '), weight: 0.8, max: 30 * u + 6, font: th.body, bold: true },
    g.cta && { key: 'cta', text: g.cta, weight: 0.9, max: 36 * u + 7, font: th.body, bold: true },
  ].filter(Boolean);
  const gap = h * 0.035;
  const avail = h - gap * (entries.length - 1);
  const totalW = entries.reduce((a, e) => a + e.weight, 0);
  const built = entries.map((e) => {
    const eh = (avail * e.weight) / totalW;
    if (e.key === 'cta') {
      const size = Math.min(e.max, eh * 0.42);
      const bw = Math.min(w, textWidth(e.text, size, e.font, true) + size * 2.6);
      const bh = size * 2.3;
      return { h: bh, make: (yy) => {
        const bx = align === 'center' ? x + (w - bw) / 2 : align === 'right' ? x + w - bw : x;
        return [rect(bx, yy, bw, bh, o.ctaBg, { radius: bh / 2 }), textBox(bx, yy, bw, bh, [e.text], { max: size, min: 8, font: e.font, bold: true, color: o.ctaFg, align: 'center', valign: 'middle' })];
      } };
    }
    if (e.key === 'tag') {
      const size = Math.min(e.max, eh * 0.6);
      const tw = Math.min(w, textWidth(e.text.toUpperCase(), size, e.font, true) + e.text.length * 2 + size * 2);
      const th2 = size * 2;
      return { h: th2, make: (yy) => {
        const bx = align === 'center' ? x + (w - tw) / 2 : align === 'right' ? x + w - tw : x;
        return [rect(bx, yy, tw, th2, o.tagBg, { radius: th2 / 2, alpha: o.tagAlpha ?? 1 }), textBox(bx, yy, tw, th2, [e.text], { max: size, min: 7, font: e.font, bold: true, upper: true, spacing: 2, color: o.tagFg, align: 'center', valign: 'middle' })];
      } };
    }
    const tb = textBox(0, 0, w, eh, [e.text], { max: e.max, min: Math.max(8, e.max * 0.3), font: e.font, bold: !!e.bold, color: e.key === 'headline' ? fg : e.key === 'details' ? o.accentFg || fg : o.mutedFg || fg, align, lh: e.lh || 1.2 });
    if (!tb) return { h: 0, make: () => [] };
    const realH = textHeight(tb);
    return { h: realH, make: (yy) => [{ ...tb, x, y: yy, h: realH + 2 }] };
  });
  const used = built.reduce((a, b) => a + b.h, 0) + gap * (built.length - 1);
  let yy = y + (o.valign === 'top' ? 0 : o.valign === 'bottom' ? h - used : (h - used) / 2);
  const out = [];
  for (const b of built) {
    out.push(...b.make(yy));
    yy += b.h + gap;
  }
  return out;
}

function graphicPages(g, themeId, formatId, layout = 'bold', image = null) {
  const th = theme(themeId);
  const f = FORMATS[formatId] || FORMATS['instagram-post'];
  const { w: W, h: H } = f;
  const u = Math.min(W, H) / 1000;
  const pad = Math.min(W, H) * 0.08;
  const wide = W / H > 1.45;
  const tall = H / W > 1.25;
  const items = [];
  const push = (...xs) => xs.flat().forEach((x) => x && items.push(x));
  let bg = th.bg;
  const brandLine = (fg, align = 'left', area = { x: pad, w: W - pad * 2 }, inset = pad * 0.55) => g.brand && textBox(area.x, H - inset - 30 * u - 6, area.w, 30 * u + 10, [g.brand], { max: 28 * u + 6, min: 7, font: th.head, bold: true, color: fg, align, valign: 'middle' });
  const art = (a, o = {}) => {
    if (image) return imageItem(a.x, a.y, a.w, a.h, image, th, { radius: o.radius ?? 0, circle: o.circle });
    const r = Math.min(a.w, a.h);
    const parts = [rect(a.x, a.y, a.w, a.h, o.fill || th.accent, { radius: o.radius ?? 0 })];
    parts.push(circle(a.x + a.w * 0.8, a.y + a.h * 0.2, r * 0.42, th.accent2, { alpha: 0.75 }), circle(a.x + a.w * 0.15, a.y + a.h * 0.88, r * 0.3, th.accent3, { alpha: 0.7 }), circle(a.x + a.w * 0.5, a.y + a.h * 0.5, r * 0.3, 'FFFFFF', { alpha: 0.16 }));
    if (g.icon) parts.push(textBox(a.x, a.y + a.h * 0.3, a.w, a.h * 0.4, [g.icon], { max: r * 0.28, min: 10, font: 'Segoe UI Emoji', color: 'FFFFFF', align: 'center', valign: 'middle', lh: 1 }));
    return parts;
  };

  if (layout === 'split') {
    let A;
    let T;
    if (wide) {
      A = { x: 0, y: 0, w: W * 0.45, h: H };
      T = { x: W * 0.45 + pad, y: pad, w: W * 0.55 - pad * 2, h: H - pad * 2 - (g.brand ? 40 * u : 0) };
    } else {
      const ah = tall ? H * 0.5 : H * 0.48;
      A = { x: 0, y: 0, w: W, h: ah };
      T = { x: pad, y: ah + pad * 0.7, w: W - pad * 2, h: H - ah - pad * 1.5 - (g.brand ? 50 * u : 0) };
    }
    push(art(A), rect(wide ? A.w : 0, wide ? 0 : A.h, wide ? 12 * u : W, wide ? H : 12 * u, th.accent2));
    push(textStack(T, g, th, { fg: th.text, mutedFg: th.muted, accentFg: th.accent, ctaBg: th.accent, ctaFg: onColor(th.accent), tagBg: th.accent, tagFg: onColor(th.accent), tagAlpha: 1 }));
    push(brandLine(th.muted, 'left', wide ? { x: T.x, w: T.w } : undefined));
  } else if (layout === 'centered') {
    if (image) {
      push(art({ x: 0, y: 0, w: W, h: H }), rect(0, 0, W, H, '000000', { alpha: 0.55 }));
    } else {
      push(circle(0, 0, Math.min(W, H) * 0.42, th.accent, { alpha: 0.9 }), circle(W, H, Math.min(W, H) * 0.5, th.accent2, { alpha: 0.85 }), circle(W * 0.9, H * 0.12, Math.min(W, H) * 0.08, th.accent3), circle(W * 0.1, H * 0.86, Math.min(W, H) * 0.05, th.accent3, { alpha: 0.8 }));
      push(rect(pad * 1.1, pad * 1.1, W - pad * 2.2, H - pad * 2.2, th.bg, { radius: 30 * u, alpha: 0.92 }));
    }
    const fg = image ? 'FFFFFF' : th.text;
    const T = { x: pad * 1.8, y: pad * 1.6, w: W - pad * 3.6, h: H - pad * 3.2 - (g.brand ? 50 * u : 0) };
    if (g.icon && !image && !wide) {
      push(textBox(W / 2 - 60 * u, pad * 1.6, 120 * u, 110 * u, [g.icon], { max: 90 * u, min: 10, font: 'Segoe UI Emoji', color: th.accent, align: 'center', valign: 'middle', lh: 1 }));
      T.y += 120 * u;
      T.h -= 120 * u;
    }
    push(textStack(T, g, th, { align: 'center', fg, mutedFg: image ? 'E5E7EB' : th.muted, accentFg: image ? 'FFFFFF' : th.accent, ctaBg: th.accent, ctaFg: onColor(th.accent), tagBg: th.accent2, tagFg: onColor(th.accent2) }));
    push(brandLine(image ? 'FFFFFF' : th.muted, 'center', { x: pad * 1.8, w: W - pad * 3.6 }));
    if (!image) items.forEach((it) => it.t === 'text' && it.y > H - pad * 2.2 && (it.y -= pad * 0.6));
  } else if (layout === 'frame') {
    bg = th.surface;
    const fg = th.text;
    const head = /georgia/i.test(th.head) ? th.head : 'Georgia';
    const fpad = pad * 0.55;
    push(rect(fpad, fpad, W - fpad * 2, H - fpad * 2, null, { stroke: th.accent, strokeW: 4 * u + 1 }), rect(fpad + 14 * u, fpad + 14 * u, W - (fpad + 14 * u) * 2, H - (fpad + 14 * u) * 2, null, { stroke: th.accent, strokeW: 1.5 * u + 0.5, alpha: 0.6 }));
    if (image && !wide) {
      const r = Math.min(W, H) * 0.17;
      push(imageItem(W / 2 - r, fpad + 60 * u, r * 2, r * 2, image, th, { circle: true }));
    }
    const top = image && !wide ? fpad + 80 * u + Math.min(W, H) * 0.34 : pad * 1.4;
    push(rect(W / 2 - 50 * u, top, 100 * u, 3 * u + 1, th.accent));
    const T = { x: pad * 1.5, y: top + 30 * u, w: W - pad * 3, h: H - top - pad * 1.6 - 30 * u - (g.brand ? 40 * u : 0) };
    push(textStack(T, g, th, { align: 'center', fg, headFont: head, mutedFg: th.muted, accentFg: th.accent, ctaBg: th.accent, ctaFg: onColor(th.accent), tagBg: th.accent, tagFg: onColor(th.accent), tagAlpha: 0.15 }));
    items.forEach((it) => it.t === 'text' && it.color === onColor(th.accent) && it.upper && (it.color = th.accent));
    push(brandLine(th.accent, 'center', undefined, fpad + 14 * u + Math.min(W, H) * 0.06));
  } else {
    // bold
    bg = th.accent;
    const fg = onColor(th.accent);
    const r = Math.min(W, H);
    push(circle(W * 0.92, H * 0.08, r * 0.32, th.accent2, { alpha: 0.9 }), circle(W * 0.92, H * 0.08, r * 0.42, null, { stroke: fg, strokeW: 3 * u + 1, alpha: 0.3 }), circle(W * 0.06, H * 0.98, r * 0.2, th.accent3, { alpha: 0.85 }));
    let T = { x: pad, y: pad, w: W - pad * 2, h: H - pad * 2 - (g.brand ? 50 * u : 0) };
    if (image) {
      if (wide) {
        push(imageItem(W * 0.58, pad * 0.8, W * 0.42 - pad * 0.8, H - pad * 1.6, image, th, { radius: 24 * u }));
        T = { ...T, w: W * 0.58 - pad * 1.6 };
      } else {
        const ih = H * (tall ? 0.36 : 0.4);
        push(imageItem(pad, pad, W - pad * 2, ih, image, th, { radius: 28 * u }));
        T = { ...T, y: pad + ih + pad * 0.5, h: H - ih - pad * 2.5 - (g.brand ? 50 * u : 0) };
      }
    } else if (g.icon) {
      push(textBox(W * 0.92 - r * 0.2, H * 0.08 - r * 0.05, r * 0.24, r * 0.24, [g.icon], { max: r * 0.15, min: 10, font: 'Segoe UI Emoji', color: fg, align: 'center', valign: 'middle', lh: 1 }));
    }
    if (!image && !wide) T = { ...T, y: T.y + r * 0.34, h: T.h - r * 0.34 };
    if (!image && wide) T = { ...T, w: W * 0.66 - pad };
    push(textStack(T, g, th, { fg, mutedFg: fg, accentFg: fg, ctaBg: th.bg, ctaFg: th.accent, tagBg: fg, tagFg: th.accent, valign: image ? 'top' : tall ? 'middle' : 'bottom' }));
    push(brandLine(fg));
  }
  return [{ w: W, h: H, bg, items }];
}

// ------------------------------------------------------------------ SVG drawing
let clipId = 0;
function svgItem(it, defs) {
  if (it.t === 'rect') {
    const fill = it.fill ? `fill="${hex(it.fill)}" fill-opacity="${it.alpha}"` : 'fill="none"';
    const stroke = it.stroke ? ` stroke="${hex(it.stroke)}" stroke-width="${it.strokeW || 1}" stroke-opacity="${it.fill ? 1 : it.alpha}"` : '';
    return `<rect x="${r2(it.x)}" y="${r2(it.y)}" width="${r2(it.w)}" height="${r2(it.h)}" rx="${r2(it.radius || 0)}" ${fill}${stroke}/>`;
  }
  if (it.t === 'ellipse') {
    const fill = it.fill ? `fill="${hex(it.fill)}" fill-opacity="${it.alpha}"` : 'fill="none"';
    const stroke = it.stroke ? ` stroke="${hex(it.stroke)}" stroke-width="${it.strokeW || 1}" stroke-opacity="${it.fill ? 1 : it.alpha}"` : '';
    return `<ellipse cx="${r2(it.x + it.w / 2)}" cy="${r2(it.y + it.h / 2)}" rx="${r2(it.w / 2)}" ry="${r2(it.h / 2)}" ${fill}${stroke}/>`;
  }
  if (it.t === 'image') {
    const id = `c${++clipId}`;
    defs.push(it.circle ? `<clipPath id="${id}"><ellipse cx="${r2(it.x + it.w / 2)}" cy="${r2(it.y + it.h / 2)}" rx="${r2(it.w / 2)}" ry="${r2(it.h / 2)}"/></clipPath>` : `<clipPath id="${id}"><rect x="${r2(it.x)}" y="${r2(it.y)}" width="${r2(it.w)}" height="${r2(it.h)}" rx="${r2(it.radius || 0)}"/></clipPath>`);
    return `<image href="${it.data}" x="${r2(it.x)}" y="${r2(it.y)}" width="${r2(it.w)}" height="${r2(it.h)}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${id})"/>`;
  }
  if (it.t === 'text') return svgText(it);
  if (it.t === 'chart') return svgChart(it);
  if (it.t === 'table') return svgTable(it);
  return '';
}
const r2 = (n) => Math.round(n * 100) / 100;
const fontCss = (f) => `${f.includes(' ') ? `'${f}'` : f}, 'Segoe UI', Arial, sans-serif`;
function svgText(it) {
  const L = it.size * it.lh;
  const blockH = textHeight(it);
  let y = it.y + (it.valign === 'middle' ? (it.h - blockH) / 2 : it.valign === 'bottom' ? it.h - blockH : 0);
  const out = [];
  const anchor = it.align === 'center' ? 'middle' : it.align === 'right' ? 'end' : 'start';
  const attrs = `font-family="${esc(fontCss(it.font || 'Segoe UI'))}" font-size="${r2(it.size)}" fill="${hex(it.color || '000000')}"${it.bold ? ' font-weight="700"' : ''}${it.italic ? ' font-style="italic"' : ''}${it.spacing ? ` letter-spacing="${it.spacing}"` : ''}`;
  for (const p of it.paras) {
    const indent = p.bullet ? it.size * 1.2 : 0;
    p.lines.forEach((line, j) => {
      const base = y + (L - it.size) / 2 + it.size * 0.84;
      const x = it.align === 'center' ? it.x + indent + (it.w - indent) / 2 : it.align === 'right' ? it.x + it.w : it.x + indent;
      if (p.bullet && j === 0) out.push(`<circle cx="${r2(it.x + it.size * 0.35)}" cy="${r2(base - it.size * 0.33)}" r="${r2(it.size * 0.17)}" fill="${hex(it.bulletColor)}"/>`);
      out.push(`<text x="${r2(x)}" y="${r2(base)}" text-anchor="${anchor}" ${attrs}>${esc(it.upper ? line.toUpperCase() : line)}</text>`);
      y += L;
    });
    y += it.gap;
  }
  return out.join('');
}
function svgChart(it) {
  const { chart: c, th } = it;
  const cols = [th.accent, th.accent2, th.accent3, th.muted];
  const out = [];
  const font = `font-family="${esc(fontCss(th.body))}"`;
  if (c.type === 'pie' || c.type === 'doughnut') {
    const vals = c.series[0].values.map((v) => Math.max(0, v));
    const sum = vals.reduce((a, b) => a + b, 0) || 1;
    const r = Math.min(it.w * 0.55, it.h) / 2 - 10;
    const cx = it.x + r + 10;
    const cy = it.y + it.h / 2;
    let a0 = -Math.PI / 2;
    const pal = [th.accent, th.accent2, th.accent3, th.muted, th.text, th.surface];
    vals.forEach((v, i) => {
      const a1 = a0 + (v / sum) * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p = (a) => `${r2(cx + r * Math.cos(a))} ${r2(cy + r * Math.sin(a))}`;
      out.push(vals.length === 1 ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${hex(pal[0])}"/>` : `<path d="M ${cx} ${cy} L ${p(a0)} A ${r} ${r} 0 ${large} 1 ${p(a1)} Z" fill="${hex(pal[i % pal.length])}" stroke="${hex(th.bg)}" stroke-width="2"/>`);
      out.push(`<rect x="${r2(it.x + r * 2 + 40)}" y="${r2(it.y + 30 + i * 30)}" width="14" height="14" rx="3" fill="${hex(pal[i % pal.length])}"/><text x="${r2(it.x + r * 2 + 62)}" y="${r2(it.y + 42 + i * 30)}" ${font} font-size="14" fill="${hex(th.text)}">${esc(`${c.labels[i]} (${Math.round((v / sum) * 100)}%)`)}</text>`);
      a0 = a1;
    });
    if (c.type === 'doughnut') out.push(`<circle cx="${cx}" cy="${cy}" r="${r * 0.55}" fill="${hex(th.bg)}"/>`);
    return out.join('');
  }
  const all = c.series.flatMap((s) => s.values);
  const max = Math.max(1, ...all);
  const left = it.x + 44;
  const bottom = it.y + it.h - 30 - (c.series.length > 1 ? 24 : 0);
  const top = it.y + 10;
  const cw = it.x + it.w - left;
  for (let k = 0; k <= 4; k++) {
    const yy = bottom - ((bottom - top) * k) / 4;
    out.push(`<line x1="${left}" x2="${r2(left + cw)}" y1="${r2(yy)}" y2="${r2(yy)}" stroke="${hex(th.muted)}" stroke-opacity="0.25"/><text x="${left - 8}" y="${r2(yy + 4)}" text-anchor="end" ${font} font-size="11" fill="${hex(th.muted)}">${esc(fmtNum((max * k) / 4))}</text>`);
  }
  const n = c.labels.length;
  const slot = cw / n;
  c.labels.forEach((l, i) => out.push(`<text x="${r2(left + slot * (i + 0.5))}" y="${r2(bottom + 18)}" text-anchor="middle" ${font} font-size="12" fill="${hex(th.muted)}">${esc(l)}</text>`));
  if (c.type === 'line') {
    c.series.forEach((s, j) => {
      const pts = s.values.map((v, i) => `${r2(left + slot * (i + 0.5))},${r2(bottom - ((bottom - top) * v) / max)}`);
      out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${hex(cols[j])}" stroke-width="3.5" stroke-linejoin="round"/>`);
      pts.forEach((p) => out.push(`<circle cx="${p.split(',')[0]}" cy="${p.split(',')[1]}" r="4.5" fill="${hex(cols[j])}"/>`));
    });
  } else {
    const k = c.series.length;
    const bw = (slot * 0.7) / k;
    c.series.forEach((s, j) => s.values.forEach((v, i) => {
      const h = ((bottom - top) * Math.max(0, v)) / max;
      out.push(`<rect x="${r2(left + slot * i + slot * 0.15 + bw * j)}" y="${r2(bottom - h)}" width="${r2(bw - 3)}" height="${r2(h)}" rx="3" fill="${hex(cols[j])}"/>`);
    }));
  }
  if (c.series.length > 1) c.series.forEach((s, j) => out.push(`<rect x="${r2(left + j * 150)}" y="${r2(it.y + it.h - 14)}" width="12" height="12" rx="3" fill="${hex(cols[j])}"/><text x="${r2(left + j * 150 + 18)}" y="${r2(it.y + it.h - 3)}" ${font} font-size="12" fill="${hex(th.text)}">${esc(s.name)}</text>`));
  return out.join('');
}
const fmtNum = (v) => (v >= 1e6 ? `${r2(v / 1e6)}M` : v >= 1e3 ? `${r2(v / 1e3)}k` : String(r2(v)));
function svgTable(it) {
  const { th } = it;
  const out = [];
  const nr = it.rows.length + 1;
  const rh = it.h / nr;
  const cw = it.w / it.columns.length;
  const size = clamp(rh * 0.38, 9, 16);
  const font = `font-family="${esc(fontCss(th.body))}" font-size="${r2(size)}"`;
  out.push(`<rect x="${it.x}" y="${it.y}" width="${it.w}" height="${r2(rh)}" rx="8" fill="${hex(th.accent)}"/>`);
  it.columns.forEach((c, j) => out.push(`<text x="${r2(it.x + cw * j + 14)}" y="${r2(it.y + rh / 2 + size * 0.35)}" ${font} font-weight="700" fill="${hex(onColor(th.accent))}">${esc(clip(c, cw - 20, size))}</text>`));
  it.rows.forEach((row, i) => {
    const y = it.y + rh * (i + 1);
    if (i % 2 === 0) out.push(`<rect x="${it.x}" y="${r2(y)}" width="${it.w}" height="${r2(rh)}" fill="${hex(th.surface)}"/>`);
    row.forEach((c, j) => out.push(`<text x="${r2(it.x + cw * j + 14)}" y="${r2(y + rh / 2 + size * 0.35)}" ${font} fill="${hex(th.text)}">${esc(clip(c, cw - 20, size))}</text>`));
  });
  return out.join('');
}
function clip(text, w, size) {
  let t = String(text);
  if (textWidth(t, size) <= w) return t;
  while (t.length > 1 && textWidth(`${t}…`, size) > w) t = t.slice(0, -1);
  return `${t}…`;
}
function pageSvg(page, width) {
  const defs = [];
  const body = page.items.map((it) => svgItem(it, defs)).join('');
  const sz = width ? ` width="${width}" height="${Math.round((width * page.h) / page.w)}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${page.w} ${page.h}"${sz}><defs>${defs.join('')}</defs><rect width="${page.w}" height="${page.h}" fill="${hex(page.bg)}"/>${body}</svg>`;
}
const svgDataUrl = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

// ------------------------------------------------------------------ PowerPoint
async function deckToPptx(deck, themeId, images = {}) {
  const PptxGenJS = require('pptxgenjs');
  const th = theme(themeId);
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // 13.33 × 7.5 in = 960 × 540 pt
  pptx.title = deck.title;
  pptx.company = 'Made with Colab Connect';
  const I = (pt) => pt / 72;
  const pages = deckPages(deck, themeId, images);
  for (const page of pages) {
    const slide = pptx.addSlide();
    slide.background = { color: page.bg };
    for (const it of page.items) addToSlide(pptx, slide, it, I, th);
    if (page.notes) slide.addNotes(page.notes);
  }
  return pptx.write({ outputType: 'nodebuffer' });
}
function addToSlide(pptx, slide, it, I, th) {
  const box = { x: I(it.x), y: I(it.y), w: I(it.w), h: I(it.h) };
  if (it.t === 'rect' || it.t === 'ellipse') {
    const shape = it.t === 'ellipse' ? pptx.ShapeType.ellipse : it.radius ? pptx.ShapeType.roundRect : pptx.ShapeType.rect;
    slide.addShape(shape, {
      ...box,
      fill: it.fill ? { color: it.fill, transparency: Math.round((1 - it.alpha) * 100) } : { type: 'none' },
      line: it.stroke ? { color: it.stroke, width: it.strokeW || 1, transparency: it.fill ? 0 : Math.round((1 - it.alpha) * 100) } : { type: 'none' },
      ...(it.radius && it.t === 'rect' ? { rectRadius: Math.min(I(it.radius), Math.min(box.w, box.h) / 2) } : {}),
    });
  } else if (it.t === 'image') {
    const ratio = it.ih && it.iw ? it.ih / it.iw : box.h / box.w;
    slide.addImage({ data: it.data.replace(/^data:/, ''), x: box.x, y: box.y, w: box.w, h: box.w * ratio, sizing: { type: 'cover', w: box.w, h: box.h }, rounding: !!it.circle });
  } else if (it.t === 'text') {
    const n = it.paras.length;
    const runs = it.paras.map((p, i) => ({
      text: (it.upper ? p.lines.join(' ').toUpperCase() : p.lines.join(' ')),
      options: { breakLine: i < n - 1, bullet: p.bullet ? { indent: Math.round(it.size * 1.2) } : false, paraSpaceAfter: i < n - 1 ? Math.round(it.gap) : 0 },
    }));
    slide.addText(runs, {
      ...box,
      h: Math.max(box.h, I(textHeight(it))),
      fontFace: it.font, fontSize: Math.round(it.size * 10) / 10, color: it.color, bold: it.bold, italic: it.italic,
      align: it.align, valign: it.valign === 'middle' ? 'middle' : it.valign === 'bottom' ? 'bottom' : 'top',
      margin: 0, lineSpacingMultiple: Math.round((it.lh / officeLine(it.font)) * 100) / 100, fit: 'none', wrap: true,
      ...(it.spacing ? { charSpacing: it.spacing } : {}),
    });
  } else if (it.t === 'chart') {
    const c = it.chart;
    const type = { bar: pptx.ChartType.bar, line: pptx.ChartType.line, pie: pptx.ChartType.pie, doughnut: pptx.ChartType.doughnut }[c.type];
    const data = c.series.map((s) => ({ name: s.name, labels: c.labels, values: s.values }));
    const pie = c.type === 'pie' || c.type === 'doughnut';
    slide.addChart(type, pie ? data.slice(0, 1) : data, {
      ...box,
      chartColors: pie ? [th.accent, th.accent2, th.accent3, th.muted, th.text, th.surface] : c.series.length === 1 ? Array(c.labels.length).fill(th.accent) : [th.accent, th.accent2, th.accent3, th.muted],
      showLegend: pie || c.series.length > 1, legendPos: pie ? 'r' : 'b', legendColor: th.text, legendFontFace: th.body,
      catAxisLabelColor: th.muted, valAxisLabelColor: th.muted, catAxisLabelFontFace: th.body, valAxisLabelFontFace: th.body,
      valGridLine: { color: th.muted, style: 'dash', size: 0.5 }, catGridLine: { style: 'none' },
      showPercent: pie, dataLabelColor: 'FFFFFF', barGapWidthPct: 60, lineSize: 3, lineDataSymbolSize: 8,
    });
  } else if (it.t === 'table') {
    const fgH = onColor(th.accent);
    const rows = [
      it.columns.map((c) => ({ text: c, options: { bold: true, color: fgH, fill: { color: th.accent } } })),
      ...it.rows.map((r, i) => r.map((c) => ({ text: c, options: { color: th.text, fill: { color: i % 2 === 0 ? th.surface : th.bg } } }))),
    ];
    slide.addTable(rows, { ...box, fontFace: th.body, fontSize: Math.round(clamp((it.h / rows.length) * 0.38, 9, 16)), border: { type: 'none' }, margin: 0.08, valign: 'middle', rowH: box.h / rows.length });
  }
}

// ------------------------------------------------------------------ Word
async function docToDocx(doc, themeId, opts = {}) {
  const D = require('docx');
  const th = theme(themeId);
  const head = th.head.replace(/ (Semibold|Black)$/, '');
  const body = th.body;
  const children = [];
  const P = (o) => new D.Paragraph(o);
  const T = (text, o = {}) => new D.TextRun({ text, font: body, ...o });
  const noBorder = { style: D.BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: noBorder, bottom: noBorder, left: noBorder, right: noBorder, insideHorizontal: noBorder, insideVertical: noBorder };
  const isLetter = opts.docType === 'letter';

  // cover band
  if (!isLetter) {
    const coverCell = new D.TableCell({
      shading: { type: D.ShadingType.CLEAR, color: 'auto', fill: th.accent },
      margins: { top: 500, bottom: 500, left: 500, right: 500 },
      borders: noBorders,
      children: [
        P({ children: [T(doc.subtitle && opts.docType !== 'resume' ? (DOC_TYPES[opts.docType] || '').toUpperCase() : '', { color: onColor(th.accent), size: 18, bold: true, characterSpacing: 40 })], spacing: { after: 120 } }),
        P({ children: [new D.TextRun({ text: doc.title, font: head, size: 60, bold: true, color: onColor(th.accent) })], spacing: { after: 160 } }),
        ...(doc.subtitle ? [P({ children: [T(doc.subtitle, { color: onColor(th.accent), size: 26 })] })] : []),
        ...(doc.author || doc.date ? [P({ spacing: { before: 240 }, children: [T([doc.author, doc.date].filter(Boolean).join('  ·  '), { color: onColor(th.accent), size: 20 })] })] : []),
      ],
    });
    children.push(new D.Table({ width: { size: 100, type: D.WidthType.PERCENTAGE }, borders: noBorders, rows: [new D.TableRow({ children: [coverCell] })] }));
    children.push(P({ spacing: { after: 300 }, children: [] }));
    // contents list for longer documents
    const tops = doc.sections.filter((s) => s.heading && s.level === 1);
    if (tops.length >= 4 && opts.docType !== 'resume') {
      children.push(P({ children: [new D.TextRun({ text: 'Contents', font: head, size: 30, bold: true, color: th.accent })], spacing: { after: 120 } }));
      tops.forEach((s, i) => children.push(P({ children: [T(`${String(i + 1).padStart(2, '0')}   `, { color: th.accent, bold: true }), T(s.heading, { color: th.text })], spacing: { after: 60 } })));
      children.push(P({ children: [], spacing: { after: 200 } }));
    }
  } else {
    children.push(P({ children: [new D.TextRun({ text: doc.title, font: head, size: 36, bold: true, color: th.accent })], spacing: { after: 80 } }));
    if (doc.subtitle) children.push(P({ children: [T(doc.subtitle, { color: th.muted, size: 20 })], spacing: { after: 300 } }));
  }

  for (const s of doc.sections) {
    if (s.heading) {
      children.push(P({
        heading: s.level === 2 ? D.HeadingLevel.HEADING_2 : D.HeadingLevel.HEADING_1,
        spacing: { before: s.level === 2 ? 240 : 360, after: 120 },
        border: s.level === 1 ? { bottom: { color: th.accent, space: 4, style: D.BorderStyle.SINGLE, size: 12 } } : undefined,
        children: [new D.TextRun({ text: s.heading, font: head, bold: true, size: s.level === 2 ? 26 : 32, color: s.level === 2 ? th.accent : th.text })],
      }));
    }
    for (const b of s.blocks) {
      if (b.type === 'paragraph') children.push(P({ children: [T(b.text, { size: 22, color: th.text })], spacing: { after: 160, line: 300 } }));
      else if (b.type === 'bullets' || b.type === 'numbered') {
        b.items.forEach((x) => children.push(P({ children: [T(x, { size: 22, color: th.text })], numbering: { reference: b.type === 'numbered' ? 'cc-num' : 'cc-bul', level: 0 }, spacing: { after: 80, line: 290 } })));
        children.push(P({ children: [], spacing: { after: 80 } }));
      } else if (b.type === 'table') {
        const n = b.columns.length;
        const cell = (text, i, header) => new D.TableCell({
          shading: { type: D.ShadingType.CLEAR, color: 'auto', fill: header ? th.accent : i % 2 === 0 ? th.surface : 'FFFFFF' },
          margins: { top: 90, bottom: 90, left: 120, right: 120 },
          width: { size: Math.floor(100 / n), type: D.WidthType.PERCENTAGE },
          children: [P({ children: [T(text, { size: 20, bold: header, color: header ? onColor(th.accent) : th.text })] })],
        });
        children.push(new D.Table({
          width: { size: 100, type: D.WidthType.PERCENTAGE },
          borders: { ...noBorders, insideHorizontal: { style: D.BorderStyle.SINGLE, size: 2, color: th.surface } },
          rows: [new D.TableRow({ tableHeader: true, children: b.columns.map((c) => cell(c, 0, true)) }), ...b.rows.map((r, i) => new D.TableRow({ children: r.map((c) => cell(c, i, false)) }))],
        }));
        children.push(P({ children: [], spacing: { after: 200 } }));
      } else if (b.type === 'callout') {
        children.push(new D.Table({
          width: { size: 100, type: D.WidthType.PERCENTAGE },
          borders: { ...noBorders, left: { style: D.BorderStyle.SINGLE, size: 36, color: th.accent } },
          rows: [new D.TableRow({ children: [new D.TableCell({
            shading: { type: D.ShadingType.CLEAR, color: 'auto', fill: th.surface },
            margins: { top: 160, bottom: 160, left: 240, right: 240 },
            borders: { ...noBorders, left: { style: D.BorderStyle.SINGLE, size: 36, color: th.accent } },
            children: [
              ...(b.title ? [P({ children: [new D.TextRun({ text: b.title, font: head, bold: true, size: 24, color: th.accent })], spacing: { after: 80 } })] : []),
              P({ children: [T(b.text, { size: 22, color: th.text })], spacing: { line: 290 } }),
            ],
          })] })],
        }));
        children.push(P({ children: [], spacing: { after: 200 } }));
      } else if (b.type === 'quote') {
        children.push(P({ indent: { left: 720, right: 720 }, spacing: { before: 120, after: 80 }, children: [new D.TextRun({ text: `“${b.text}”`, font: 'Georgia', italics: true, size: 28, color: th.accent })] }));
        if (b.author) children.push(P({ indent: { left: 720 }, spacing: { after: 200 }, children: [T(`— ${b.author}`, { size: 20, color: th.muted, bold: true })] }));
      }
    }
  }

  const document = new D.Document({
    creator: 'Cloud AI Studio',
    title: doc.title,
    styles: { default: { document: { run: { font: body, size: 22, color: th.text } } } },
    numbering: {
      config: [
        { reference: 'cc-bul', levels: [{ level: 0, format: D.LevelFormat.BULLET, text: '●', alignment: D.AlignmentType.LEFT, style: { run: { color: th.accent }, paragraph: { indent: { left: 540, hanging: 300 } } } }] },
        { reference: 'cc-num', levels: [{ level: 0, format: D.LevelFormat.DECIMAL, text: '%1.', alignment: D.AlignmentType.LEFT, style: { run: { color: th.accent, bold: true }, paragraph: { indent: { left: 540, hanging: 340 } } } }] },
      ],
    },
    sections: [{
      properties: { page: { margin: { top: 1000, bottom: 1000, left: 1100, right: 1100 } } },
      headers: { default: new D.Header({ children: [P({ alignment: D.AlignmentType.RIGHT, children: [T(doc.title, { size: 16, color: th.muted })] })] }) },
      footers: { default: new D.Footer({ children: [P({ alignment: D.AlignmentType.CENTER, children: [new D.TextRun({ children: [D.PageNumber.CURRENT], font: body, size: 18, color: th.accent, bold: true })] })] }) },
      children,
    }],
  });
  return D.Packer.toBuffer(document);
}

// ------------------------------------------------------------------ website
function siteHtml(site, themeId, opts = {}) {
  const th = theme(themeId);
  const e = esc;
  const dark = isDark(th);
  const heroImg = opts.heroImage ? `<div class="hero-art"><img src="${e(opts.heroImage)}" alt=""></div>` : `<div class="hero-art art-blobs"><span class="b1"></span><span class="b2"></span><span class="b3"></span><div class="art-card"><div class="art-icon">${e((site.features[0] && site.features[0].icon) || '✨')}</div><div class="art-lines"><i></i><i></i><i class="short"></i></div></div></div>`;
  const nav = ['features', 'about', 'pricing', 'faq', 'contact'].filter((k) => (k === 'features' ? site.features.length : k === 'pricing' ? site.pricing.length : k === 'faq' ? site.faq.length : site[k]));
  const label = { features: 'Features', about: 'About', pricing: 'Pricing', faq: 'FAQ', contact: 'Contact' };
  const sec = [];
  if (site.stats.length) sec.push(`<section class="stats"><div class="wrap grid g${site.stats.length}">${site.stats.map((s) => `<div class="stat"><b>${e(s.value)}</b><span>${e(s.label)}</span></div>`).join('')}</div></section>`);
  if (site.features.length) sec.push(`<section id="features"><div class="wrap"><p class="eyebrow">What you get</p><h2>Everything you need</h2><div class="grid g3 cards">${site.features.map((f) => `<article class="card"><div class="icon">${e(f.icon || '★')}</div><h3>${e(f.title)}</h3><p>${e(f.text)}</p></article>`).join('')}</div></div></section>`);
  if (site.about) sec.push(`<section id="about" class="alt"><div class="wrap split"><div><p class="eyebrow">About</p><h2>${e(site.about.heading || `About ${site.name}`)}</h2></div><p class="lead">${e(site.about.text)}</p></div></section>`);
  if (site.steps.length) sec.push(`<section><div class="wrap"><p class="eyebrow">How it works</p><h2>Simple from start to finish</h2><ol class="steps grid g${Math.min(4, site.steps.length)}">${site.steps.map((s, i) => `<li><span>${i + 1}</span><h3>${e(s.title)}</h3><p>${e(s.text)}</p></li>`).join('')}</ol></div></section>`);
  if (site.testimonials.length) sec.push(`<section class="alt"><div class="wrap"><p class="eyebrow">Loved by customers</p><h2>What people say</h2><div class="grid g${site.testimonials.length} quotes">${site.testimonials.map((t) => `<figure><blockquote>“${e(t.quote)}”</blockquote><figcaption><span class="av">${e((t.name || '?')[0])}</span><span><b>${e(t.name)}</b><small>${e(t.role)}</small></span></figcaption></figure>`).join('')}</div></div></section>`);
  if (site.pricing.length) sec.push(`<section id="pricing"><div class="wrap"><p class="eyebrow">Pricing</p><h2>Plans for every stage</h2><div class="grid g${site.pricing.length} plans">${site.pricing.map((p) => `<div class="plan${p.highlight ? ' hot' : ''}">${p.highlight ? '<span class="badge">Most popular</span>' : ''}<h3>${e(p.name)}</h3><div class="price">${e(p.price)}<small>${e(p.period)}</small></div><ul>${p.features.map((f) => `<li>${e(f)}</li>`).join('')}</ul><a class="btn ${p.highlight ? 'primary' : 'ghost'}" href="#contact">${e(p.cta || 'Choose plan')}</a></div>`).join('')}</div></div></section>`);
  if (site.faq.length) sec.push(`<section id="faq" class="alt"><div class="wrap narrow"><p class="eyebrow">FAQ</p><h2>Questions, answered</h2>${site.faq.map((q) => `<details><summary>${e(q.q)}</summary><p>${e(q.a)}</p></details>`).join('')}</div></section>`);
  if (site.contact) sec.push(`<section id="contact"><div class="wrap cta-box"><div><h2>${e(site.contact.heading || 'Get in touch')}</h2><p>${e(site.contact.text)}</p></div><div class="contact-list">${[site.contact.email && `<a href="mailto:${e(site.contact.email)}">✉ ${e(site.contact.email)}</a>`, site.contact.phone && `<span>☎ ${e(site.contact.phone)}</span>`, site.contact.address && `<span>⌖ ${e(site.contact.address)}</span>`].filter(Boolean).join('')}</div></div></section>`);
  const c = (k) => hex(th[k]);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(site.name)}${site.tagline ? ` — ${e(site.tagline)}` : ''}</title>
<meta name="description" content="${e(site.hero.sub || site.tagline)}">
<style>
:root{--bg:${c('bg')};--surface:${c('surface')};--text:${c('text')};--muted:${c('muted')};--accent:${c('accent')};--accent2:${c('accent2')};--accent3:${c('accent3')};--on-accent:${hex(onColor(th.accent))};--radius:18px;--shadow:0 10px 30px -12px ${dark ? 'rgba(0,0,0,.6)' : 'rgba(15,23,42,.18)'}}
*{box-sizing:border-box;margin:0}html{scroll-behavior:smooth}
body{font-family:${fontCss(th.body)};background:var(--bg);color:var(--text);line-height:1.6;-webkit-font-smoothing:antialiased}
h1,h2,h3{font-family:${fontCss(th.head)};line-height:1.15;letter-spacing:-.01em}
h2{font-size:clamp(28px,4vw,42px);margin-bottom:28px}h3{font-size:20px;margin-bottom:8px}
a{color:inherit}.wrap{max-width:1140px;margin:0 auto;padding:0 24px}.narrow{max-width:780px}
section{padding:88px 0}.alt{background:var(--surface)}
.eyebrow{color:var(--accent);font-weight:700;text-transform:uppercase;letter-spacing:.12em;font-size:13px;margin-bottom:10px}
.grid{display:grid;gap:24px}.g2{grid-template-columns:repeat(2,1fr)}.g3{grid-template-columns:repeat(3,1fr)}.g4{grid-template-columns:repeat(4,1fr)}.g1{grid-template-columns:1fr}
header.nav{position:sticky;top:0;z-index:10;backdrop-filter:blur(12px);background:color-mix(in srgb,var(--bg) 82%,transparent);border-bottom:1px solid color-mix(in srgb,var(--muted) 18%,transparent)}
header.nav .wrap{display:flex;align-items:center;justify-content:space-between;height:68px}
.logo{display:flex;align-items:center;gap:10px;font-weight:800;font-size:20px;text-decoration:none}.logo i{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,var(--accent),var(--accent2));display:inline-block}
nav a{margin-left:26px;text-decoration:none;color:var(--muted);font-weight:600;font-size:15px}nav a:hover{color:var(--text)}
.btn{display:inline-block;padding:13px 26px;border-radius:999px;font-weight:700;text-decoration:none;transition:transform .15s,box-shadow .15s}
.btn:hover{transform:translateY(-2px)}.primary{background:var(--accent);color:var(--on-accent);box-shadow:0 10px 24px -10px var(--accent)}.ghost{border:2px solid color-mix(in srgb,var(--muted) 35%,transparent)}
.hero{padding:84px 0 96px;position:relative;overflow:hidden}
.hero:before{content:"";position:absolute;inset:-30% -10% auto auto;width:60vw;height:60vw;background:radial-gradient(circle,color-mix(in srgb,var(--accent) 22%,transparent),transparent 65%);z-index:-1}
.hero .wrap{display:grid;grid-template-columns:1.1fr .9fr;gap:56px;align-items:center}
.hero h1{font-size:clamp(38px,5.6vw,66px);margin-bottom:20px}.hero h1 em{font-style:normal;background:linear-gradient(90deg,var(--accent),var(--accent2));-webkit-background-clip:text;background-clip:text;color:transparent}
.hero p{font-size:19px;color:var(--muted);margin-bottom:32px;max-width:560px}.hero .actions{display:flex;gap:14px;flex-wrap:wrap}
.hero-art{position:relative;aspect-ratio:1/1;border-radius:28px;overflow:hidden}.hero-art img{width:100%;height:100%;object-fit:cover;display:block}
.art-blobs{background:linear-gradient(145deg,var(--accent),var(--accent2))}.art-blobs span{position:absolute;border-radius:50%;filter:blur(2px)}
.b1{width:55%;height:55%;background:var(--accent3);opacity:.75;top:-10%;right:-10%}.b2{width:40%;height:40%;background:#fff;opacity:.18;bottom:8%;left:6%}.b3{width:22%;height:22%;background:var(--accent3);opacity:.9;bottom:-6%;right:20%}
.art-card{position:absolute;left:14%;right:14%;top:30%;padding:26px;border-radius:22px;background:color-mix(in srgb,#fff 88%,transparent);box-shadow:var(--shadow);display:flex;gap:18px;align-items:center}
.art-icon{font-size:42px;width:72px;height:72px;border-radius:18px;background:var(--surface);display:grid;place-items:center}.art-lines{flex:1}.art-lines i{display:block;height:12px;border-radius:6px;background:#e5e7eb;margin:8px 0}.art-lines .short{width:55%;background:var(--accent);opacity:.5}
.stats{padding:36px 0;border-block:1px solid color-mix(in srgb,var(--muted) 18%,transparent)}.stat{text-align:center}.stat b{display:block;font-size:40px;color:var(--accent);font-family:${fontCss(th.head)}}.stat span{color:var(--muted)}
.card{background:var(--surface);padding:30px;border-radius:var(--radius);transition:transform .2s,box-shadow .2s}.alt .card{background:var(--bg)}.card:hover{transform:translateY(-4px);box-shadow:var(--shadow)}
.card .icon{font-size:26px;width:54px;height:54px;border-radius:14px;display:grid;place-items:center;background:color-mix(in srgb,var(--accent) 14%,transparent);margin-bottom:18px}.card p{color:var(--muted)}
.split{display:grid;grid-template-columns:1fr 1.3fr;gap:48px;align-items:start}.lead{font-size:19px;color:var(--muted)}
.steps{list-style:none;padding:0}.steps li{position:relative;padding-top:8px}.steps span{display:grid;place-items:center;width:44px;height:44px;border-radius:50%;background:var(--accent);color:var(--on-accent);font-weight:800;margin-bottom:16px}.steps p{color:var(--muted)}
figure{background:var(--bg);padding:30px;border-radius:var(--radius);box-shadow:var(--shadow)}blockquote{font-size:17px;margin-bottom:20px}figcaption{display:flex;gap:12px;align-items:center}figcaption small{display:block;color:var(--muted)}
.av{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;font-weight:800}
.plan{background:var(--surface);border-radius:22px;padding:34px;position:relative;display:flex;flex-direction:column}.plan.hot{background:var(--accent);color:var(--on-accent);transform:scale(1.04);box-shadow:var(--shadow)}
.plan .price{font-size:44px;font-weight:800;margin:10px 0 18px;font-family:${fontCss(th.head)}}.plan .price small{font-size:16px;font-weight:600;opacity:.75}
.plan ul{list-style:none;padding:0;margin-bottom:26px;flex:1}.plan li{padding:7px 0 7px 28px;position:relative}.plan li:before{content:"✓";position:absolute;left:0;font-weight:800;color:var(--accent)}.plan.hot li:before{color:inherit}
.plan.hot .btn.primary{background:var(--bg);color:var(--accent)}.badge{position:absolute;top:-12px;right:24px;background:var(--accent2);color:#fff;font-size:12px;font-weight:800;padding:5px 12px;border-radius:999px}
details{background:var(--bg);border-radius:14px;padding:18px 22px;margin-bottom:12px}summary{font-weight:700;cursor:pointer}details p{color:var(--muted);margin-top:10px}
.cta-box{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;border-radius:28px;padding:56px;display:grid;grid-template-columns:1.3fr 1fr;gap:32px;align-items:center}.cta-box h2{margin-bottom:10px}.cta-box p{opacity:.9}
.contact-list{display:grid;gap:12px}.contact-list>*{background:rgba(255,255,255,.16);padding:14px 18px;border-radius:14px;text-decoration:none;font-weight:600}
footer{padding:36px 0;color:var(--muted);font-size:14px}footer .wrap{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}
@media (max-width:860px){.hero .wrap,.split,.cta-box{grid-template-columns:1fr}.g3,.g4{grid-template-columns:repeat(2,1fr)}nav{display:none}section{padding:64px 0}.plan.hot{transform:none}}
@media (max-width:560px){.g2,.g3,.g4{grid-template-columns:1fr}.cta-box{padding:32px}}
</style></head>
<body>
<header class="nav"><div class="wrap"><a class="logo" href="#"><i></i>${e(site.name)}</a><nav>${nav.map((k) => `<a href="#${k}">${label[k]}</a>`).join('')}</nav></div></header>
<main>
<section class="hero"><div class="wrap"><div>${site.tagline ? `<p class="eyebrow">${e(site.tagline)}</p>` : ''}<h1>${emphasise(site.hero.headline)}</h1><p>${e(site.hero.sub)}</p><div class="actions"><a class="btn primary" href="#${site.contact ? 'contact' : nav[0] || ''}">${e(site.hero.cta)}</a>${site.hero.cta2 ? `<a class="btn ghost" href="#${nav[0] || ''}">${e(site.hero.cta2)}</a>` : ''}</div></div>${heroImg}</div></section>
${sec.join('\n')}
</main>
<footer><div class="wrap"><span>© ${new Date().getFullYear()} ${e(site.name)}. ${e(site.footer)}</span><span>Made with Colab Connect</span></div></footer>
</body></html>`;
}
/** Highlights the last two words of the hero headline with the accent gradient. */
function emphasise(h) {
  const words = String(h || '').split(' ');
  if (words.length < 3) return esc(h);
  return `${esc(words.slice(0, -2).join(' '))} <em>${esc(words.slice(-2).join(' '))}</em>`;
}

// ------------------------------------------------------------------ logos made from templates (always available)
function initials(name) {
  const w = String(name || '?').trim().split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || '?').slice(0, 2)).toUpperCase();
}
function templateLogos(brand, slogan, themeId) {
  const th = theme(themeId);
  const b = esc(brand || 'Brand');
  const s = esc(slogan || '');
  const ini = esc(initials(brand));
  const one = esc(String(brand || 'B').trim()[0].toUpperCase());
  const a = hex(th.accent);
  const a2 = hex(th.accent2);
  const a3 = hex(th.accent3);
  const tx = hex(lum(th.bg) < 0.3 ? 'FFFFFF' : th.text);
  const font = "Segoe UI, Arial, sans-serif";
  const serif = 'Georgia, serif';
  const nameSize = (len, max, w) => Math.min(max, Math.floor(w / Math.max(4, len * 0.6)));
  const len = String(brand || 'Brand').length;
  const svg = (inner, defs = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs>${defs}</defs>${inner}</svg>`;
  return [
    { name: 'Monogram badge', svg: svg(`<circle cx="256" cy="200" r="120" fill="${a}"/><circle cx="256" cy="200" r="132" fill="none" stroke="${a2}" stroke-width="6"/><text x="256" y="200" dy="0.35em" text-anchor="middle" font-family="${font}" font-weight="800" font-size="${ini.length > 1 ? 104 : 140}" fill="#fff">${ini}</text><text x="256" y="395" text-anchor="middle" font-family="${font}" font-weight="700" font-size="${nameSize(len, 56, 440)}" fill="${tx}">${b}</text>${s ? `<text x="256" y="440" text-anchor="middle" font-family="${font}" font-size="22" letter-spacing="3" fill="${hex(th.muted)}">${s.toUpperCase()}</text>` : ''}`) },
    { name: 'App icon', svg: svg(`<rect x="136" y="70" width="240" height="240" rx="62" fill="url(#g)"/><circle cx="330" cy="116" r="34" fill="${a3}" opacity=".9"/><text x="256" y="190" dy="0.36em" text-anchor="middle" font-family="${font}" font-weight="900" font-size="150" fill="#fff">${one}</text><text x="256" y="400" text-anchor="middle" font-family="${font}" font-weight="800" font-size="${nameSize(len, 58, 440)}" fill="${tx}">${b}</text>${s ? `<text x="256" y="444" text-anchor="middle" font-family="${font}" font-size="22" fill="${hex(th.muted)}">${s}</text>` : ''}`, `<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${a2}"/></linearGradient>`) },
    { name: 'Wordmark', svg: svg(`<text x="256" y="250" text-anchor="middle" font-family="${font}" font-weight="900" font-size="${nameSize(len, 96, 460)}" letter-spacing="-2" fill="${tx}">${b}<tspan fill="${a2}">.</tspan></text><path d="M120 292 Q256 252 392 292" fill="none" stroke="${a}" stroke-width="12" stroke-linecap="round"/>${s ? `<text x="256" y="350" text-anchor="middle" font-family="${font}" font-size="24" letter-spacing="4" fill="${hex(th.muted)}">${s.toUpperCase()}</text>` : ''}`) },
    { name: 'Emblem', svg: svg(`<circle cx="256" cy="256" r="200" fill="none" stroke="${a}" stroke-width="14"/><circle cx="256" cy="256" r="176" fill="none" stroke="${a}" stroke-width="3"/><path id="arc" d="M 126 256 A 130 130 0 0 1 386 256" fill="none"/><text font-family="${serif}" font-weight="700" font-size="${Math.min(34, Math.floor(360 / Math.max(6, len)))}" letter-spacing="4" fill="${tx}"><textPath href="#arc" startOffset="50%" text-anchor="middle">${b.toUpperCase()}</textPath></text><text x="256" y="292" text-anchor="middle" font-family="${serif}" font-weight="700" font-size="110" fill="${a}">${one}</text><path d="M196 336 h120" stroke="${a2}" stroke-width="6" stroke-linecap="round"/>${s ? `<text x="256" y="378" text-anchor="middle" font-family="${font}" font-size="18" letter-spacing="3" fill="${hex(th.muted)}">${s.toUpperCase().slice(0, 26)}</text>` : `<text x="256" y="378" text-anchor="middle" font-family="${font}" font-size="22" fill="${a2}">★ ★ ★</text>`}`) },
    { name: 'Geometric', svg: svg(`<polygon points="256,60 386,135 386,285 256,360 126,285 126,135" fill="${a}"/><polygon points="256,60 386,135 256,210 126,135" fill="${a2}" opacity=".85"/><polygon points="256,210 386,135 386,285 256,360" fill="#000" opacity=".12"/><text x="256" y="255" dy="0.35em" text-anchor="middle" font-family="${font}" font-weight="900" font-size="96" fill="#fff">${one}</text><text x="256" y="430" text-anchor="middle" font-family="${font}" font-weight="800" font-size="${nameSize(len, 54, 440)}" letter-spacing="1" fill="${tx}">${b}</text>`) },
    { name: 'Side by side', svg: svg(`<g transform="translate(40 196)"><rect width="120" height="120" rx="30" fill="${a}"/><circle cx="84" cy="38" r="22" fill="${a3}"/><path d="M28 92 L60 50 L92 92 Z" fill="#fff"/></g><text x="182" y="262" font-family="${font}" font-weight="800" font-size="${Math.min(64, Math.floor(300 / Math.max(4, len * 0.58)))}" fill="${tx}">${b}</text>${s ? `<text x="184" y="300" font-family="${font}" font-size="20" fill="${hex(th.muted)}">${s.slice(0, 30)}</text>` : ''}`) },
  ];
}

/** Width/height of a PNG or JPEG data URL (for picture cropping in PowerPoint). */
function imageSize(dataUrl) {
  try {
    const buf = Buffer.from(String(dataUrl).split(',')[1] || '', 'base64');
    if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length) {
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xc3) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
  } catch (_) {
    /* unknown */
  }
  return { w: 1, h: 1 };
}

module.exports = {
  THEMES, FORMATS, GRAPHIC_LAYOUTS, DOC_TYPES, SLIDE_LAYOUTS,
  extractJson, extractSvgs, extractHtml, sanitizeSvg, stripThink,
  fitText, wrapText, textWidth,
  normDeck, normDoc, normGraphic, normSite, outlineToDeck, outlineToDoc,
  deckPrompt, docPrompt, graphicPrompt, sitePrompt, siteCodePrompt, logoPrompt, revisePrompt,
  deckPages, graphicPages, pageSvg, svgDataUrl,
  deckToPptx, docToDocx, siteHtml, templateLogos, imageSize, onColor,
};
