'use strict';
// Replies without a length limit.
// A model can only write as much in one go as fits in its memory (context) next to the conversation. When a part
// stops there (finish_reason "length"), or the connection drops in the middle, the next part continues from the
// exact point where the text ended, for as many parts as the reply needs. The parts are joined into one reply.
// It ends when the model says it is done, when you press Stop, at a limit you set, or when the model is stuck
// repeating itself.
const zlib = require('zlib');

const CONTINUE = 'Continue exactly where you stopped, mid-sentence or mid-code if needed. Do not repeat anything you already wrote, do not add an introduction or a summary, and keep the same format (an open code block stays open).';
/** What a GPU returns when "thinking" used the whole part and no answer was written yet. */
const THINKING_ONLY = '(The model used up the reply length';
const MAX_FAILS = 3; // interruptions in a row without any new text

/** Rough number of tokens (on the high side, so parts always fit). */
function estTokens(s) {
  const t = String(s || '');
  const wide = (t.match(/[^\x00-ɏ]/g) || []).length;
  return Math.ceil((t.length - wide) / 3 + wide);
}
const cutTo = (s, tokens) => Math.max(0, Math.floor(s.length * Math.min(1, tokens / Math.max(1, estTokens(s)))));
/** The end of a text, starting at a line when there is one near the cut. */
function tail(s, tokens) {
  if (estTokens(s) <= tokens) return s;
  const t = s.slice(s.length - cutTo(s, tokens));
  const nl = t.indexOf('\n');
  return nl >= 0 && nl < t.length / 4 ? t.slice(nl + 1) : t;
}
/** Start and end of a long text. */
function middleOut(s, tokens) {
  if (estTokens(s) <= tokens) return s;
  const n = cutTo(s, tokens);
  return `${s.slice(0, Math.ceil(n * 0.6))}\n[…]\n${s.slice(s.length - Math.floor(n * 0.4))}`;
}

/** How many tokens the next part may have: what is free in the model's memory, at least half of it. */
function partSize(messages, ctx = 8192) {
  const used = (messages || []).reduce((n, m) => n + estTokens(m.content) + 10, 0);
  return Math.max(Math.floor(ctx / 2), ctx - used - 400);
}

/** Headings already written (outside code), so a long text is not started again from chapter 1. */
function outline(text) {
  const out = [];
  let code = false;
  for (const l of String(text).split('\n')) {
    if (/^\s*```/.test(l)) code = !code;
    else if (!code && /^#{1,4}\s+\S/.test(l)) out.push(l.trim().slice(0, 90));
  }
  return out.slice(-30).join('\n').slice(-1500);
}

/**
 * The messages for the next part: system prompt, as much of the conversation as fits, your last message, the end of
 * the reply so far as the model's own message, and one instruction to go on. They use at most half of the model's
 * memory, so the other half is free for the next part.
 */
function continueMessages(messages, soFar, ctx = 8192) {
  const prior = (messages || []).filter(Boolean);
  const text = String(soFar || '');
  let left = Math.max(600, Math.floor(ctx / 2) - 400);
  const shown = tail(text, Math.floor(left * 0.5));
  left -= estTokens(shown);
  let qi = prior.length - 1;
  while (qi >= 0 && prior[qi].role !== 'user') qi--;
  const question = qi >= 0 ? { ...prior[qi], content: middleOut(String(prior[qi].content || ''), Math.floor(left * 0.5)) } : null;
  if (question) left -= estTokens(question.content);
  const sys = prior[0] && prior[0].role === 'system' ? { ...prior[0], content: middleOut(String(prior[0].content || ''), Math.floor(left * 0.8)) } : null;
  if (sys) left -= estTokens(sys.content);
  const done = shown.length < text.length ? outline(text.slice(0, text.length - shown.length)) : '';
  if (done && question && estTokens(done) < left) {
    question.content += `\n\n(Your reply is already partly written. Sections written so far:\n${done}\nGo on after the last one; do not start again.)`;
    left -= estTokens(done) + 40;
  }
  const history = [];
  for (let i = prior.length - 1; i >= (sys ? 1 : 0); i--) {
    if (i === qi) continue;
    const n = estTokens(prior[i].content) + 10;
    if (n > left) break;
    left -= n;
    history.unshift({ i, m: prior[i] });
  }
  return [...(sys ? [sys] : []), ...history.filter((h) => h.i < qi).map((h) => h.m), ...(question ? [question] : []), ...history.filter((h) => h.i > qi).map((h) => h.m), { role: 'assistant', content: shown }, { role: 'user', content: CONTINUE }];
}

/**
 * Joins the reply so far and the next part. Drops a restated overlap (the next part starting with the last
 * words already written) and an added "Sure, continuing:" style preamble.
 */
function join(soFar, next) {
  const a = String(soFar || '');
  let b = String(next || '');
  b = b.replace(/^\s*(sure|okay|ok|certainly|of course)?[,!.]?\s*(here(?:'s| is) the (rest|continuation)|continuing( from where i (stopped|left off))?)[^\n]*:\s*\n?/i, '');
  // overlap: the longest end of `a` (up to 400 chars, at least 12) that `b` starts with
  const max = Math.min(400, a.length, b.length);
  for (let n = max; n >= 12; n--) {
    if (b.startsWith(a.slice(-n))) {
      b = b.slice(n);
      break;
    }
  }
  if (!b) return a;
  // a cut in the middle of a word or line continues directly; otherwise keep the model's own spacing
  return a + b;
}

/** Is the end of the text the same few lines over and over? (A stuck model never ends by itself.) */
function isLooping(text) {
  const all = String(text || '');
  // [size, ratio]: a short repeated line shows in a short piece, a repeated page only in a long one
  return [[4000, 0.03], [24_000, 0.035], [60_000, 0.04]].some(([n, ratio]) => {
    if (all.length < n) return false;
    const t = Buffer.from(all.slice(-n));
    return zlib.deflateSync(t).length / t.length < ratio;
  });
}

/**
 * Writes one whole reply in as many parts as it needs.
 * @param {object} o
 * @param {Array} o.messages
 * @param {number} [o.ctx]        the model's memory (context) in tokens
 * @param {number} [o.part]       tokens per part (default: what fits)
 * @param {number} [o.limit]      a limit you set for the whole reply in tokens; 0 = none
 * @param {(r:{messages, maxTokens:number, continuing:boolean, noThinking:boolean}) => Promise<{content, reasoning?, finishReason, usage?, prefilled?}>} o.once
 *   Writes one part. When it is interrupted it throws an error with `partial` (the text written until then).
 * @param {() => boolean} [o.stopped]
 * @param {(text:string) => void} [o.onPart]  the reply so far, before each next part
 */
async function writeAll({ messages, ctx = 8192, part = 0, limit = 0, once, stopped = () => false, onPart = () => {}, pauseMs = 2000 }) {
  let text = '';
  let reasoning = '';
  let used = 0;
  let rounds = 0;
  let fails = 0;
  let last = {};
  let next = messages;
  let noThinking = false;
  const finish = (o) => ({ ...last, content: text, reasoning, continued: rounds, usage: last.usage ? { ...last.usage, completion_tokens: used } : last.usage, ...o });
  for (;;) {
    const size = part || partSize(next, ctx);
    const maxTokens = limit ? Math.max(1, Math.min(size, limit - used)) : size;
    let r;
    try {
      r = await once({ messages: next, maxTokens, continuing: !!text, noThinking });
    } catch (e) {
      if (stopped()) {
        if (!text) throw e;
        return finish({ finishReason: 'cancelled' });
      }
      const more = String(e.partial || '');
      if (!text && !more.trim()) throw e; // nothing written yet: a normal error
      fails = more.trim() ? 1 : fails + 1;
      const before = text.length;
      text = text ? join(text, more) : more.replace(/^\s+/, '');
      used += estTokens(text.slice(before));
      // keep what was written, and say why it ended early
      if (fails >= MAX_FAILS) return finish({ finishReason: 'length', continueError: e.message });
      if (limit && used >= limit) return finish({ finishReason: 'length' });
      if (isLooping(text)) return finish({ finishReason: 'stop', looped: true });
      await new Promise((ok) => setTimeout(ok, pauseMs));
      if (stopped()) return finish({ finishReason: 'cancelled' });
      rounds++;
      onPart(text);
      next = continueMessages(messages, text, ctx);
      noThinking = true;
      continue;
    }
    fails = 0;
    last = r;
    const thinkingOnly = !text && r.finishReason === 'length' && (!String(r.content || '').trim() || String(r.content).startsWith(THINKING_ONLY));
    const got = thinkingOnly ? '' : String(r.content || '');
    used += (r.usage && r.usage.completion_tokens) || estTokens(got);
    if (r.reasoning && !reasoning) reasoning = r.reasoning;
    const before = text.length;
    text = !text ? got : r.prefilled ? text + got : join(text, got);
    const open = r.finishReason === 'length' && !(limit && used >= limit);
    if (!open || stopped()) {
      if (thinkingOnly) text = r.content;
      return finish({});
    }
    if (thinkingOnly) {
      if (noThinking) {
        text = r.content;
        return finish({});
      }
      // all of this part was thinking: now the answer, with the end of those notes
      const notes = tail(reasoning, Math.floor(ctx / 8));
      const i = messages.map((m) => m.role).lastIndexOf('user');
      next = notes && i >= 0 ? messages.map((m, k) => (k === i ? { ...m, content: `${m.content}\n\n(Your notes on this so far:\n${notes}\n)\nNow write the answer.` } : m)) : messages;
    } else {
      if (text.length === before) return finish({ finishReason: 'stop' }); // nothing new: it was done
      if (isLooping(text)) return finish({ finishReason: 'stop', looped: true });
      next = continueMessages(messages, text, ctx);
    }
    noThinking = true;
    rounds++;
    onPart(text);
  }
}

module.exports = { writeAll, continueMessages, join, isLooping, partSize, estTokens, CONTINUE, THINKING_ONLY };
