'use strict';
// Model browser: search Hugging Face for GGUF models, rank them by how well they run on the user's
// free GPUs (Colab T4 15 GB, Kaggle T4 ×2 30 GB), offer them on those GPUs with one click, and
// optionally download a file into Bionic / LM Studio's models folder.

const fs = require('fs');
const path = require('path');
const { gpuFit } = require('./lmstudio');

const API = 'https://huggingface.co/api';

// Architectures llama.cpp handles well. "tested" = verified on Colab/Kaggle by Colab Connect.
const ARCH = {
  tested: ['qwen3', 'qwen35'],
  supported: ['llama', 'qwen2', 'qwen3moe', 'qwen2moe', 'gemma', 'gemma2', 'gemma3', 'gemma3n', 'mistral', 'mistral3', 'phi3', 'phi4', 'deepseek2', 'granite', 'granitemoe', 'olmo2', 'cohere2', 'command-r', 'glm4', 'smollm3', 'exaone', 'starcoder2', 'internlm2', 'minicpm', 'falcon', 'stablelm', 'gpt-oss', 'llama4'],
};
// Preferred quantizations: best quality per GB first.
const QUANT_PREF = ['Q4_K_M', 'Q4_K_S', 'IQ4_XS', 'Q5_K_M', 'IQ4_NL', 'Q4_0', 'Q5_K_S', 'Q3_K_L', 'Q3_K_M', 'IQ3_M', 'IQ3_XS', 'Q6_K', 'Q8_0', 'Q3_K_S', 'IQ2_M', 'Q2_K'];

const isHelperFile = (name) => /(^|[-_.])(mmproj|draft|mtp|fastmtp|projector|imatrix)([-_.]|$)/i.test(name) || /^mmproj/i.test(name);
const quantOf = (name) => {
  const m = /(?:^|[-_.])((?:I?Q\d(?:_[A-Z0-9]+)*)|F16|BF16|F32)(?:[-_.]|$)/i.exec(name.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, ''));
  return m ? m[1].toUpperCase() : null;
};

function archStatus(arch) {
  const a = String(arch || '').toLowerCase();
  if (!a) return 'unknown';
  if (ARCH.tested.includes(a)) return 'tested';
  if (ARCH.supported.includes(a) || ARCH.supported.some((x) => a.startsWith(x))) return 'supported';
  if (/vl$|clip|vision/.test(a)) return 'vision';
  return 'unknown';
}

/** Rough GPU memory for a typical 4-bit file of a model with `params` parameters. */
function estimateFit(params) {
  if (!params) return null;
  const q4Bytes = params * 0.61; // Q4_K_M ≈ 4.85 bits per weight
  return gpuFit(q4Bytes);
}

/** 0–100: how well a model will run for this user (fit first, then llama.cpp support, then popularity). */
function compatScore({ fit, arch, downloads }) {
  const fitPts = { colab: 50, kaggle: 30, none: 0 }[fit] ?? 15;
  const archPts = { tested: 30, supported: 25, vision: 8, unknown: 5 }[archStatus(arch)];
  const pop = Math.min(20, Math.log10((downloads || 0) + 1) * 3.3);
  return Math.round(fitPts + archPts + pop);
}

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Hugging Face returned HTTP ${res.status}`);
  return res.json();
}

/**
 * Searches GGUF models. Returns [{id, author, downloads, likes, arch, params, contextLength, lastModified, fit, archStatus, score}]
 * sorted by compatibility (default) or popularity.
 */
async function search({ query = '', sort = 'compat', compatibleOnly = true, limit = 40 } = {}, fetchImpl = (...a) => fetch(...a)) {
  const q = new URLSearchParams({ filter: 'gguf', sort: sort === 'recent' ? 'lastModified' : 'downloads', direction: '-1', limit: String(Math.min(100, limit * 2)) });
  if (query.trim()) q.set('search', query.trim());
  for (const e of ['gguf', 'downloads', 'likes', 'lastModified', 'pipeline_tag']) q.append('expand[]', e);
  const list = await getJson(`${API}/models?${q.toString()}`, fetchImpl);
  let out = list.map((m) => {
    const g = m.gguf || {};
    const fit = estimateFit(g.total);
    const item = {
      id: m.id,
      author: m.id.split('/')[0],
      downloads: m.downloads || 0,
      likes: m.likes || 0,
      arch: g.architecture || null,
      params: g.total || null,
      paramsLabel: g.total ? (g.total >= 1e9 ? `${(g.total / 1e9).toFixed(g.total >= 1e10 ? 0 : 1)}B` : `${Math.round(g.total / 1e6)}M`) : '?',
      contextLength: g.context_length || null,
      lastModified: m.lastModified || null,
      fit: fit ? fit.fit : 'unknown',
      fitLabel: fit ? fit.label : 'Size unknown',
      archStatus: archStatus(g.architecture),
    };
    item.score = compatScore({ fit: item.fit, arch: item.arch, downloads: item.downloads });
    return item;
  });
  if (compatibleOnly) out = out.filter((m) => m.fit !== 'none' && m.archStatus !== 'vision');
  if (sort === 'compat') out.sort((a, b) => b.score - a.score || b.downloads - a.downloads);
  return out.slice(0, limit);
}

/** Lists a repo's model files (helpers removed, split files grouped) with sizes and GPU fit, best pick first. */
async function files(repo, fetchImpl = (...a) => fetch(...a), { revision = 'main' } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Invalid model id.');
  if (!/^[\w.-]{1,64}$/.test(revision)) throw new Error('Invalid revision.');
  const tree = await getJson(`${API}/models/${repo}/tree/${revision}?recursive=true`, fetchImpl);
  const ggufs = tree.filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path));
  const groups = new Map();
  for (const f of ggufs) {
    const name = f.path.split('/').pop();
    if (isHelperFile(name)) continue;
    const split = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(name);
    const key = split ? f.path.replace(/-\d{5}-of-\d{5}\.gguf$/i, '') : f.path;
    const g = groups.get(key) || { file: f.path, name, size: 0, parts: 0, sha256: null };
    g.size += (f.lfs && f.lfs.size) || f.size || 0;
    g.parts += 1;
    // the file's SHA-256 (Hugging Face keeps it for large files): checked on the GPU after a download
    g.sha256 = g.parts === 1 && f.lfs && /^[a-f0-9]{64}$/.test(f.lfs.oid || '') ? f.lfs.oid : null;
    if (split && split[1] === '00001') g.file = f.path;
    groups.set(key, g);
  }
  const out = [...groups.values()].map((g) => {
    const fit = gpuFit(g.size);
    const quant = quantOf(g.name);
    const pref = QUANT_PREF.indexOf(quant);
    return { ...g, quant, fit: fit.fit, fitLabel: fit.label, needGb: Math.round(fit.needGb * 10) / 10, rank: pref < 0 ? 99 : pref };
  });
  out.sort((a, b) => {
    const order = { colab: 0, kaggle: 1, none: 2 };
    return order[a.fit] - order[b.fit] || a.rank - b.rank || a.size - b.size;
  });
  if (out.length) out[0].recommended = out[0].fit !== 'none';
  return out;
}

/** Turns a chosen file into a model entry the app can run on Colab/Kaggle. */
function toEntry(repo, f) {
  const base = path.basename(f.file).replace(/-\d{5}-of-\d{5}\.gguf$/i, '').replace(/\.gguf$/i, '');
  return { id: base, type: 'chat', engine: 'gguf', hf: repo, file: f.file, source: 'hub', needGb: f.needGb };
}

/**
 * Downloads a model file (and the other parts of a split model) into Bionic / LM Studio's models
 * folder, resuming partial downloads. onProgress({received, total}). Returns the local path.
 */
async function download({ repo, file, size, modelsDir, signal, onProgress = () => {} }, fetchImpl = (...a) => fetch(...a)) {
  const [publisher, name] = repo.split('/');
  const dir = path.join(modelsDir, publisher, name);
  fs.mkdirSync(dir, { recursive: true });
  const split = /-(\d{5})-of-(\d{5})\.gguf$/i.exec(file);
  const parts = split ? Array.from({ length: Number(split[2]) }, (_, i) => file.replace(/-\d{5}-of-\d{5}\.gguf$/i, `-${String(i + 1).padStart(5, '0')}-of-${split[2]}.gguf`)) : [file];
  let doneBytes = 0;
  for (const part of parts) {
    const dest = path.join(dir, path.basename(part));
    if (fs.existsSync(dest)) {
      doneBytes += fs.statSync(dest).size;
      continue;
    }
    const tmp = `${dest}.part`;
    const have = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    const url = `https://huggingface.co/${repo}/resolve/main/${part.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetchImpl(url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal, redirect: 'follow' });
    if (!res.ok && res.status !== 206) throw new Error(`Download failed (HTTP ${res.status}).`);
    const append = res.status === 206 && have > 0;
    const out = fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' });
    let received = append ? have : 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
        onProgress({ received: doneBytes + received, total: size || null, part });
      }
    } finally {
      await new Promise((r) => out.end(r));
    }
    fs.renameSync(tmp, dest);
    doneBytes += received;
  }
  return path.join(dir, path.basename(parts[0]));
}

module.exports = { search, files, toEntry, download, archStatus, estimateFit, compatScore, quantOf, isHelperFile, QUANT_PREF };
