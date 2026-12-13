'use strict';
// "Preparing your model": while the chosen model gets ready on the GPU, the message you sent stays queued
// and this panel shows what really happens there (Connect → Probe → Prepare → Download → Verify → Load →
// Test → Ready), with bytes, speed and time left while downloading, the log, and Cancel / Use another model.
// Nothing says "writing" until the model really starts on your message.
// Also: Retry and provider-consent buttons on failed or interrupted replies, and the model readiness dot.
// Shares globals with app.js: chat, el, $, cc, act, toast, renderChat, saveChats, stopChat, sendChat,
// activeRequest, chatBusy, pendingAttachments, state, openModelPicker.

const PREP_ICON = { done: '✓', active: '', pending: '○', skipped: '⤼', failed: '✕' };
const PREP_NAME = { kaggle: 'Kaggle', colab: 'Colab' };
const gbText2 = (b) => `${(b / 1e9).toFixed(b >= 1e10 ? 1 : 2)} GB`;

/** The panel shown in place of an empty reply while the model is prepared. */
function prepCard(req) {
  const box = el('div', { class: 'msg assistant' }, el('div', { class: 'prep-card', id: 'prep-card', role: 'status', 'aria-live': 'polite' }));
  fillPrep(box.firstChild, req);
  return box;
}

function fillPrep(card, req) {
  const i = req.init || {};
  const acct = String(req.account || '').replace(/^kaggle:/, 'Kaggle · ');
  const failed = ['RETRYABLE_ERROR', 'UNAVAILABLE', 'CANCELLED'].includes(i.state);
  const d = i.download;
  card.replaceChildren(
    el('div', { class: 'prep-head' },
      el('span', { class: `prep-spin${failed ? ' stop' : ''}` }),
      el('div', { class: 'grow' }, el('b', {}, failed ? 'Your model could not be prepared' : 'Preparing your model'), el('div', { class: 'muted tiny' }, [chat && chat.model, acct].filter(Boolean).join(' · '))),
      el('span', { class: 'pill' }, (i.state || 'CONNECTING').replace(/_/g, ' ').toLowerCase())),
    el('div', { class: 'prep-label' }, i.label || 'Connecting…'),
    el('ol', { class: 'prep-stages' }, ...(i.stages || []).map((s) => el('li', { class: `ps-${s.status}`, title: s.status }, el('span', { class: 'ps-ic' }, PREP_ICON[s.status] || ''), s.label))),
    d && d.total && !d.finished && !d.cached
      ? el('div', { class: 'prep-dl' },
        el('div', { class: 'meter-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(d.percent || 0) }, el('div', { class: 'meter-fill ok', style: `width:${d.percent || 0}%` })),
        el('span', { class: 'muted tiny' }, `${gbText2(d.done || 0)} of ${gbText2(d.total)}${d.bps ? ` · ${Math.round(d.bps / 1e6)} MB/s` : ''}${d.etaSec ? ` · about ${d.etaSec >= 90 ? `${Math.round(d.etaSec / 60)} min` : `${d.etaSec} s`} left` : ''}`))
      : '',
    i.detail ? el('div', { class: 'muted tiny prep-detail' }, i.detail) : '',
    el('div', { class: 'row prep-actions' },
      el('span', { class: 'muted tiny grow' }, 'Your message is queued and runs once, as soon as the model is ready.'),
      el('button', { class: 'btn small ghost', title: 'Stop, keep your message and pick another model', onclick: () => act(null, changeModelBeforeRun) }, 'Use another model'),
      el('button', { class: 'btn small ghost', onclick: () => act(null, stopChat) }, 'Cancel')),
    req.tail && req.tail.length ? el('details', { class: 'prep-log' }, el('summary', { class: 'muted tiny' }, 'Logs'), el('pre', {}, req.tail.join('\n'))) : '');
}

/** Called for every activity event of the running request: redraws the panel in place. */
function drawPrep() {
  const card = document.getElementById('prep-card');
  if (!card || !activeRequest) return false;
  const open = card.querySelector('details[open]');
  fillPrep(card, activeRequest);
  if (open) {
    const d = card.querySelector('details');
    if (d) d.open = true;
  }
  return true;
}

/** Stop before the model has started, keep the message and let the user pick another model. */
async function changeModelBeforeRun() {
  const req = activeRequest;
  if (!req) return;
  const idx = chat.messages.indexOf(req.msg);
  const user = [...chat.messages.slice(0, idx)].reverse().find((m) => m.role === 'user');
  await stopChat();
  if (user) {
    chat.messages.splice(chat.messages.indexOf(user));
    $('chat-text').value = user.content || '';
  }
  saveChats();
  renderChat();
  if (typeof openModelPicker === 'function') openModelPicker();
  toast('Your message is back in the box. Pick a model, then press Send.');
}

// ------------------------------------------------------------ retry / provider consent
let sendOnceOpts = {};
/** Options for the next chat request only (e.g. "allow the other provider for this message"). */
function takeSendOpts() {
  const o = sendOnceOpts;
  sendOnceOpts = {};
  return o;
}

/** Sends the last message again (after an error or an interrupted reply). */
function retryLast(fromIndex, opts = {}) {
  const user = [...chat.messages.slice(0, fromIndex)].reverse().find((m) => m.role === 'user');
  if (!user) return toast('Nothing to send again.');
  chat.messages.splice(chat.messages.indexOf(user));
  $('chat-text').value = user.content || '';
  if (Array.isArray(user.attachments) && typeof pendingAttachments !== 'undefined') pendingAttachments.push(...user.attachments.filter((a) => a.path));
  sendOnceOpts = opts;
  saveChats();
  renderChat();
  return sendChat();
}

const isInterrupted = (m) => m.role === 'assistant' && !m.content && !m.error && /waiting for the GPU|Preparing/.test(m.meta || '') && !(m.files && m.files.length) && !(m.steps && m.steps.length) && !(activeRequest && m === activeRequest.msg);

/** Buttons under a failed reply: Retry, and the provider choices when your provider was unavailable. */
function errorActions(m, mi) {
  const alt = /allow (Colab|Kaggle) for this message/.exec(m.content || '');
  const retryable = alt || /Your message is kept|send it again|interrupted|timed out|not available|connection/i.test(m.content || '');
  if (!retryable) return '';
  return el('div', { class: 'row err-actions' },
    alt ? el('button', { class: 'btn small primary', onclick: () => act(null, () => retryLast(mi, { allowFailover: true })) }, `Use ${alt[1]} for this message`) : '',
    alt ? el('button', { class: 'btn small ghost', title: 'Saved in Settings; you can switch it off there', onclick: () => act(null, async () => { await cc.setupSave({ failover: 'auto' }); toast(`From now on ${alt[1]} is used when your provider is unavailable.`); return retryLast(mi); }) }, `Always switch to ${alt[1]}`) : '',
    el('button', { class: 'btn small ghost', onclick: () => act(null, () => retryLast(mi)) }, '↻ Retry'));
}

/** A reply that was being prepared when the app closed: offered again, never re-run by itself. */
function interruptedEl(mi) {
  return el('div', { class: 'bubble interrupted' },
    el('span', { class: 'muted' }, 'This reply did not finish (the app was closed or the connection was lost). '),
    el('button', { class: 'btn small', onclick: () => act(null, () => retryLast(mi)) }, '↻ Send again'));
}

// ------------------------------------------------------------ readiness of the chosen model
/** "● Ready on Kaggle · ann" / "◐ Starting" / "○ Loads when you send": shown next to the model picker. */
function modelReadiness(id) {
  if (!id) return null;
  const models = (state.gateway && state.gateway.models) || [];
  const m = models.find((x) => x.id === id);
  if (!m) return null;
  const engines = (state.live && state.live.engines) || [];
  const e = engines.find((x) => x.model === `${m.hf}/${m.file}` && x.state === 'ready') || engines.find((x) => x.model === `${m.hf}/${m.file}` && x.state === 'starting');
  if (e && e.state === 'ready') return { tone: 'ok', text: `Ready on Kaggle · ${e.username}` };
  if (e) return { tone: 'run', text: `Starting on Kaggle · ${e.username}: ${(e.init && e.init.label) || e.stage || ''}` };
  const colab = (state.colabLoaded || []).find((c) => c.current && String(c.key || '').includes(m.file || '§'));
  if (colab) return { tone: 'ok', text: `Ready on Colab · ${colab.account}` };
  if (m.source === 'lmstudio') return { tone: '', text: 'On this PC' };
  return { tone: '', text: `Loads when you send${m.needGb ? ` (needs ~${m.needGb} GB GPU)` : ''}` };
}

function drawReadiness() {
  const btn = $('model-pick-btn');
  if (!btn || !chat) return;
  let dot = $('model-ready');
  if (!dot) {
    dot = el('span', { class: 'model-ready', id: 'model-ready', role: 'status' });
    btn.after(dot);
  }
  const r = modelReadiness(chat.model);
  dot.className = `model-ready ${r ? r.tone : ''}`;
  dot.title = r ? r.text : '';
  dot.setAttribute('aria-label', r ? `Model status: ${r.text}` : '');
  dot.textContent = r ? (r.tone === 'ok' ? '●' : r.tone === 'run' ? '◐' : '○') : '';
}
if (typeof document !== 'undefined') setInterval(drawReadiness, 1500);

if (typeof module !== 'undefined') module.exports = { isInterrupted, takeSendOpts };
