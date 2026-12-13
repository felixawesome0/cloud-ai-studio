'use strict';
// File loaders: one per file type. Each turns a file into plain text the chat model can read
// (the model never sees the PDF / Word / audio file itself, only the text taken out of it).
//
//   detect (extension)  ->  loader  ->  { text, loader, kind, sections? }
//
// kind: 'text' (read), 'image' (goes to the vision model), 'audio' (needs a transcription), 'other' (unreadable)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.py', '.java', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.rb', '.php', '.sh', '.ps1', '.psm1', '.bat', '.cmd', '.sql', '.css', '.scss', '.less', '.vue', '.svelte', '.kt', '.kts', '.swift', '.r', '.m', '.lua', '.dart', '.scala', '.pl', '.ex', '.exs', '.hs', '.clj', '.fs', '.vb', '.gradle', '.dockerfile']);
const PLAIN_EXT = new Set(['.txt', '.md', '.markdown', '.rst', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.ini', '.cfg', '.conf', '.log', '.toml', '.env', '.srt', '.vtt', '.tex', '.bib', '.properties', '.gitignore']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.oga', '.flac', '.aac', '.wma', '.opus']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv']);
const HTML_EXT = new Set(['.html', '.htm', '.xhtml']);
const LEGACY_OFFICE = { '.doc': 'docx', '.rtf': 'docx', '.xls': 'xlsx', '.ppt': 'pptx', '.odt': 'docx', '.ods': 'xlsx', '.odp': 'pptx' };

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };

/** HTML / XML → readable text, keeping paragraph and line breaks. */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|head|svg)[\s\S]*?<\/\1>/gi, ' ')
    // table rows read as "cell | cell" lines (paragraphs inside cells don't break the row)
    .replace(/<t([dh])\b[^>]*>([\s\S]*?)<\/t\1>/gi, (_, __, inner) => `${inner.replace(/<\/?(p|div|br)\b[^>]*>/gi, ' ').trim()} | `)
    .replace(/ \| \s*<\/tr>/gi, '</tr>')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|pre|table|text:p|text:h)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+\d*);/gi, (m, e) => {
      if (/^#x/i.test(e)) return String.fromCodePoint(parseInt(e.slice(2), 16));
      if (/^#\d/.test(e)) return ENTITIES[e] || String.fromCodePoint(Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] != null ? ENTITIES[e.toLowerCase()] : m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n {1,}/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** RTF → text (control words removed; good enough for letters and reports). */
function rtfToText(rtf) {
  let s = String(rtf || '');
  s = s.replace(/\{\\\*[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, ''); // destinations: fonts, colours, pictures
  s = s.replace(/\{\\(fonttbl|colortbl|stylesheet|info|pict)[\s\S]*?\}\}?/g, '');
  s = s.replace(/\\'([0-9a-f]{2})/gi, (_, h) => Buffer.from([parseInt(h, 16)]).toString('latin1'));
  s = s.replace(/\\u(-?\d+)\??/g, (_, n) => String.fromCharCode(Number(n) < 0 ? Number(n) + 65536 : Number(n)));
  s = s.replace(/\\(par|line|row)\b ?/g, '\n').replace(/\\tab\b ?/g, '\t').replace(/\\cell\b ?/g, '\t');
  s = s.replace(/\\[a-z]+-?\d* ?/gi, '').replace(/\\([{}\\])/g, '$1').replace(/[{}]/g, '');
  return s.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** A code file: a short outline (functions, classes) first, so the model sees its structure. */
function codeOutline(text, ext) {
  const rx = {
    py: /^\s*(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/,
    js: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(function\*?|class)\s+([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    c: /^\s*(?:public|private|protected|internal|static|final|abstract|override|virtual|async|export|fn|func|pub)?[\s\w<>,[\]*&:]*?\b(class|struct|interface|enum|fn|func|def)?\s*([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:->\s*[\w<>&:]+\s*)?\{?\s*$/,
  };
  const kind = ext === '.py' ? 'py' : /^\.(m?c?js|tsx?|jsx|vue|svelte)$/.test(ext) ? 'js' : 'c';
  const out = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length && out.length < 80; i++) {
    const m = rx[kind].exec(lines[i]);
    if (!m) continue;
    const name = m[2] || m[3];
    if (!name || /^(if|for|while|switch|catch|return|else|elif|do|try|with|sizeof|new)$/.test(name)) continue;
    out.push(`  line ${i + 1}: ${(m[1] || (kind === 'js' ? 'function' : '')).trim()} ${name}`.replace(/\s+/g, ' ').replace(/^ line/, '  line'));
  }
  return out.length ? `Outline (${lines.length} lines):\n${out.join('\n')}\n\n` : '';
}

/** Lines of a Jupyter notebook: markdown and code cells, plus text outputs. */
function notebookText(json) {
  const nb = JSON.parse(json);
  const src = (s) => (Array.isArray(s) ? s.join('') : String(s || ''));
  return (nb.cells || [])
    .map((c, i) => {
      const outs = (c.outputs || []).map((o) => src(o.text || (o.data && o.data['text/plain']) || '')).filter(Boolean).join('\n');
      return `[Cell ${i + 1} · ${c.cell_type}]\n${src(c.source)}${outs ? `\n[Output]\n${outs.slice(0, 2000)}` : ''}`;
    })
    .join('\n\n');
}

/** An e-mail (.eml): headers that matter, then the text body (or the HTML body as text). */
function emlText(raw) {
  const s = String(raw).replace(/\r\n/g, '\n');
  const cut = s.indexOf('\n\n');
  const head = cut >= 0 ? s.slice(0, cut) : s;
  const body = cut >= 0 ? s.slice(cut + 2) : '';
  const h = (k) => ((new RegExp(`^${k}:\\s*(.*(?:\\n[ \\t].*)*)`, 'im').exec(head) || [])[1] || '').replace(/\n[ \t]+/g, ' ').trim();
  const parts = body.split(/\n--[^\n]+\n/);
  const decode = (p) => {
    const ph = p.split('\n\n')[0];
    let b = p.slice(ph.length + 2);
    if (/quoted-printable/i.test(ph)) b = b.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16)));
    if (/base64/i.test(ph)) b = Buffer.from(b.replace(/\s+/g, ''), 'base64').toString('utf8');
    return { html: /text\/html/i.test(ph), plain: /text\/plain/i.test(ph), b };
  };
  const decoded = parts.length > 1 ? parts.map(decode) : [{ plain: true, b: body }];
  const plain = decoded.find((d) => d.plain && d.b.trim());
  const html = decoded.find((d) => d.html);
  const text = plain ? plain.b : html ? htmlToText(html.b) : body;
  return `From: ${h('From')}\nTo: ${h('To')}\nDate: ${h('Date')}\nSubject: ${h('Subject')}\n\n${text.trim()}`;
}

async function readZipEntries(file) {
  const JSZip = require('jszip');
  return JSZip.loadAsync(fs.readFileSync(file));
}

/** OpenDocument (.odt / .ods / .odp): the text inside content.xml. */
async function openDocText(file) {
  const zip = await readZipEntries(file);
  const xml = await zip.file('content.xml').async('string');
  return htmlToText(xml.replace(/<text:tab\/>/g, '\t').replace(/<text:line-break\/>/g, '\n').replace(/<\/table:table-cell>/g, '\t').replace(/<\/table:table-row>/g, '\n').replace(/<draw:page /g, '\n\n[Slide]\n<draw:page '));
}

/** E-book (.epub): the chapters in reading order. */
async function epubText(file) {
  const zip = await readZipEntries(file);
  const container = await zip.file('META-INF/container.xml').async('string');
  const opfPath = (/full-path="([^"]+)"/.exec(container) || [])[1];
  const opf = opfPath ? await zip.file(opfPath).async('string') : '';
  const base = opfPath ? path.posix.dirname(opfPath) : '';
  const items = {};
  for (const m of opf.matchAll(/<item\b[^>]*>/g)) {
    const id = (/\bid="([^"]+)"/.exec(m[0]) || [])[1];
    const href = (/\bhref="([^"]+)"/.exec(m[0]) || [])[1];
    if (id && href) items[id] = path.posix.join(base === '.' ? '' : base, decodeURIComponent(href));
  }
  const order = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map((m) => items[m[1]]).filter(Boolean);
  const files = order.length ? order : Object.keys(zip.files).filter((f) => /\.x?html?$/i.test(f)).sort();
  const out = [];
  for (const f of files) {
    const e = zip.file(f);
    if (e) out.push(htmlToText(await e.async('string')));
  }
  const title = (/<dc:title[^>]*>([^<]+)/.exec(opf) || [])[1];
  return `${title ? `Title: ${title}\n\n` : ''}${out.filter(Boolean).join('\n\n')}`;
}

/** A .zip: the list of files, and the text of small text files inside. */
async function zipText(file) {
  const zip = await readZipEntries(file);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  const out = [`Archive with ${names.length} file(s):`, ...names.slice(0, 300).map((n) => `  ${n}`), ''];
  let budget = 400_000;
  for (const n of names) {
    const ext = path.extname(n).toLowerCase();
    if (!(PLAIN_EXT.has(ext) || CODE_EXT.has(ext) || HTML_EXT.has(ext)) || budget <= 0) continue;
    const t = await zip.file(n).async('string');
    if (t.includes('\u0000')) continue;
    const body = HTML_EXT.has(ext) ? htmlToText(t) : t;
    out.push(`[File ${n}]\n${body.slice(0, budget)}`);
    budget -= body.length;
  }
  return out.join('\n');
}

/** LibreOffice, when installed: converts old Office files (.doc .xls .ppt) to the new formats. */
function findSoffice() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean);
  for (const r of roots) {
    const p = path.join(r, 'LibreOffice', 'program', 'soffice.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function convertWithSoffice(file, to) {
  const exe = findSoffice();
  if (!exe) return Promise.resolve(null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-convert-'));
  return new Promise((resolve) => {
    execFile(exe, ['--headless', '--convert-to', to, '--outdir', dir, file], { timeout: 120_000, windowsHide: true }, () => {
      const out = path.join(dir, `${path.basename(file, path.extname(file))}.${to}`);
      resolve(fs.existsSync(out) ? out : null);
    });
  });
}

async function readPdf(file) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: fs.readFileSync(file) });
  try {
    const r = await parser.getText();
    if (Array.isArray(r.pages) && r.pages.length > 1) return { text: r.pages.map((p) => `[Page ${p.num}]\n${String(p.text || '').trim()}`).join('\n\n'), pages: r.pages.length };
    return { text: r.text || '', pages: r.total || 1 };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/** Word / Excel / PowerPoint (new formats). */
async function officeText(file, kind) {
  if (kind === 'docx') {
    const mammoth = require('mammoth');
    // HTML keeps headings, lists and tables, which plain extraction flattens
    const r = await mammoth.convertToHtml({ path: file });
    const t = htmlToText(String(r.value || '').replace(/<h([1-6])[^>]*>/g, (_, n) => `\n${'#'.repeat(Number(n))} `));
    return t || (await mammoth.extractRawText({ path: file })).value || '';
  }
  const O = require('./office');
  if (kind === 'xlsx') return O.workbookText(await O.readXlsx(file), 5000);
  const slides = await O.pptxText(file);
  return slides.map((s, i) => `[Slide ${i + 1}]\n${s.join('\n')}`).join('\n\n');
}

/**
 * Reads a whole file as text (no length limit; the document store splits it into passages).
 * @returns {Promise<{kind, loader, text?, office?, pages?, note?}>}
 */
async function load(file) {
  const ext = path.extname(file).toLowerCase();
  const name = path.basename(file).toLowerCase();
  if (IMAGE_EXT.has(ext)) return { kind: 'image', loader: 'image (vision model)' };
  if (AUDIO_EXT.has(ext)) return { kind: 'audio', loader: 'audio (speech to text)' };
  if (VIDEO_EXT.has(ext)) return { kind: 'audio', loader: 'video (speech to text)', video: true };
  if (ext === '.pdf') {
    const r = await readPdf(file);
    if (!r.text.replace(/\[Page \d+\]/g, '').trim()) return { kind: 'other', loader: 'PDF', note: 'This PDF has no text layer (it is scanned pictures). Attach the pages as images to have them read.' };
    return { kind: 'text', loader: 'PDF', text: r.text, pages: r.pages };
  }
  if (ext === '.docx' || ext === '.xlsx' || ext === '.xlsm' || ext === '.pptx') {
    const kind = ext === '.xlsm' ? 'xlsx' : ext.slice(1);
    return { kind: 'text', loader: { docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint' }[kind], office: kind, text: await officeText(file, kind) };
  }
  if (['.odt', '.ods', '.odp'].includes(ext)) return { kind: 'text', loader: 'OpenDocument', text: await openDocText(file) };
  if (ext === '.rtf') return { kind: 'text', loader: 'Rich text', text: rtfToText(fs.readFileSync(file, 'latin1')) };
  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') {
    const to = LEGACY_OFFICE[ext];
    const conv = await convertWithSoffice(file, to);
    if (!conv) return { kind: 'other', loader: 'old Office format', note: `Old ${ext} files need LibreOffice to be read (ask the chat “install LibreOffice”), or save it as .${to} (File → Save As).` };
    return { kind: 'text', loader: `${{ docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint' }[to]} (converted by LibreOffice)`, text: await officeText(conv, to) };
  }
  if (ext === '.epub') return { kind: 'text', loader: 'E-book', text: await epubText(file) };
  if (ext === '.ipynb') return { kind: 'text', loader: 'Jupyter notebook', text: notebookText(fs.readFileSync(file, 'utf8')) };
  if (ext === '.eml') return { kind: 'text', loader: 'E-mail', text: emlText(fs.readFileSync(file, 'utf8')) };
  if (ext === '.zip') return { kind: 'text', loader: 'Zip archive', text: await zipText(file) };
  if (HTML_EXT.has(ext)) return { kind: 'text', loader: 'Web page', text: htmlToText(fs.readFileSync(file, 'utf8')) };
  const size = fs.statSync(file).size;
  const known = PLAIN_EXT.has(ext) || CODE_EXT.has(ext) || name === 'dockerfile' || name === 'makefile';
  if (known || size < 2 * 1024 * 1024) {
    const buf = fs.readFileSync(file);
    if (!buf.subarray(0, 8192).includes(0)) {
      const text = buf.toString('utf8').replace(/^\uFEFF/, '');
      if (CODE_EXT.has(ext) || name === 'dockerfile') return { kind: 'text', loader: 'Code', text: codeOutline(text, ext) + text };
      if (ext === '.csv' || ext === '.tsv') {
        const rows = text.split(/\r?\n/).filter(Boolean);
        return { kind: 'text', loader: 'Table (CSV)', text: `${rows.length} rows. Columns: ${rows[0] || ''}\n\n${text}` };
      }
      return { kind: 'text', loader: 'Text', text };
    }
  }
  return { kind: 'other', loader: 'unknown', note: "Can't read this file type as text." };
}

/** Extracts the soundtrack of a video to a small mono MP3 (for speech to text). */
function videoAudio(file) {
  const ffmpeg = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-audio-')), `${path.basename(file, path.extname(file))}.mp3`);
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', out], { timeout: 15 * 60_000, windowsHide: true }, (err) => {
      if (err || !fs.existsSync(out)) reject(new Error('Could not take the sound out of this video.'));
      else resolve(out);
    });
  });
}

module.exports = { load, htmlToText, rtfToText, codeOutline, notebookText, emlText, videoAudio, findSoffice, IMAGE_EXT, AUDIO_EXT, VIDEO_EXT, CODE_EXT, PLAIN_EXT };
