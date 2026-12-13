'use strict';
/**
 * Design studio service (main process): asks the AI for the content, adds AI pictures, makes previews,
 * and exports PowerPoint, Word, PNG, PDF, SVG and website files.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const D = require('./design');

const KINDS = ['deck', 'doc', 'graphic', 'site', 'logo'];

class DesignService {
  /**
   * @param {object} o
   * @param {(req)=>Promise<{content:string}>} o.complete  chat completion through the GPU accounts
   * @param {(prompt:string, size:string)=>Promise<string>} o.image  makes one picture, returns a data URL
   * @param {Function} o.BrowserWindow electron BrowserWindow (for PNG/PDF rendering)
   * @param {string} o.outDir   where finished files are saved
   * @param {string} o.dataDir  where design projects are kept
   * @param {(p:object)=>void} [o.progress]
   */
  constructor(o) {
    Object.assign(this, o);
    this.projectsDir = path.join(o.dataDir, 'projects');
  }

  meta() {
    return {
      themes: Object.entries(D.THEMES).map(([id, t]) => ({ id, name: t.name, colors: [t.bg, t.accent, t.accent2, t.accent3, t.text] })),
      formats: Object.entries(D.FORMATS).map(([id, f]) => ({ id, label: f.label, w: f.w, h: f.h })),
      layouts: Object.entries(D.GRAPHIC_LAYOUTS).map(([id, label]) => ({ id, label })),
      docTypes: Object.entries(D.DOC_TYPES).map(([id, label]) => ({ id, label })),
      outDir: this.outDir,
    };
  }

  step(projectId, text) {
    if (this.progress) this.progress({ id: projectId, text });
  }

  async ask(messages, o, maxTokens) {
    const r = await this.complete({ model: o.model, messages, maxTokens, temperature: o.temperature ?? 0.6, requestId: o.requestId });
    return r.content || '';
  }

  /** Makes a new design from a brief. */
  async generate(req) {
    const kind = KINDS.includes(req.kind) ? req.kind : 'deck';
    const o = req.options || {};
    const brief = String(req.brief || '').trim().slice(0, 6000);
    const source = String(req.source || '').slice(0, 20000);
    const useAi = req.mode !== 'outline';
    if (!brief && !source) throw new Error('Describe what you want to make first.');
    const p = {
      id: crypto.randomUUID(), kind, brief, created: Date.now(), updated: Date.now(),
      theme: D.THEMES[o.theme] ? o.theme : kind === 'graphic' ? 'sunset' : 'aurora',
      format: D.FORMATS[o.format] ? o.format : 'instagram-post',
      layout: D.GRAPHIC_LAYOUTS[o.layout] ? o.layout : 'bold',
      docType: D.DOC_TYPES[o.docType] ? o.docType : 'report',
      images: {}, warnings: [],
    };
    const writing = 'Writing the content with AI on your GPU accounts…';

    if (kind === 'deck') {
      if (useAi) {
        this.step(p.id, writing);
        const text = await this.ask(D.deckPrompt({ brief, source, slides: o.slides, tone: o.tone }), o, Math.min(8192, 700 + (Number(o.slides) || 10) * 380));
        const json = D.extractJson(text);
        if (!json) p.warnings.push('The AI did not answer in the expected format, so the slides were built from its plain text.');
        p.spec = json ? D.normDeck(json, brief.slice(0, 80)) : D.outlineToDeck(D.stripThink(text), brief.slice(0, 80));
      } else p.spec = D.outlineToDeck(brief || source, 'Presentation');
    } else if (kind === 'doc') {
      if (useAi) {
        this.step(p.id, writing);
        const text = await this.ask(D.docPrompt({ brief, source, docType: p.docType, tone: o.tone, length: o.length }), o, { short: 2500, medium: 4500, long: 8192 }[o.length] || 4500);
        const json = D.extractJson(text);
        if (!json) p.warnings.push('The AI did not answer in the expected format, so the document was built from its plain text.');
        p.spec = json ? D.normDoc(json, brief.slice(0, 80)) : D.outlineToDoc(D.stripThink(text), brief.slice(0, 80));
      } else p.spec = D.outlineToDoc(brief || source, 'Document');
    } else if (kind === 'graphic') {
      if (useAi) {
        this.step(p.id, writing);
        const json = D.extractJson(await this.ask(D.graphicPrompt({ brief, format: p.format }), o, 700));
        if (!json) p.warnings.push('The AI did not answer in the expected format; edit the text with "Change with AI".');
        p.spec = D.normGraphic(json || { headline: brief.split(/[.!?\n]/)[0].slice(0, 60) });
      } else p.spec = D.normGraphic(parseLines(brief));
    } else if (kind === 'site') {
      if (o.siteMode === 'code' && useAi) {
        this.step(p.id, 'The AI is writing the website code (this takes longer)…');
        const html = D.extractHtml(await this.ask(D.siteCodePrompt({ brief }), o, 8192));
        if (!html) throw new Error('The AI did not return a web page. Try again, or use the "Designed template" option.');
        p.html = html;
        p.spec = { name: brief.slice(0, 40) };
      } else if (useAi) {
        this.step(p.id, writing);
        const json = D.extractJson(await this.ask(D.sitePrompt({ brief }), o, 3500));
        if (!json) p.warnings.push('The AI did not answer in the expected format; the page uses placeholder sections.');
        p.spec = D.normSite(json || { name: brief.slice(0, 40), hero: { headline: brief.slice(0, 80) } });
      } else p.spec = D.normSite(parseLines(brief, true));
    } else {
      const brand = String(o.brand || brief.split(/[,.\n]/)[0] || 'Brand').slice(0, 40).trim();
      p.spec = { brand, slogan: String(o.slogan || '').slice(0, 60), brief };
      p.logos = D.templateLogos(brand, p.spec.slogan, p.theme).map((l) => ({ ...l, source: 'template' }));
      if (useAi) {
        this.step(p.id, 'The AI is drawing logo ideas…');
        try {
          const svgs = D.extractSvgs(await this.ask(D.logoPrompt({ brand, slogan: p.spec.slogan, brief, colors: o.colors }), o, 4000));
          p.logos = [...svgs.slice(0, 4).map((svg, i) => ({ name: `AI concept ${i + 1}`, svg, source: 'ai' })), ...p.logos];
          if (!svgs.length) p.warnings.push('The AI did not draw any usable logos this time; the designed templates are shown.');
        } catch (e) {
          p.warnings.push(`AI logos failed (${e.message}); the designed templates are shown.`);
        }
      }
    }

    if (o.images && useAi && kind !== 'logo' && !(kind === 'site' && p.html)) await this.addImages(p, Number(o.maxImages) || 3);
    this.save(p);
    return p;
  }

  /** Paints pictures for the slides / poster / website hero with the image model. */
  async addImages(p, max = 3) {
    const jobs = [];
    if (p.kind === 'deck') {
      p.spec.slides.forEach((s, i) => {
        if (jobs.length >= max) return;
        if (s.layout === 'title' || s.layout === 'image' || (s.layout === 'bullets' && s.image_prompt)) {
          const prompt = s.image_prompt || `${p.spec.title}, ${s.title}`;
          jobs.push({ key: String(i), prompt, size: s.layout === 'image' ? '768x768' : '1024x576' });
        }
      });
      if (!jobs.length) jobs.push({ key: '0', prompt: p.spec.title, size: '1024x576' });
    } else if (p.kind === 'graphic') {
      jobs.push({ key: 'main', prompt: p.spec.image_prompt || `${p.spec.headline}, ${p.brief}`, size: '768x768' });
    } else if (p.kind === 'site') {
      jobs.push({ key: 'hero', prompt: p.spec.hero.image_prompt || `${p.spec.name}, ${p.spec.hero.headline}`, size: '768x768' });
    } else return;
    for (const [n, j] of jobs.entries()) {
      this.step(p.id, `Painting picture ${n + 1} of ${jobs.length} on your GPU…`);
      try {
        const data = await this.image(`${j.prompt}, professional high quality photo, beautiful lighting, no text`, j.size);
        p.images[j.key] = { data, ...D.imageSize(data) };
      } catch (e) {
        p.warnings.push(`Picture ${n + 1} could not be made (${e.message}).`);
        break;
      }
    }
  }

  /** Edits an existing design with an instruction ("make it more formal", "add a pricing slide"). */
  async revise(project, instruction, o = {}) {
    const p = this.clean(project);
    const text = String(instruction || '').trim().slice(0, 2000);
    if (!text) throw new Error('Type what you want to change.');
    this.step(p.id, 'Applying your changes with AI…');
    if (p.kind === 'site' && p.html) {
      const html = D.extractHtml(await this.ask([...D.siteCodePrompt({ brief: p.brief }), { role: 'assistant', content: p.html.slice(0, 30000) }, { role: 'user', content: `Change request: ${text}\nReply with the full updated HTML file.` }], o, 8192));
      if (!html) throw new Error('The AI did not return a web page.');
      p.html = html;
    } else if (p.kind === 'logo') {
      const svgs = D.extractSvgs(await this.ask(D.logoPrompt({ brand: p.spec.brand, slogan: p.spec.slogan, brief: `${p.spec.brief}. ${text}`, colors: o.colors }), o, 4000));
      if (!svgs.length) throw new Error('The AI did not draw any usable logos. Try again.');
      p.logos = [...svgs.slice(0, 4).map((svg, i) => ({ name: `AI concept ${i + 1}`, svg, source: 'ai' })), ...p.logos.filter((l) => l.source === 'template')];
    } else {
      const name = { deck: 'presentation', doc: 'document', graphic: 'graphic design', site: 'website' }[p.kind];
      const json = D.extractJson(await this.ask(D.revisePrompt(name, p.spec, text), o, p.kind === 'doc' ? 8192 : p.kind === 'deck' ? 7000 : 3500));
      if (!json) throw new Error('The AI did not answer in the expected format. Try again or rephrase.');
      p.spec = p.kind === 'deck' ? D.normDeck(json, p.spec.title) : p.kind === 'doc' ? D.normDoc(json, p.spec.title) : p.kind === 'graphic' ? D.normGraphic(json) : D.normSite(json);
    }
    p.updated = Date.now();
    this.save(p);
    return p;
  }

  /** Re-checks a project that came back from the window. */
  clean(project) {
    if (!project || !KINDS.includes(project.kind)) throw new Error('No design is open.');
    const p = { ...project, warnings: [] };
    p.theme = D.THEMES[p.theme] ? p.theme : 'aurora';
    p.format = D.FORMATS[p.format] ? p.format : 'instagram-post';
    p.layout = D.GRAPHIC_LAYOUTS[p.layout] ? p.layout : 'bold';
    p.images = p.images && typeof p.images === 'object' ? p.images : {};
    for (const [k, v] of Object.entries(p.images)) if (!v || !/^data:image\/(png|jpe?g|webp);base64,/.test(String(v.data))) delete p.images[k];
    if (p.kind === 'deck') p.spec = D.normDeck(p.spec);
    if (p.kind === 'doc') p.spec = D.normDoc(p.spec);
    if (p.kind === 'graphic') p.spec = D.normGraphic(p.spec);
    if (p.kind === 'site' && !p.html) p.spec = D.normSite(p.spec);
    if (p.kind === 'logo') {
      p.spec = { brand: String((p.spec && p.spec.brand) || 'Brand').slice(0, 40), slogan: String((p.spec && p.spec.slogan) || '').slice(0, 60), brief: String((p.spec && p.spec.brief) || '') };
      const ai = (p.logos || []).filter((l) => l.source === 'ai').map((l) => ({ ...l, svg: D.sanitizeSvg(l.svg) })).filter((l) => l.svg);
      p.logos = [...ai, ...D.templateLogos(p.spec.brand, p.spec.slogan, p.theme).map((l) => ({ ...l, source: 'template' }))];
    }
    return p;
  }

  /** Preview images for the window. */
  async preview(project) {
    const p = this.clean(project);
    if (p.kind === 'deck') return { project: p, pages: D.deckPages(p.spec, p.theme, p.images).map((pg) => D.svgDataUrl(D.pageSvg(pg))) };
    if (p.kind === 'graphic') return { project: p, pages: D.graphicPages(p.spec, p.theme, p.format, p.layout, p.images.main).map((pg) => D.svgDataUrl(D.pageSvg(pg))) };
    if (p.kind === 'logo') return { project: p, pages: p.logos.map((l) => D.svgDataUrl(l.svg)), names: p.logos.map((l) => l.name) };
    if (p.kind === 'doc') return { project: p, theme: D.THEMES[p.theme] };
    const html = p.html || D.siteHtml(p.spec, p.theme, { heroImage: p.images.hero && p.images.hero.data });
    const png = await this.render(html, { width: 1280, height: 800, fullPage: true, js: !!p.html });
    return { project: p, pages: [`data:image/png;base64,${png.toString('base64')}`] };
  }

  /** Saves a finished file and returns its path. */
  async exportAs(project, format, o = {}) {
    const p = this.clean(project);
    const slug = (String(p.spec.title || p.spec.headline || p.spec.name || p.spec.brand || p.kind).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || p.kind);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    fs.mkdirSync(this.outDir, { recursive: true });
    const file = (ext) => path.join(this.outDir, `${slug}-${stamp}.${ext}`);
    this.step(p.id, 'Saving your file…');
    if (p.kind === 'deck') {
      if (format === 'pptx') return write(file('pptx'), await D.deckToPptx(p.spec, p.theme, p.images));
      const pages = D.deckPages(p.spec, p.theme, p.images);
      if (format === 'pdf') return write(file('pdf'), await this.pagesPdf(pages, { w: 13.333, h: 7.5 }));
      if (format === 'png') {
        const dir = file('slides').replace(/\.slides$/, '-slides');
        fs.mkdirSync(dir, { recursive: true });
        for (const [i, pg] of pages.entries()) fs.writeFileSync(path.join(dir, `slide-${String(i + 1).padStart(2, '0')}.png`), await this.pagePng(pg, 1920));
        return dir;
      }
    }
    if (p.kind === 'doc' && format === 'docx') return write(file('docx'), await D.docToDocx(p.spec, p.theme, { docType: p.docType }));
    if (p.kind === 'graphic') {
      const f = D.FORMATS[p.format];
      const pg = D.graphicPages(p.spec, p.theme, p.format, p.layout, p.images.main)[0];
      if (format === 'png') return write(file('png'), await this.pagePng(pg, f.w));
      if (format === 'svg') return write(file('svg'), Buffer.from(D.pageSvg(pg)));
      if (format === 'pdf') return write(file('pdf'), await this.pagesPdf([pg], f.pdf || { w: f.w / 96, h: f.h / 96 }));
    }
    if (p.kind === 'site' && format === 'html') {
      const dir = path.join(this.outDir, `${slug}-${stamp}-website`);
      fs.mkdirSync(dir, { recursive: true });
      let html = p.html;
      if (!html) {
        if (p.images.hero) fs.writeFileSync(path.join(dir, 'hero.png'), Buffer.from(p.images.hero.data.split(',')[1], 'base64'));
        html = D.siteHtml(p.spec, p.theme, { heroImage: p.images.hero ? 'hero.png' : null });
      }
      return write(path.join(dir, 'index.html'), Buffer.from(html));
    }
    if (p.kind === 'logo') {
      const logo = p.logos[Math.max(0, Math.min(p.logos.length - 1, Number(o.index) || 0))];
      if (!logo) throw new Error('Pick a logo first.');
      const base = file('x').replace(/\.x$/, `-${logo.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`);
      if (format === 'svg') return write(`${base}.svg`, Buffer.from(logo.svg));
      if (format === 'png') return write(`${base}.png`, await this.render(`<!doctype html><html><body style="margin:0;background:transparent">${logo.svg.replace(/<svg/i, '<svg width="1024" height="1024"')}</body></html>`, { width: 1024, height: 1024, transparent: true }));
    }
    throw new Error(`Can't save a ${p.kind} as ${format}.`);
  }

  pagePng(page, width) {
    const h = Math.round((width * page.h) / page.w);
    return this.render(`<!doctype html><html><body style="margin:0">${D.pageSvg(page, width)}</body></html>`, { width, height: h });
  }

  async pagesPdf(pages, size) {
    const body = pages.map((pg) => `<div class="pg">${D.pageSvg(pg).replace(/<svg /, '<svg width="100%" height="100%" ')}</div>`).join('');
    const html = `<!doctype html><html><head><style>@page{size:${size.w}in ${size.h}in;margin:0}html,body{margin:0}.pg{width:${size.w}in;height:${size.h}in;page-break-after:always;overflow:hidden}.pg:last-child{page-break-after:auto}svg{display:block}</style></head><body>${body}</body></html>`;
    return this.render(html, { width: 1280, height: 720, pdf: size });
  }

  /** Draws HTML in a hidden window and returns a PNG (or PDF) buffer. */
  async render(html, o) {
    const tmp = path.join(os.tmpdir(), `cc-design-${crypto.randomUUID()}.html`);
    fs.writeFileSync(tmp, html);
    const win = new this.BrowserWindow({
      show: false, width: o.width, height: o.height, useContentSize: true, transparent: !!o.transparent, frame: false, enableLargerThanScreen: true,
      webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, partition: 'cc-design-render', backgroundThrottling: false },
    });
    try {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      if (o.transparent) win.setBackgroundColor('#00000000');
      await win.loadFile(tmp);
      win.setContentSize(o.width, o.height);
      await sleep(250);
      if (o.pdf) return await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, margins: { marginType: 'none' }, pageSize: { width: o.pdf.w, height: o.pdf.h } });
      // Chromium's own screenshot: not limited by the screen size, and can capture a whole long page.
      const dbg = win.webContents.debugger;
      dbg.attach('1.3');
      try {
        await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width: o.width, height: o.height, deviceScaleFactor: 1, mobile: false });
        if (o.transparent) await dbg.sendCommand('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
        let height = o.height;
        if (o.fullPage) {
          const h = await win.webContents.executeJavaScript('Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)');
          height = Math.max(o.height, Math.min(12000, Number(h) || o.height));
        }
        await sleep(150);
        const shot = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: o.width, height, scale: 1 } });
        return Buffer.from(shot.data, 'base64');
      } finally {
        try {
          dbg.detach();
        } catch (_) {
          /* window is closing anyway */
        }
      }
    } finally {
      win.destroy();
      fs.rm(tmp, { force: true }, () => {});
    }
  }

  // ---- saved projects
  save(p) {
    try {
      fs.mkdirSync(this.projectsDir, { recursive: true });
      fs.writeFileSync(path.join(this.projectsDir, `${p.id}.json`), JSON.stringify(p));
    } catch (_) {
      /* a project that can't be saved still works for this session */
    }
  }
  list() {
    try {
      return fs.readdirSync(this.projectsDir).filter((f) => f.endsWith('.json')).map((f) => {
        try {
          const p = JSON.parse(fs.readFileSync(path.join(this.projectsDir, f), 'utf8'));
          return { id: p.id, kind: p.kind, title: p.spec && (p.spec.title || p.spec.headline || p.spec.name || p.spec.brand), updated: p.updated || p.created };
        } catch (_) {
          return null;
        }
      }).filter(Boolean).sort((a, b) => b.updated - a.updated).slice(0, 40);
    } catch (_) {
      return [];
    }
  }
  load(id) {
    if (!/^[0-9a-f-]{36}$/.test(String(id))) throw new Error('Unknown design.');
    return JSON.parse(fs.readFileSync(path.join(this.projectsDir, `${id}.json`), 'utf8'));
  }
  remove(id) {
    if (!/^[0-9a-f-]{36}$/.test(String(id))) throw new Error('Unknown design.');
    fs.rmSync(path.join(this.projectsDir, `${id}.json`), { force: true });
  }
}

/** "Headline\nSub line\nBody…" typed by hand → graphic / site fields. */
function parseLines(text, site = false) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (site) return { name: lines[0] || 'My site', hero: { headline: lines[1] || lines[0], sub: lines[2] || '' }, features: lines.slice(3, 9).map((l) => ({ title: l.split(/[:—-]/)[0], text: l.split(/[:—-]/).slice(1).join(' ').trim() })) };
  return { headline: lines[0] || '', subheadline: lines[1] || '', body: lines[2] || '', cta: lines[3] || '', details: lines.slice(4, 7) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function write(file, buf) {
  fs.writeFileSync(file, buf);
  return file;
}

module.exports = { DesignService, parseLines };
