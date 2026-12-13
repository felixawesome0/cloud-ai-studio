'use strict';
// Reads files attached in Chat and the studios. Documents become text the model can read (see fileLoaders.js
// for every supported type); images go to a vision model; anything else is listed by name only.
// The chat keeps whole documents in the document store (docStore.js); `extract` gives a trimmed copy
// for the studios that take a file as a source.

const fs = require('fs');
const path = require('path');
const loaders = require('./fileLoaders');

const MAX_CHARS = 60_000; // per file, so a long PDF doesn't blow the model's context
const IMAGE_EXT = loaders.IMAGE_EXT;

function clip(text) {
  const t = String(text || '').replace(/\r\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
  return t.length > MAX_CHARS ? { text: `${t.slice(0, MAX_CHARS)}\n…[truncated: ${t.length - MAX_CHARS} more characters]`, truncated: true } : { text: t, truncated: false };
}

/** @returns {Promise<{name, path, size, kind:'text'|'image'|'audio'|'other', text?, truncated?, note?, loader?}>} */
async function extract(file) {
  const name = path.basename(file);
  const size = fs.statSync(file).size;
  const base = { name, path: file, size };
  try {
    const r = await loaders.load(file);
    if (r.kind === 'text') return { ...base, kind: 'text', loader: r.loader, ...(r.office ? { office: r.office } : {}), ...clip(r.text) };
    if (r.kind === 'image') return { ...base, kind: 'image' };
    if (r.kind === 'audio') return { ...base, kind: 'audio', loader: r.loader, note: 'Audio / video: the chat transcribes it on your GPU.' };
    return { ...base, kind: 'other', note: r.note || "Can't read this file type as text." };
  } catch (e) {
    return { ...base, kind: 'other', note: `Couldn't read this file: ${e.message}` };
  }
}

/** Builds the text the model sees for attached documents. */
function attachmentsPrompt(items) {
  const docs = items.filter((a) => a.kind === 'text' && a.text);
  if (!docs.length) return '';
  return docs.map((d) => `<<FILE "${d.name}">>\n${d.text}\n<<END OF FILE>>`).join('\n\n');
}

module.exports = { extract, attachmentsPrompt, MAX_CHARS, IMAGE_EXT };
