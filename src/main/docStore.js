'use strict';
// Documents attached to chats, read in full and kept for the whole conversation.
//
//   add(file)   loader (fileLoaders) -> full text -> passages (chunks) -> saved under userData/chatdocs
//   context()   what the model gets for a question:
//                 short files          -> the full text
//                 long files           -> the most relevant passages (BM25 search) + each file's opening
//                 "summarize this"     -> a summary made passage by passage (cached), when the file is too long
//
// Search is keyword based (BM25), so it works offline with any chat model, no embedding model needed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const loaders = require('./fileLoaders');

const CHUNK = 1600; // characters per passage (~400 tokens)
const OVERLAP = 200;
const DEFAULT_BUDGET = 24_000; // characters of file text per question (~6k tokens)

const STOP = new Set('a an and are as at be but by do does for from had has have how i if in into is it its me my of on or our so than that the their them then there these they this to was we were what when where which who why will with you your about can could should would not no yes please tell give show find explain document file files text page pages'.split(' '));

const words = (s) => (String(s).toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w));
const stem = (w) => (w.length > 4 ? w.replace(/(ings?|edly|ed|es|s|ly)$/, '') : w);
const terms = (s) => words(s).map(stem);

/** Splits text into passages at paragraph (else sentence, else hard) boundaries, with a little overlap. */
function chunkText(text, { size = CHUNK, overlap = OVERLAP } = {}) {
  const t = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!t) return [];
  const paras = t.split(/\n{2,}/);
  const pieces = [];
  for (const p of paras) {
    if (p.length <= size) pieces.push(p);
    else {
      // long paragraph: by sentences, then by hard cuts
      let cur = '';
      for (const s of p.split(/(?<=[.!?。])\s+|\n/)) {
        if (s.length > size) {
          if (cur) pieces.push(cur), (cur = '');
          for (let i = 0; i < s.length; i += size - overlap) pieces.push(s.slice(i, i + size));
        } else if ((cur + ' ' + s).length > size) {
          pieces.push(cur);
          cur = s;
        } else cur = cur ? `${cur} ${s}` : s;
      }
      if (cur) pieces.push(cur);
    }
  }
  const chunks = [];
  let cur = '';
  let label = null; // the last "[Page 3]" / "[Slide 2]" / "# Heading" seen, so passages say where they are
  let curLabel = null;
  const labelOf = (p) => {
    const m = /^\[(Page|Slide|Sheet|Cell|File) [^\]]+\]/.exec(p) || /^(#{1,3} .{1,80}|Sheet ".{1,60}")/.exec(p);
    return m ? m[0].replace(/^\[|\]$/g, '').replace(/^#+ /, '') : null;
  };
  const flush = () => {
    if (!cur.trim()) return;
    chunks.push({ i: chunks.length, text: cur.trim(), label: curLabel });
    const tail = cur.slice(-overlap);
    const cut = tail.search(/\s/);
    cur = overlap && cut >= 0 ? tail.slice(cut + 1) : '';
    curLabel = label;
  };
  for (const p of pieces) {
    const l = labelOf(p);
    if ((cur + '\n\n' + p).length > size && cur) flush();
    if (l) {
      label = l;
      if (!cur.trim() || cur.length < overlap + 5) curLabel = l;
    }
    if (!curLabel) curLabel = label;
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  flush();
  return chunks;
}

/** BM25 ranking of passages for a question. Returns [{doc, i, score}] best first. */
function rank(docsChunks, query, { k1 = 1.4, b = 0.75 } = {}) {
  const q = [...new Set(terms(query))];
  if (!q.length) return [];
  const all = [];
  for (const d of docsChunks) for (const c of d.chunks) all.push({ doc: d.id, i: c.i, tf: c.tf || (c.tf = tfOf(c.text)) });
  const N = all.length;
  const avg = all.reduce((s, x) => s + x.tf.__len, 0) / Math.max(1, N);
  const df = {};
  for (const t of q) df[t] = all.reduce((s, x) => s + (x.tf[t] ? 1 : 0), 0);
  const out = [];
  for (const x of all) {
    let score = 0;
    for (const t of q) {
      const f = x.tf[t];
      if (!f) continue;
      const idf = Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));
      score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * x.tf.__len) / avg));
    }
    if (score > 0) out.push({ doc: x.doc, i: x.i, score });
  }
  return out.sort((p, r) => r.score - p.score);
}

function tfOf(text) {
  const tf = { __len: 0 };
  for (const t of terms(text)) {
    tf[t] = (tf[t] || 0) + 1;
    tf.__len++;
  }
  Object.defineProperty(tf, '__len', { enumerable: false, value: tf.__len, writable: true });
  return tf;
}

const OVERVIEW = /\b(summari[sz]e|summary|overview|tl;?dr|gist|main (points|ideas|findings|arguments)|key (points|takeaways|findings)|what('?s| is| are) (it|this|these|th(e|is|ese) (documents?|files?|papers?|books?|reports?|pdfs?|texts?|recordings?))( all)? about|outline|abstract of)\b/i;
const isOverview = (q) => OVERVIEW.test(String(q || ''));

class DocStore {
  /**
   * @param {object} o
   * @param {string} o.dir                         where documents are kept
   * @param {(file:string) => Promise<string>} [o.transcribe]  speech to text for audio / video
   */
  constructor({ dir, transcribe = null, legacy = [] }) {
    this.dir = dir;
    this.transcribe = transcribe;
    this.legacy = legacy; // older folders still read from
    this.cache = new Map();
    fs.mkdirSync(dir, { recursive: true });
  }

  fileOf(id, base = this.dir) {
    if (!/^[a-f0-9]{16}$/.test(String(id))) throw new Error('Unknown document.');
    return path.join(base, `${id}.json`);
  }

  get(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const f = [this.dir, ...this.legacy].map((b) => this.fileOf(id, b)).find((p) => fs.existsSync(p));
    if (!f) return null;
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    this.cache.set(id, d);
    return d;
  }

  save(d) {
    const copy = { ...d, chunks: d.chunks.map(({ i, text, label }) => ({ i, text, label })) };
    fs.writeFileSync(this.fileOf(d.id), JSON.stringify(copy));
    this.cache.set(d.id, d);
  }

  /** Public summary of a document (no text). */
  info(d) {
    return d && { id: d.id, name: d.name, path: d.path, size: d.size, kind: d.kind, loader: d.loader, chars: d.chars, chunks: d.chunks.length, pages: d.pages || null, office: d.office || null, summarized: !!d.summary };
  }

  /** Reads a file in full and keeps it. The same unchanged file is read only once. */
  async add(file, { onStage = () => {} } = {}) {
    const st = fs.statSync(file);
    const id = crypto.createHash('sha1').update(`${path.resolve(file)}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16);
    const known = this.get(id);
    if (known) return known;
    const r = await loaders.load(file);
    let text = r.text;
    let loader = r.loader;
    if (r.kind === 'audio') {
      if (!this.transcribe) return { id: null, name: path.basename(file), path: file, size: st.size, kind: 'other', loader, note: 'Speech to text is not available.' };
      onStage(`Transcribing ${path.basename(file)} on your GPU (speech to text)`);
      const audio = r.video ? await loaders.videoAudio(file) : file;
      text = await this.transcribe(audio);
      loader = `${loader} · Whisper transcript`;
    }
    if (r.kind === 'image' || r.kind === 'other' || !String(text || '').trim()) {
      return { id: null, name: path.basename(file), path: file, size: st.size, kind: r.kind === 'image' ? 'image' : 'other', loader, note: r.note || (r.kind === 'image' ? null : 'No text found in this file.') };
    }
    text = String(text).replace(/\r\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
    const d = { id, name: path.basename(file), path: file, size: st.size, kind: 'text', loader, office: r.office || null, pages: r.pages || null, chars: text.length, addedAt: Date.now(), text, chunks: chunkText(text) };
    this.save(d);
    return d;
  }

  remove(id) {
    this.cache.delete(id);
    for (const b of [this.dir, ...this.legacy]) {
      try {
        fs.unlinkSync(this.fileOf(id, b));
      } catch (_) {
        /* gone */
      }
    }
  }

  /**
   * The file text the model gets for a question.
   * @returns {{context:string, mode:'none'|'full'|'search'|'summary', used:[{id,name,passages:number[],full?:boolean}], note:string}}
   */
  async context({ ids = [], query = '', budget = DEFAULT_BUDGET, complete = null, onStage = () => {} } = {}) {
    const docs = ids.map((id) => this.get(id)).filter(Boolean);
    if (!docs.length) return { context: '', mode: 'none', used: [], note: '' };
    const total = docs.reduce((s, d) => s + d.text.length, 0);
    const head = (d, extra = '') => `<<FILE "${d.name}" · ${d.loader}${d.pages ? ` · ${d.pages} pages` : ''}${extra}>>`;
    if (total <= budget) {
      return {
        context: docs.map((d) => `${head(d)}\n${d.text}\n<<END OF FILE>>`).join('\n\n'),
        mode: 'full',
        used: docs.map((d) => ({ id: d.id, name: d.name, passages: d.chunks.map((c) => c.i), full: true })),
        note: `full text of ${docs.length} file(s)`,
      };
    }
    // a summary question about long files: summarize each one passage by passage (once; it is kept)
    if (isOverview(query) && complete) {
      const parts = [];
      for (const d of docs) {
        if (d.text.length <= budget / docs.length) parts.push(`${head(d)}\n${d.text}\n<<END OF FILE>>`);
        else parts.push(`${head(d, ' · summary made section by section (the full file is too long to read at once)')}\n${await this.summarize(d.id, complete, onStage)}\n<<END OF FILE>>`);
      }
      return { context: parts.join('\n\n'), mode: 'summary', used: docs.map((d) => ({ id: d.id, name: d.name, passages: [], summary: true })), note: `summaries of ${docs.length} long file(s)` };
    }
    // search: the best passages, their neighbours when there is room, and every file's opening passage
    const hits = rank(docs, query);
    const pick = new Map(docs.map((d) => [d.id, new Set([0])]));
    let used = docs.reduce((s, d) => s + d.chunks[0].text.length, 0);
    const room = (d, i) => d.chunks[i] && !pick.get(d.id).has(i) && used + d.chunks[i].text.length <= budget;
    const take = (d, i) => {
      pick.get(d.id).add(i);
      used += d.chunks[i].text.length;
    };
    const byId = Object.fromEntries(docs.map((d) => [d.id, d]));
    for (const h of hits.slice(0, 40)) {
      const d = byId[h.doc];
      if (room(d, h.i)) take(d, h.i);
      if (used > budget * 0.92) break;
    }
    for (const h of hits.slice(0, 8)) {
      const d = byId[h.doc];
      for (const n of [h.i + 1, h.i - 1]) if (room(d, n)) take(d, n);
    }
    // nothing matched (e.g. "translate it"): spread the room evenly over each file
    if (!hits.length) {
      for (const d of docs) {
        const share = Math.floor(budget / docs.length);
        let got = d.chunks[0].text.length;
        const step = Math.max(1, Math.floor(d.chunks.length / Math.max(1, Math.floor(share / CHUNK))));
        for (let i = step; i < d.chunks.length && got < share; i += step) if (room(d, i)) take(d, i), (got += d.chunks[i].text.length);
      }
    }
    const blocks = docs.map((d) => {
      const idx = [...pick.get(d.id)].sort((p, q) => p - q);
      const body = idx.map((i, k) => `${k && idx[k - 1] !== i - 1 ? '[…]\n' : ''}[Passage ${i + 1} of ${d.chunks.length}${d.chunks[i].label ? ` · ${d.chunks[i].label}` : ''}]\n${d.chunks[i].text}`).join('\n\n');
      return { d, idx, text: `${head(d, ` · ${idx.length} of ${d.chunks.length} passages, chosen for this question`)}\n${body}\n<<END OF FILE>>` };
    });
    return {
      context: blocks.map((x) => x.text).join('\n\n'),
      mode: 'search',
      used: blocks.map((x) => ({ id: x.d.id, name: x.d.name, passages: x.idx })),
      note: `${blocks.reduce((s, x) => s + x.idx.length, 0)} relevant passages from ${docs.length} file(s)`,
    };
  }

  /** Map-reduce summary of a long document with the chat model; kept with the document. */
  async summarize(id, complete, onStage = () => {}) {
    const d = this.get(id);
    if (!d) throw new Error('Unknown document.');
    if (d.summary) return d.summary;
    const GROUP = 12_000;
    const groups = [];
    let cur = '';
    for (const c of d.chunks) {
      if ((cur + c.text).length > GROUP && cur) groups.push(cur), (cur = '');
      cur += `${c.label ? `[${c.label}] ` : ''}${c.text}\n\n`;
    }
    if (cur) groups.push(cur);
    // very long files: merge groups so there are at most 16 model calls
    while (groups.length > 16) {
      const merged = [];
      for (let i = 0; i < groups.length; i += 2) merged.push(groups[i] + (groups[i + 1] || ''));
      groups.splice(0, groups.length, ...merged.map((g) => g.slice(0, GROUP * 2)));
    }
    const notes = [];
    for (let i = 0; i < groups.length; i++) {
      onStage(`Reading "${d.name}": part ${i + 1} of ${groups.length}`);
      const r = await complete([
        { role: 'system', content: 'You summarize one part of a long document. Write dense bullet points with every important fact, figure, name, date, definition and conclusion in this part. Keep page / section labels. No introduction.' },
        { role: 'user', content: `Part ${i + 1} of ${groups.length} of "${d.name}":\n\n${groups[i]}` },
      ]);
      notes.push(`Part ${i + 1}:\n${String(r || '').trim()}`);
    }
    let summary = notes.join('\n\n');
    if (summary.length > 16_000) {
      onStage(`Combining the notes on "${d.name}"`);
      summary = String(await complete([{ role: 'system', content: 'Combine these section notes into one well organised summary of the whole document (headings + bullet points). Keep every key fact and figure.' }, { role: 'user', content: summary.slice(0, 60_000) }]) || summary).trim();
    }
    d.summary = summary;
    this.save(d);
    return summary;
  }
}

module.exports = { DocStore, chunkText, rank, isOverview, terms, DEFAULT_BUDGET, CHUNK };
