'use strict';
// Small, safe Markdown reader for chat replies: turns the model's Markdown into a block list
// (headings, paragraphs, lists, quotes, tables, code, rules) with inline pieces (bold, italic, code,
// links). The app builds DOM nodes from it — no HTML strings, so nothing in a reply can inject markup.

(function (root) {
  /** Tidies a reply: line endings, stray spaces, runs of blank lines, unmatched code fences. */
  function tidy(text) {
    let t = String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    if ((t.match(/^```/gm) || []).length % 2) t += '\n```'; // a reply cut off inside a code block
    return t;
  }

  /** Inline pieces: [{t:'text'|'b'|'i'|'bi'|'code'|'link', v, href}] */
  function inline(s) {
    const out = [];
    const re = /(`+)([^`]+?)\1|\*\*\*([^*]+?)\*\*\*|\*\*([^*]+?)\*\*|__([^_]+?)__|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?![\w*])|(?<![\w_])_(?!\s)([^_\n]+?)_(?![\w_])|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push({ t: 'text', v: s.slice(last, m.index) });
      if (m[2] != null) out.push({ t: 'code', v: m[2] });
      else if (m[3] != null) out.push({ t: 'bi', v: m[3] });
      else if (m[4] != null || m[5] != null) out.push({ t: 'b', v: m[4] ?? m[5] });
      else if (m[6] != null || m[7] != null) out.push({ t: 'i', v: m[6] ?? m[7] });
      else if (m[8] != null) out.push({ t: 'link', v: m[8], href: m[9] });
      else if (m[10] != null) out.push({ t: 'link', v: m[10], href: m[10] });
      last = re.lastIndex;
    }
    if (last < s.length) out.push({ t: 'text', v: s.slice(last) });
    // leftover markers from unfinished formatting ("**word" while streaming) are dropped
    return out.map((p) => (p.t === 'text' ? { ...p, v: p.v.replace(/\*\*(?=\S)|(?<=\S)\*\*/g, '') } : p));
  }

  const RX = {
    fence: /^```\s*([\w+#.-]*)\s*$/,
    heading: /^(#{1,6})\s+(.*?)\s*#*$/,
    rule: /^(\*{3,}|-{3,}|_{3,})$/,
    quote: /^>\s?(.*)$/,
    bullet: /^(\s*)[-*+•]\s+(.*)$/,
    number: /^(\s*)(\d{1,3})[.)]\s+(.*)$/,
    tableRow: /^\s*\|.*\|\s*$/,
    tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
    boldLine: /^\*\*([^*]{2,80}?):?\*\*:?$/, // "**Benefits**" on its own line = a heading
  };
  const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => inline(c.trim()));

  /**
   * @returns {Array} blocks:
   *  {type:'h', level, inl} · {type:'p', inl} · {type:'code', lang, text} · {type:'hr'} ·
   *  {type:'quote', blocks} · {type:'ul'|'ol', start, items:[{inl, sub:[blocks]}]} · {type:'table', head, rows}
   */
  function parse(text) {
    const lines = tidy(text).split('\n');
    const blocks = [];
    let i = 0;
    let para = [];
    const flush = () => {
      if (para.length) blocks.push({ type: 'p', inl: inline(para.join(' ')) });
      para = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      let m;
      if ((m = RX.fence.exec(line.trim()))) {
        flush();
        const body = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
        i++;
        blocks.push({ type: 'code', lang: m[1] || '', text: body.join('\n') });
        continue;
      }
      if (!line.trim()) {
        flush();
        i++;
        continue;
      }
      if ((m = RX.heading.exec(line))) {
        flush();
        blocks.push({ type: 'h', level: Math.min(4, m[1].length), inl: inline(m[2]) });
        i++;
        continue;
      }
      if ((m = RX.boldLine.exec(line.trim())) && !para.length) {
        // "**Benefits:**" → "Benefits"; a lead-in sentence keeps its colon ("Pros of solar include:")
        const lead = /:\**:?$/.test(line.trim()) && m[1].trim().split(/\s+/).length > 3;
        blocks.push({ type: 'h', level: 4, inl: inline(m[1] + (lead ? ':' : '')) });
        i++;
        continue;
      }
      if (RX.rule.test(line.trim())) {
        flush();
        blocks.push({ type: 'hr' });
        i++;
        continue;
      }
      if (RX.tableRow.test(line) && i + 1 < lines.length && RX.tableSep.test(lines[i + 1])) {
        flush();
        const head = cells(line);
        const rows = [];
        i += 2;
        while (i < lines.length && RX.tableRow.test(lines[i])) rows.push(cells(lines[i++]));
        blocks.push({ type: 'table', head, rows });
        continue;
      }
      if (RX.quote.test(line)) {
        flush();
        const body = [];
        while (i < lines.length && (m = RX.quote.exec(lines[i]))) {
          body.push(m[1]);
          i++;
        }
        blocks.push({ type: 'quote', blocks: parse(body.join('\n')) });
        continue;
      }
      if (RX.bullet.test(line) || RX.number.test(line)) {
        flush();
        const ordered = !RX.bullet.test(line);
        const base = (RX.bullet.exec(line) || RX.number.exec(line))[1].length;
        const list = { type: ordered ? 'ol' : 'ul', start: ordered ? Number(RX.number.exec(line)[2]) : 1, items: [] };
        while (i < lines.length) {
          const l = lines[i];
          const b = RX.bullet.exec(l);
          const n = RX.number.exec(l);
          const hit = b || n;
          if (hit && hit[1].length <= base + 1 && (ordered ? !!n : !!b)) {
            list.items.push({ text: [n ? n[3] : b[2]], subLines: [] });
            i++;
          } else if (hit && hit[1].length > base + 1 && list.items.length) {
            list.items[list.items.length - 1].subLines.push(l.slice(base + 2));
            i++;
          } else if (l.trim() && /^\s{2,}\S/.test(l) && list.items.length) {
            list.items[list.items.length - 1].text.push(l.trim()); // wrapped item text
            i++;
          } else if (!l.trim() && i + 1 < lines.length && (RX.bullet.test(lines[i + 1]) || RX.number.test(lines[i + 1])) && ((ordered && RX.number.test(lines[i + 1])) || (!ordered && RX.bullet.test(lines[i + 1])))) {
            i++; // blank line between items of the same list
          } else break;
        }
        list.items = list.items.map((it) => ({ inl: inline(it.text.join(' ')), sub: it.subLines.length ? parse(it.subLines.join('\n')) : [] }));
        blocks.push(list);
        continue;
      }
      para.push(line.trim());
      i++;
    }
    flush();
    return blocks;
  }

  const api = { parseMarkdown: parse, tidyMarkdown: tidy, parseInline: inline };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? window : globalThis);
