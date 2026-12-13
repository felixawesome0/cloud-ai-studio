'use strict';
// Chat controls like LM Studio / Bionic: every sampling setting, presets, show thinking, structured (JSON)
// output, regenerate / branch / copy on messages, speed stats, and exporting a chat.
// Shares globals with app.js: chat, chats, el, $, cc, act, toast, saveChats, renderChat, sendChat, chatBusy.

const LAB_KEY = 'cc.chat.sampling';
const PRESETS_KEY = 'cc.presets';
const SAMPLING_FIELDS = [
  ['chat-top-p', 'top_p'],
  ['chat-top-k', 'top_k'],
  ['chat-min-p', 'min_p'],
  ['chat-repeat', 'repeat_penalty'],
  ['chat-seed', 'seed'],
];

const store = {
  get(k, d) {
    try {
      return JSON.parse(localStorage.getItem(k) || 'null') ?? d;
    } catch (_) {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch (_) {
      /* private storage */
    }
  },
};

/** The chat's settings as sent with each message (empty fields = the model's default). */
function chatSampling() {
  const s = {};
  for (const [id, key] of SAMPLING_FIELDS) {
    const v = $(id) && $(id).value.trim();
    if (v !== '' && v != null && Number.isFinite(Number(v))) s[key] = Number(v);
  }
  const stop = ($('chat-stop') && $('chat-stop').value) || '';
  if (stop.trim()) s.stop = stop.split(',').map((x) => x.replace(/\\n/g, '\n')).filter((x) => x.trim()).slice(0, 4);
  if ($('chat-thinking') && $('chat-thinking').checked) s.thinking = true;
  if ($('chat-json') && $('chat-json').checked) {
    const raw = $('chat-json-schema').value.trim();
    if (raw) {
      try {
        s.json_schema = JSON.parse(raw);
      } catch (e) {
        throw new Error(`The JSON schema isn't valid JSON: ${e.message}`);
      }
    } else s.json_mode = true;
  }
  return s;
}

function saveLab() {
  store.set(LAB_KEY, {
    fields: Object.fromEntries(SAMPLING_FIELDS.map(([id]) => [id, $(id).value])),
    stop: $('chat-stop').value,
    thinking: $('chat-thinking').checked,
    json: $('chat-json').checked,
    schema: $('chat-json-schema').value,
  });
}

function loadLab(v) {
  if (!v) return;
  for (const [id] of SAMPLING_FIELDS) if (v.fields && v.fields[id] != null) $(id).value = v.fields[id];
  if (v.stop != null) $('chat-stop').value = v.stop;
  $('chat-thinking').checked = !!v.thinking;
  $('chat-json').checked = !!v.json;
  if (v.schema != null) $('chat-json-schema').value = v.schema;
  $('chat-json-schema').classList.toggle('hidden', !$('chat-json').checked);
}

// ------------------------------------------------------------ presets (system prompt + every setting, by name)
function presets() {
  return store.get(PRESETS_KEY, []);
}
function renderPresets(selected) {
  const sel = $('chat-preset');
  sel.replaceChildren(el('option', { value: '' }, '—'), ...presets().map((p) => el('option', { value: p.name }, p.name)));
  sel.value = selected || '';
  $('preset-delete').disabled = !sel.value;
}
function currentPreset(name) {
  saveLab();
  return { name, system: $('chat-system').value, temperature: $('chat-temp').value, replyLimit: $('chat-max').value, lab: store.get(LAB_KEY, null) };
}
function applyPreset(p) {
  $('chat-system').value = p.system || '';
  if (p.temperature != null) $('chat-temp').value = p.temperature;
  $('chat-max').value = p.replyLimit || ''; // older presets stored the size of one part (maxTokens): that is automatic now
  loadLab(p.lab);
  saveLab();
  toast(`Preset “${p.name}” applied.`);
}

// ------------------------------------------------------------ message actions
/** A normal chat reply (not an app, picture, crew result…), which can be regenerated. */
const plainReply = (m) => m && m.role === 'assistant' && !m.error && !m.app && !m.crew && !m.office && !m.design && !m.film && !(m.files && m.files.length) && !(m.steps && m.steps.length) && !m.choices;

/** Writes the last reply again (same question, current settings). */
async function regenerateLast() {
  if (chatBusy) throw new Error('Wait for the current reply to finish.');
  const i = chat.messages.length - 1;
  const last = chat.messages[i];
  const user = chat.messages[i - 1];
  if (!plainReply(last) || !user || user.role !== 'user') throw new Error('Only the last chat reply can be written again.');
  chat.messages.splice(i - 1, 2);
  $('chat-text').value = user.content || '';
  pendingAttachments = (user.attachments || []).filter((a) => a.kind === 'image' && a.path);
  saveChats();
  await sendChat();
}

/** A new chat with the conversation up to this message (the original stays as it is). */
function branchAt(index) {
  const c = {
    id: `c${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
    title: `${chat.title || 'Chat'} (branch)`.slice(0, 60),
    model: chat.model,
    messages: JSON.parse(JSON.stringify(chat.messages.slice(0, index + 1))),
    docs: JSON.parse(JSON.stringify(chat.docs || [])),
    updated: Date.now(),
  };
  chats.list.unshift(c);
  chats.current = c.id;
  chat = c;
  saveChats();
  renderChat();
  toast('Branched into a new chat. The original is unchanged.');
}

/** Buttons under a message: copy, branch, and regenerate for the last reply. */
function msgActions(m, mi) {
  if (!m.content || (typeof activeRequest !== 'undefined' && activeRequest && m === activeRequest.msg)) return '';
  const isLast = mi === chat.messages.length - 1;
  return el(
    'div',
    { class: 'msg-acts' },
    el('button', { title: 'Copy', 'aria-label': 'Copy message', onclick: () => navigator.clipboard.writeText(m.content).then(() => toast('Copied.')) }, '⧉'),
    el('button', { title: 'Branch: a new chat with the conversation up to here', 'aria-label': 'Branch from here', onclick: () => branchAt(mi) }, '⑂'),
    isLast && plainReply(m) ? el('button', { title: 'Write this reply again', 'aria-label': 'Regenerate', onclick: () => act(null, regenerateLast) }, '↻') : ''
  );
}

/** The model's reasoning, folded above its answer. */
function thinkingEl(m) {
  if (!m.reasoning) return '';
  const words = m.reasoning.trim().split(/\s+/).length;
  return el('details', { class: 'thinking' }, el('summary', {}, `💭 Thought for ${words.toLocaleString()} words`), el('div', { class: 'thinking-text' }, m.reasoning));
}

/** "12.3 tok/s · first token 0.8 s · 512 tokens" for a reply. */
function statsText(r) {
  const s = r.stats || {};
  const parts = [];
  if (s.tokens_per_second) parts.push(`${s.tokens_per_second} tok/s`);
  if (s.time_to_first_token != null) parts.push(`first token ${s.time_to_first_token} s`);
  if (r.usage && r.usage.completion_tokens) parts.push(`${r.usage.completion_tokens} tokens`);
  if (s.context_length) parts.push(`${Number(s.context_length).toLocaleString()} ctx`);
  return parts.join(' · ');
}

// ------------------------------------------------------------ export
function chatMarkdown(c) {
  const lines = [`# ${c.title || 'Chat'}`, '', `Model: ${c.model || '—'} · exported ${new Date().toLocaleString()}`, ''];
  for (const m of c.messages) {
    if (!m.content && !(m.files && m.files.length)) continue;
    lines.push(`## ${m.role === 'user' ? 'You' : 'Assistant'}${m.meta ? ` · ${m.meta}` : ''}`, '');
    if (m.reasoning) lines.push('<details><summary>Thinking</summary>', '', m.reasoning, '', '</details>', '');
    if (m.content) lines.push(m.content, '');
    for (const f of m.files || []) lines.push(`- File: ${f.path || f.name}`);
    if (m.files && m.files.length) lines.push('');
  }
  return lines.join('\n');
}

async function exportChat() {
  if (!chat || !chat.messages.length) throw new Error('This chat is empty.');
  const asJson = confirm('Export as Markdown?\n\nOK = Markdown (.md, easy to read) · Cancel = JSON (everything, for programs)');
  const name = `${(chat.title || 'chat').replace(/[^\w\- ]+/g, '').trim().slice(0, 50) || 'chat'}.${asJson ? 'md' : 'json'}`;
  const content = asJson ? chatMarkdown(chat) : JSON.stringify({ title: chat.title, model: chat.model, exportedAt: new Date().toISOString(), messages: chat.messages.map((m) => ({ role: m.role, content: m.content, ...(m.reasoning ? { reasoning: m.reasoning } : {}), ...(m.meta ? { meta: m.meta } : {}) })) }, null, 2);
  const to = await cc.chatExport(name, content);
  if (to) toast(`Saved ${to}`);
}

// ------------------------------------------------------------ keep the newest message in view
// While you are at the bottom of the chat it stays there: when a reply streams in, when the "working…" line
// changes, when pictures load, and when the bars above the message box grow (files, project, options).
// Scroll up to read and it stops following until you come back down.
function initChatFollow() {
  const log = $('chat-log');
  if (!log) return;
  let follow = true;
  let programmatic = false;
  const toEnd = () => {
    if (!follow) return;
    programmatic = true;
    log.scrollTop = log.scrollHeight;
    requestAnimationFrame(() => (programmatic = false));
  };
  log.addEventListener('scroll', () => {
    if (programmatic) return;
    follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  });
  new ResizeObserver(toEnd).observe(log);
  new MutationObserver(toEnd).observe(log, { childList: true, subtree: true, characterData: true });
  log.addEventListener('load', toEnd, true); // pictures that finish loading
  window.chatFollowEnd = () => {
    follow = true;
    toEnd();
  };
}

// ------------------------------------------------------------ wiring
function initChatLab() {
  initChatFollow();
  if (!$('chat-top-p')) return;
  loadLab(store.get(LAB_KEY, null));
  for (const id of [...SAMPLING_FIELDS.map(([i]) => i), 'chat-stop', 'chat-thinking', 'chat-json', 'chat-json-schema']) $(id).addEventListener('change', saveLab);
  $('chat-json').addEventListener('change', () => $('chat-json-schema').classList.toggle('hidden', !$('chat-json').checked));
  renderPresets();
  $('chat-preset').onchange = (e) => {
    const p = presets().find((x) => x.name === e.target.value);
    if (p) applyPreset(p);
    $('preset-delete').disabled = !e.target.value;
  };
  $('preset-save').onclick = () => act(null, async () => {
    const name = await askName('Name for this preset (system prompt + settings):', $('chat-preset').value || '');
    if (!name) return;
    store.set(PRESETS_KEY, [...presets().filter((p) => p.name !== name), currentPreset(name)].sort((a, b) => a.name.localeCompare(b.name)));
    renderPresets(name);
    toast(`Saved preset “${name}”.`);
  });
  $('preset-delete').onclick = () => {
    const n = $('chat-preset').value;
    if (!n || !confirm(`Delete the preset “${n}”?`)) return;
    store.set(PRESETS_KEY, presets().filter((p) => p.name !== n));
    renderPresets();
  };
  $('chat-export').onclick = () => act($('chat-export'), exportChat);
}

/** A small name prompt (window.prompt doesn't exist in this app). */
function askName(label, value) {
  return new Promise((resolve) => {
    const input = el('input', { type: 'text', value, class: 'wide', 'aria-label': label });
    const dlg = el('dialog', { class: 'doc-view name-dialog' }, el('p', {}, label), input, el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', { class: 'btn small ghost', onclick: () => (dlg.close(), resolve(null)) }, 'Cancel'), el('button', { class: 'btn small primary', onclick: () => (dlg.close(), resolve(input.value.trim() || null)) }, 'Save')));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') dlg.close(), resolve(input.value.trim() || null);
    });
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    input.focus();
    input.select();
  });
}

if (typeof document !== 'undefined' && document.getElementById('chat-top-p')) initChatLab();
if (typeof module !== 'undefined') module.exports = { chatMarkdown, statsText, plainReply };
