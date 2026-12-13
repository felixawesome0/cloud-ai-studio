'use strict';
// E-mail files and web assets for the tool crew:
//   buildEml()   a ready-to-open .eml (HTML + plain text, pictures embedded with cid: links)
//   emlHtml()    the HTML of an .eml with its embedded pictures as data: URLs (for previews)
//   findLogo()   a company's logo from the web (Wikipedia / Wikimedia, else the company's own site)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const wrap76 = (b64) => b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

/** Quoted-printable (for the HTML and text parts, so long lines and non-ASCII survive every mail program). */
function qp(text) {
  const bytes = Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8');
  let out = '';
  let line = '';
  const push = (s) => {
    if (line.length + s.length > 75) {
      out += `${line}=\r\n`;
      line = '';
    }
    line += s;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x0d && bytes[i + 1] === 0x0a) {
      if (/[ \t]$/.test(line)) line = line.slice(0, -1) + `=${line.charCodeAt(line.length - 1).toString(16).toUpperCase().padStart(2, '0')}`;
      out += `${line}\r\n`;
      line = '';
      i++;
      continue;
    }
    if ((b >= 33 && b <= 126 && b !== 61) || b === 32 || b === 9) push(String.fromCharCode(b));
    else push(`=${b.toString(16).toUpperCase().padStart(2, '0')}`);
  }
  return out + line;
}

/**
 * @param {{subject, html, text?, from?, to?, preheader?, inline?: [{cid, file, mime?}], draft?: boolean}} o
 * @returns {string} the .eml file (CRLF line endings)
 */
function buildEml({ subject = '', html = '', text = '', from = '', to = '', inline = [], draft = true }) {
  const id = crypto.randomBytes(8).toString('hex');
  const rel = `rel_${id}`;
  const alt = `alt_${id}`;
  const plain = text || String(html).replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|tr|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim();
  const head = [
    ...(from ? [`From: ${encWord(from)}`] : []),
    ...(to ? [`To: ${encWord(to)}`] : []),
    `Subject: ${encWord(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}@colab-connect.local>`,
    'MIME-Version: 1.0',
    ...(draft ? ['X-Unsent: 1'] : []), // Outlook opens it as a draft, ready to send
    `Content-Type: multipart/related; boundary="${rel}"; type="multipart/alternative"`,
  ];
  const parts = [
    `--${rel}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    qp(plain),
    `--${alt}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    qp(html),
    `--${alt}--`,
  ];
  for (const img of inline) {
    if (!img || !img.file || !fs.existsSync(img.file)) continue;
    const mime = img.mime || MIME[path.extname(img.file).toLowerCase()] || 'application/octet-stream';
    parts.push(`--${rel}`, `Content-Type: ${mime}; name="${path.basename(img.file)}"`, 'Content-Transfer-Encoding: base64', `Content-ID: <${img.cid}>`, `Content-Disposition: inline; filename="${path.basename(img.file)}"`, '', wrap76(fs.readFileSync(img.file).toString('base64')));
  }
  parts.push(`--${rel}--`, '');
  return `${head.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
}

/** The HTML of an .eml with cid: pictures turned into data: URLs (what a mail program would show). */
function emlHtml(eml) {
  const t = String(eml);
  const bounds = [...t.matchAll(/boundary="([^"]+)"/g)].map((m) => m[1]);
  const parts = bounds.length ? t.split(new RegExp(`\\r?\\n--(?:${bounds.map((b) => b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:--)?\\r?\\n`)) : [t];
  const decodeQp = (s) => Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  let html = '';
  const cids = {};
  for (const p of parts) {
    const [h, ...rest] = p.split(/\r?\n\r?\n/);
    const body = rest.join('\n\n');
    if (/Content-Type:\s*text\/html/i.test(h)) html = /quoted-printable/i.test(h) ? decodeQp(body) : /base64/i.test(h) ? Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8') : body;
    const cid = /Content-ID:\s*<([^>]+)>/i.exec(h);
    const type = /Content-Type:\s*([\w/+.-]+)/i.exec(h);
    if (cid && type) cids[cid[1]] = `data:${type[1]};base64,${body.replace(/\s+/g, '')}`;
  }
  return html.replace(/cid:([^"'\s)>]+)/g, (m, c) => cids[c] || m);
}

// ------------------------------------------------------------------ logos from the web
const IMG_TYPES = /^image\/(png|jpe?g|gif|webp|svg\+xml|x-icon|vnd\.microsoft\.icon)/i;

async function download(url, dest, fetchImpl) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const r = await fetchImpl(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ColabConnect/2 (logo fetch)', Accept: 'image/*' } });
    const type = r.headers.get('content-type') || '';
    if (!r.ok || !IMG_TYPES.test(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 200 || buf.length > 8 * 1024 * 1024) return null;
    const ext = /svg/.test(type) ? '.svg' : /jpe?g/.test(type) ? '.jpg' : /gif/.test(type) ? '.gif' : /webp/.test(type) ? '.webp' : /icon/.test(type) ? '.ico' : '.png';
    const file = `${dest}${ext}`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    return { file, type, bytes: buf.length };
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Wikipedia's lead picture of the company's article (usually its logo), as a PNG rendition. */
async function wikiLogo(company, fetchImpl) {
  const api = (q) => `https://en.wikipedia.org/w/api.php?format=json&origin=*&${q}`;
  const get = async (u) => {
    const r = await fetchImpl(u, { headers: { 'User-Agent': 'ColabConnect/2 (logo lookup)' } });
    return r.ok ? r.json() : null;
  };
  const s = await get(api(`action=query&list=search&srlimit=3&srsearch=${encodeURIComponent(`${company} company`)}`)).catch(() => null);
  const titles = [...new Set([company, ...((s && s.query && s.query.search) || []).map((x) => x.title)])];
  const pages = [];
  for (const title of titles) {
    const p = await get(api(`action=query&prop=pageimages|pageprops&piprop=thumbnail|name&pithumbsize=480&ppprop=wikibase_item|disambiguation&redirects=1&titles=${encodeURIComponent(title)}`)).catch(() => null);
    const page = p && p.query && p.query.pages && Object.values(p.query.pages)[0];
    if (page && !page.missing && !(page.pageprops && 'disambiguation' in page.pageprops)) pages.push(page);
  }
  // 1. the official logo recorded on Wikidata ("logo image", P154), as a PNG rendition
  for (const page of pages) {
    const q = page.pageprops && page.pageprops.wikibase_item;
    if (!q) continue;
    const c = await get(`https://www.wikidata.org/w/api.php?action=wbgetclaims&format=json&origin=*&property=P154&entity=${encodeURIComponent(q)}`).catch(() => null);
    const claim = c && c.claims && c.claims.P154 && c.claims.P154.find((x) => x.rank === 'preferred') || (c && c.claims && c.claims.P154 && c.claims.P154[0]);
    const file = claim && claim.mainsnak && claim.mainsnak.datavalue && claim.mainsnak.datavalue.value;
    if (file) return { url: `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(String(file).replace(/ /g, '_'))}?width=480`, source: `Wikidata · ${page.title}` };
  }
  // 2. the article's lead picture when it is a logo
  for (const page of pages) {
    const th = page.thumbnail;
    if (th && th.source && /logo|wordmark|\.svg/i.test(`${page.pageimage || ''} ${th.source}`)) return { url: th.source, source: `Wikipedia · ${page.title}` };
  }
  return null;
}

/** The logo from the company's own website: apple-touch-icon / og:image / an <img> named "logo" / the favicon. */
async function siteLogo(company, web) {
  const results = await web.search(`${company} official website`, { max: 5 }).catch(() => []);
  const hit = results.find((r) => !/wikipedia|facebook|linkedin|twitter|x\.com|instagram|youtube|crunchbase|bloomberg/i.test(r.url));
  if (!hit) return null;
  const home = new URL(hit.url).origin;
  const r = await web.get(home).catch(() => null);
  if (!r || !r.ok) return null;
  const html = r.text;
  const abs = (u) => new URL(u.replace(/&amp;/g, '&'), r.url || home).toString();
  const cands = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) if (/logo/i.test(m[0])) {
    const src = /\bsrc=["']([^"']+)["']/i.exec(m[0]);
    if (src && !/^data:/.test(src[1])) cands.push(abs(src[1]));
  }
  for (const m of html.matchAll(/<link\b[^>]*rel=["'][^"']*(apple-touch-icon|icon)[^"']*["'][^>]*>/gi)) {
    const href = /\bhref=["']([^"']+)["']/i.exec(m[0]);
    if (href) cands.push(abs(href[1]));
  }
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html);
  if (og) cands.push(abs(og[1]));
  cands.push(`${home}/favicon.ico`);
  return cands.length ? { urls: [...new Set(cands)], source: home } : null;
}

/**
 * Finds and downloads a company's logo into dir. Returns {file, url, source} or null.
 * @param {{web, fetchImpl?}} deps  web: the app's Web helper (search / get)
 */
async function findLogo(company, dir, { web, fetchImpl = (...a) => fetch(...a) } = {}) {
  const base = path.join(dir, `${String(company).replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'company'}-logo`);
  const w = await wikiLogo(company, fetchImpl).catch(() => null);
  if (w) {
    const d = await download(w.url, base, fetchImpl);
    if (d) return { ...d, url: w.url, source: w.source };
  }
  if (web) {
    const s = await siteLogo(company, web).catch(() => null);
    // e-mail programs often don't show SVG: pictures in other formats first
    for (const u of [...((s && s.urls) || [])].sort((a, b) => /\.svg/i.test(a) - /\.svg/i.test(b))) {
      const d = await download(u, base, fetchImpl);
      if (d) return { ...d, url: u, source: s.source };
    }
  }
  return null;
}

module.exports = { buildEml, emlHtml, qp, findLogo, wikiLogo, siteLogo, download };
