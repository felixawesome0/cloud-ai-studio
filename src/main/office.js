'use strict';
// Office files from the chat: Excel workbooks (made, changed and edited cell by cell), Word documents
// (changed by asking, or edited in place) and PowerPoint decks (previewed slide by slide).
//
// Every file gets a record (userData/office/<id>.json) and a preview page (served on 127.0.0.1 and shown in
// the chat). Preview pages have their own "Edit" mode; "Save" posts the edits to the app window, which
// writes the real .xlsx / .docx again. The previous version is kept so a change can be undone.

const fs = require('fs');
const path = require('path');

const MAX_SHEETS = 12;
const MAX_ROWS = 5000;
const MAX_COLS = 60;
const FORMATS = ['text', 'number', 'integer', 'currency', 'percent', 'date'];

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
const colIndex = (letters) => [...letters.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const slug = (s) => String(s || 'file').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'file';

/** The first JSON object in a model reply (tolerates code fences, thinking and prose). */
function extractJson(text) {
  let t = String(text || '');
  if (t.includes('</think>')) t = t.split('</think>').pop();
  t = t.replace(/```(?:json)?/gi, '');
  const start = t.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escp = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (escp) escp = false;
      else if (c === '\\') escp = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(t.slice(start, i + 1));
      } catch (_) {
        return null;
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ workbook spec
/**
 * { title, sheets: [{ name, columns: [{ header, format, width?, currency? }], rows: [[cell…]] }] }
 * A cell is a number, text, true/false or null; text starting with "=" is a formula (row 1 is the header row).
 */
function normalizeWorkbook(spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const used = new Set();
  const sheets = (Array.isArray(s.sheets) ? s.sheets : []).slice(0, MAX_SHEETS).map((sh, i) => {
    let name = String((sh && sh.name) || `Sheet${i + 1}`).replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || `Sheet${i + 1}`;
    while (used.has(name.toLowerCase())) name = `${name.slice(0, 28)} ${i + 1}`;
    used.add(name.toLowerCase());
    let columns = (Array.isArray(sh && sh.columns) ? sh.columns : []).slice(0, MAX_COLS).map((c) => {
      const col = typeof c === 'string' ? { header: c } : c || {};
      const format = FORMATS.includes(col.format) ? col.format : 'text';
      return { header: String(col.header ?? '').slice(0, 200), format, ...(Number(col.width) > 0 ? { width: Math.min(80, Number(col.width)) } : {}), ...(format === 'currency' ? { currency: String(col.currency || '$').slice(0, 4) } : {}) };
    });
    const rows = (Array.isArray(sh && sh.rows) ? sh.rows : []).slice(0, MAX_ROWS).map((r) => (Array.isArray(r) ? r : []).slice(0, MAX_COLS).map((v) => (v === undefined || (typeof v === 'object' && v !== null) ? null : typeof v === 'string' ? v.slice(0, 32000) : v)));
    const wide = Math.max(columns.length, ...rows.map((r) => r.length), 1);
    while (columns.length < wide) columns.push({ header: colName(columns.length), format: 'text' });
    columns = columns.slice(0, wide);
    return { name, columns, rows };
  });
  if (!sheets.length) sheets.push({ name: 'Sheet1', columns: [{ header: 'A', format: 'text' }], rows: [] });
  return { title: String(s.title || sheets[0].name).slice(0, 120), sheets };
}

// ------------------------------------------------------------------ formulas (for previews and cached values)
class FErr extends Error {}

/** Values of every cell of every sheet, with SUM / AVERAGE / IF / VLOOKUP … worked out like Excel would. */
function evaluateWorkbook(spec) {
  const byName = new Map(spec.sheets.map((s, i) => [s.name.toLowerCase(), i]));
  const cache = spec.sheets.map(() => new Map());
  const busy = new Set();
  const raw = (si, c, r) => {
    const sh = spec.sheets[si];
    if (!sh) throw new FErr('#REF!');
    if (r === 0) return sh.columns[c] ? sh.columns[c].header : null;
    const row = sh.rows[r - 1];
    return row ? row[c] ?? null : null;
  };
  const value = (si, c, r) => {
    const key = `${c},${r}`;
    if (cache[si].has(key)) return cache[si].get(key);
    const v = raw(si, c, r);
    if (typeof v !== 'string' || !v.startsWith('=')) return v;
    const id = `${si}:${key}`;
    if (busy.has(id)) return '#CIRC!';
    busy.add(id);
    let out;
    try {
      out = evalFormula(v.slice(1), si);
    } catch (e) {
      out = e instanceof FErr ? e.message : '#VALUE!';
    }
    busy.delete(id);
    if (Array.isArray(out)) out = out[0] ?? null;
    cache[si].set(key, out);
    return out;
  };

  function evalFormula(src, si) {
    const toks = [];
    const re = /\s*(?:((?:'[^']+'|[A-Za-z_][\w. ]*?)!)?(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)(?![\w(])|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?%?)|("(?:[^"]|"")*")|([A-Za-z_][\w.]*)\s*(?=\()|(TRUE|FALSE)\b|(<=|>=|<>|[-+*/^&=<>(),:;]))/giy;
    let m;
    let pos = 0;
    while (pos < src.length) {
      re.lastIndex = pos;
      m = re.exec(src);
      if (!m || m[0] === '') {
        if (/^\s*$/.test(src.slice(pos))) break;
        throw new FErr('#NAME?');
      }
      pos = re.lastIndex;
      if (m[2]) toks.push({ t: 'ref', sheet: m[1] ? m[1].slice(0, -1).replace(/^'|'$/g, '') : null, ref: m[2].replace(/\$/g, '') });
      else if (m[3]) toks.push({ t: 'num', v: m[3].endsWith('%') ? Number(m[3].slice(0, -1)) / 100 : Number(m[3]) });
      else if (m[4]) toks.push({ t: 'str', v: m[4].slice(1, -1).replace(/""/g, '"') });
      else if (m[5]) toks.push({ t: 'fn', v: m[5].toUpperCase() });
      else if (m[6]) toks.push({ t: 'bool', v: m[6].toUpperCase() === 'TRUE' });
      else toks.push({ t: 'op', v: m[7] === ';' ? ',' : m[7] });
    }
    let i = 0;
    const peek = () => toks[i];
    const isOp = (v) => peek() && peek().t === 'op' && peek().v === v;
    const take = (v) => {
      if (!isOp(v)) throw new FErr('#VALUE!');
      i++;
    };
    const num = (x) => {
      if (Array.isArray(x)) x = x[0];
      if (x === null || x === '') return 0;
      if (typeof x === 'boolean') return x ? 1 : 0;
      const n = Number(x);
      if (typeof x === 'string' && x.startsWith('#')) throw new FErr(x);
      if (Number.isNaN(n)) throw new FErr('#VALUE!');
      return n;
    };
    const str = (x) => (Array.isArray(x) ? str(x[0]) : x === null ? '' : typeof x === 'boolean' ? (x ? 'TRUE' : 'FALSE') : String(x));
    const refValues = (tok) => {
      const s = tok.sheet ? byName.get(tok.sheet.toLowerCase()) : si;
      if (s === undefined) throw new FErr('#REF!');
      const [a, b = a] = tok.ref.split(':');
      const pa = /^([A-Za-z]+)(\d+)$/.exec(a);
      const pb = /^([A-Za-z]+)(\d+)$/.exec(b);
      const c1 = Math.min(colIndex(pa[1]), colIndex(pb[1]));
      const c2 = Math.max(colIndex(pa[1]), colIndex(pb[1]));
      const r1 = Math.min(+pa[2], +pb[2]) - 1;
      const r2 = Math.min(Math.max(+pa[2], +pb[2]) - 1, (spec.sheets[s].rows.length || 0));
      if ((c2 - c1 + 1) * (r2 - r1 + 1) > 200000) throw new FErr('#VALUE!');
      const out = [];
      out.rows = [];
      for (let r = r1; r <= r2; r++) {
        const row = [];
        for (let c = c1; c <= c2; c++) row.push(value(s, c, r));
        out.push(...row);
        out.rows.push(row);
      }
      out.range = true;
      return out;
    };
    const flat = (args) => args.flatMap((a) => (Array.isArray(a) ? a : [a]));
    const nums = (args) => flat(args).filter((x, k, arr) => typeof x === 'number' || (!Array.isArray(args[k]) && typeof x === 'string' && x !== '' && !Number.isNaN(Number(x)) && !arr.range)).map(Number);
    const crit = (c) => {
      const s = str(c);
      const m2 = /^(<=|>=|<>|<|>|=)?(.*)$/.exec(s);
      const op = m2[1] || '=';
      const target = m2[2];
      const tn = Number(target);
      return (x) => {
        const isNum = target !== '' && !Number.isNaN(tn) && x !== null && x !== '' && !Number.isNaN(Number(x));
        const a = isNum ? Number(x) : str(x).toLowerCase();
        const b = isNum ? tn : target.toLowerCase();
        return op === '=' ? a === b : op === '<>' ? a !== b : op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b;
      };
    };
    const FN = {
      SUM: (a) => nums(a).reduce((x, y) => x + y, 0),
      AVERAGE: (a) => {
        const n = nums(a);
        if (!n.length) throw new FErr('#DIV/0!');
        return n.reduce((x, y) => x + y, 0) / n.length;
      },
      MIN: (a) => (nums(a).length ? Math.min(...nums(a)) : 0),
      MAX: (a) => (nums(a).length ? Math.max(...nums(a)) : 0),
      COUNT: (a) => nums(a).length,
      COUNTA: (a) => flat(a).filter((x) => x !== null && x !== '').length,
      COUNTBLANK: (a) => flat(a).filter((x) => x === null || x === '').length,
      PRODUCT: (a) => nums(a).reduce((x, y) => x * y, 1),
      MEDIAN: (a) => {
        const n = nums(a).sort((x, y) => x - y);
        if (!n.length) throw new FErr('#NUM!');
        return n.length % 2 ? n[(n.length - 1) / 2] : (n[n.length / 2 - 1] + n[n.length / 2]) / 2;
      },
      ROUND: (a) => {
        const f = 10 ** num(a[1] ?? 0);
        return Math.round(num(a[0]) * f) / f;
      },
      ROUNDUP: (a) => {
        const f = 10 ** num(a[1] ?? 0);
        return Math.ceil(num(a[0]) * f) / f;
      },
      ROUNDDOWN: (a) => {
        const f = 10 ** num(a[1] ?? 0);
        return Math.floor(num(a[0]) * f) / f;
      },
      ABS: (a) => Math.abs(num(a[0])),
      SQRT: (a) => Math.sqrt(num(a[0])),
      POWER: (a) => num(a[0]) ** num(a[1]),
      MOD: (a) => num(a[0]) % num(a[1]),
      INT: (a) => Math.floor(num(a[0])),
      IF: (a) => (truthy(a[0]) ? a[1] ?? true : a[2] ?? false),
      IFERROR: (a) => a[0],
      AND: (a) => flat(a).every(truthy),
      OR: (a) => flat(a).some(truthy),
      NOT: (a) => !truthy(a[0]),
      CONCAT: (a) => flat(a).map(str).join(''),
      CONCATENATE: (a) => flat(a).map(str).join(''),
      TEXTJOIN: (a) => flat(a.slice(2)).map(str).filter((x, k) => truthy(a[1]) ? x !== '' : true).join(str(a[0])),
      LEN: (a) => str(a[0]).length,
      UPPER: (a) => str(a[0]).toUpperCase(),
      LOWER: (a) => str(a[0]).toLowerCase(),
      PROPER: (a) => str(a[0]).toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()),
      TRIM: (a) => str(a[0]).trim().replace(/\s+/g, ' '),
      LEFT: (a) => str(a[0]).slice(0, a.length > 1 ? num(a[1]) : 1),
      RIGHT: (a) => (a.length > 1 && num(a[1]) === 0 ? '' : str(a[0]).slice(-(a.length > 1 ? num(a[1]) : 1))),
      TODAY: () => new Date().toISOString().slice(0, 10),
      NOW: () => new Date().toISOString().slice(0, 16).replace('T', ' '),
      SUMIF: (a) => {
        const r = a[0];
        const s2 = a[2] || r;
        const ok = crit(a[1]);
        return r.reduce((t, x, k) => (ok(x) ? t + (Number(s2[k]) || 0) : t), 0);
      },
      COUNTIF: (a) => {
        const ok = crit(a[1]);
        return a[0].filter(ok).length;
      },
      AVERAGEIF: (a) => {
        const r = a[0];
        const s2 = a[2] || r;
        const ok = crit(a[1]);
        const v = r.map((x, k) => (ok(x) ? Number(s2[k]) : null)).filter((x) => x !== null && !Number.isNaN(x));
        if (!v.length) throw new FErr('#DIV/0!');
        return v.reduce((x, y) => x + y, 0) / v.length;
      },
      VLOOKUP: (a) => {
        const table = a[1];
        if (!table || !table.rows) throw new FErr('#REF!');
        const col = num(a[2]) - 1;
        const exact = a.length > 3 ? !truthy(a[3]) : false;
        const key = a[0];
        let hit = null;
        for (const row of table.rows) {
          if (str(row[0]).toLowerCase() === str(key).toLowerCase()) {
            hit = row;
            break;
          }
          if (!exact && typeof key === 'number' && Number(row[0]) <= key) hit = row;
        }
        if (!hit) throw new FErr('#N/A');
        return hit[col] ?? null;
      },
    };
    const truthy = (x) => (Array.isArray(x) ? truthy(x[0]) : typeof x === 'string' ? x !== '' && x.toUpperCase() !== 'FALSE' : !!x);

    function primary() {
      const tok = toks[i++];
      if (!tok) throw new FErr('#VALUE!');
      if (tok.t === 'num' || tok.t === 'str' || tok.t === 'bool') return tok.v;
      if (tok.t === 'ref') {
        const v = refValues(tok);
        return v.length === 1 && !tok.ref.includes(':') ? Object.assign([v[0]], { single: true }) : v;
      }
      if (tok.t === 'fn') {
        take('(');
        const args = [];
        if (!isOp(')')) {
          for (;;) {
            if (isOp(',')) args.push(null);
            else if (tok.v === 'IFERROR' && args.length === 0) {
              const at = i;
              try {
                args.push(compare());
              } catch (e) {
                // skip to the fallback argument
                let depth = 0;
                i = at;
                while (i < toks.length && !(depth === 0 && isOp(','))) {
                  if (isOp('(')) depth++;
                  if (isOp(')')) depth--;
                  i++;
                }
                take(',');
                const fb = compare();
                take(')');
                return fb;
              }
            } else args.push(compare());
            if (isOp(',')) {
              i++;
              continue;
            }
            break;
          }
        }
        take(')');
        const f = FN[tok.v];
        if (!f) throw new FErr('#NAME?');
        return f(args.map((x) => (x && x.single ? x[0] : x)));
      }
      if (tok.t === 'op' && tok.v === '(') {
        const v = compare();
        take(')');
        return v;
      }
      throw new FErr('#VALUE!');
    }
    function unary() {
      if (isOp('-')) {
        i++;
        return -num(unary());
      }
      if (isOp('+')) {
        i++;
        return num(unary());
      }
      return primary();
    }
    function power() {
      let v = unary();
      while (isOp('^')) {
        i++;
        v = num(v) ** num(unary());
      }
      return v;
    }
    function mul() {
      let v = power();
      while (isOp('*') || isOp('/')) {
        const op = toks[i++].v;
        const b = num(power());
        if (op === '/' && b === 0) throw new FErr('#DIV/0!');
        v = op === '*' ? num(v) * b : num(v) / b;
      }
      return v;
    }
    function add() {
      let v = mul();
      while (isOp('+') || isOp('-')) {
        const op = toks[i++].v;
        v = op === '+' ? num(v) + num(mul()) : num(v) - num(mul());
      }
      return v;
    }
    function concat() {
      let v = add();
      while (isOp('&')) {
        i++;
        v = str(v) + str(add());
      }
      return v;
    }
    function compare() {
      let v = concat();
      while (peek() && peek().t === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(peek().v)) {
        const op = toks[i++].v;
        const b0 = concat();
        const a = Array.isArray(v) ? v[0] : v;
        const b = Array.isArray(b0) ? b0[0] : b0;
        const both = typeof a === 'number' && typeof b === 'number';
        const x = both ? a : str(a).toLowerCase();
        const y = both ? b : str(b).toLowerCase();
        v = op === '=' ? x === y : op === '<>' ? x !== y : op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : x >= y;
      }
      return v;
    }
    const out = compare();
    if (i < toks.length) throw new FErr('#VALUE!');
    return Array.isArray(out) ? (out.length === 1 ? out[0] : out[0] ?? null) : out;
  }

  return spec.sheets.map((sh, si) => sh.rows.map((row, r) => sh.columns.map((_, c) => value(si, c, r + 1))));
}

// ------------------------------------------------------------------ .xlsx files
const numFmt = (col) => ({ number: '#,##0.##', integer: '#,##0', currency: `"${(col.currency || '$').replace(/"/g, '')}"#,##0.00`, percent: '0.0%', date: 'yyyy-mm-dd' })[col.format];

async function writeXlsx(spec, file) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Cloud AI Studio';
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true; // Excel recalculates the formulas when it opens the file
  const values = evaluateWorkbook(spec);
  spec.sheets.forEach((sh, si) => {
    const ws = wb.addWorksheet(sh.name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = sh.columns.map((c, ci) => {
      const longest = Math.max(String(c.header).length, ...values[si].slice(0, 300).map((r) => String(r[ci] ?? '').length + (c.format === 'currency' ? 4 : 0)));
      return { header: c.header, key: `c${ci}`, width: c.width || Math.max(8, Math.min(50, longest + 2)), style: numFmt(c) ? { numFmt: numFmt(c) } : {} };
    });
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
    head.alignment = { vertical: 'middle', wrapText: true };
    head.height = 22;
    sh.rows.forEach((row, r) => {
      const xr = ws.getRow(r + 2);
      row.forEach((v, c) => {
        const cell = xr.getCell(c + 1);
        const col = sh.columns[c] || {};
        if (typeof v === 'string' && v.startsWith('=')) {
          const res = values[si][r][c];
          cell.value = { formula: v.slice(1), ...(res !== null && res !== undefined && !(typeof res === 'string' && res.startsWith('#')) ? { result: res } : {}) };
        } else if (col.format === 'date' && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) cell.value = new Date(`${v.slice(0, 10)}T00:00:00Z`);
        else if (col.format !== 'text' && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v.replace(/[,\s]/g, '')))) cell.value = Number(v.replace(/[,\s]/g, ''));
        else cell.value = v;
      });
      if (r % 2 === 1) xr.eachCell({ includeEmpty: true }, (cell) => (cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F6FB' } }));
    });
    if (sh.rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sh.columns.length } };
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await wb.xlsx.writeFile(file);
  return file;
}

/** Reads an .xlsx into a spec (formulas kept as "=…"). */
async function readXlsx(file) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const sheets = [];
  wb.eachSheet((ws) => {
    if (sheets.length >= MAX_SHEETS) return;
    const width = Math.min(MAX_COLS, ws.actualColumnCount || ws.columnCount || 1);
    const cellVal = (cell) => {
      const v = cell.value;
      if (v === null || v === undefined) return null;
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      if (typeof v === 'object') {
        if (v.formula || v.sharedFormula) return `=${v.formula || v.sharedFormula}`;
        if (v.richText) return v.richText.map((x) => x.text).join('');
        if (v.text !== undefined) return String(v.text);
        if (v.result !== undefined) return v.result;
        if (v.error) return v.error;
        return String(v);
      }
      return v;
    };
    const header = ws.getRow(1);
    const second = ws.getRow(2);
    const columns = [];
    for (let c = 1; c <= width; c++) {
      const fmt = String(second.getCell(c).numFmt || ws.getColumn(c).numFmt || '');
      const format = /%/.test(fmt) ? 'percent' : /[$₦€£¥]|"[^"]+"#/.test(fmt) ? 'currency' : /y{2,}|d{1,2}[/-]m|m{1,2}[/-]d/i.test(fmt) ? 'date' : /0\.0|#\.#/.test(fmt) ? 'number' : /^#,##0$|^0$/.test(fmt) ? 'integer' : 'text';
      const cur = (/[$₦€£¥]/.exec(fmt) || [])[0];
      columns.push({ header: String(cellVal(header.getCell(c)) ?? colName(c - 1)), format, ...(format === 'currency' ? { currency: cur || '$' } : {}), ...(ws.getColumn(c).width ? { width: Math.round(ws.getColumn(c).width) } : {}) });
    }
    const rows = [];
    const last = Math.min(ws.actualRowCount ? ws.rowCount : 1, MAX_ROWS + 1);
    for (let r = 2; r <= last; r++) {
      const row = ws.getRow(r);
      const vals = [];
      for (let c = 1; c <= width; c++) vals.push(cellVal(row.getCell(c)));
      rows.push(vals);
    }
    while (rows.length && rows[rows.length - 1].every((v) => v === null || v === '')) rows.pop();
    sheets.push({ name: ws.name, columns, rows });
  });
  return normalizeWorkbook({ title: path.basename(file, path.extname(file)), sheets });
}

/** A workbook as plain text for the AI (and for attaching a spreadsheet to the chat). */
function workbookText(spec, maxRows = 400) {
  return spec.sheets.map((sh) => {
    const lines = [`## Sheet "${sh.name}"`, `Columns: ${sh.columns.map((c, i) => `${colName(i)} "${c.header}" (${c.format}${c.currency ? ` ${c.currency}` : ''})`).join(', ')}`];
    sh.rows.slice(0, maxRows).forEach((r, i) => lines.push(`Row ${i + 2}: ${JSON.stringify(r)}`));
    if (sh.rows.length > maxRows) lines.push(`…and ${sh.rows.length - maxRows} more rows`);
    return lines.join('\n');
  }).join('\n\n');
}

const SHEET_SYSTEM = `You are an expert Excel analyst who builds clean, useful spreadsheets.
Reply with ONE JSON object only, in this exact shape:
{"title": "<workbook title>",
 "sheets": [{"name": "<sheet name, max 31 characters>",
             "columns": [{"header": "<column title>", "format": "text|number|integer|currency|percent|date", "currency": "<symbol, only for currency columns>"}],
             "rows": [[<cell>, <cell>, …], …]}]}
Rules:
- A cell is a number, text, true/false or null. Dates as "YYYY-MM-DD". Percent cells as fractions (0.15 for 15%).
- Use real Excel formulas as text starting with "=" for anything calculated: totals, sums, averages, differences, percentages, running balances (e.g. "=SUM(C2:C13)", "=C2*D2", "=IF(E2>0,\\"Profit\\",\\"Loss\\")"). Row 1 is the header row, so data starts on row 2.
- Put a totals or summary row at the bottom where it helps, and a separate "Summary" sheet for dashboards/budgets when useful.
- Use realistic, specific sample data (at least 8–15 rows unless the user gives the data or asks otherwise), and the user's currency if they mention one.
- No explanations outside the JSON.`;

// ------------------------------------------------------------------ Word: blocks ⇄ .docx ⇄ Markdown
/** Markdown (from the AI) → blocks: [{type:'h1'|'h2'|'h3'|'p'|'li'|'oli'|'table'|'hr', runs?, rows?}] */
function markdownToBlocks(md) {
  const runs = (s) => {
    const out = [];
    const re = /(\*\*\*([^*]+)\*\*\*|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|_([^_\s][^_]*)_|`([^`]+)`)/g;
    let last = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push({ text: s.slice(last, m.index) });
      if (m[2]) out.push({ text: m[2], bold: true, italic: true });
      else if (m[3] || m[4]) out.push({ text: m[3] || m[4], bold: true });
      else if (m[5] || m[6]) out.push({ text: m[5] || m[6], italic: true });
      else out.push({ text: m[7], code: true });
      last = re.lastIndex;
    }
    if (last < s.length) out.push({ text: s.slice(last) });
    return out.filter((r) => r.text);
  };
  const blocks = [];
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    let m;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) blocks.push({ type: `h${Math.min(3, m[1].length)}`, runs: runs(m[2].replace(/\s*#+\s*$/, '')) });
    else if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(l)) blocks.push({ type: 'hr' });
    else if ((m = /^\s*[-*+•]\s+(.*)$/.exec(l))) blocks.push({ type: 'li', runs: runs(m[1]) });
    else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(l))) blocks.push({ type: 'oli', runs: runs(m[1]) });
    else if (/^\s*\|/.test(l)) {
      const rows = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
        if (/^\s*\|?\s*:?-{2,}/.test(lines[i])) continue;
        rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim().replace(/\*\*/g, '')));
      }
      i--;
      if (rows.length) blocks.push({ type: 'table', rows });
    } else {
      // join wrapped lines of one paragraph
      let text = l.trim();
      while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#{1,6}\s|\s*[-*+•]\s|\s*\d+[.)]\s|\s*\||\s*(---+|\*\*\*+)\s*$)/.test(lines[i + 1])) text += ` ${lines[++i].trim()}`;
      blocks.push({ type: 'p', runs: runs(text) });
    }
  }
  return blocks;
}

function blocksToMarkdown(blocks) {
  const r = (runs) => (runs || []).map((x) => (x.bold && x.italic ? `***${x.text}***` : x.bold ? `**${x.text}**` : x.italic ? `*${x.text}*` : x.text)).join('');
  let n = 0;
  return blocks.map((b) => {
    if (b.type !== 'oli') n = 0;
    if (/^h[1-3]$/.test(b.type)) return `${'#'.repeat(Number(b.type[1]))} ${r(b.runs)}`;
    if (b.type === 'li') return `- ${r(b.runs)}`;
    if (b.type === 'oli') return `${++n}. ${r(b.runs)}`;
    if (b.type === 'hr') return '---';
    if (b.type === 'table') return b.rows.map((row, k) => `| ${row.join(' | ')} |${k === 0 ? `\n|${row.map(() => ' --- ').join('|')}|` : ''}`).join('\n');
    return r(b.runs);
  }).join('\n\n');
}

/** HTML (from mammoth) → blocks, without a browser: headings, paragraphs, lists, tables, bold and italic. */
function htmlToBlocks(html) {
  const decode = (s) => s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const runs = (inner) => {
    const out = [];
    const re = /<(strong|b|em|i)>([\s\S]*?)<\/\1>/gi;
    let last = 0;
    let m;
    while ((m = re.exec(inner))) {
      if (m.index > last) out.push({ text: decode(inner.slice(last, m.index)) });
      out.push({ text: decode(m[2]), ...(/^(strong|b)$/i.test(m[1]) ? { bold: true } : { italic: true }) });
      last = re.lastIndex;
    }
    if (last < inner.length) out.push({ text: decode(inner.slice(last)) });
    return out.filter((x) => x.text);
  };
  const blocks = [];
  const re = /<(h[1-6]|p|li|table)([^>]*)>([\s\S]*?)<\/\1>|<(ol|ul)[^>]*>/gi;
  let ordered = false;
  let m;
  while ((m = re.exec(html))) {
    if (m[4]) {
      ordered = m[4].toLowerCase() === 'ol';
      continue;
    }
    const tag = m[1].toLowerCase();
    if (tag === 'table') {
      const rows = [...m[3].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => decode(c[1]).trim()));
      if (rows.length) blocks.push({ type: 'table', rows });
    } else if (tag === 'li') blocks.push({ type: ordered ? 'oli' : 'li', runs: runs(m[3].replace(/<\/?(ul|ol)[^>]*>/gi, '')) });
    else if (tag[0] === 'h') blocks.push({ type: `h${Math.min(3, Number(tag[1]))}`, runs: runs(m[3]) });
    else {
      const rr = runs(m[3]);
      if (rr.length) blocks.push({ type: 'p', runs: rr });
    }
  }
  return blocks;
}

function sanitizeBlocks(blocks) {
  const okType = /^(h[1-3]|p|li|oli|table|hr)$/;
  return (Array.isArray(blocks) ? blocks : []).slice(0, 5000).filter((b) => b && okType.test(b.type)).map((b) => (b.type === 'table'
    ? { type: 'table', rows: (b.rows || []).slice(0, 500).map((r) => (Array.isArray(r) ? r : []).slice(0, 30).map((c) => String(c ?? '').slice(0, 4000))) }
    : b.type === 'hr' ? { type: 'hr' } : { type: b.type, runs: (b.runs || []).slice(0, 400).map((x) => ({ text: String((x && x.text) ?? '').slice(0, 20000), ...(x && x.bold ? { bold: true } : {}), ...(x && x.italic ? { italic: true } : {}), ...(x && x.underline ? { underline: true } : {}) })) }));
}

async function blocksToDocx(blocks, { title = 'Document' } = {}) {
  const D = require('docx');
  const runs = (rr) => (rr || []).map((r) => new D.TextRun({ text: r.text, bold: !!r.bold, italics: !!r.italic, underline: r.underline ? {} : undefined, font: r.code ? 'Consolas' : undefined }));
  const children = [];
  for (const b of sanitizeBlocks(blocks)) {
    if (/^h[1-3]$/.test(b.type)) children.push(new D.Paragraph({ heading: { h1: D.HeadingLevel.HEADING_1, h2: D.HeadingLevel.HEADING_2, h3: D.HeadingLevel.HEADING_3 }[b.type], children: runs(b.runs), spacing: { before: 240, after: 120 } }));
    else if (b.type === 'li') children.push(new D.Paragraph({ bullet: { level: 0 }, children: runs(b.runs) }));
    else if (b.type === 'oli') children.push(new D.Paragraph({ numbering: { reference: 'num', level: 0 }, children: runs(b.runs) }));
    else if (b.type === 'hr') children.push(new D.Paragraph({ border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: '999999', space: 1 } }, children: [] }));
    else if (b.type === 'table') {
      const cols = Math.max(...b.rows.map((r) => r.length), 1);
      children.push(new D.Table({
        width: { size: 100, type: D.WidthType.PERCENTAGE },
        rows: b.rows.map((r, ri) => new D.TableRow({
          tableHeader: ri === 0,
          children: Array.from({ length: cols }, (_, ci) => new D.TableCell({
            shading: ri === 0 ? { fill: 'DCE6F1', type: D.ShadingType.CLEAR, color: 'auto' } : undefined,
            children: [new D.Paragraph({ children: [new D.TextRun({ text: r[ci] || '', bold: ri === 0 })] })],
          })),
        })),
      }));
      children.push(new D.Paragraph({ children: [] }));
    } else children.push(new D.Paragraph({ children: runs(b.runs), spacing: { after: 160, line: 300 } }));
  }
  const doc = new D.Document({
    creator: 'Cloud AI Studio',
    title,
    styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
    numbering: { config: [{ reference: 'num', levels: [{ level: 0, format: D.LevelFormat.DECIMAL, text: '%1.', alignment: D.AlignmentType.START, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }] }] },
    sections: [{ children: children.length ? children : [new D.Paragraph({ children: [] })] }],
  });
  return D.Packer.toBuffer(doc);
}

async function docxHtml(file) {
  const mammoth = require('mammoth');
  const r = await mammoth.convertToHtml({ path: file });
  return r.value || '';
}

/** The text of each slide of a .pptx (for the chat, and to rebuild a deck the user attached). */
async function pptxText(file) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const names = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]));
  const slides = [];
  for (const n of names) {
    const xml = await zip.file(n).async('string');
    const paras = [...xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)].map((p) => [...p[1].matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((t) => t[1]).join('')).filter((t) => t.trim());
    slides.push(paras.map((t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")));
  }
  return slides;
}

// ------------------------------------------------------------------ preview pages
const PAGE_CSS = `*{box-sizing:border-box}body{margin:0;font:14px/1.5 "Segoe UI",system-ui,sans-serif;color:#1f2328;background:#f3f4f6}
.bar{position:sticky;top:0;z-index:5;display:flex;gap:6px;align-items:center;padding:6px 10px;background:#fff;border-bottom:1px solid #d0d7de}
.bar b{margin-right:auto;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
button{font:inherit;font-size:13px;padding:4px 10px;border:1px solid #d0d7de;border-radius:6px;background:#f6f8fa;cursor:pointer}
button.primary{background:#1f6feb;color:#fff;border-color:#1f6feb}button:disabled{opacity:.5;cursor:default}
.hide{display:none!important}.note{font-size:12px;color:#57606a}`;

function pageShell({ title, body, css = '', script = '' }) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${PAGE_CSS}${css}</style></head><body>${body}<script>${script.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}

const SAVE_JS = (id) => `const ID=${JSON.stringify(id)};
function post(data){parent.postMessage({type:'cc-office-save',id:ID,data},'*');}
window.addEventListener('message',(e)=>{if(e.data&&e.data.type==='cc-office-saved'&&e.data.id===ID){document.getElementById('st').textContent=e.data.error?('Not saved: '+e.data.error):'Saved';}});`;

function workbookPage(rec, spec) {
  const values = evaluateWorkbook(spec);
  const fmt = (v, col) => {
    if (v === null || v === undefined) return '';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'number') {
      if (col.format === 'percent') return `${(v * 100).toFixed(1)}%`;
      if (col.format === 'currency') return `${v < 0 ? '-' : ''}${col.currency || '$'}${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (col.format === 'integer') return Math.round(v).toLocaleString('en-US');
      return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toLocaleString('en-US', { maximumFractionDigits: 4 });
    }
    return String(v);
  };
  const tabs = spec.sheets.map((sh, si) => `<button class="tab${si ? '' : ' on'}" data-s="${si}">${esc(sh.name)}</button>`).join('');
  const tables = spec.sheets.map((sh, si) => {
    const head = `<tr><th class="rn"></th>${sh.columns.map((_, c) => `<th class="cl">${colName(c)}</th>`).join('')}</tr><tr><td class="rn">1</td>${sh.columns.map((c, ci) => `<td class="h" data-r="0" data-c="${ci}" data-raw="${esc(c.header)}">${esc(c.header)}</td>`).join('')}</tr>`;
    const body = sh.rows.slice(0, 2000).map((row, r) => `<tr><td class="rn">${r + 2}</td>${sh.columns.map((col, c) => {
      const raw = row[c] ?? '';
      const v = values[si][r][c];
      const isF = typeof raw === 'string' && raw.startsWith('=');
      const num = typeof v === 'number';
      return `<td class="${num ? 'n' : ''}${isF ? ' f' : ''}${typeof v === 'string' && v.startsWith('#') ? ' err' : ''}" data-r="${r + 1}" data-c="${c}" data-raw="${esc(raw)}"${isF ? ` title="${esc(raw)}"` : ''}>${esc(fmt(v, col))}</td>`;
    }).join('')}</tr>`).join('');
    return `<div class="sheet${si ? ' hide' : ''}" data-s="${si}"><table data-cols="${sh.columns.length}">${head}${body}</table>${sh.rows.length > 2000 ? `<p class="note">Showing 2,000 of ${sh.rows.length} rows. Open the file in Excel to see them all.</p>` : ''}</div>`;
  }).join('');
  const css = `.tabs{display:flex;gap:2px;padding:6px 10px 0;background:#e9ecef;border-bottom:1px solid #d0d7de;overflow-x:auto}
.tab{border-radius:6px 6px 0 0;border-bottom:none;background:#dfe3e8}.tab.on{background:#fff;font-weight:600}
.sheet{overflow:auto;max-height:calc(100vh - 90px);background:#fff}table{border-collapse:collapse;font-size:13px}
td,th{border:1px solid #e1e4e8;padding:3px 8px;white-space:nowrap;max-width:420px;overflow:hidden;text-overflow:ellipsis}
th.cl,td.rn{background:#f6f8fa;color:#57606a;font-weight:400;text-align:center;min-width:34px;position:sticky}th.cl{top:0;z-index:2}td.rn{left:0;z-index:1}
td.h{background:#1f4e79;color:#fff;font-weight:600}td.n{text-align:right;font-variant-numeric:tabular-nums}td.f{color:#0b5394}td.err{color:#cf222e}
tr:nth-child(odd) td:not(.rn):not(.h){background:#f9fbfd}
body.edit td[contenteditable]{outline:none}body.edit td[contenteditable]:focus{box-shadow:inset 0 0 0 2px #1f6feb;background:#fff!important;color:#1f2328}
.fx{flex:1;min-width:120px;font:13px Consolas,monospace;padding:3px 6px;border:1px solid #d0d7de;border-radius:4px}`;
  const body = `<div class="bar"><b>📊 ${esc(rec.title)}</b><input class="fx hide" id="fx" placeholder="Click a cell; type a value or a formula like =SUM(B2:B9)"><span class="note" id="st">${spec.sheets.length} sheet${spec.sheets.length === 1 ? '' : 's'}</span>
<button id="addr" class="hide">+ Row</button><button id="addc" class="hide">+ Column</button><button id="cancel" class="hide">Cancel</button><button id="edit">✎ Edit cells</button><button id="save" class="primary hide">💾 Save</button></div><div class="tabs">${tabs}</div>${tables}`;
  const script = `${SAVE_JS(rec.id)}
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
let cur=0,editing=false,cell=null;
$$('.tab').forEach(b=>b.onclick=()=>{cur=+b.dataset.s;$$('.tab').forEach(x=>x.classList.toggle('on',x===b));$$('.sheet').forEach(s=>s.classList.toggle('hide',+s.dataset.s!==cur));});
function editable(td){td.contentEditable='true';td.onfocus=()=>{cell=td;td.textContent=td.dataset.raw;$('#fx').value=td.dataset.raw;};td.oninput=()=>{td.dataset.raw=td.textContent;$('#fx').value=td.textContent;td.dataset.dirty='1';$('#st').textContent='Unsaved changes';};}
$('#fx').oninput=()=>{if(cell){cell.dataset.raw=$('#fx').value;cell.textContent=$('#fx').value;cell.dataset.dirty='1';$('#st').textContent='Unsaved changes';}};
$('#edit').onclick=()=>{editing=true;document.body.classList.add('edit');$$('td[data-c]').forEach(editable);['#save','#cancel','#addr','#addc','#fx'].forEach(s=>$(s).classList.remove('hide'));$('#edit').classList.add('hide');$('#st').textContent='Editing';};
$('#cancel').onclick=()=>location.reload();
$('#addr').onclick=()=>{const t=$('.sheet[data-s="'+cur+'"] table');const n=+t.dataset.cols;const r=t.rows.length-1;const tr=t.insertRow();tr.innerHTML='<td class="rn">'+(r+1)+'</td>'+Array.from({length:n},(_,c)=>'<td data-r="'+(r)+'" data-c="'+c+'" data-raw=""></td>').join('');$$('td[data-c]',tr).forEach(editable);tr.cells[1].focus();};
$('#addc').onclick=()=>{const t=$('.sheet[data-s="'+cur+'"] table');const n=+t.dataset.cols;t.dataset.cols=n+1;[...t.rows].forEach((tr,i)=>{const td=tr.insertCell();if(i===0){td.outerHTML='<th class="cl">'+String.fromCharCode(65+(n%26))+'</th>';return;}td.dataset.r=i-1;td.dataset.c=n;td.dataset.raw=i===1?'New column':'';if(i===1){td.className='h';td.textContent='New column';}editable(td);});};
$('#save').onclick=()=>{const sheets=$$('.sheet').map(s=>{const t=$('table',s);const rows=[...t.rows].slice(1).map(tr=>$$('td[data-c]',tr).map(td=>td.dataset.raw));return {header:rows[0]||[],rows:rows.slice(1)};});$('#st').textContent='Saving…';post({sheets});};`;
  return pageShell({ title: rec.title, body, css, script });
}

function documentPage(rec, html) {
  const css = `.page{max-width:820px;margin:16px auto;background:#fff;padding:56px 64px;box-shadow:0 1px 4px #0002;min-height:calc(100vh - 80px)}
.page h1{font-size:26px;color:#1f3864}.page h2{font-size:20px;color:#2f5496}.page h3{font-size:16px;color:#2f5496}.page table{border-collapse:collapse;width:100%;margin:8px 0}.page td,.page th{border:1px solid #bfbfbf;padding:4px 8px;vertical-align:top;text-align:left}.page td p,.page th p{margin:2px 0}.page tr:first-child>*{background:#dce6f1;font-weight:600}.page tr:not(:first-child)>th{font-weight:400}.page img{max-width:100%}
body.edit .page{outline:2px dashed #1f6feb55}body.edit .page:focus{outline-color:#1f6feb}`;
  const body = `<div class="bar"><b>📄 ${esc(rec.title)}</b><span class="note" id="st"></span><button id="b" class="hide" title="Bold (Ctrl+B)"><b>B</b></button><button id="i" class="hide" title="Italic (Ctrl+I)"><i>I</i></button><button id="h" class="hide">Heading</button><button id="cancel" class="hide">Cancel</button><button id="edit">✎ Edit text</button><button id="save" class="primary hide">💾 Save</button></div><div class="page" id="doc">${html || '<p class="note">This document is empty.</p>'}</div>`;
  const script = `${SAVE_JS(rec.id)}
const $=(s)=>document.querySelector(s);const doc=$('#doc');
$('#edit').onclick=()=>{document.body.classList.add('edit');doc.contentEditable='true';doc.focus();['#save','#cancel','#b','#i','#h'].forEach(s=>$(s).classList.remove('hide'));$('#edit').classList.add('hide');$('#st').textContent='Editing: click anywhere in the text';};
$('#cancel').onclick=()=>location.reload();
$('#b').onmousedown=(e)=>{e.preventDefault();document.execCommand('bold');};$('#i').onmousedown=(e)=>{e.preventDefault();document.execCommand('italic');};
$('#h').onmousedown=(e)=>{e.preventDefault();document.execCommand('formatBlock',false,'h2');};
doc.addEventListener('input',()=>{$('#st').textContent='Unsaved changes';});
function runs(node,st={}){const out=[];node.childNodes.forEach(n=>{if(n.nodeType===3){if(n.nodeValue)out.push({text:n.nodeValue,...st});}else if(n.nodeType===1){const t=n.tagName;if(t==='BR'){out.push({text:'\\n',...st});return;}out.push(...runs(n,{...st,...(t==='B'||t==='STRONG'?{bold:true}:{}),...(t==='I'||t==='EM'?{italic:true}:{}),...(t==='U'?{underline:true}:{})}));}});return out;}
function blocks(root){const out=[];root.childNodes.forEach(n=>{if(n.nodeType===3){if(n.nodeValue.trim())out.push({type:'p',runs:[{text:n.nodeValue}]});return;}if(n.nodeType!==1)return;const t=n.tagName;
if(/^H[1-6]$/.test(t))out.push({type:'h'+Math.min(3,+t[1]),runs:runs(n)});else if(t==='UL'||t==='OL')[...n.children].forEach(li=>out.push({type:t==='OL'?'oli':'li',runs:runs(li)}));
else if(t==='TABLE')out.push({type:'table',rows:[...n.rows].map(r=>[...r.cells].map(c=>c.innerText.trim()))});else if(t==='HR')out.push({type:'hr'});
else if(t==='DIV'&&n.querySelector('p,h1,h2,h3,ul,ol,table'))out.push(...blocks(n));else{const r=runs(n);if(r.some(x=>x.text.trim()))out.push({type:'p',runs:r});}});return out;}
$('#save').onclick=()=>{$('#st').textContent='Saving…';post({blocks:blocks(doc)});};`;
  return pageShell({ title: rec.title, body, css, script });
}

function slidesPage(rec, images) {
  const css = `.deck{max-width:980px;margin:12px auto;display:flex;flex-direction:column;gap:14px;padding:0 12px 24px}.slide{background:#fff;box-shadow:0 1px 4px #0003;border-radius:4px;overflow:hidden}.slide img{display:block;width:100%}.num{font-size:12px;color:#57606a;margin:2px 0 -10px}`;
  const body = `<div class="bar"><b>📽 ${esc(rec.title)}</b><span class="note">${images.length} slide${images.length === 1 ? '' : 's'} · ask in the chat to change them</span></div><div class="deck">${images.map((src, i) => `<div class="num">Slide ${i + 1}</div><div class="slide"><img src="${esc(src)}" alt="Slide ${i + 1}"></div>`).join('')}</div>`;
  return pageShell({ title: rec.title, body, css });
}

function textSlidesPage(rec, slides) {
  const css = `.deck{max-width:900px;margin:12px auto;display:grid;gap:12px;padding:0 12px 24px}.slide{background:#fff;box-shadow:0 1px 4px #0003;border-radius:6px;aspect-ratio:16/9;padding:28px 36px;overflow:hidden}.slide h2{margin:0 0 10px;color:#1f3864}.slide li{margin:2px 0}`;
  const body = `<div class="bar"><b>📽 ${esc(rec.title)}</b><span class="note">${slides.length} slides (text only) · open in PowerPoint for the full design</span></div><div class="deck">${slides.map((s) => `<div class="slide"><h2>${esc(s[0] || '')}</h2><ul>${s.slice(1).map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>`).join('')}</div>`;
  return pageShell({ title: rec.title, body, css });
}

// ------------------------------------------------------------------ the manager
const KIND_EXT = { xlsx: '.xlsx', docx: '.docx', pptx: '.pptx' };
const KIND_MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

class Office {
  /**
   * @param {object} o
   * @param {string} o.dataDir     records, versions and preview pages
   * @param {string} o.outDir      where new files are saved (Documents\Colab Connect\Office)
   * @param {(dir:string)=>Promise<string>} o.serve  serves a folder on 127.0.0.1, returns its address
   * @param {(model, messages, maxTokens)=>Promise<string>} o.complete
   * @param {object} [o.design]    the Design studio (for PowerPoint slide pictures)
   */
  constructor({ dataDir, outDir, serve, complete, design = null }) {
    Object.assign(this, { dataDir, outDir, serve, complete, design });
    this.previewDir = path.join(dataDir, 'previews');
  }

  recPath(id) {
    if (!/^[a-z0-9-]+$/i.test(String(id))) throw new Error('Unknown file.');
    return path.join(this.dataDir, `${id}.json`);
  }

  load(id) {
    const p = this.recPath(id);
    if (!fs.existsSync(p)) throw new Error('This Office file is no longer in the app (it was removed).');
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  }

  save(rec) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    rec.updated = Date.now();
    fs.writeFileSync(this.recPath(rec.id), JSON.stringify(rec));
    return rec;
  }

  newId(kind) {
    return `${kind}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  }

  outFile(title, kind) {
    fs.mkdirSync(this.outDir, { recursive: true });
    const base = slug(title);
    let f = path.join(this.outDir, `${base}${KIND_EXT[kind]}`);
    for (let i = 2; fs.existsSync(f); i++) f = path.join(this.outDir, `${base}-${i}${KIND_EXT[kind]}`);
    return f;
  }

  /** Keeps the current file so the next change can be undone (last 10 versions). */
  backup(rec) {
    if (!rec.file || !fs.existsSync(rec.file)) return;
    const dir = path.join(this.dataDir, 'versions', rec.id);
    fs.mkdirSync(dir, { recursive: true });
    const v = path.join(dir, `${Date.now()}${KIND_EXT[rec.kind]}`);
    fs.copyFileSync(rec.file, v);
    rec.versions = [...(rec.versions || []), { file: v, spec: rec.spec || null }].slice(-10);
  }

  async ask(model, messages, maxTokens = 8192) {
    if (!model) throw new Error('Pick a chat model first: it writes the file.');
    return this.complete(model, messages, maxTokens);
  }

  async askJson(model, messages, check) {
    let reply = await this.ask(model, messages);
    let obj = extractJson(reply);
    if (!obj || !check(obj)) {
      reply = await this.ask(model, [...messages, { role: 'assistant', content: String(reply).slice(0, 4000) }, { role: 'user', content: 'That was not valid. Reply with the complete JSON object only, exactly in the shape described, with no text before or after it.' }]);
      obj = extractJson(reply);
    }
    if (!obj || !check(obj)) throw new Error('The model did not return a usable spreadsheet. Try again, or use a larger chat model (7B+ works best).');
    return obj;
  }

  /** What the chat shows for a file. */
  async info(rec) {
    const url = await this.previewUrl(rec);
    const summary = rec.kind === 'xlsx' && rec.spec ? rec.spec.sheets.map((s) => `${s.name} (${s.rows.length} rows × ${s.columns.length} columns)`).join(', ') : rec.summary || '';
    return { id: rec.id, kind: rec.kind, title: rec.title, file: rec.file, name: path.basename(rec.file || ''), mime: KIND_MIME[rec.kind], url, summary, canUndo: !!(rec.versions && rec.versions.length), designId: rec.designId || null, editable: rec.kind !== 'pptx' };
  }

  async previewUrl(rec) {
    const dir = path.join(this.previewDir, rec.id);
    fs.mkdirSync(dir, { recursive: true });
    let html;
    if (rec.kind === 'xlsx') html = workbookPage(rec, rec.spec);
    else if (rec.kind === 'docx') html = documentPage(rec, rec.file && fs.existsSync(rec.file) ? await docxHtml(rec.file) : '');
    else {
      let pages = [];
      if (rec.designId && this.design) {
        try {
          const p = this.design.load ? await this.design.load(rec.designId) : null;
          if (p) pages = (await this.design.preview(p)).pages || [];
        } catch (_) {
          pages = [];
        }
      }
      if (pages.length) {
        pages.forEach((src, i) => {
          const m = /^data:image\/(svg\+xml|png|jpeg);base64,(.*)$/.exec(src);
          if (m) fs.writeFileSync(path.join(dir, `slide-${i + 1}.${m[1] === 'svg+xml' ? 'svg' : m[1] === 'jpeg' ? 'jpg' : 'png'}`), Buffer.from(m[2], 'base64'));
          else if (/^data:image\/svg\+xml(;charset=utf-8)?,/.test(src)) fs.writeFileSync(path.join(dir, `slide-${i + 1}.svg`), decodeURIComponent(src.slice(src.indexOf(',') + 1)));
        });
        html = slidesPage(rec, pages.map((src, i) => {
          const svg = /^data:image\/svg/.test(src);
          const png = /^data:image\/png/.test(src);
          return `slide-${i + 1}.${svg ? 'svg' : png ? 'png' : 'jpg'}?v=${Date.now()}`;
        }));
      } else html = textSlidesPage(rec, rec.file && fs.existsSync(rec.file) ? await pptxText(rec.file).catch(() => []) : []);
    }
    fs.writeFileSync(path.join(dir, 'index.html'), html);
    const base = await this.serve(this.previewDir);
    return `${base}${rec.id}/index.html?v=${Date.now()}`;
  }

  // ---- Excel
  async createSheet({ prompt, model, source = '' }) {
    const spec = normalizeWorkbook(await this.askJson(model, [
      { role: 'system', content: SHEET_SYSTEM },
      { role: 'user', content: `${source ? `Data to use:\n${String(source).slice(0, 20000)}\n\n` : ''}Make this spreadsheet: ${prompt}` },
    ], (o) => Array.isArray(o.sheets) && o.sheets.length));
    const rec = { id: this.newId('xlsx'), kind: 'xlsx', title: spec.title, spec, created: Date.now() };
    rec.file = this.outFile(spec.title, 'xlsx');
    await writeXlsx(spec, rec.file);
    this.save(rec);
    return this.info(rec);
  }

  async reviseSheet(rec, instruction, model) {
    const big = rec.spec.sheets.some((s) => s.rows.length > 400);
    const spec = normalizeWorkbook(await this.askJson(model, [
      { role: 'system', content: SHEET_SYSTEM },
      { role: 'user', content: `Here is the current workbook as JSON:\n${JSON.stringify(rec.spec).slice(0, 60000)}\n\nChange it: ${instruction}\n\nReply with the COMPLETE updated workbook JSON (every sheet, every row, including the ones you did not change).${big ? ' Keep all existing rows.' : ''}` },
    ], (o) => Array.isArray(o.sheets) && o.sheets.length));
    // a model that dropped rows of a big sheet: keep the original rows it did not return
    spec.sheets.forEach((sh) => {
      const old = rec.spec.sheets.find((s) => s.name === sh.name);
      if (old && old.rows.length > 400 && sh.rows.length < old.rows.length * 0.5) sh.rows = [...sh.rows, ...old.rows.slice(sh.rows.length)];
    });
    this.backup(rec);
    rec.spec = spec;
    rec.title = rec.title || spec.title;
    await writeXlsx(spec, rec.file);
    this.save(rec);
    return this.info(rec);
  }

  // ---- Word (file-based: changes by asking go through Markdown)
  async reviseDoc(rec, instruction, model) {
    const html = await docxHtml(rec.file);
    const md = blocksToMarkdown(htmlToBlocks(html));
    const reply = await this.ask(model, [
      { role: 'system', content: 'You edit Word documents. You receive the document as Markdown (headings #, lists, | tables |, **bold**, *italic*). Apply the requested change and reply with the COMPLETE updated document in the same Markdown format, nothing else: no comments, no code fences.' },
      { role: 'user', content: `Document:\n\n${md.slice(0, 60000)}\n\nChange: ${instruction}` },
    ]);
    const text = String(reply).split('</think>').pop().replace(/^\s*```(?:markdown|md)?\s*\n|\n```\s*$/g, '');
    const blocks = markdownToBlocks(text);
    if (blocks.length < 2 && md.length > 400) throw new Error('The model returned an empty document. Try again or use a larger chat model.');
    this.backup(rec);
    fs.writeFileSync(rec.file, await blocksToDocx(blocks, { title: rec.title }));
    rec.designId = null; // edited as a file from now on
    this.save(rec);
    return this.info(rec);
  }

  async revise(id, instruction, model) {
    const rec = this.load(id);
    if (rec.kind === 'xlsx') return this.reviseSheet(rec, String(instruction || ''), model);
    if (rec.kind === 'docx') return this.reviseDoc(rec, String(instruction || ''), model);
    throw new Error('Change PowerPoint decks by asking in the chat right after making them (the Design studio redraws them).');
  }

  /** Edits made in the preview (cells or document text). */
  async saveEdits(id, data) {
    const rec = this.load(id);
    if (rec.kind === 'xlsx') {
      const sheets = (data && Array.isArray(data.sheets) ? data.sheets : []).slice(0, MAX_SHEETS);
      const next = normalizeWorkbook({
        title: rec.spec.title,
        sheets: rec.spec.sheets.map((old, si) => {
          const s = sheets[si];
          if (!s) return old;
          const header = (s.header || []).map((h) => String(h ?? ''));
          const parse = (v) => {
            const t = String(v ?? '');
            if (t === '') return null;
            if (t.startsWith('=')) return t;
            if (/^(true|false)$/i.test(t)) return /^true$/i.test(t);
            const n = Number(t.replace(/,/g, ''));
            return !Number.isNaN(n) && /^[-+]?[\d,]*\.?\d+(e[-+]?\d+)?$/i.test(t.replace(/,/g, '')) ? n : t;
          };
          return {
            name: old.name,
            columns: header.map((h, c) => ({ ...(old.columns[c] || { format: 'text' }), header: h })),
            rows: (s.rows || []).slice(0, MAX_ROWS).map((r) => (Array.isArray(r) ? r : []).map(parse)),
          };
        }),
      });
      this.backup(rec);
      rec.spec = next;
      await writeXlsx(next, rec.file);
    } else if (rec.kind === 'docx') {
      const blocks = sanitizeBlocks(data && data.blocks);
      if (!blocks.length) throw new Error('The document is empty; nothing was saved.');
      this.backup(rec);
      fs.writeFileSync(rec.file, await blocksToDocx(blocks, { title: rec.title }));
      rec.designId = null;
    } else throw new Error('PowerPoint decks are changed by asking in the chat.');
    this.save(rec);
    return this.info(rec);
  }

  async undo(id) {
    const rec = this.load(id);
    const v = (rec.versions || []).pop();
    if (!v || !fs.existsSync(v.file)) throw new Error('There is no earlier version to go back to.');
    fs.copyFileSync(v.file, rec.file);
    if (rec.kind === 'xlsx') rec.spec = v.spec || (await readXlsx(rec.file));
    this.save(rec);
    return this.info(rec);
  }

  /** An Office file from disk (attached in the chat) or made by the Design studio. */
  async open(file, { designId = null, title = null } = {}) {
    const ext = path.extname(file).toLowerCase();
    const kind = { '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.docx': 'docx', '.pptx': 'pptx' }[ext];
    if (!kind) throw new Error('Only .xlsx, .docx and .pptx files can be opened here.');
    // the same file opened again keeps its record (and its undo history)
    const existing = fs.existsSync(this.dataDir) ? fs.readdirSync(this.dataDir).filter((f) => f.endsWith('.json')).map((f) => { try { return JSON.parse(fs.readFileSync(path.join(this.dataDir, f), 'utf8')); } catch (_) { return null; } }).find((r) => r && r.file && path.resolve(r.file).toLowerCase() === path.resolve(file).toLowerCase()) : null;
    const rec = existing || { id: this.newId(kind), kind, created: Date.now() };
    rec.file = file;
    rec.title = title || rec.title || path.basename(file, ext);
    if (designId) rec.designId = designId;
    if (kind === 'xlsx') rec.spec = await readXlsx(file);
    this.save(rec);
    return this.info(rec);
  }

  async get(id) {
    return this.info(this.load(id));
  }

  /** Plain text of a file for the AI (pptx slides, xlsx cells, docx text). */
  async text(id) {
    const rec = this.load(id);
    if (rec.kind === 'xlsx') return workbookText(rec.spec);
    if (rec.kind === 'pptx') return (await pptxText(rec.file)).map((s, i) => `Slide ${i + 1}: ${s.join(' / ')}`).join('\n');
    return blocksToMarkdown(htmlToBlocks(await docxHtml(rec.file)));
  }
}

module.exports = {
  Office, normalizeWorkbook, evaluateWorkbook, writeXlsx, readXlsx, workbookText, markdownToBlocks, blocksToMarkdown, htmlToBlocks, blocksToDocx, sanitizeBlocks, pptxText, extractJson, colName, colIndex, workbookPage, documentPage, KIND_MIME,
};
