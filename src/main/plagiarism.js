'use strict';
// Plagiarism check: finds web pages that contain the same wording as your text.
//
//  1. split the text into sentences and pick the most distinctive ones;
//  2. search the web for each as an exact phrase (DuckDuckGo / Bing in the hidden browser window);
//  3. read the pages that come back;
//  4. compare every sentence with every page using overlapping 5-word sequences ("shingles");
//  5. report a similarity score, the matching sources and the matching sentences.
//
// Like any checker it can only find text that is publicly on the web and that the search engines return.

const WORD = /[\p{L}\p{N}']+/gu;
const words = (s) => (String(s).toLowerCase().match(WORD) || []).map((w) => w.replace(/^'+|'+$/g, '')).filter(Boolean);

/** Sentences of a text (keeps reasonable lengths; very long ones are cut into ~30-word pieces). */
function sentences(text) {
  const raw = String(text || '')
    .replace(/\r/g, '')
    .split(/(?<=[.!?…])\s+(?=[\p{Lu}"'“(\[0-9])|\n{2,}|\n(?=[-•*\d]+[.)]?\s)/u)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const out = [];
  for (const s of raw) {
    const w = s.split(' ');
    if (w.length <= 45) out.push(s);
    else for (let i = 0; i < w.length; i += 30) out.push(w.slice(i, i + 30).join(' '));
  }
  return out;
}

const shingles = (ws, n = 5) => {
  const set = new Set();
  for (let i = 0; i + n <= ws.length; i++) set.add(ws.slice(i, i + n).join(' '));
  return set;
};

const COMMON = new Set('the a an and or of to in on for with is are was were be been by as at that this it its from which who whom whose their there these those than then also not no but if so such into about over under more most can could would should will may might must have has had do does did i we you he she they them our your his her'.split(' '));

/** How distinctive a sentence is (long, specific words; not boilerplate). */
function distinctiveness(s) {
  const ws = words(s);
  if (ws.length < 8) return 0;
  const content = ws.filter((w) => !COMMON.has(w) && w.length > 3);
  return content.length + new Set(content).size * 0.5 + Math.min(ws.length, 25) * 0.2;
}

/** The sentences to search for: the most distinctive ones, spread over the whole text. */
function pickQueries(sents, max = 12) {
  const scored = sents.map((s, i) => ({ s, i, d: distinctiveness(s) })).filter((x) => x.d > 6);
  if (scored.length <= max) return scored;
  // split into `max` stretches and take the best sentence of each, so the whole text is covered
  const out = [];
  const step = scored.length / max;
  for (let k = 0; k < max; k++) {
    const part = scored.slice(Math.floor(k * step), Math.floor((k + 1) * step));
    if (part.length) out.push(part.reduce((a, b) => (b.d > a.d ? b : a)));
  }
  return out;
}

/** An exact-phrase search query from a sentence (about 8–14 consecutive words from its middle). */
function phraseOf(s) {
  const w = s.replace(/["“”]/g, '').split(/\s+/).filter(Boolean);
  if (w.length <= 14) return `"${w.join(' ')}"`;
  const start = Math.floor((w.length - 12) / 2);
  return `"${w.slice(start, start + 12).join(' ')}"`;
}

/**
 * Compares sentences with source texts.
 * @returns {{score:number, sentences:[{text, source:number|null, ratio:number}], sources:[{n, matchedWords, percent}]}}
 */
function compare(sents, sources, { threshold = 0.5 } = {}) {
  const srcSh = sources.map((s) => shingles(words(s.text || ''), 5));
  let totalWords = 0;
  let flaggedWords = 0;
  const per = sources.map(() => 0);
  const result = sents.map((text) => {
    const ws = words(text);
    totalWords += ws.length;
    const sh = shingles(ws, 5);
    if (!sh.size) return { text, source: null, ratio: 0 };
    let best = -1;
    let bestRatio = 0;
    srcSh.forEach((set, j) => {
      let hit = 0;
      for (const g of sh) if (set.has(g)) hit++;
      const r = hit / sh.size;
      if (r > bestRatio) {
        bestRatio = r;
        best = j;
      }
    });
    if (bestRatio >= threshold) {
      flaggedWords += ws.length;
      per[best] += ws.length;
      return { text, source: sources[best].n, ratio: Math.round(bestRatio * 100) / 100 };
    }
    return { text, source: null, ratio: Math.round(bestRatio * 100) / 100 };
  });
  return {
    score: totalWords ? Math.round((flaggedWords / totalWords) * 1000) / 10 : 0,
    sentences: result,
    sources: sources.map((s, j) => ({ n: s.n, matchedWords: per[j], percent: totalWords ? Math.round((per[j] / totalWords) * 1000) / 10 : 0 })),
  };
}

/**
 * Full check. `web` = Web from web.js (search + page reading).
 * @returns {Promise<{score, originality, words, checkedSentences, sentences, sources:[{n,title,url,percent,matchedWords}], ms}>}
 */
async function checkPlagiarism(text, { web, maxQueries = 12, onStage = () => {}, now = () => Date.now() } = {}) {
  const t0 = now();
  const sents = sentences(text);
  const total = words(text).length;
  if (total < 30) throw new Error('Paste at least a few sentences (30+ words) to check.');
  const queries = pickQueries(sents, maxQueries);
  const found = new Map(); // url -> {title, url, snippets: []}
  for (let i = 0; i < queries.length; i++) {
    onStage(`Searching the web for matching passages (${i + 1} of ${queries.length})`);
    let hits = [];
    try {
      hits = await web.search(phraseOf(queries[i].s), { max: 5 });
    } catch (_) {
      /* keep going */
    }
    for (const h of hits.slice(0, 3)) {
      const key = h.url.replace(/[#?].*$/, '');
      if (!found.has(key)) found.set(key, { title: h.title, url: h.url, snippets: [] });
      if (h.snippet) found.get(key).snippets.push(h.snippet);
    }
  }
  // read the pages that came back most often first (at most 15)
  const list = [...found.values()].slice(0, 15);
  onStage(`Reading ${list.length} matching page${list.length === 1 ? '' : 's'}`);
  const pages = await Promise.all(
    list.map((p) =>
      web.page(p.url, { maxChars: 120_000 }).then(
        (x) => ({ ...p, title: p.title || x.title, text: `${x.text}\n${p.snippets.join('\n')}` }),
        () => ({ ...p, text: p.snippets.join('\n') })
      )
    )
  );
  const sources = pages.filter((p) => p.text && p.text.length > 40).map((p, i) => ({ ...p, n: i + 1 }));
  onStage('Comparing your text with the sources');
  const cmp = compare(sents, sources);
  const used = cmp.sources.filter((s) => s.matchedWords > 0).sort((a, b) => b.matchedWords - a.matchedWords);
  // renumber the sources that matched, biggest first
  const renum = new Map(used.map((s, i) => [s.n, i + 1]));
  return {
    score: cmp.score,
    originality: Math.round((100 - cmp.score) * 10) / 10,
    words: total,
    checkedSentences: queries.length,
    searchedPages: sources.length,
    sentences: cmp.sentences.map((s) => ({ ...s, source: s.source ? renum.get(s.source) : null })),
    sources: used.map((s) => {
      const p = sources.find((x) => x.n === s.n);
      return { n: renum.get(s.n), title: p.title, url: p.url, percent: s.percent, matchedWords: s.matchedWords };
    }),
    ms: now() - t0,
  };
}

module.exports = { checkPlagiarism, sentences, compare, pickQueries, phraseOf, words, shingles };
