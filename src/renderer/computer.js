'use strict';
// The computer panel: a pane on the right of the chat that shows what the AI is doing and what it made.
//   steps   every step of a task, live (tools used, searches, files written), expandable
//   swarm   for an agent team: one row per agent task with its progress, and the agents at the bottom
//   file    a preview of a file the chat made (Word, Excel, PowerPoint, web page, picture) with Save / Open
// It opens by itself when a task starts and shows the main file when the task is done (close it to stop that).
// The progress pill above the message box ("Task progress 3/5 · …") opens it too.
// Shares globals with app.js: chat, el, $, cc, act, toast, renderChat, mimeOf.

const PC = { mode: null, msg: null, file: null, follow: true, open: {}, drawn: 0 };
const PREVIEW = /\.(docx|xlsx|xlsm|pptx|html?|png|jpe?g|gif|webp|svg)$/i;

const isSwarm = (m) => !!(m && (m.team || ((m.steps || [])[0] && /^🧭 Supervisor/.test(m.steps[0].title))));
const stepsRunning = (m) => !!(m && (m.wsPending || (m.steps || []).some((s) => ['running', 'pending', 'waiting'].includes(s.kind))));
const doneCount = (m) => (m.steps || []).filter((s) => ['tool', 'ok', 'error', 'denied'].includes(s.kind)).length;

function showPanel(on) {
  const p = $('computer-panel');
  if (!p) return;
  p.classList.toggle('hidden', !on);
  $('page-chat').classList.toggle('pc-open', on);
}

function openComputerSteps(m) {
  Object.assign(PC, { mode: 'steps', msg: m, follow: true });
  showPanel(true);
  drawComputer();
}
function openComputerFile(f) {
  Object.assign(PC, { mode: 'file', file: f });
  showPanel(true);
  drawComputer();
}
function closeComputer() {
  PC.follow = false; // the user closed it: no more opening by itself in this chat
  PC.mode = null;
  showPanel(false);
}

function pcHead(icon, title, status, tone, extra = []) {
  return el('div', { class: 'pc-head' },
    el('span', { class: 'pc-ic' }, icon),
    el('div', { class: 'pc-title' }, el('b', {}, title), status ? el('span', { class: `pc-status ${tone || ''}` }, el('span', { class: 'pc-dot' }), status) : ''),
    el('span', { class: 'grow' }),
    ...extra,
    el('button', { class: 'icon-btn', title: 'Close', 'aria-label': 'Close the panel', onclick: closeComputer }, '✕'));
}

const PC_KIND_ICON = { running: '⏳', pending: '○', waiting: '✋', tool: '✓', ok: '✓', error: '⚠', denied: '–' };

function drawSteps(m) {
  const running = stepsRunning(m);
  const swarm = isSwarm(m);
  const steps = m.steps || [];
  const status = running ? 'Executing task…' : m.error ? 'Stopped with an error' : 'Done';
  const tone = running ? 'run' : m.error ? 'err' : 'ok';
  const body = el('div', { class: 'pc-body' });
  if (swarm) {
    // agent tasks (everything but the supervisor's own steps) with a progress bar each
    const tasks = steps.filter((s) => !/^🧭 Supervisor/.test(s.title));
    body.append(el('div', { class: 'pc-swarm' },
      el('div', { class: 'pc-sub muted tiny' }, `${tasks.filter((s) => ['tool', 'ok'].includes(s.kind)).length} of ${tasks.length} agent task(s) done`),
      ...tasks.map((s) => {
        const pct = { pending: 0, running: 55, waiting: 55, tool: 100, ok: 100, error: 100, denied: 100 }[s.kind] ?? 0;
        const label = { pending: 'Queued', running: 'Running', waiting: 'Needs your OK', tool: 'Completed', ok: 'Completed', error: 'Failed', denied: 'Skipped' }[s.kind] || s.kind;
        return el('div', { class: `pc-agent ${s.kind}` },
          el('div', { class: 'row between' }, el('span', { class: 'pc-agent-t' }, s.title), el('span', { class: 'muted tiny' }, label)),
          el('div', { class: 'pc-bar' }, el('div', { class: `pc-fill ${s.kind}`, style: `width:${pct}%` })));
      })));
  }
  const list = el('div', { class: 'pc-steps' }, ...steps.map((s, i) => {
    const key = `${i}:${s.title}`;
    const open = PC.open[key] || (s.kind === 'running' && i === steps.length - 1);
    return el('div', { class: `pc-step ${s.kind}${open ? ' open' : ''}` },
      el('button', { class: 'pc-step-h', onclick: () => { PC.open[key] = !open; drawComputer(); } }, el('span', { class: 'pc-step-ic' }, PC_KIND_ICON[s.kind] || '•'), el('span', { class: 'pc-step-t' }, s.title), s.detail ? el('span', { class: 'muted' }, open ? '▾' : '›') : ''),
      open && s.detail ? el('pre', { class: 'pc-step-d' }, String(s.detail).slice(-4000)) : '');
  }));
  body.append(list);
  const files = (m.files || []).filter((f) => PREVIEW.test(f.path || f.name || ''));
  if (files.length) body.append(el('div', { class: 'pc-files' }, el('div', { class: 'muted tiny' }, 'Files made'), ...files.map((f) => el('button', { class: 'pc-file', onclick: () => openComputerFile(f) }, `${typeof fileIcon === 'function' ? fileIcon(f.name || f.path) : '📄'} ${f.name || String(f.path).split(/[\\/]/).pop()}`, el('span', { class: 'muted' }, ' Preview ›')))));
  const tabs = swarm ? el('div', { class: 'pc-agents' }, ...steps.filter((s) => !/^🧭 Supervisor/.test(s.title)).slice(0, 8).map((s, i) => el('div', { class: `pc-agent-chip ${s.kind}` }, el('span', { class: 'pc-agent-n' }, String(i + 1).padStart(2, '0')), el('span', {}, s.title.split(':')[0]), el('span', { class: 'muted tiny' }, { pending: 'Queued', running: 'Working', waiting: 'Waiting', tool: 'Completed', ok: 'Completed', error: 'Failed', denied: 'Skipped' }[s.kind] || '')))) : '';
  return [pcHead(swarm ? '👥' : '🖥', swarm ? 'Agent swarm' : 'Agent’s computer', status, tone), body, tabs];
}

async function drawFile(f) {
  const p = f.path;
  const name = f.name || String(p).split(/[\\/]/).pop();
  const box = el('div', { class: 'pc-body pc-preview' }, el('p', { class: 'muted small' }, 'Opening the preview…'));
  const actions = [
    el('button', { class: 'icon-btn', title: 'Save a copy…', 'aria-label': 'Save a copy', onclick: () => act(null, async () => { const to = await cc.studioSaveAs(p); if (to) toast(`Saved to ${to}`); }) }, '⤓'),
    el('button', { class: 'icon-btn', title: 'Open in its program', 'aria-label': 'Open', onclick: () => cc.studioOpen(p, false) }, '↗'),
  ];
  const back = PC.msg ? el('button', { class: 'icon-btn', title: 'Back to the steps', 'aria-label': 'Back', onclick: () => { PC.mode = 'steps'; drawComputer(); } }, '‹') : '';
  $('computer-panel').replaceChildren(el('div', { class: 'pc-head' }, back, el('div', { class: 'pc-title' }, el('b', { title: p }, name)), el('span', { class: 'grow' }), ...actions, el('button', { class: 'icon-btn', title: 'Close', 'aria-label': 'Close the panel', onclick: closeComputer }, '✕')), box);
  try {
    if (/\.(docx|xlsx|xlsm|pptx)$/i.test(name)) {
      const info = await cc.officeOpen(p, { title: name });
      box.replaceChildren(info && info.url ? el('iframe', { class: 'pc-frame', src: info.url, sandbox: 'allow-scripts allow-forms', title: name }) : el('p', { class: 'muted' }, 'No preview for this file.'));
    } else if (/\.html?$/i.test(name)) {
      const r = await cc.devPreview(p.replace(/[\\/][^\\/]+$/, '')).catch(() => null);
      box.replaceChildren(r && r.url ? el('iframe', { class: 'pc-frame white', src: `${r.url.replace(/\/$/, '')}/${encodeURIComponent(name)}`, sandbox: 'allow-scripts allow-forms', title: name }) : el('p', { class: 'muted small' }, 'This web page can be opened with ↗.'));
    } else {
      const src = (typeof mediaCache !== 'undefined' && mediaCache[p]) || (await cc.studioThumb(p, 1400));
      box.replaceChildren(src ? el('img', { src, alt: name, class: 'pc-img' }) : el('p', { class: 'muted' }, 'No preview.'));
    }
  } catch (e) {
    box.replaceChildren(el('p', { class: 'muted small' }, `${e.message} Open it with ↗.`));
  }
}

function drawComputer() {
  const p = $('computer-panel');
  if (!p || p.classList.contains('hidden')) return;
  if (PC.mode === 'file' && PC.file) return drawFile(PC.file);
  if (PC.mode === 'steps' && PC.msg) return p.replaceChildren(...drawSteps(PC.msg));
}

/** Called on every chat redraw: follows the running task, shows the finished file, updates the progress pill. */
function computerRefresh() {
  if (!$('computer-panel') || typeof chat === 'undefined' || !chat) return;
  if (PC.chatId !== chat.id) {
    // another chat: start fresh
    Object.assign(PC, { chatId: chat.id, mode: null, msg: null, file: null, follow: true, open: {} });
    showPanel(false);
  }
  const withSteps = chat.messages.filter((m) => m.role === 'assistant' && ((m.steps && m.steps.length) || m.wsPending));
  const last = withSteps[withSteps.length - 1] || null;
  const recent = last && chat.messages.indexOf(last) >= chat.messages.length - 3 ? last : null;
  // follow a task that is running now
  if (recent && stepsRunning(recent) && PC.follow && (PC.msg !== recent || $('computer-panel').classList.contains('hidden'))) {
    PC.msg = recent;
    PC.mode = 'steps';
    showPanel(true);
  }
  // a followed task finished: show its main file once
  let showFile = false;
  if (PC.msg && !stepsRunning(PC.msg) && PC.msg.content && !PC.msg.pcShown && PC.follow) {
    PC.msg.pcShown = true;
    const f = (PC.msg.files || []).find((x) => /\.(docx|xlsx|xlsm|pptx|html?)$/i.test(x.path || ''));
    if (f) {
      Object.assign(PC, { mode: 'file', file: f });
      showFile = true;
    }
  }
  if (showFile) drawComputer();
  else if (Date.now() - PC.drawn > 250 || !stepsRunning(PC.msg)) {
    PC.drawn = Date.now();
    if (PC.mode !== 'file') drawComputer();
  }
  // the progress pill above the message box
  const pill = $('task-progress');
  if (!pill) return;
  if (!recent) return pill.classList.add('hidden');
  const total = (recent.steps || []).length;
  const cur = (recent.steps || []).find((s) => ['running', 'waiting'].includes(s.kind)) || (recent.steps || [])[total - 1] || { title: 'Starting' };
  const running = stepsRunning(recent);
  pill.classList.remove('hidden');
  pill.replaceChildren(
    el('span', { class: 'tp-ic' }, isSwarm(recent) ? '👥' : '🖥'),
    el('b', {}, `Task progress ${doneCount(recent)}/${total}`),
    el('span', { class: `tp-state ${running ? 'run' : 'ok'}` }, running ? '⏳' : '✓'),
    el('span', { class: 'tp-cur' }, String(cur.title).replace(/^[^\w“"]+\s*/, '')),
    el('button', { class: 'link', title: 'Show the steps on the right', onclick: () => openComputerSteps(recent) }, 'View ⤢'));
}

if (typeof module !== 'undefined') module.exports = { isSwarm, stepsRunning, doneCount };
