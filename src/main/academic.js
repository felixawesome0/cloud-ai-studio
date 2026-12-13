'use strict';
// Academic project writer: school and university work in the usual academic format, written chapter by
// chapter with your AI model and backed by real sources found on the web (never invented references).
//
//   title page → (declaration) → abstract → table of contents → chapters with numbered sections → references
//
// Word output: Times New Roman 12 pt, 1.5 line spacing, justified, page numbers, a real table of contents
// (Word fills in the page numbers when the file opens), references with hanging indents.

const LEVELS = {
  secondary: { label: 'Secondary / high school', tone: 'clear, well-organised and suitable for a secondary-school student' },
  undergraduate: { label: 'Undergraduate (BSc / BA / HND)', tone: 'formal academic English at undergraduate level' },
  postgraduate: { label: 'Postgraduate (MSc / MA / PhD)', tone: 'rigorous, formal academic English at postgraduate level with critical analysis' },
};

const STYLES = {
  apa: 'APA 7th',
  mla: 'MLA 9th',
  harvard: 'Harvard',
  ieee: 'IEEE',
  chicago: 'Chicago (author-date)',
};

/** Chapter structures for each kind of work (subsection titles are filled with the topic). */
const TYPES = {
  project: {
    label: 'Project report (5 chapters)',
    chapters: [
      ['Introduction', ['Background of the Study', 'Statement of the Problem', 'Aim and Objectives of the Study', 'Research Questions', 'Significance of the Study', 'Scope and Limitations of the Study', 'Definition of Terms']],
      ['Literature Review', ['Conceptual Framework', 'Theoretical Framework', 'Empirical Review', 'Summary of Reviewed Literature']],
      ['Research Methodology', ['Research Design', 'Population of the Study', 'Sample Size and Sampling Technique', 'Instrument for Data Collection', 'Validity and Reliability of the Instrument', 'Method of Data Collection', 'Method of Data Analysis']],
      ['Data Presentation, Analysis and Discussion', ['Data Presentation', 'Analysis of Research Questions', 'Discussion of Findings']],
      ['Summary, Conclusion and Recommendations', ['Summary of Findings', 'Conclusion', 'Recommendations', 'Suggestions for Further Studies']],
    ],
  },
  paper: {
    label: 'Research paper / journal article',
    chapters: [
      ['Introduction', ['Background', 'Problem and Purpose', 'Research Questions']],
      ['Literature Review', ['Key Concepts', 'Previous Studies', 'Research Gap']],
      ['Methods', ['Design and Approach', 'Data and Participants', 'Analysis']],
      ['Results', ['Main Findings']],
      ['Discussion', ['Interpretation of Findings', 'Implications', 'Limitations']],
      ['Conclusion', ['Conclusion and Future Work']],
    ],
  },
  thesis: {
    label: 'Thesis / dissertation (detailed)',
    chapters: [
      ['Introduction', ['Background to the Study', 'Problem Statement', 'Research Aim and Objectives', 'Research Questions and Hypotheses', 'Significance of the Study', 'Scope and Delimitations', 'Structure of the Thesis']],
      ['Literature Review', ['Introduction to the Review', 'Conceptual Review', 'Theoretical Framework', 'Empirical Review', 'Critique of the Literature and Research Gap', 'Conceptual Model']],
      ['Research Methodology', ['Research Philosophy and Approach', 'Research Design', 'Population and Sampling', 'Data Collection Instruments', 'Validity, Reliability and Pilot Study', 'Data Analysis Techniques', 'Ethical Considerations']],
      ['Results and Analysis', ['Descriptive Results', 'Test of Hypotheses / Research Questions', 'Summary of Results']],
      ['Discussion of Findings', ['Discussion in Relation to the Objectives', 'Theoretical Implications', 'Practical Implications']],
      ['Summary, Conclusion and Recommendations', ['Summary', 'Conclusion', 'Contributions to Knowledge', 'Recommendations', 'Limitations and Suggestions for Further Research']],
    ],
  },
  essay: { label: 'Essay', chapters: null, essay: true },
  assignment: { label: 'Assignment / term paper', chapters: null, essay: true },
  lab: {
    label: 'Lab / practical report',
    chapters: [
      ['Aim', ['Aim of the Experiment']],
      ['Introduction and Theory', ['Background Theory']],
      ['Materials and Method', ['Apparatus and Materials', 'Procedure']],
      ['Results', ['Observations and Results']],
      ['Discussion', ['Discussion of Results', 'Sources of Error and Precautions']],
      ['Conclusion', ['Conclusion']],
    ],
  },
};

const ORD = ['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN'];
const PARAS = { short: 1, standard: 2, long: 3 };

/** Site name from a URL ("en.wikipedia.org" → "Wikipedia"). */
function siteName(url) {
  let h = '';
  try {
    h = new URL(url).hostname.replace(/^www\./, '');
  } catch (_) {
    return 'Website';
  }
  const known = {
    'en.wikipedia.org': 'Wikipedia', 'britannica.com': 'Encyclopaedia Britannica', 'who.int': 'World Health Organization', 'un.org': 'United Nations', 'worldbank.org': 'World Bank', 'imf.org': 'International Monetary Fund',
    'ncbi.nlm.nih.gov': 'National Center for Biotechnology Information', 'pmc.ncbi.nlm.nih.gov': 'PubMed Central', 'sciencedirect.com': 'ScienceDirect', 'researchgate.net': 'ResearchGate', 'nature.com': 'Nature',
    'bbc.com': 'BBC', 'bbc.co.uk': 'BBC', 'semanticscholar.org': 'Semantic Scholar', 'pdfs.semanticscholar.org': 'Semantic Scholar', 'iosrjournals.org': 'IOSR Journals', 'academia.edu': 'Academia.edu',
    'springer.com': 'Springer', 'link.springer.com': 'Springer', 'onlinelibrary.wiley.com': 'Wiley', 'tandfonline.com': 'Taylor & Francis', 'jstor.org': 'JSTOR', 'mdpi.com': 'MDPI', 'frontiersin.org': 'Frontiers',
    'cbn.gov.ng': 'Central Bank of Nigeria', 'nigerianstat.gov.ng': 'National Bureau of Statistics', 'statista.com': 'Statista', 'oecd.org': 'OECD', 'investopedia.com': 'Investopedia', 'ssrn.com': 'SSRN', 'papers.ssrn.com': 'SSRN', 'arxiv.org': 'arXiv',
  };
  if (known[h]) return known[h];
  const two = h.split('.').slice(-2).join('.');
  if (known[two]) return known[two];
  const base = (/\.(ac|edu|gov|co|com|org)\.\w\w$/.test(h) ? h.split('.').slice(-3, -2)[0] : h.split('.').slice(-2, -1)[0]) || h;
  return base.length <= 5 ? base.toUpperCase() : base.charAt(0).toUpperCase() + base.slice(1);
}

/** A source title without search-engine clutter ("PDF", "….", " - ResearchGate", " | Site"). */
const cleanTitle = (t) =>
  String(t || '')
    .replace(/^\s*\[?PDF\]?\s*[:-]?\s*/i, '')
    .replace(/\s*[|–—-]\s*(Wikipedia|ResearchGate|Academia\.edu|ScienceDirect|Semantic Scholar|JSTOR|Springer|SSRN)\s*$/i, '')
    .replace(/\s*(\.{3,}|…)\s*$/, '')
    .replace(/\s*[|–—-]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * A reference entry for a web source in the chosen style. Only facts we have (title, site, URL,
 * retrieval date) — authors and years are never invented, so "n.d." is used where needed.
 */
function formatReference(src, style, date = new Date()) {
  const title = cleanTitle(src.title) || src.url;
  const site = siteName(src.url);
  const retrieved = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const us = date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  switch (style) {
    case 'mla':
      return `“${title}.” ${site}, ${src.url}. Accessed ${retrieved}.`;
    case 'harvard':
      return `${site} (n.d.) ${title}. Available at: ${src.url} (Accessed: ${retrieved}).`;
    case 'ieee':
      return `[${src.n}] ${site}, “${title},” [Online]. Available: ${src.url}. [Accessed: ${retrieved}].`;
    case 'chicago':
      return `${site}. n.d. “${title}.” Accessed ${us}. ${src.url}.`;
    default: // APA 7
      return `${site}. (n.d.). ${title}. Retrieved ${us}, from ${src.url}`;
  }
}

/** How sources are cited in the text for a style. */
function citeHint(style, sources) {
  const list = sources.map((s) => (style === 'ieee' ? `[${s.n}] = ${siteName(s.url)}: ${cleanTitle(s.title)}` : `${siteName(s.url)} (n.d.) = ${cleanTitle(s.title)}`)).join('\n');
  const how = {
    apa: 'Cite in APA style with the site as author: (Wikipedia, n.d.).',
    harvard: 'Cite in Harvard style: (Wikipedia, n.d.).',
    chicago: 'Cite in Chicago author-date style: (Wikipedia n.d.).',
    mla: 'Cite in MLA style with the source title or site: ("Climate Change").',
    ieee: 'Cite with the source number in square brackets: [1], [2].',
  }[style] || 'Cite in APA style: (Wikipedia, n.d.).';
  return `${how}\nAvailable sources (cite only these, and only for facts they contain):\n${list}`;
}

const stripThink = (t) => String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^<think>[\s\S]*$/, '').trim();

/** Splits a model's chapter text into the expected subsections ("### Heading" lines). */
function splitSections(text, headings) {
  const t = stripThink(text).replace(/\r/g, '');
  const out = {};
  const lines = t.split('\n');
  let cur = null;
  const norm = (s) => s.toLowerCase().replace(/^[\d.\s]+/, '').replace(/[^a-z0-9 ]/g, '').trim();
  const keys = headings.map((h) => [h, norm(h)]);
  for (const l of lines) {
    const m = /^\s{0,3}#{1,4}\s*(.+?)\s*#*$/.exec(l) || /^\s*\*\*(.+?)\*\*\s*:?\s*$/.exec(l);
    if (m) {
      const k = norm(m[1]);
      const hit = keys.find(([, nk]) => nk && (k === nk || k.includes(nk) || nk.includes(k)));
      if (hit) {
        cur = hit[0];
        out[cur] = out[cur] || [];
        continue;
      }
    }
    if (cur) out[cur].push(l);
  }
  const res = {};
  for (const h of headings) {
    const body = (out[h] || []).join('\n').trim();
    if (body) res[h] = body;
  }
  return res;
}

/** Paragraphs, bullet lists and simple tables from Markdown-ish text. */
function toBlocks(text) {
  const blocks = [];
  const lines = String(text || '').split('\n');
  let para = [];
  let list = null;
  const flush = () => {
    if (para.length) blocks.push({ type: 'p', text: para.join(' ').replace(/\*\*(.+?)\*\*/g, '$1').replace(/\*(.+?)\*/g, '$1') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (/^\|.*\|$/.test(l) && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1].trim())) {
      flush();
      list = null;
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\*\*/g, ''));
      const head = cells(l);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) rows.push(cells(lines[i++].trim()));
      i--;
      blocks.push({ type: 'table', head, rows });
      continue;
    }
    const b = /^([-*•]|\d+[.)])\s+(.*)$/.exec(l);
    if (b) {
      flush();
      if (!list || list.ordered !== /\d/.test(b[1])) {
        list = { type: 'list', ordered: /\d/.test(b[1]), items: [] };
        blocks.push(list);
      }
      list.items.push(b[2].replace(/\*\*(.+?)\*\*/g, '$1'));
      continue;
    }
    if (!l) {
      flush();
      list = null;
      continue;
    }
    if (/^#{1,6}\s/.test(l)) continue; // stray headings
    list = null;
    para.push(l);
  }
  flush();
  return blocks;
}

class AcademicWriter {
  /**
   * @param {object} o
   * @param {(messages:Array, maxTokens:number) => Promise<string>} o.complete  calls your chat model
   * @param {{research: Function}} [o.web]  web research (real sources)
   */
  constructor({ complete, web = null, now = () => new Date() }) {
    Object.assign(this, { complete, web, now });
  }

  /** Plans the chapters (essays get headings from the model). */
  async plan(req) {
    const type = TYPES[req.type] || TYPES.project;
    if (!type.essay) return type.chapters.map(([title, subs]) => ({ title, subs: [...subs] }));
    const n = req.length === 'long' ? 6 : req.length === 'short' ? 3 : 4;
    const text = await this.complete(
      [
        { role: 'system', content: 'You plan academic essays. Reply with a numbered list of section headings only, nothing else.' },
        { role: 'user', content: `Topic: ${req.topic}\nGive ${n} body section headings (short, specific, in a logical order) for this ${type.label.toLowerCase()}.` },
      ],
      300
    );
    const heads = stripThink(text)
      .split('\n')
      .map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s*/, '').replace(/\*\*/g, '').replace(/[:.]$/, '').trim())
      .filter((l) => l && l.length < 90 && !/^(here|sure|introduction|conclusion)/i.test(l))
      .slice(0, n);
    const body = heads.length >= 2 ? heads : ['Background and Key Concepts', 'Main Arguments and Evidence', 'Analysis and Discussion'].slice(0, n);
    return [{ title: 'Introduction', subs: ['Introduction'] }, ...body.map((h) => ({ title: h, subs: [h] })), { title: 'Conclusion', subs: ['Conclusion'] }];
  }

  /** Finds real sources on the web for the topic. */
  async sources(req, onStage) {
    if (!this.web || req.research === false) return [];
    const seen = new Set();
    const out = [];
    for (const q of [req.topic, `${req.topic} research study`, `${req.topic} overview definition`]) {
      onStage(`Finding sources: “${q}”`);
      try {
        const r = await this.web.research(q, { maxPages: 4, perPageChars: 1800 });
        for (const s of r.sources) {
          const k = s.url.replace(/[#?].*$/, '');
          if (seen.has(k) || !s.text || s.text.length < 300) continue;
          seen.add(k);
          out.push({ n: out.length + 1, title: s.title, url: s.url, text: s.text });
        }
      } catch (_) {
        /* fewer sources */
      }
      if (out.length >= 8) break;
    }
    return out.slice(0, 8);
  }

  async writeChapter(req, ch, idx, sources, onStage) {
    const level = LEVELS[req.level] || LEVELS.undergraduate;
    const paras = PARAS[req.length] || 2;
    const ess = (TYPES[req.type] || {}).essay;
    const excerpts = sources.length ? `\n\nSource excerpts you may use (cite them when you use their facts):\n${sources.map((s) => `[${s.n}] ${cleanTitle(s.title)} (${siteName(s.url)}): ${s.text.slice(0, 900)}`).join('\n\n')}` : '';
    const isResults = /result|data presentation|observations/i.test(ch.title);
    const sys = `You are an expert academic writer. Write in ${level.tone}. Use correct grammar, punctuation and formal academic style; third person; no first-person chit-chat; no filler; no repetition. ${sources.length ? citeHint(req.style, sources) : 'Do not invent citations or references.'}`;
    const user = `Topic: ${req.topic}${req.details ? `\nExtra details from the student: ${req.details}` : ''}
Write ${ess ? 'this section of the essay' : `Chapter ${idx + 1}: ${ch.title}`}.
Use exactly these subsection headings, each as a line starting with "### ", in this order:
${ch.subs.map((s) => `### ${s}`).join('\n')}
Under each heading write ${paras} well-developed paragraph${paras > 1 ? 's' : ''} (${paras === 1 ? '90-130' : '110-170'} words each). Use a bullet or numbered list only where it suits (objectives, research questions, recommendations).${isResults ? '\nThere is no real data yet: present clearly labelled ILLUSTRATIVE tables in Markdown (with a note "Illustrative data — replace with your own results") and explain how to read them.' : ''}
Do not write the chapter title, an introduction to the chapter, or a references list.${excerpts}`;
    onStage(`Writing ${ess ? `“${ch.title}”` : `Chapter ${ORD[idx] || idx + 1}: ${ch.title}`}`);
    const maxTok = Math.min(4096, 220 + ch.subs.length * paras * 260);
    let text = await this.complete([{ role: 'system', content: sys }, { role: 'user', content: user }], maxTok);
    let parts = splitSections(text, ch.subs);
    if (ch.subs.length === 1 && !parts[ch.subs[0]]) parts = { [ch.subs[0]]: stripThink(text).replace(/^#+.*$/gm, '').trim() };
    // fill any subsection the model skipped
    for (const s of ch.subs.filter((x) => !parts[x])) {
      onStage(`Writing “${s}”`);
      text = await this.complete(
        [
          { role: 'system', content: sys },
          { role: 'user', content: `Topic: ${req.topic}\nWrite the subsection "${s}" of the chapter "${ch.title}": ${paras} paragraph${paras > 1 ? 's' : ''}, ${paras === 1 ? '90-130' : '110-170'} words each. No heading, no references list.${excerpts}` },
        ],
        Math.min(2048, 200 + paras * 280)
      );
      parts[s] = stripThink(text).replace(/^#+.*$/gm, '').trim();
    }
    return ch.subs.map((s) => ({ heading: s, blocks: toBlocks(parts[s]) }));
  }

  async abstract(req, chapters) {
    const level = LEVELS[req.level] || LEVELS.undergraduate;
    const summary = chapters.map((c) => `${c.title}: ${c.sections.map((s) => s.blocks.filter((b) => b.type === 'p').map((b) => b.text).join(' ')).join(' ').slice(0, 700)}`).join('\n');
    const text = await this.complete(
      [
        { role: 'system', content: `You write academic abstracts in ${level.tone}. One paragraph of 180-250 words: purpose, method, main findings and conclusion. Then a line "Keywords:" with 4-6 keywords. No heading.` },
        { role: 'user', content: `Topic: ${req.topic}\n\nWork summary:\n${summary}` },
      ],
      600
    );
    const t = stripThink(text).replace(/^#+.*$/gm, '').replace(/^\*\*?abstract\*\*?:?/i, '').trim();
    const kw = /keywords?:\s*(.+)$/im.exec(t);
    return { text: t.replace(/keywords?:\s*.+$/im, '').trim(), keywords: kw ? kw[1].replace(/\*+/g, '').trim() : '' };
  }

  /**
   * Writes the whole work. Returns the structured project (also used for the preview).
   * req: { topic, type, level, style, length, details, research, title page: student, matric, department, faculty, institution, supervisor, degree, date }
   */
  async write(req, { onStage = () => {} } = {}) {
    if (!String(req.topic || '').trim()) throw new Error('Enter the topic of your project first.');
    const t0 = Date.now();
    const sources = await this.sources(req, onStage);
    onStage('Planning the chapters');
    const plan = await this.plan(req);
    const chapters = [];
    for (let i = 0; i < plan.length; i++) chapters.push({ title: plan[i].title, sections: await this.writeChapter(req, plan[i], i, sources, onStage) });
    onStage('Writing the abstract');
    const abs = await this.abstract(req, chapters);
    const date = this.now();
    return {
      req: { ...req },
      title: String(req.title || req.topic).trim(),
      abstract: abs.text,
      keywords: abs.keywords,
      chapters,
      references: sources.map((s) => formatReference(s, req.style, date)).sort((a, b) => (req.style === 'ieee' ? 0 : a.localeCompare(b))),
      sources: sources.map(({ n, title, url }) => ({ n, title, url })),
      essay: !!(TYPES[req.type] || {}).essay,
      ms: Date.now() - t0,
    };
  }
}

/** Plain text of a project (for the plagiarism check and the preview). */
function projectText(p) {
  return [p.title, p.abstract, ...p.chapters.flatMap((c) => [c.title, ...c.sections.flatMap((s) => [s.heading, ...s.blocks.map((b) => (b.type === 'p' ? b.text : b.type === 'list' ? b.items.join('\n') : ''))])])].filter(Boolean).join('\n\n');
}

/** Word document in academic format. */
async function projectToDocx(p) {
  const D = require('docx');
  const FONT = 'Times New Roman';
  const r = p.req || {};
  const T = (text, o = {}) => new D.TextRun({ text: String(text), font: FONT, size: 24, ...o });
  const P = (o) => new D.Paragraph(o);
  const body = (text) => P({ children: [T(text)], alignment: D.AlignmentType.JUSTIFIED, spacing: { line: 360, after: 160 }, indent: { firstLine: 0 } });
  const center = (text, o = {}, sp = 120) => P({ alignment: D.AlignmentType.CENTER, spacing: { after: sp }, children: [T(text, o)] });
  const children = [];

  // ---- title page
  if (r.institution) children.push(center(r.institution.toUpperCase(), { bold: true, size: 28 }, 80));
  if (r.faculty) children.push(center(r.faculty.toUpperCase(), { bold: true }, 40));
  if (r.department) children.push(center(r.department.toUpperCase(), { bold: true }, 600));
  children.push(P({ spacing: { before: r.institution ? 400 : 2400, after: 600 }, alignment: D.AlignmentType.CENTER, children: [T(p.title.toUpperCase(), { bold: true, size: 30 })] }));
  if (!p.essay) {
    children.push(center('BY', { bold: true }, 120));
    if (r.student) children.push(center(r.student.toUpperCase(), { bold: true }, 60));
    if (r.matric) children.push(center(r.matric, {}, 500));
    if (r.degree) children.push(P({ alignment: D.AlignmentType.CENTER, spacing: { before: 300, after: 500, line: 360 }, children: [T(`A ${/thesis|dissert/i.test(r.type) ? 'thesis' : 'project'} submitted to the ${r.department || 'Department'}${r.faculty ? `, ${r.faculty}` : ''}${r.institution ? `, ${r.institution}` : ''}, in partial fulfilment of the requirements for the award of the degree of ${r.degree}.`)] }));
    if (r.supervisor) children.push(center(`SUPERVISOR: ${r.supervisor.toUpperCase()}`, { bold: true }, 300));
  } else if (r.student) children.push(center(r.student, {}, 120));
  children.push(center(r.date || new Date().toLocaleDateString('en-GB', { month: 'long', year: 'numeric' }).toUpperCase(), { bold: true }, 0));
  children.push(P({ children: [new D.PageBreak()] }));

  // ---- abstract
  const front = (title) => P({ heading: D.HeadingLevel.HEADING_1, alignment: D.AlignmentType.CENTER, spacing: { after: 240 }, children: [T(title, { bold: true, size: 28 })] });
  if (p.abstract) {
    children.push(front('ABSTRACT'));
    children.push(body(p.abstract));
    if (p.keywords) children.push(P({ spacing: { before: 120 }, children: [T('Keywords: ', { bold: true, italics: true }), T(p.keywords, { italics: true })] }));
    children.push(P({ children: [new D.PageBreak()] }));
  }

  // ---- table of contents (Word fills in page numbers)
  if (!p.essay || p.chapters.length > 4) {
    children.push(front('TABLE OF CONTENTS'));
    children.push(new D.TableOfContents('Table of Contents', { hyperlink: true, headingStyleRange: '1-2' }));
    children.push(P({ children: [new D.PageBreak()] }));
  }

  // ---- chapters
  p.chapters.forEach((ch, i) => {
    if (p.essay) {
      if (!(ch.sections.length === 1 && ch.sections[0].heading === ch.title && i === 0 && ch.title === 'Introduction'))
        children.push(P({ heading: D.HeadingLevel.HEADING_1, spacing: { before: 360, after: 160 }, children: [T(ch.title, { bold: true, size: 26 })] }));
    } else {
      if (i > 0) children.push(P({ children: [new D.PageBreak()] }));
      children.push(P({ heading: D.HeadingLevel.HEADING_1, alignment: D.AlignmentType.CENTER, spacing: { after: 80 }, children: [T(`CHAPTER ${ORD[i] || i + 1}`, { bold: true, size: 28 })] }));
      children.push(P({ alignment: D.AlignmentType.CENTER, spacing: { after: 300 }, children: [T(ch.title.toUpperCase(), { bold: true, size: 28 })] }));
    }
    ch.sections.forEach((s, j) => {
      const showHead = !(p.essay && ch.sections.length === 1);
      if (showHead) children.push(P({ heading: D.HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 }, children: [T(p.essay ? s.heading : `${i + 1}.${j + 1}   ${s.heading}`, { bold: true })] }));
      for (const b of s.blocks) {
        if (b.type === 'p') children.push(body(b.text));
        else if (b.type === 'list') b.items.forEach((it, k) => children.push(P({ spacing: { line: 360, after: 80 }, indent: { left: 720, hanging: 360 }, children: [T(b.ordered ? `${k + 1}.\t` : '•\t'), T(it)] })));
        else if (b.type === 'table') {
          const n = b.head.length;
          const cell = (text, hdr) => new D.TableCell({ margins: { top: 60, bottom: 60, left: 100, right: 100 }, width: { size: Math.floor(100 / n), type: D.WidthType.PERCENTAGE }, children: [P({ children: [T(text, { size: 22, bold: hdr })] })] });
          children.push(new D.Table({ width: { size: 100, type: D.WidthType.PERCENTAGE }, rows: [new D.TableRow({ tableHeader: true, children: b.head.map((h) => cell(h, true)) }), ...b.rows.map((row) => new D.TableRow({ children: b.head.map((_, k) => cell(row[k] || '', false)) }))] }));
          children.push(P({ children: [], spacing: { after: 160 } }));
        }
      }
    });
  });

  // ---- references
  if (p.references.length) {
    children.push(P({ children: [new D.PageBreak()] }));
    children.push(front('REFERENCES'));
    for (const ref of p.references) children.push(P({ spacing: { line: 360, after: 120 }, indent: { left: 720, hanging: 720 }, children: [T(ref)] }));
  }

  const doc = new D.Document({
    creator: r.student || 'Cloud AI Studio',
    title: p.title,
    features: { updateFields: true }, // Word fills in the table of contents when the file opens
    styles: {
      default: { document: { run: { font: FONT, size: 24 } } },
      paragraphStyles: [
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: FONT, size: 28, bold: true, color: '000000' } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: FONT, size: 24, bold: true, color: '000000' } },
      ],
    },
    sections: [
      {
        properties: { page: { margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } } },
        footers: { default: new D.Footer({ children: [P({ alignment: D.AlignmentType.CENTER, children: [new D.TextRun({ children: [D.PageNumber.CURRENT], font: FONT, size: 22 })] })] }) },
        children,
      },
    ],
  });
  return D.Packer.toBuffer(doc);
}

module.exports = { AcademicWriter, projectToDocx, projectText, formatReference, splitSections, toBlocks, siteName, LEVELS, STYLES, TYPES };
