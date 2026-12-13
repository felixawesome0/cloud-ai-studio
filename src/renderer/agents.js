'use strict';
// Agents: the Agents page (the 12 configurable agents, limits, team runs), the "Auto model" and "Auto agents"
// switches of the message box, the automatic model choice, and agent-team runs in the chat.
// Shares globals with app.js: state, chat, el, $, cc, act, toast, showPage, renderChat, saveChats, chatModels.

const AG = { data: null, filter: 'All' };
// directory filters
const AG_GROUPS = { All: null, General: ['supervisor', 'general', 'research', 'vision'], Productivity: ['document', 'spreadsheet', 'presentation', 'coding'], Creation: ['design', 'media'], Automation: ['browser', 'automation'] };
const pref = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : v === '1';
    } catch (_) {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v ? '1' : '0');
    } catch (_) {
      /* private storage */
    }
  },
};
const autoModelOn = () => pref.get('cc.autoModel', true);
const autoAgentsOn = () => pref.get('cc.autoAgents', true);

function drawSwitches() {
  const m = $('auto-model-btn');
  const a = $('auto-agents-btn');
  if (m) {
    m.classList.toggle('on', autoModelOn());
    m.setAttribute('aria-pressed', String(autoModelOn()));
  }
  if (a) {
    a.classList.toggle('on', autoAgentsOn());
    a.setAttribute('aria-pressed', String(autoAgentsOn()));
  }
  const name = $('model-pick-name');
  if (name && chat) name.textContent = autoModelOn() ? `✦ Auto${chat.model ? ` · ${chat.model}` : ''}` : chat.model || 'Pick a model';
}

/** Auto model: the best available model for this message (a pinned model stays). */
async function autoPickModel(text, atts) {
  if (!autoModelOn() || !chat) return null;
  const docsChars = (atts || []).reduce((s, a) => s + (a.chars || (a.text || '').length || 0), 0) + (chat.docs || []).filter((d) => d.on !== false).reduce((s, d) => s + Math.min(24000, d.chars || 0), 0);
  const r = await cc.modelsAuto({ text, docsChars, mode: typeof casMode === 'function' ? casMode() : 'auto' });
  if (r && r.pick) {
    chat.model = r.pick.id;
    chat.autoWhy = `${r.task} · ${r.pick.where}`;
    drawSwitches();
  }
  return r;
}

/** Pinning a model in the picker turns Auto model off; this puts it back on. */
function pinModel(id) {
  pref.set('cc.autoModel', !id);
  if (id) chat.model = id;
  saveChats();
  drawSwitches();
}

// ------------------------------------------------------------ agent team in the chat
async function runTeamInChat(text, atts) {
  const forChat = chat;
  const t0 = Date.now();
  const images = (atts || []).filter((a) => a.kind === 'image' && a.path).map((a) => a.path);
  const projRoot = typeof projectRootOf === 'function' ? projectRootOf(chat) : null;
  if (projRoot) await cc.devCheckpoint(projRoot).catch(() => null);
  const msg = { role: 'assistant', content: '', steps: [{ kind: 'running', title: '🧭 Supervisor: reading the goal', detail: '' }], wsPending: true, meta: `Agent team · ${forChat.model}` };
  forChat.messages.push(msg);
  renderChat();
  let r;
  try {
    r = await cc.teamRun({ chatId: forChat.id, title: forChat.title, goal: text, model: forChat.model, images });
  } finally {
    msg.wsPending = false;
  }
  msg.content = r.answer || (r.state === 'cancelled' ? 'The team was stopped.' : 'The team finished without an answer.');
  msg.team = { runId: r.id, state: r.state, tasks: r.tasks.map((t) => ({ id: t.id, agent: t.agent, title: t.title, state: t.state })) };
  const mime = (f) => (typeof mimeOf === 'function' ? mimeOf(f) : '');
  msg.files = (r.files || []).slice(0, 12).map((f) => ({ path: f, name: String(f).split(/[\\/]/).pop(), mime: mime(f) }));
  const done = r.tasks.filter((t) => t.state === 'completed').length;
  msg.meta = `Agent team · ${forChat.model} · ${done}/${r.tasks.length} task(s) · ${Math.round((Date.now() - t0) / 1000)}s`;
  forChat.wsCount = (forChat.wsCount || 0) + 1;
  if (typeof refreshWorkspace === 'function') refreshWorkspace(true);
}

// ------------------------------------------------------------ Agents page
if (typeof PAGE_SHOW !== 'undefined') PAGE_SHOW.agents = () => drawAgents();
async function drawAgents() {
  const root = $('agents-root');
  try {
    AG.data = await cc.agentsList();
    AG.pins = await cc.modelsPins().catch(() => null);
    AG.shared = await cc.modelsShared().catch(() => null);
  } catch (e) {
    return root.replaceChildren(el('p', { class: 'error-text' }, e.message));
  }
  const { agents, limits, runs } = AG.data;
  const models = (typeof chatModels === 'function' ? chatModels() : []).map((m) => m.id);
  const save = (patch) => act(null, async () => { await cc.agentsSet(patch); drawAgents(); });
  const num = (key, label, lo, hi, hint) => el('label', { class: 'small', title: hint }, label, el('input', { type: 'number', class: 'num', min: String(lo), max: String(hi), value: String(limits[key]), onchange: (e) => save({ limits: { [key]: Number(e.target.value) } }) }));
  const running = runs.filter((r) => ['planning', 'running'].includes(r.state));
  root.replaceChildren(
    el('header', { class: 'wb-head row between' },
      el('div', {}, el('h1', { class: 'm0' }, 'Agents'), el('p', { class: 'muted m0' }, 'Agents are roles, not separate models: they share the loaded model and differ in their job, tools and limits. For big goals a supervisor plans the work and the agents do it, several at a time.')),
      el('div', { class: 'row' }, typeof wizardOpen === 'function' ? el('button', { class: 'btn ghost', title: 'Standard / less-restrictive models, agents and pinned models', onclick: () => wizardOpen({ resume: 'preference' }) }, '🎛 Model preferences') : '', el('button', { class: 'btn primary', onclick: () => { if (typeof newChat === 'function') newChat(); showPage('chat'); $('chat-text').value = '/team '; $('chat-text').focus(); } }, '👥 New team task'))),
    el('div', { class: 'card ag-limits' },
      el('div', { class: 'row between' }, el('h2', { class: 'm0' }, 'Team limits'), el('label', { class: 'check small' }, el('input', { type: 'checkbox', ...(autoAgentsOn() ? { checked: '' } : {}), onchange: (e) => { pref.set('cc.autoAgents', e.target.checked); drawSwitches(); } }), ' Auto agents: big multi-part goals in the chat go to a team')),
      el('div', { class: 'row wrap' },
        num('activeAgents', 'Agents at once', 1, 6, 'How many agents work at the same time'),
        num('inference', 'Model requests at once', 1, 4, 'Agents share the loaded model; this protects GPU memory'),
        num('maxTasks', 'Tasks per goal', 2, 12, 'The most tasks the supervisor may plan'),
        num('taskMinutes', 'Minutes per task', 3, 120, 'A task that takes longer is stopped')),
      el('p', { class: 'muted tiny m0' }, 'Anything that changes things outside the workspace (posting, uploading, deleting, installing outside it) still asks you first. Text tasks are retried once; tasks that change files are never retried automatically.')),
    agSharedCard(models),
    agPrepareCard(),
    running.length ? el('div', { class: 'card' }, el('h2', { class: 'm0' }, 'Running now'), ...running.map(runRow)) : '',
    el('div', { class: 'row between ag-dir-head' }, el('h2', { class: 'ag-h' }, `Agent directory (${agents.length})`), el('div', { class: 'ag-filters' }, ...Object.keys(AG_GROUPS).map((g) => el('button', { class: `ag-filter${(AG.filter || 'All') === g ? ' active' : ''}`, onclick: () => { AG.filter = g; drawAgents(); } }, g)))),
    el('div', { class: 'ag-grid' }, ...agents.filter((a) => !AG_GROUPS[AG.filter || 'All'] || AG_GROUPS[AG.filter || 'All'].includes(a.id)).map((a) => el('div', { class: `ag-card${a.enabled ? '' : ' off'}` },
      el('div', { class: 'row between' }, el('span', { class: 'ag-ic' }, a.icon), a.locked ? el('span', { class: 'pill' }, 'always on') : el('label', { class: 'switch', title: a.enabled ? 'Switch off' : 'Switch on' }, el('input', { type: 'checkbox', ...(a.enabled ? { checked: '' } : {}), onchange: (e) => save({ id: a.id, enabled: e.target.checked }) }), el('span', { class: 'switch-ui' }))),
      el('b', {}, a.name),
      el('p', { class: 'muted tiny m0' }, a.job),
      el('span', { class: `ag-badge${a.enabled ? ' on' : ''}` }, a.locked ? '● Core' : a.enabled ? '● Active' : '○ Off'),
      agShared(a)
        ? el('label', { class: 'small' }, 'Model', el('span', { class: 'pill ag-shared-pill', title: 'All agents share one model (Agents page → One model for all agents)' }, `🔗 Shared: ${AG.shared.effective}`))
        : el('label', { class: 'small' }, 'Model', el('select', { onchange: (e) => save({ id: a.id, model: e.target.value || null }) }, el('option', { value: '' }, 'Same as the chat'), ...models.map((m) => el('option', { value: m, ...(a.model === m ? { selected: '' } : {}) }, m)))),
      a.runner === 'agent' ? el('label', { class: 'small' }, 'Steps at most', el('input', { type: 'number', class: 'num', min: '3', max: '60', value: String(a.maxSteps), onchange: (e) => save({ id: a.id, maxSteps: Number(e.target.value) }) })) : '',
      a.tools.length ? el('div', { class: 'muted tiny' }, `Tools: ${a.tools.join(', ')}`) : '',
      pinInfo(a)))),
    el('h2', { class: 'ag-h' }, 'Recent team runs'),
    runs.length ? el('div', { class: 'card' }, ...runs.slice(0, 15).map(runRow)) : el('p', { class: 'muted small' }, 'No team runs yet. Click “New team task”, or turn on Auto agents and give the chat a goal with several parts (e.g. “research our competitors, build a landing page and a pricing spreadsheet”).')
  );
}

// ------------------------------------------------------------ One model for all agents
const AG_OWN_ENGINE = ['vision', 'design', 'media'];
/** True when this agent uses the shared model (text agents only, while sharing is on). */
const agShared = (a) => !!(AG.shared && AG.shared.on && AG.shared.effective && !AG_OWN_ENGINE.includes(a.id));
function agSharedCard(models) {
  const s = AG.shared || { on: false };
  const pick = el('select', { 'aria-label': 'Shared model' },
    el('option', { value: '' }, s.generalPinned ? `General assistant’s pinned model (${s.generalPinned})` : 'Choose a model…'),
    ...models.map((m) => el('option', { value: m, ...(s.model === m ? { selected: '' } : {}) }, m)));
  const apply = (patch) => act(null, async () => {
    AG.shared = await cc.modelsSetShared(patch);
    toast(AG.shared.on ? `All text agents now use ${AG.shared.effective}.` : 'Each agent uses its own model again.');
    drawAgents();
  });
  pick.onchange = () => apply({ model: pick.value || null });
  return el('div', { class: 'card ag-shared' },
    el('div', { class: 'row between' },
      el('div', {}, el('h2', { class: 'm0' }, '🔗 One model for all agents'),
        el('p', { class: 'muted small m0' }, s.on && s.effective
          ? `On: every text agent (chat, coding, research, writing, supervisor…) uses ${s.effective}. Only this model is downloaded and kept loaded, so switching agents never waits for another model.`
          : 'Off: each agent can use its own pinned model. Turn on to download and load just one model that every agent shares: fewer downloads, less storage, and no waiting when the team switches agents.')),
      el('label', { class: 'switch', title: s.on ? 'Switch off' : 'Switch on' }, el('input', { type: 'checkbox', ...(s.on ? { checked: '' } : {}), onchange: (e) => apply({ on: e.target.checked, model: pick.value || null }) }), el('span', { class: 'switch-ui' }))),
    el('label', { class: 'small row' }, 'Shared model ', pick),
    el('p', { class: 'muted tiny m0' }, 'Trade-off: one general model is a little weaker at specialist work (for example coding) than a model made for it. Vision, design and media keep their own engines. Your per-agent choices are kept and come back when you switch this off.'));
}

// ------------------------------------------------------------ Prepare all agents' models now
// Saves every agent's pinned model on each Kaggle account ahead of time, so an agent's first reply skips the download.
const AG_PREP_LABEL = { none: 'Not saved', queued: 'Waiting its turn', building: 'Saving…', ready: 'Saved', failed: 'Failed', too_big: 'Too big to save' };
let agPrepTimer = null;
function agPrepareCard() {
  const box = el('div', { class: 'card ag-prepare', id: 'ag-prepare' }, el('p', { class: 'muted small m0' }, 'Checking saved models…'));
  agPrepareFill(box);
  return box;
}
async function agPrepareFill(box) {
  let s;
  try {
    s = await cc.modelsPrepareStatus();
  } catch (e) {
    return box.replaceChildren(el('p', { class: 'error-text' }, e.message));
  }
  const models = [];
  for (const r of s.rows) {
    let m = models.find((x) => x.hf === r.hf && x.file === r.file);
    if (!m) models.push((m = { hf: r.hf, file: r.file, agents: r.agents, sizeGb: r.sizeGb, rows: [] }));
    m.rows.push(r);
  }
  const fb = el('input', { type: 'checkbox', ...(s.fallbacks ? { checked: '' } : {}) });
  const start = el('button', { class: 'btn primary', onclick: (e) => act(e.currentTarget, async () => {
    const r = await cc.modelsPrepareAll({ fallbacks: fb.checked });
    toast(r.errors && r.errors.length ? `Started, with problems: ${r.errors.join('; ')}` : `Saving ${r.total - r.ready} model cop${r.total - r.ready === 1 ? 'y' : 'ies'} on Kaggle. One runs at a time per account; the rest start by themselves.`, !!(r.errors && r.errors.length));
    agPrepareFill(box);
  }) }, s.ready && s.ready === s.total ? '✓ All saved' : s.building || s.queued ? '↻ Save any missing' : '⚡ Prepare all agents’ models now');
  if (s.total && s.ready === s.total) start.disabled = true;
  const name = (f) => String(f).replace(/\.gguf$/i, '');
  box.replaceChildren(
    el('div', { class: 'row between' },
      el('div', {}, el('h2', { class: 'm0' }, 'Prepare all agents’ models'),
        el('p', { class: 'muted small m0' }, s.total ? `${s.ready} of ${s.total} saved${s.building ? ` · ${s.building} saving` : ''}${s.queued ? ` · ${s.queued} waiting` : ''}${s.failed ? ` · ${s.failed} failed` : ''} · about ${s.storageGb} GB of Kaggle storage per account` : 'Saves every agent’s pinned model on your Kaggle accounts ahead of time, so even an agent’s first reply skips the download.')),
      start),
    !s.accounts ? el('p', { class: 'note warn-note' }, 'Add a Kaggle account first: the models are saved on Kaggle.') : '',
    !models.length && s.accounts ? el('p', { class: 'muted small' }, 'No agent has a pinned model yet. Use “🎛 Model preferences” to pin models first.') : '',
    models.length ? el('ul', { class: 'ag-prep-list' }, ...models.map((m) => el('li', {},
      el('div', { class: 'ag-prep-model' }, el('b', {}, name(m.file)), el('small', { class: 'muted' }, `${m.sizeGb ? `${m.sizeGb} GB · ` : ''}${m.agents.map((a) => (a === 'all' ? '🔗 All agents' : typeof agentName === 'function' ? agentName(a) : a)).join(', ')}`)),
      el('div', { class: 'ag-prep-accts' }, ...m.rows.map((r) => el('span', { class: `pill prep-${r.status}`, title: r.error || '' }, `${r.username}: ${AG_PREP_LABEL[r.status] || r.status}${r.status === 'building' && r.percent != null ? ` ${r.percent}%` : ''}`)))))) : '',
    el('label', { class: 'check small' }, fb, ' Also save the fallback models (more storage, ready if the main model fails)'),
    el('p', { class: 'muted tiny m0' }, 'Runs on Kaggle without a GPU, so it uses no GPU quota. Takes about 5–15 minutes per model, one at a time per account. It removes the first download only: loading the model and writing replies take the same time.'));
  clearTimeout(agPrepTimer);
  if ((s.building || s.queued) && document.body.contains(box)) agPrepTimer = setTimeout(() => document.body.contains(box) && agPrepareFill(box), 10_000);
}

/** The agent's pinned models: preference, primary / fallback (measured or estimated speed), upgrade suggestion. */
function pinInfo(a) {
  if (['vision', 'design', 'media'].includes(a.id)) return el('div', { class: 'muted tiny ag-pin' }, 'Own engine · model preference not applicable');
  if (agShared(a)) return el('div', { class: 'muted tiny ag-pin' }, '🔗 Uses the shared model. Its own pinned models are kept for when sharing is off.');
  const p = AG.pins && AG.pins.pins && AG.pins.pins[a.id];
  if (!p) return el('div', { class: 'muted tiny ag-pin' }, 'No pinned model: uses Auto model');
  const ms = (AG.pins && AG.pins.measurements) || {};
  const line = (m, role) => {
    if (!m) return '';
    const meas = ms[`${m.repo}::${m.file}`];
    return el('div', { class: 'ag-pin-row', title: `${m.repo} · ${m.file}${m.revision ? ` · revision ${String(m.revision).slice(0, 10)}` : ''}${m.sha256 ? ' · SHA-256 checked' : ''} · ${m.license || 'licence ?'}` },
      el('span', { class: `pill ${role === 'primary' ? 'ok' : ''}` }, role),
      el('span', { class: 'ag-pin-name' }, m.repo.split('/')[1]),
      el('span', { class: 'muted tiny' }, meas ? `${meas.tps} tok/s measured` : 'speed estimated'));
  };
  const up = AG.pins.upgrades && AG.pins.upgrades[a.id];
  return el('div', { class: 'ag-pin' },
    el('div', { class: 'muted tiny' }, `Preference: ${p.preference === 'less' ? 'less restrictive' : 'standard'}`),
    line(p.primary, 'primary'), line(p.fallback, 'fallback'),
    up ? el('div', { class: 'ag-upgrade tiny' }, `Upgrade available: ${up.to.repo.split('/')[1]} `, el('button', { class: 'link', onclick: () => typeof wizardOpen === 'function' && wizardOpen({ resume: 'discover' }) }, 'Review')) : '',
    el('button', { class: 'btn small ghost', title: 'Runs a short real reply on your GPU and records the speed', onclick: (e) => act(e.currentTarget, async () => {
      toast(`Testing ${p.primary.repo.split('/')[1]} on your GPU… (first time it downloads and loads the model)`);
      const r = await cc.modelsTest({ agent: a.id });
      toast(r.ok ? `Works: ${r.tokensPerSecond ? `${r.tokensPerSecond} tokens/s` : `${Math.round(r.ms / 1000)} s`} on ${String(r.account).replace(/^kaggle:/, 'Kaggle · ')}` : `Test failed: ${r.error}`, !r.ok);
      drawAgents();
    }) }, '⚡ Test on GPU'));
}

function runRow(r) {
  const tone = { completed: 'ok', running: 'run', planning: 'run', failed: 'err', cancelled: '' }[r.state] || '';
  return el('details', { class: 'ag-run' },
    el('summary', {}, el('span', { class: `pill ${tone}` }, r.state), el('span', { class: 'ag-run-goal' }, r.goal.slice(0, 120)), el('span', { class: 'muted tiny' }, `${r.tasks.filter((t) => t.state === 'completed').length}/${r.tasks.length} tasks · ${typeof ago === 'function' ? ago(r.created) : ''}`)),
    el('div', { class: 'ag-tasks' }, ...r.tasks.map((t) => el('div', { class: 'ag-task' }, el('span', { class: `pill ${({ completed: 'ok', running: 'run', failed: 'err', waiting_for_approval: 'warn' })[t.state] || ''}` }, t.state.replace(/_/g, ' ')), el('b', {}, `${t.id} · ${t.agent}`), el('span', {}, t.title), t.deps.length ? el('span', { class: 'muted tiny' }, `after ${t.deps.join(', ')}`) : '', t.error ? el('span', { class: 'error-text tiny' }, t.error) : ''))),
    el('div', { class: 'row' },
      ['planning', 'running'].includes(r.state) ? el('button', { class: 'btn small danger', onclick: () => act(null, async () => { await cc.teamCancel(r.id); toast('Stopping the team…'); setTimeout(drawAgents, 800); }) }, '■ Stop') : '',
      el('button', { class: 'btn small ghost', onclick: () => { const c = (chats.list || []).find((x) => x.id === r.chatId); if (c) { openChat(c.id); showPage('chat'); } else toast('That chat was deleted.'); } }, 'Open the chat')));
}

// ------------------------------------------------------------ start
(function initAgents() {
  if (typeof document === 'undefined' || !$('auto-model-btn')) return;
  $('auto-model-btn').onclick = () => {
    pref.set('cc.autoModel', !autoModelOn());
    drawSwitches();
    toast(autoModelOn() ? 'Auto model: each message goes to the best available model.' : `Pinned: ${chat && chat.model}.`);
  };
  $('auto-agents-btn').onclick = () => {
    pref.set('cc.autoAgents', !autoAgentsOn());
    drawSwitches();
    toast(autoAgentsOn() ? 'Auto agents: big multi-part goals go to an agent team.' : 'Auto agents off: use /team to call the team.');
  };
  drawSwitches();
  setInterval(drawSwitches, 1500);
})();

if (typeof module !== 'undefined') module.exports = { autoModelOn, autoAgentsOn };
