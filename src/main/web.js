'use strict';
// Internet access for the AI: search the web, read the best pages, and hand the facts (with numbered
// sources) to the model. Search uses DuckDuckGo's HTML page (no account or API key); Bing is the fallback.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', bull: '•', middot: '·' };
function decode(s) {
  return String(s || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const stripTags = (s) => decode(String(s || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

/** DuckDuckGo HTML results → [{title, url, snippet}] */
function parseDuckDuckGo(html) {
  const out = [];
  // split before each result <div>, keeping its class (ads are marked there)
  const blocks = String(html).split(/(?=<div[^>]+class="[^"]*\bresult\b[^"]*")/i).filter((b) => /^<div/i.test(b));
  for (const b of blocks) {
    if (/^<div[^>]*result--ad\b/i.test(b) || /badge--ad/i.test(b)) continue;
    const a = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b) || /<a[^>]+href="([^"]+)"[^>]+class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(b);
    if (!a) continue;
    let url = decode(a[1]);
    const ud = /[?&]uddg=([^&]+)/.exec(url);
    if (ud) url = decodeURIComponent(ud[1]);
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//i.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    const sn = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(a|div|td)>/i.exec(b);
    out.push({ title: stripTags(a[2]), url, snippet: sn ? stripTags(sn[1]) : '' });
  }
  return out;
}

/** Bing results → [{title, url, snippet}] */
function parseBing(html) {
  const out = [];
  for (const b of String(html).split(/<li class="b_algo"/i).slice(1)) {
    const a = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b);
    if (!a) continue;
    let url = decode(a[1]);
    // bing.com/ck/a?…&u=a1<base64url> redirect
    const u = /[?&]u=a1([^&]+)/.exec(url);
    if (u) {
      try {
        url = Buffer.from(u[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      } catch (_) {
        /* keep */
      }
    }
    if (!/^https?:\/\//i.test(url)) continue;
    const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(b) || /class="b_caption"[^>]*>([\s\S]*?)<\/div>/i.exec(b);
    out.push({ title: stripTags(a[2]), url, snippet: p ? stripTags(p[1]) : '' });
  }
  return out;
}

/** Readable text of a web page: the article/main part, without menus, scripts and footers. */
function extractText(html) {
  let h = String(html || '').slice(0, 1_500_000);
  const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || '');
  h = h.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|iframe|form|button|select|canvas)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = /<div[^>]+id="mw-content-text"[\s\S]*/i.exec(h) || /<article\b[\s\S]*<\/article>/i.exec(h) || /<main\b[\s\S]*<\/main>/i.exec(h) || /<div[^>]+(?:id|class)="[^"]*\b(content|article|post|entry|story)\b[^"]*"[\s\S]*/i.exec(h);
  if (main && main[0].length > 800) h = main[0];
  h = h.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  h = h.replace(/<li\b[^>]*>/gi, '\n• ').replace(/<(h[1-6])\b[^>]*>/gi, '\n\n').replace(/<\/(p|div|section|h[1-6]|li|tr|table|ul|ol|blockquote|pre)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<(td|th)\b[^>]*>/gi, ' | ');
  const text = decode(h.replace(/<[^>]+>/g, ' '))
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter((l) => l.length > 2 && !/^(cookie|accept all|subscribe|sign up|log in|advertisement|share this|skip to|main menu|navigation|jump to)/i.test(l) && !(/^• /.test(l) && l.length < 28)) // menus: short bullet links
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

/** Search words from a chat message ("can you search the web for the latest X?" → "latest X"). */
function toQuery(message) {
  return String(message || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^(hey|hi|ok(ay)?)[,!\s]+/i, '')
    .replace(/^(please\s+)?((can|could|would) you\s+)?(please\s+)?(search|google|look up|look for|find|check|browse)( (the )?(web|internet|online|google))?( for| about| on)?\s+/i, '')
    .replace(/\b(on|from) the (internet|web)\b|\bonline\b|\bplease\b/gi, ' ')
    .replace(/[?!.]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** Bing's result links go through bing.com/ck/a?…&u=a1<base64url>: the real address. */
function unwrapBing(url) {
  const u = /[?&]u=a1([^&]+)/.exec(String(url));
  if (!u) return url;
  try {
    return Buffer.from(u[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch (_) {
    return url;
  }
}

/**
 * Search and page reading through a hidden, locked-down browser window. Search engines give programs
 * poor or blocked results, but answer a real browser normally. `electron` = { BrowserWindow, session }.
 */
function browserTools({ BrowserWindow, session }) {
  const ses = session.fromPartition('cc-web');
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.on('will-download', (e) => e.preventDefault());
  let win = null;
  let idle = null;
  let chain = Promise.resolve();
  const getWin = () => {
    if (!win || win.isDestroyed()) {
      win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, images: false, backgroundThrottling: false } });
      win.webContents.setAudioMuted(true);
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    }
    clearTimeout(idle);
    idle = setTimeout(() => win && !win.isDestroyed() && win.destroy(), 5 * 60_000); // closed when not used
    return win;
  };
  // one page at a time in the shared window
  const run = (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };
  const load = async (w, url, ms = 15000) => {
    await Promise.race([w.loadURL(url), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms))]).catch((e) => {
      if (!/ERR_ABORTED/.test(e.message)) throw e; // redirects report ERR_ABORTED but the page loads
    });
  };
  const ENGINES = [
    { name: 'DuckDuckGo', url: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}&ia=web&kl=wt-wt`, js: `[...document.querySelectorAll('article[data-testid=result]')].map(a => { const t = a.querySelector('a[data-testid=result-title-a], h2 a'); const s = a.querySelector('[data-result=snippet], div[data-testid=result-snippet]'); return t ? { title: t.innerText, url: t.href, snippet: s ? s.innerText : '' } : null }).filter(Boolean)` },
    { name: 'Bing', url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en-US`, js: `[...document.querySelectorAll('li.b_algo')].map(li => { const a = li.querySelector('h2 a'); const p = li.querySelector('.b_caption p, p'); return a ? { title: a.innerText, url: a.href, snippet: p ? p.innerText : '' } : null }).filter(Boolean)` },
  ];
  return {
    search: (q) =>
      run(async () => {
        for (const e of ENGINES) {
          try {
            const w = getWin();
            await load(w, e.url(q));
            let list = [];
            for (let i = 0; i < 8 && !list.length; i++) {
              await new Promise((r) => setTimeout(r, 400)); // results are drawn by script
              list = await w.webContents.executeJavaScript(e.js).catch(() => []);
            }
            list = list.map((r) => ({ ...r, url: unwrapBing(r.url), title: String(r.title || '').trim(), snippet: String(r.snippet || '').trim() })).filter((r) => /^https?:\/\//.test(r.url) && !/duckduckgo\.com|bing\.com|microsoft\.com\/.*bing/.test(r.url));
            if (list.length) return list;
          } catch (_) {
            /* next engine */
          }
        }
        return [];
      }),
    page: (url) =>
      run(async () => {
        const w = getWin();
        await load(w, url, 15000);
        await new Promise((r) => setTimeout(r, 600));
        return w.webContents.executeJavaScript(`(() => { const root = document.querySelector('article') || document.querySelector('main') || document.body; if (!root) return { title: document.title, text: '' }; const c = root.cloneNode(true); c.querySelectorAll('nav,header,footer,aside,script,style,noscript,form,button,svg,iframe').forEach(n => n.remove()); return { title: document.title, text: c.innerText } })()`);
      }),
    close: () => win && !win.isDestroyed() && win.destroy(),
  };
}

class Web {
  /** @param {{fetchImpl?, now?, browser?: {search(q), page(url)}}} o  browser: hidden-window tools (the app passes them) */
  constructor({ fetchImpl = (...a) => fetch(...a), now = () => Date.now(), browser = null } = {}) {
    this.fetch = fetchImpl;
    this.now = now;
    this.browser = browser;
  }

  async get(url, { timeoutMs = 9000, method = 'GET', body = null, accept = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await this.fetch(url, { method, body, signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-US,en;q=0.8', ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) } });
      const type = res.headers.get('content-type') || '';
      const text = await res.text();
      return { ok: res.ok, status: res.status, type, text: text.slice(0, 2_000_000), url: res.url || url };
    } finally {
      clearTimeout(timer);
    }
  }

  /** [{title, url, snippet}] for a query (DuckDuckGo, then Bing). */
  async search(query, { max = 8 } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const seen = new Set();
    const keep = (list) => list.filter((r) => {
      const k = r.url.replace(/[#?].*$/, '').replace(/\/$/, '');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    let results = [];
    if (this.browser) {
      try {
        results = keep(await this.browser.search(q));
      } catch (_) {
        /* plain requests below */
      }
    }
    if (!results.length) {
      try {
        const r = await this.get('https://html.duckduckgo.com/html/', { method: 'POST', body: `q=${encodeURIComponent(q)}&kl=wt-wt` });
        if (r.ok) results = results.concat(keep(parseDuckDuckGo(r.text)));
      } catch (_) {
        /* try Bing */
      }
    }
    if (!results.length) {
      try {
        const r = await this.get(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en`);
        if (r.ok) results = results.concat(keep(parseBing(r.text)));
      } catch (_) {
        /* no results */
      }
    }
    return results.slice(0, max);
  }

  /** Readable text of one page ({title, text}); PDFs and other files are skipped. */
  async page(url, { maxChars = 6000 } = {}) {
    let x = null;
    try {
      const r = await this.get(url);
      if (r.ok && /json|text\/plain/.test(r.type)) return { title: url, text: r.text.slice(0, maxChars) };
      if (r.ok && /html|xml/.test(r.type)) x = extractText(r.text);
      else if (r.ok) throw new Error(`not a web page (${r.type || 'unknown type'})`);
    } catch (e) {
      if (/not a web page/.test(e.message)) throw e;
    }
    // blocked, empty or drawn by script: open it in the hidden browser window
    if ((!x || x.text.length < 400) && this.browser) {
      const b = await this.browser.page(url).catch(() => null);
      if (b && b.text && b.text.length > ((x && x.text.length) || 0)) x = { title: b.title, text: String(b.text).replace(/\n{3,}/g, '\n\n').trim() };
    }
    if (!x) throw new Error('could not read the page');
    return { title: x.title || url, text: x.text.slice(0, maxChars) };
  }

  /**
   * Searches (or reads the links in the message) and returns sources with their text:
   * { query, sources: [{n, title, url, snippet, text}], ms }
   */
  async research(message, { maxPages = 4, perPageChars = 2400, onStage = () => {} } = {}) {
    const t0 = this.now();
    const links = (String(message).match(/https?:\/\/[^\s<>"')\]]+/g) || []).slice(0, 3);
    const query = toQuery(message);
    let hits;
    if (links.length) hits = links.map((url) => ({ title: url, url, snippet: '' }));
    else {
      onStage(`Searching the web for “${query}”`);
      hits = await this.search(query);
    }
    if (!hits.length) return { query, sources: [], ms: this.now() - t0 };
    const n = Math.min(hits.length, maxPages + 2);
    onStage(`Reading ${n} page${n === 1 ? '' : 's'}`);
    // read a few more than needed in parallel; keep the first ones that have real text
    const tries = hits.slice(0, maxPages + 2);
    const pages = await Promise.all(tries.map((h) => this.page(h.url, { maxChars: perPageChars }).then((p) => ({ ...h, title: h.title && h.title !== h.url ? h.title : p.title, text: p.text }), () => ({ ...h, text: '' }))));
    const good = pages.filter((p) => p.text.length > 200 || p.snippet);
    const sources = good.slice(0, maxPages).map((p, i) => ({ n: i + 1, title: p.title || p.url, url: p.url, snippet: p.snippet, text: p.text.length > 200 ? p.text : p.snippet }));
    return { query, sources, ms: this.now() - t0 };
  }
}

/** The instructions + sources given to the model. */
function contextFor(r, date = new Date()) {
  if (!r.sources.length) return '';
  const day = date.toISOString().slice(0, 10);
  return [
    `Up-to-date information from the web (retrieved ${day}) for: "${r.query}".`,
    'Use these sources to answer. Prefer them over your own memory when they disagree. Cite the sources you use with their numbers in square brackets, like [1] or [2][3]. If the sources do not answer the question, say so briefly and answer from your knowledge, marked as such. Do not list the sources again at the end; the app shows them.',
    '',
    ...r.sources.map((s) => `[${s.n}] ${s.title}\n${s.url}\n${s.text}`),
  ].join('\n\n');
}

module.exports = { Web, browserTools, unwrapBing, parseDuckDuckGo, parseBing, extractText, toQuery, contextFor, decode };
