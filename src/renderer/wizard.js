'use strict';
/* global cc, $, el, toast, act, state, render, connectAccount, showPage, chat */
/*
 * Setup wizard (v2), cloud-only:
 *   Welcome (automatic or advanced) → Provider (Colab or Kaggle, switching only with consent) → Accounts →
 *   Model preference (standard / less-restrictive / mixed) → Agents (advanced) → Discover (ranked models,
 *   primary + fallback per agent) → Install & test (live progress, smoke test, settings saved).
 * Every step is saved, so an unfinished setup resumes where it stopped. Existing installations get a short
 * migration (preference, agents, pinned models) without losing chats, accounts or models.
 */

const WZ_AGENT_DEFAULT = ['general', 'coding', 'research', 'document'];
const wz = {
  step: 'welcome',
  mode: 'auto', // auto | advanced
  provider: null, // colab | kaggle
  failover: 'ask', // ask | auto
  allowLocal: false,
  preference: 'standard', // standard | less | mixed
  perAgent: {},
  agents: null, // enabled agent ids
  agentList: null,
  disc: null, // discovery result
  discFor: '',
  choice: {}, // agent -> {primary, fallback}
  migration: false,
  running: false,
  result: null,
  steps: [],
  calibrateOnly: false,
  pinned: false,
  shared: false, // all agents share one model
  scan: null, // last GPU scan {at, rows}
  scanning: false,
  autoScanned: false,
  gq: null, // Google sign-ins in a row {total, at, added, skipped}
  gqStop: false,
  gpusOnly: false, // opened just to test and start GPUs
  gt: null, // GPU test rows [{id, provider, label, state, detail, ...}]
  gtRunning: false,
  gtSel: null, // ids picked for testing (null = all)
  gtOnlyFree: false,
  gtModel: null, // model to start on a free Kaggle GPU
};

const WZ_LABEL = { welcome: 'Welcome', provider: 'Provider', accounts: 'Accounts', gpus: 'Test GPUs', preference: 'Preference', agents: 'Agents', discover: 'Models', run: 'Install & test' };
function wzFlow() {
  if (wz.calibrateOnly) return ['run'];
  if (wz.gpusOnly) return ['gpus'];
  const f = ['welcome', 'provider', 'accounts', 'gpus', 'preference'];
  if (wz.mode === 'advanced') f.push('agents');
  f.push('discover', 'run');
  return f;
}

function wzSave(extra = {}) {
  return cc.setupSave({ wizard: 2, stage: wz.step, mode: wz.mode, provider: wz.provider, failover: wz.failover, allowLocal: wz.allowLocal, preference: wz.preference, perAgent: wz.perAgent, agents: wz.agents || WZ_AGENT_DEFAULT, shared: wz.shared, ...extra }).catch(() => null);
}

/** Restores the wizard's choices from the saved setup (resume / migration). */
function wzRestore() {
  const s = state.setup || {};
  if (s.mode) wz.mode = s.mode;
  if (s.provider) wz.provider = s.provider;
  if (s.failover) wz.failover = s.failover;
  if (typeof s.allowLocal === 'boolean') wz.allowLocal = s.allowLocal;
  else wz.allowLocal = !!(state.lmstudio && state.lmstudio.config && state.lmstudio.config.fallback && s.wizard === 2);
  if (s.preference) wz.preference = s.preference;
  if (s.perAgent) wz.perAgent = { ...s.perAgent };
  if (Array.isArray(s.agents) && s.agents.length) wz.agents = [...s.agents];
  if (typeof s.shared === 'boolean') wz.shared = s.shared;
  if (!wz.provider) wz.provider = (state.kaggle || []).length || !(state.accounts || []).length ? 'kaggle' : 'colab';
}

function wizardOpen(opts = {}) {
  wzRestore();
  wz.calibrateOnly = !!opts.calibrate;
  wz.migration = !!opts.migration;
  wz.gpusOnly = !!opts.gpus;
  const flow = wzFlow();
  wz.step = opts.gpus ? 'gpus' : opts.calibrate ? 'run' : opts.resume && flow.includes(opts.resume) ? opts.resume : wz.result ? 'run' : 'welcome';
  $('wizard').classList.remove('hidden');
  wizardRender();
}
function wizardClose() {
  if (wz.running) toast('Setup keeps running in the background. Open the wizard again to watch it.');
  $('wizard').classList.add('hidden');
}

/**
 * On app start: new users get the wizard; an unfinished setup resumes at its last step; an existing
 * installation from before this version gets the short migration (once).
 */
function wizardOnLaunch() {
  const s = state.setup || {};
  const n = (state.accounts || []).length + (state.kaggle || []).length;
  if (s.wizard === 2 && !s.done && s.stage && s.stage !== 'done' && !(s.dismissed && s.dismissed > (s.at || 0))) wizardOpen({ resume: s.stage });
  else if (s.wizard !== 2 && (s.done || n) && !s.migratedAt) wizardOpen({ migration: true });
  else if (!n && !s.dismissed) wizardOpen();
  // accounts are set up: test the GPUs and start a free one (can be switched off in the wizard)
  else if (n && s.gpuTestOnLaunch !== false) wizardOpen({ gpus: true });
  wizardBanner();
}
function wizardBanner() {
  const s = state.setup || {};
  const n = (state.accounts || []).length + (state.kaggle || []).length;
  const card = $('start-calibrate');
  if (!card) return;
  const show = n > 0 && (!s.done || wz.running) && !(s.dismissed && s.dismissed > (s.at || 0) && !wz.running);
  card.classList.toggle('hidden', !show && !wz.running);
  $('start-cal-title').textContent = wz.running ? 'Setup is running…' : s.lastOk === false ? 'Last setup found problems: run it again' : 'Finish setting up for fast, error-free chat';
  $('btn-calibrate').textContent = wz.running ? 'Show progress' : '⚡ Continue setup';
}

const otherProvider = () => (wz.provider === 'kaggle' ? 'colab' : 'kaggle');
const PNAME = { colab: 'Google Colab', kaggle: 'Kaggle' };
function wzProviders() {
  return wz.failover === 'auto' ? [wz.provider, otherProvider()] : [wz.provider];
}
function wzAccountsReady() {
  const has = (p) => (p === 'colab' ? (state.accounts || []).length : (state.kaggle || []).length);
  return has(wz.provider) > 0;
}

function wzStepsBar() {
  const flow = wzFlow();
  const at = flow.indexOf(wz.step);
  $('wz-steps').replaceChildren(...flow.map((id, i) => el('li', { class: i === at ? 'active' : i < at ? 'done' : '' }, WZ_LABEL[id])));
}

const choiceCard = (on, onclick, icon, title, lines, extra = {}) =>
  el('button', { class: `wz-choice${on ? ' on' : ''}`, 'aria-pressed': String(on), onclick, ...extra }, el('span', { class: 'wz-check' }, on ? '✓' : ''), el('span', { class: 'wz-icon' }, icon), el('b', {}, title), ...lines.map((l) => el('small', {}, l)));

function wizardRender() {
  wzStepsBar();
  const body = $('wz-body');
  const next = $('wz-next');
  const back = $('wz-back');
  const flow = wzFlow();
  back.classList.toggle('hidden', flow.indexOf(wz.step) <= 0 || wz.running);
  $('wz-hint').textContent = '';
  next.disabled = false;
  next.className = 'btn primary';
  next.classList.remove('hidden');
  next.textContent = 'Next →';

  if (wz.step === 'welcome') {
    body.replaceChildren(
      el('h2', { id: 'wz-title' }, wz.migration ? 'Cloud AI Studio has a new look and setup' : 'Welcome to Cloud AI Studio'),
      el('p', { class: 'muted' }, wz.migration
        ? 'Your chats, accounts and models stay as they are. This short setup adds model preferences per agent and pinned models, and makes Cloud AI Studio cloud-only by default.'
        : 'Your AI runs in the cloud: every model is downloaded to and runs on your Google Colab or Kaggle GPU. Nothing is installed on this PC except the app; your chats are kept here.'),
      el('div', { class: 'wz-choices' },
        choiceCard(wz.mode === 'auto', () => { wz.mode = 'auto'; wizardRender(); }, '⚡', 'Automatic setup', ['Recommended', 'Good defaults: chat, coding, research and documents', 'Best models picked for your GPU']),
        choiceCard(wz.mode === 'advanced', () => { wz.mode = 'advanced'; wizardRender(); }, '🛠', 'Advanced setup', ['Choose the agents yourself', 'Compare and pick each agent’s models', 'Licence and score details'])),
      el('label', { class: 'check small wz-local' }, el('input', { type: 'checkbox', ...(wz.allowLocal ? { checked: '' } : {}), onchange: (e) => { wz.allowLocal = e.target.checked; } }),
        el('span', {}, el('b', {}, 'Also allow models on this PC'), el('span', { class: 'desc' }, ' (Bionic / LM Studio). Off: cloud-only. Never used without this switch.'))),
      el('p', { class: 'muted tiny' }, 'Colab and Kaggle are free notebook services, not always-on servers: GPUs, session length and quota vary. Cloud AI Studio only uses their normal notebook workflows and never works around their limits.'));
    next.textContent = 'Start →';
  } else if (wz.step === 'provider') {
    const other = otherProvider();
    body.replaceChildren(
      el('h2', { id: 'wz-title' }, 'Where should your models run?'),
      el('p', { class: 'muted' }, 'Pick your GPU provider. You can add several accounts of it.'),
      el('div', { class: 'wz-choices' },
        choiceCard(wz.provider === 'colab', () => { wz.provider = 'colab'; wizardRender(); }, '🟠', 'Google Colab', ['T4 GPU · 15 GB', 'Sign in with Google', 'You click “Run all” once per session (Google’s rule)'], { role: 'radio', 'aria-checked': String(wz.provider === 'colab') }),
        choiceCard(wz.provider === 'kaggle', () => { wz.provider = 'kaggle'; wizardRender(); }, '🔵', 'Kaggle', ['2 × T4 GPUs · 30 GB', 'Import kaggle.json', 'Starts by itself · about 30 h GPU per week'], { role: 'radio', 'aria-checked': String(wz.provider === 'kaggle') })),
      el('label', { class: 'check wz-consent' }, el('input', { type: 'checkbox', ...(wz.failover === 'auto' ? { checked: '' } : {}), onchange: (e) => { wz.failover = e.target.checked ? 'auto' : 'ask'; } }),
        el('span', {}, el('b', {}, `When ${PNAME[wz.provider] || 'it'} is unavailable, switch to my ${PNAME[other]} accounts automatically`), el('span', { class: 'desc' }, ` Off: Colab Connect keeps your message and asks before using ${PNAME[other]}.`))));
    next.disabled = !wz.provider;
  } else if (wz.step === 'accounts') {
    // both providers are shown: the chosen one first, the other optional (used only when switching is allowed)
    body.replaceChildren(el('h2', { id: 'wz-title' }, 'Add your accounts'),
      el('p', { class: 'muted' }, 'Add as many accounts as you like. Then scan the GPUs and keep only the free ones switched on.'),
      ...[wz.provider, otherProvider()].map(accountSection), gpuScanSection());
    next.disabled = !wzAccountsReady();
    if (next.disabled) $('wz-hint').textContent = `Add at least one ${PNAME[wz.provider]} account to continue.`;
    else if (!wz.scan && !wz.scanning && !wz.autoScanned) {
      wz.autoScanned = true;
      wzScan();
    }
  } else if (wz.step === 'gpus') {
    body.replaceChildren(...gpuTestSection());
    if (wz.gpusOnly) next.textContent = 'Done';
    if (!wz.gt && !wz.gtRunning) wzGpuTest();
  } else if (wz.step === 'preference') {
    const card = (id, icon, title, lines) => choiceCard(wz.preference === id, () => { wz.preference = id; wizardRender(); }, icon, title, lines, { role: 'radio', 'aria-checked': String(wz.preference === id) });
    const parts = [
      el('h2', { id: 'wz-title' }, 'Which kind of models?'),
      el('p', { class: 'muted' }, 'This chooses which models are offered. It changes how the model itself answers, nothing else: tool permissions, approvals and provider rules stay the same.'),
      el('div', { class: 'wz-choices three' },
        card('standard', '🛡', 'Standard', ['Instruction-tuned models with their usual alignment and refusals', 'Best for most people']),
        card('less', '🔓', 'Less restrictive', ['Variants documented to refuse less (often called “uncensored” / abliterated) for lawful creative and research work', 'No guarantee of any particular output']),
        card('mixed', '🎛', 'Mixed', ['Choose per agent (e.g. standard for coding, less restrictive for writing)'])),
      el('p', { class: 'muted tiny' }, 'Model labels are not proof: each model links to its model card so you can check. Pictures, video and audio engines don’t have this choice (“not applicable”). A preference is never swapped without asking you.'),
      el('label', { class: 'check wz-consent' }, el('input', { type: 'checkbox', ...(wz.shared ? { checked: '' } : {}), onchange: (e) => { wz.shared = e.target.checked; wz.disc = null; wizardRender(); } }),
        el('span', {}, el('b', {}, '🔗 Use one model for all agents'), el('span', { class: 'desc' }, ' Downloads and loads a single model that chat, coding, research, writing and the supervisor share: fewer downloads, less storage, no waiting when agents switch. A specialist model (e.g. for coding) can be a little better at its job.'))),
    ];
    if (wz.preference === 'mixed') {
      const llm = wzModelAgents().filter((a) => !['vision', 'design', 'media'].includes(a));
      parts.push(el('div', { class: 'wz-section' }, el('h3', {}, 'Per agent'), ...llm.map((a) => el('label', { class: 'row between wz-peragent' }, el('span', {}, agentName(a)),
        el('select', { onchange: (e) => { wz.perAgent[a] = e.target.value; } }, ...[['standard', 'Standard'], ['less', 'Less restrictive']].map(([v, t]) => el('option', { value: v, ...((wz.perAgent[a] || 'standard') === v ? { selected: '' } : {}) }, t)))))));
    }
    body.replaceChildren(...parts);
  } else if (wz.step === 'agents') {
    const box = el('div', { class: 'wz-agents' }, el('p', { class: 'muted' }, 'Loading the agents…'));
    body.replaceChildren(el('h2', { id: 'wz-title' }, 'Which agents do you want?'), el('p', { class: 'muted' }, 'Several agents can share one model to save downloads. Only the first model is installed now; the others load the first time they are used.'), box);
    const draw = () => {
      const on = new Set(wz.agents || WZ_AGENT_DEFAULT);
      box.replaceChildren(...wz.agentList.filter((a) => a.id !== 'supervisor').map((a) => el('label', { class: `wz-agent${on.has(a.id) ? ' on' : ''}` },
        el('input', { type: 'checkbox', ...(on.has(a.id) ? { checked: '' } : {}), onchange: (e) => { const s = new Set(wz.agents || WZ_AGENT_DEFAULT); if (e.target.checked) s.add(a.id); else s.delete(a.id); wz.agents = [...s]; draw(); } }),
        el('span', { class: 'wz-ag-ic' }, a.icon), el('span', {}, el('b', {}, a.name), el('small', { class: 'muted' }, a.job)))));
    };
    if (wz.agentList) draw();
    else cc.agentsList().then((r) => { wz.agentList = r.agents; if (wz.step === 'agents') draw(); }).catch(() => box.replaceChildren(el('p', { class: 'note warn-note' }, 'Could not load the agents.')));
  } else if (wz.step === 'discover') {
    wzDiscover(body, next);
  } else {
    wzRenderRun();
  }
}

function agentName(id) {
  const a = (wz.agentList || []).find((x) => x.id === id);
  return a ? `${a.icon} ${a.name}` : { general: '💬 General assistant', coding: '💻 Coding', research: '🔎 Research', document: '📘 Document', spreadsheet: '📗 Spreadsheet', presentation: '📊 Presentation', browser: '🌐 Browser', automation: '⚙️ Automation', supervisor: '🧭 Supervisor', vision: '👁 Vision', design: '🎨 Design', media: '🖼 Media' }[id] || id;
}

/** Google sign-ins one after another: one per email given, or `count` times with Google's account chooser. */
async function wzAddGoogle({ emails = [], count = 1 } = {}) {
  const todo = emails.length ? emails : Array.from({ length: count }, () => '');
  wz.gq = { total: todo.length, done: 0, added: [], skipped: [] };
  wz.gqStop = false;
  try {
    for (let i = 0; i < todo.length; i++) {
      if (wz.gqStop) break;
      wz.gq.at = i + 1;
      wz.gq.email = todo[i];
      if (wz.step === 'accounts') wizardRender();
      if (i > 0) toast(todo[i] ? `Now sign in as ${todo[i]} in your browser.` : 'Now sign in with your next Google account: pick “Use another account” in Google’s chooser.');
      let a;
      try {
        a = await cc.connect(todo[i] || undefined);
      } catch (e) {
        if (/cancel/i.test(e.message)) break;
        wz.gq.skipped.push(`${todo[i] || `sign-in ${i + 1}`}: ${e.message}`);
        continue;
      }
      if (a && a.added) wz.gq.added.push(a.email);
      else if (a) wz.gq.skipped.push(`${a.email} was already added`);
      wz.gq.done = i + 1;
    }
  } finally {
    const g = wz.gq;
    wz.gq = null;
    state = await cc.state();
    const ok = g.added.length ? `Added ${g.added.length} Google account${g.added.length > 1 ? 's' : ''}: ${g.added.join(', ')}.` : '';
    const bad = g.skipped.length ? `Not added: ${g.skipped.join('; ')}` : '';
    if (ok || bad) toast([ok, bad].filter(Boolean).join(' '), !!bad);
    wz.scan = null; // accounts changed: scan again
    wz.autoScanned = false;
    if (wz.step === 'accounts') wizardRender();
  }
}

async function wzKaggleResult(r) {
  if (!r) return;
  const n = r.added.length;
  const ok = n ? `Added ${n} Kaggle account${n > 1 ? 's' : ''}: ${r.added.map((a) => a.username).join(', ')}.` : '';
  const bad = r.failed.length ? `Not added: ${r.failed.map((f) => `${f.label} (${f.error})`).join('; ')}` : '';
  toast(ok || bad ? [ok, bad].filter(Boolean).join(' ') : 'No Kaggle credentials found.', !!bad || !n);
  if (!n) return;
  wz.scan = null; // accounts changed: scan again
  wz.autoScanned = false;
  state = await cc.state();
  if (wz.step === 'accounts' && !$('wizard').classList.contains('hidden')) wizardRender();
}

function accountSection(p) {
  const optional = p !== wz.provider ? el('span', { class: 'pill' }, wz.failover === 'auto' ? 'used when switching' : 'optional · used only with your OK') : '';
  if (p === 'colab') {
    const g = state.accounts || [];
    const ok = state.client && state.client.configured;
    const busy = !!(state.connecting || wz.gq);
    const emails = el('textarea', { class: 'wz-emails', rows: '2', placeholder: 'Optional: Google emails to add, one per line', spellcheck: 'false' });
    const count = el('select', { 'aria-label': 'How many Google accounts' }, ...[2, 3, 4, 5, 6].map((n) => el('option', { value: String(n) }, `${n} accounts`)));
    const many = () => {
      const list = emails.value.split(/[\s,;]+/).map((s) => s.trim()).filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
      wzAddGoogle(list.length ? { emails: list } : { count: Number(count.value) });
    };
    return el('div', { class: 'wz-section' },
      el('h3', {}, '🟠 Google Colab', optional, g.length ? el('span', { class: 'pill ok' }, `${g.length} added`) : ''),
      g.length ? el('ul', { class: 'wz-list' }, ...g.map((a) => el('li', {}, '✓ ', el('b', {}, a.email), a.needsReconnect ? el('span', { class: 'pill err' }, 'needs reconnect') : ''))) : el('p', { class: 'muted small' }, 'No Google account yet.'),
      wz.gq ? el('p', { class: 'note' }, `Signing in ${wz.gq.at} of ${wz.gq.total}${wz.gq.email ? ` (${wz.gq.email})` : ''}: finish it in your browser…`, ' ', el('button', { class: 'btn small', onclick: () => { wz.gqStop = true; cc.cancelConnect().catch(() => {}); } }, 'Stop')) : '',
      ok
        ? el('div', { class: 'col gap-s' },
          el('div', { class: 'row' }, Object.assign(el('button', { class: 'btn primary', onclick: () => wzAddGoogle({ count: 1 }) }, state.connecting && !wz.gq ? 'Waiting for Google in your browser…' : g.length ? '+ Add another Google account' : 'Sign in with Google'), { disabled: busy })),
          el('details', { class: 'small' }, el('summary', { class: 'muted' }, 'Add several Google accounts in a row'),
            el('div', { class: 'col gap-s' }, emails,
              el('div', { class: 'row' }, count, Object.assign(el('button', { class: 'btn', onclick: many }, 'Sign in to each'), { disabled: busy })),
              el('p', { class: 'muted tiny' }, 'Google’s sign-in opens once per account. With emails, each sign-in is pre-filled; without, pick “Use another account” each time.'))))
        : el('div', {},
          el('p', { class: 'small' }, 'Colab needs a Google key of your own, set up once. Kaggle works without it.'),
          el('details', { class: 'small' }, el('summary', {}, 'How to get a Google key'), googleKeySteps()),
          el('div', { class: 'row' }, el('button', { class: 'btn primary', onclick: async () => { await importGoogleKey(); wizardRender(); } }, 'Import Google key…'))),
      el('p', { class: 'muted tiny' }, 'Opens Google’s own sign-in page. The app can only see files it creates in your Drive.'));
  }
  const k = state.kaggle || [];
  const drop = el('div', { class: 'wz-drop', tabindex: '0', role: 'button', 'aria-label': 'Import kaggle.json files' }, el('b', {}, '📄 Drop one or more kaggle.json files here'), el('span', { class: 'muted small' }, 'or click to choose several at once (also a .txt / .csv with “username:key” per line)'));
  const pick = () => act(null, async () => wzKaggleResult(await cc.kaggleImportMany()));
  drop.addEventListener('click', pick);
  drop.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && pick());
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('over');
    const files = [...e.dataTransfer.files].filter((f) => f.size < 1024 * 1024);
    if (!files.length) return;
    drop.classList.add('working');
    act(null, async () => wzKaggleResult(await cc.kaggleAddMany(await Promise.all(files.map((f) => f.text()))))).finally(() => drop.classList.remove('working'));
  });
  const paste = el('textarea', { class: 'wz-emails', rows: '3', placeholder: 'One account per line:\nusername:key   (or paste several kaggle.json contents)', autocomplete: 'off', spellcheck: 'false' });
  return el('div', { class: 'wz-section' },
    el('h3', {}, '🔵 Kaggle', optional, k.length ? el('span', { class: 'pill ok' }, `${k.length} added`) : ''),
    k.length ? el('ul', { class: 'wz-list' }, ...k.map((a) => el('li', {}, '✓ ', el('b', {}, a.username), a.status === 'invalid' ? el('span', { class: 'pill err' }, 'token rejected') : a.phoneIssue ? el('span', { class: 'pill warn' }, 'phone-verify on kaggle.com') : el('span', { class: 'pill ok' }, a.quota && a.quota.remainingSec != null ? `${Math.round(a.quota.remainingSec / 3600)} h GPU left` : 'ok')))) : '',
    drop,
    el('details', { class: 'small' }, el('summary', { class: 'muted' }, 'Paste tokens instead (one or many)'), el('div', { class: 'col gap-s' }, paste, el('div', { class: 'row' }, el('button', { class: 'btn', onclick: (e) => act(e.currentTarget, async () => {
      const r = await cc.kaggleAddMany([paste.value]);
      paste.value = '';
      wzKaggleResult(r);
    }) }, 'Add all')))),
    el('p', { class: 'muted tiny' }, 'kaggle.com → Settings → API → Create New Token. Each account must be phone-verified for GPUs. Kaggle allows one account per person, so add accounts of different people (for example teammates who share their tokens with you). Tokens are stored encrypted on this PC.'));
}

// ------------------------------------------------------------ GPU scan: which GPUs are free right now
const SCAN_LABEL = { free: 'Free', standby: 'Not started', busy: 'Busy', unavailable: 'Unavailable' };
async function wzScan() {
  wz.scanning = true;
  if (wz.step === 'accounts') wizardRender();
  try {
    wz.scan = await cc.gpusScan();
    state = await cc.state();
  } catch (e) {
    wz.scan = { error: e.message, rows: [] };
  } finally {
    wz.scanning = false;
    if (wz.step === 'accounts' && !$('wizard').classList.contains('hidden')) wizardRender();
  }
}
/** Switches on exactly `ids` (other accounts are kept but not used). */
async function wzSetEnabled(ids) {
  if (!ids.length) return toast('Keep at least one GPU switched on.', true);
  state = await cc.setEnabledAccounts(ids);
  if (wz.scan) for (const r of wz.scan.rows) r.enabled = ids.includes(r.id);
  wizardRender();
}
function gpuScanSection() {
  const s = wz.scan;
  const head = el('div', { class: 'row between' }, el('h3', {}, '🔍 GPU check'),
    Object.assign(el('button', { class: 'btn small', onclick: () => wzScan() }, wz.scanning ? 'Scanning…' : s ? '↻ Scan again' : 'Scan GPUs'), { disabled: !!wz.scanning }));
  if (!s) return el('div', { class: 'wz-section wz-scan' }, head, el('p', { class: 'muted small' }, wz.scanning ? 'Checking every account’s GPU, quota and running notebooks…' : 'Checks every account: free, busy (a notebook or job is already using its GPU) or unavailable (no quota, sign-in needed).'));
  if (s.error) return el('div', { class: 'wz-section wz-scan' }, head, el('p', { class: 'note warn-note' }, `The scan failed: ${s.error}`));
  const rows = s.rows || [];
  const on = new Set(rows.filter((r) => r.enabled).map((r) => r.id));
  const free = rows.filter((r) => r.state === 'free' || r.state === 'standby').map((r) => r.id);
  const count = (st) => rows.filter((r) => r.state === st).length;
  return el('div', { class: 'wz-section wz-scan' }, head,
    el('p', { class: 'muted small' }, `${count('free')} free · ${count('standby')} not started · ${count('busy')} busy · ${count('unavailable')} unavailable — checked ${new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
    el('ul', { class: 'scan-list' }, ...rows.map((r) => el('li', { class: `scan-row s-${r.state}` },
      el('input', { type: 'checkbox', 'aria-label': `Use ${r.label}`, ...(on.has(r.id) ? { checked: '' } : {}), onchange: (e) => act(null, () => wzSetEnabled(e.target.checked ? [...on, r.id] : [...on].filter((x) => x !== r.id))) }),
      el('span', { class: 'scan-prov' }, r.provider === 'kaggle' ? '🔵' : '🟠'),
      el('span', { class: 'scan-main' }, el('b', {}, r.label, r.best ? el('span', { class: 'pill ok scan-best', title: 'The next Kaggle session starts here' }, '⭐ Picked next') : ''), el('small', { class: 'muted' }, r.best && r.bestWhy ? `${r.detail} Picked because: ${r.bestWhy}.` : r.detail)),
      el('span', { class: `pill scan-state s-${r.state}` }, `${r.warm ? '⚡ ' : ''}${r.paused ? '⏸ Paused' : SCAN_LABEL[r.state]}`)))),
    rows.length
      ? el('div', { class: 'col gap-s' },
        rows.some((r) => r.paused) ? el('p', { class: 'note small m0' }, `⏸ ${rows.filter((r) => r.paused).length} busy or unavailable account${rows.filter((r) => r.paused).length > 1 ? 's were' : ' was'} paused automatically. ${((state.gpuCheck || {}).on !== false) ? `They are checked every ${(state.gpuCheck || {}).minutes || 5} min and used again as soon as they are free.` : 'Turn on automatic checks on the GPU Cloud page to bring them back by themselves.'}`) : el('p', { class: 'note small m0' }, `✓ ${free.length} free account${free.length === 1 ? '' : 's'} in use${s.best ? `; the next Kaggle session starts on ${String(s.best).replace(/^kaggle:/, '')}` : ''}.`),
        el('div', { class: 'row' }, el('button', { class: 'btn small', onclick: () => act(null, () => wzSetEnabled(rows.map((r) => r.id))) }, 'Switch all on')))
      : el('p', { class: 'muted small' }, 'No accounts yet.'),
    el('p', { class: 'muted tiny' }, 'Untick an account to switch it off yourself. Busy or unavailable accounts are paused automatically (nothing running on them is stopped) and come back once they are free. “Not started” Colab runtimes count as free: they start when you click “Run all” in Colab.'));
}

// ------------------------------------------------------------ GPU test: which GPUs really work now
const GT_LABEL = { testing: 'Testing…', free: 'Free', standby: 'Off', queued: 'Kaggle queue', full: 'Slots full', busy: 'Busy', signin: 'Sign in', unavailable: 'Unavailable', starting: 'Starting…' };
const GT_LOOK = { testing: 'busy', free: 'free', standby: 'standby', queued: 'busy', full: 'busy', busy: 'busy', signin: 'unavailable', unavailable: 'unavailable', starting: 'standby' };
const GT_ORDER = { free: 0, starting: 1, standby: 2, testing: 3, queued: 4, full: 5, busy: 6, signin: 7, unavailable: 8 };

/** Keeps earlier results for GPUs that were not part of this test. */
function wzMergeTest(rows) {
  const m = new Map((wz.gt || []).map((r) => [r.id, r]));
  for (const r of rows || []) m.set(r.id, { ...(m.get(r.id) || {}), ...r });
  return [...m.values()];
}
async function wzGpuTest(ids) {
  if (wz.gtRunning) return;
  wz.gtRunning = true;
  if (!wz.gt) {
    const last = await cc.gpusLastTest().catch(() => null);
    if (last && Array.isArray(last.rows)) wz.gt = last.rows.map((r) => (r.state === 'testing' ? { ...r, state: 'unavailable', detail: 'The last test did not finish.' } : r));
  }
  if (wz.step === 'gpus') wizardRender();
  try {
    wz.gt = wzMergeTest(await cc.gpusTest(ids && ids.length ? ids : null));
    state = await cc.state();
  } catch (e) {
    toast(`The GPU test failed: ${e.message}`, true);
  } finally {
    wz.gtRunning = false;
    if (wz.step === 'gpus' && !$('wizard').classList.contains('hidden')) wizardRender();
  }
}
/** Chat models that fit a Kaggle GPU (they stay loaded between messages). */
function wzKaggleModels() {
  const ms = typeof chatModels === 'function' ? chatModels() : [];
  const fit = ms.filter((m) => m.engine === 'gguf' && !(m.needGb > (typeof KAGGLE_GB === 'number' ? KAGGLE_GB : 29)));
  return fit.length ? fit : ms;
}
function wzGtModel() {
  const ms = wzKaggleModels();
  const want = [wz.gtModel, typeof chat !== 'undefined' && chat && chat.model, (state.setup || {}).model];
  for (const id of want) if (id && ms.some((m) => m.id === id)) return id;
  return ms[0] ? ms[0].id : null;
}
async function wzInitialize(row, btn) {
  const r = allRuntimes().find((x) => x.id === row.id);
  if (!r) return toast('That account is no longer in the app.', true);
  await act(btn, async () => {
    if (r.provider === 'kaggle') {
      const model = wzGtModel();
      await startGpu(r, model);
      Object.assign(row, { state: 'starting', detail: `Starting ${model}: the first start takes a few minutes, then replies stream at once.` });
    } else await startGpu(r);
    if (typeof setChatGpu === 'function' && typeof chat !== 'undefined' && chat) setChatGpu(r.id);
    wizardRender();
  });
}
function wzUseGpu(row) {
  if (typeof setChatGpu === 'function' && typeof chat !== 'undefined' && chat) setChatGpu(row.id);
  toast(`This chat now uses ${row.provider === 'kaggle' ? `Kaggle · ${row.label}` : `Colab · ${row.label}`}.`);
  wizardRender();
}
function gtAction(row) {
  const btn = (label, onclick, primary) => el('button', { class: `btn small${primary ? ' primary' : ''}`, onclick: (e) => onclick(e.currentTarget) }, label);
  if (row.state === 'free' && row.provider === 'kaggle' && !row.warm) return btn('▶ Initialize', (b) => wzInitialize(row, b), true);
  if (row.state === 'free') return btn('Use for chat', () => wzUseGpu(row), true);
  if (row.state === 'standby') return btn('▶ Open Colab', (b) => wzInitialize(row, b), true);
  if (row.state === 'signin' && typeof connectAccount === 'function') return btn('Sign in again', () => connectAccount(row.label));
  if (row.provider === 'kaggle' && ['full', 'queued', 'busy', 'starting'].includes(row.state) && typeof resetGpu === 'function') {
    return btn('↺ Reset & test', (b) => act(b, async () => {
      const r = allRuntimes().find((x) => x.id === row.id);
      if (!r) return;
      if (await resetGpu(r)) await wzGpuTest([row.id]);
    }));
  }
  return '';
}
function gpuTestSection() {
  const rts = allRuntimes();
  const res = new Map((wz.gt || []).map((r) => [r.id, r]));
  const rows = rts.map((r) => res.get(r.id) || { id: r.id, provider: r.provider, label: r.provider === 'kaggle' ? r.username : r.email, state: null, detail: 'Not tested yet.' })
    .sort((a, b) => (GT_ORDER[a.state] ?? 3.5) - (GT_ORDER[b.state] ?? 3.5));
  const sel = wz.gtSel || new Set(rts.map((r) => r.id));
  const shown = wz.gtOnlyFree ? rows.filter((r) => ['free', 'standby', 'starting'].includes(r.state)) : rows;
  const count = (st) => rows.filter((r) => r.state === st).length;
  const models = wzKaggleModels();
  const model = wzGtModel();
  const testBtn = Object.assign(el('button', { class: 'btn small primary', onclick: () => wzGpuTest([...sel]) }, wz.gtRunning ? 'Testing…' : sel.size === rts.length ? (wz.gt ? '↻ Test all again' : 'Test all GPUs') : `Test ${sel.size} selected`), { disabled: wz.gtRunning || !sel.size });
  return [
    el('h2', { id: 'wz-title' }, 'Test your GPUs'),
    el('p', { class: 'muted' }, 'Each GPU is tested for real: Colab by its runtime, Kaggle by starting a small test job and seeing whether Kaggle gives it a GPU (up to 2 minutes). Start a free one with ▶ Initialize.'),
    !rts.length ? el('p', { class: 'note warn-note' }, 'No GPU accounts yet: add them on the Accounts page (Settings → Accounts).') : '',
    el('div', { class: 'row wz-gt-bar' },
      testBtn,
      el('button', { class: 'btn small ghost', onclick: () => { wz.gtSel = sel.size === rts.length ? new Set() : new Set(rts.map((r) => r.id)); wizardRender(); } }, sel.size === rts.length ? 'Select none' : 'Select all'),
      el('label', { class: 'check small' }, el('input', { type: 'checkbox', ...(wz.gtOnlyFree ? { checked: '' } : {}), onchange: (e) => { wz.gtOnlyFree = e.target.checked; wizardRender(); } }), el('span', {}, 'Show only free GPUs'))),
    wz.gt ? el('p', { class: 'muted small' }, `${count('free')} free · ${count('standby')} off (Colab) · ${count('queued') + count('full')} waiting at Kaggle · ${count('busy')} busy · ${count('signin') + count('unavailable')} unavailable${count('testing') ? ` · ${count('testing')} testing…` : ''}`) : '',
    models.length ? el('label', { class: 'small wz-gt-model' }, 'Model to start on a Kaggle GPU ',
      el('select', { onchange: (e) => { wz.gtModel = e.target.value; } }, ...models.map((m) => el('option', { value: m.id, ...(m.id === model ? { selected: '' } : {}) }, `${m.id}${m.needGb ? ` · ~${m.needGb} GB` : ''}`)))) : '',
    el('ul', { class: 'scan-list' }, ...shown.map((r) => el('li', { class: `scan-row s-${GT_LOOK[r.state] || 'standby'}` },
      el('input', { type: 'checkbox', 'aria-label': `Test ${r.label}`, ...(sel.has(r.id) ? { checked: '' } : {}), onchange: (e) => { const n = new Set(sel); if (e.target.checked) n.add(r.id); else n.delete(r.id); wz.gtSel = n; wizardRender(); } }),
      el('span', { class: 'scan-prov' }, r.provider === 'kaggle' ? '🔵' : '🟠'),
      el('span', { class: 'scan-main' }, el('b', {}, `${r.provider === 'kaggle' ? 'Kaggle' : 'Colab'} · ${r.label}`), el('small', { class: 'muted' }, `${r.detail || ''}${r.hoursLeft != null ? ` · ${r.hoursLeft} h GPU left this week` : ''}`)),
      gtAction(r),
      r.state ? el('span', { class: `pill scan-state s-${GT_LOOK[r.state] || 'standby'}` }, `${r.warm ? '⚡ ' : ''}${GT_LABEL[r.state] || r.state}`) : el('span', { class: 'pill' }, 'Not tested')))),
    wz.gtOnlyFree && !shown.length ? el('p', { class: 'note small' }, wz.gtRunning ? 'Still testing…' : 'No free GPU right now. Kaggle often frees GPUs within the hour: test again later, or start Colab with “Run all”.') : '',
    el('label', { class: 'check small' }, el('input', { type: 'checkbox', ...((state.setup || {}).gpuTestOnLaunch !== false ? { checked: '' } : {}), onchange: (e) => act(null, async () => { await cc.setupSave({ gpuTestOnLaunch: e.target.checked }); state = await cc.state(); }) }), el('span', {}, 'Open this GPU test when the app starts')),
    el('p', { class: 'muted tiny' }, 'A Kaggle test job uses one of the account’s 2 GPU sessions for at most 5 minutes; only one test runs per account. Colab GPUs start only when you click “Run all” in Colab (Google’s rule).'),
  ];
}

// ------------------------------------------------------------ Discover: ranked models per agent
const pct = (x) => `${Math.round((x || 0) * 100)}`;
/** The agents that get their own models: just the General assistant when all agents share one model. */
const wzModelAgents = () => (wz.shared ? ['general'] : wz.agents || WZ_AGENT_DEFAULT);
function wzPrefs() {
  const agents = wzModelAgents();
  return Object.fromEntries(agents.map((a) => [a, wz.preference === 'mixed' ? wz.perAgent[a] || 'standard' : wz.preference === 'less' ? 'less' : 'standard']));
}
function wzDiscover(body, next) {
  const agents = wzModelAgents();
  const key = JSON.stringify([wz.provider, agents, wzPrefs()]);
  const box = el('div', { class: 'wz-disc' });
  body.replaceChildren(
    el('h2', { id: 'wz-title' }, wz.shared ? 'The model all your agents share' : wz.migration ? 'Pin the models for your agents' : 'Models for your agents'),
    wz.shared ? el('p', { class: 'note' }, '🔗 One model for all agents: only this model is downloaded and kept loaded. Chat, coding, research, writing and the supervisor all use it.') : '',
    el('p', { class: 'muted' }, `Found on Hugging Face for ${PNAME[wz.provider]} and ranked: 35% task quality · 25% speed · 20% memory · 10% compatibility · 10% reliability. Scores are estimates until a model has run on your GPU.`),
    box);
  next.textContent = wz.migration ? 'Save ✓' : 'Install & test ⚡';
  const starter = () => (wz.disc && wz.disc.agents.find((a) => a.applicable && wz.choice[a.agent] && wz.choice[a.agent].primary)) || null;
  const draw = () => {
    if (!wz.disc) return;
    box.replaceChildren(...wz.disc.agents.map((a) => {
      if (!a.applicable) return el('div', { class: 'wz-dagent na' }, el('b', {}, agentName(a.agent)), el('span', { class: 'pill' }, 'not applicable'), el('small', { class: 'muted' }, a.note));
      const ch = wz.choice[a.agent] || {};
      if (!a.candidates.length) {
        return el('div', { class: 'wz-dagent' }, el('b', {}, agentName(a.agent)), el('p', { class: 'note warn-note' }, a.needsApproval || a.note || 'No model found.'),
          a.needsApproval ? el('button', { class: 'btn small', onclick: () => { if (wz.preference === 'less') wz.preference = 'mixed'; wz.perAgent[a.agent] = 'standard'; wz.disc = null; wizardRender(); } }, 'Yes, use a standard model for this agent') : '');
      }
      const row = (c, role) => c && el('div', { class: 'wz-mrow' },
        el('span', { class: `pill ${role === 'primary' ? 'ok' : ''}` }, role),
        el('span', { class: 'wz-mname' }, el('b', {}, c.repo.split('/')[1]), el('small', { class: 'muted' }, ` ${c.repo.split('/')[0]} · ${c.quant || ''} · ${c.sizeGb} GB file · needs ~${c.needGb} GB GPU · ${c.license || 'licence?'}${c.lessRestrictive ? ' · less restrictive' : ''}`)),
        el('span', { class: 'wz-score', title: `quality ${pct(c.scores.quality)} · speed ${pct(c.scores.speed)} · memory ${pct(c.scores.memory)} · compatibility ${pct(c.scores.compat)} · reliability ${pct(c.scores.reliability)}` }, `${pct(c.total)}`, el('small', { class: 'muted' }, c.measured ? ' measured' : ' est.')),
        el('a', { class: 'link small', href: '#', onclick: (e) => { e.preventDefault(); cc.openExternal(c.card); } }, 'model card'));
      const pickSel = wz.mode === 'advanced' && a.candidates.length > 1 ? el('label', { class: 'small row' }, 'Primary: ', el('select', { onchange: (e) => {
        const p = a.candidates[Number(e.target.value)];
        const f = a.candidates.find((c) => c !== p && c.repo !== p.repo && c.needGb <= p.needGb) || a.candidates.find((c) => c !== p) || null;
        wz.choice[a.agent] = { primary: p, fallback: f };
        draw();
      } }, ...a.candidates.map((c, i) => el('option', { value: String(i), ...(ch.primary === c ? { selected: '' } : {}) }, `${c.repo} (${pct(c.total)})`)))) : '';
      return el('div', { class: 'wz-dagent' }, el('div', { class: 'row between' }, el('b', {}, agentName(a.agent)), el('span', { class: 'muted tiny' }, `${a.taskLabel} · ${a.preference === 'less' ? 'less restrictive' : 'standard'}`)), row(ch.primary, 'primary'), row(ch.fallback, 'fallback'), pickSel);
    }));
    const st = starter();
    if (st && !wz.migration) box.append(el('p', { class: 'muted small' }, `Installed now: ${wz.choice[st.agent].primary.repo.split('/')[1]} (for ${agentName(st.agent)}). The other models download the first time their agent is used.`));
    next.disabled = !st;
    if (!st) $('wz-hint').textContent = 'No model to install yet.';
  };
  if (wz.disc && wz.discFor === key) return draw();
  box.replaceChildren(el('p', { class: 'muted' }, '🔎 Searching Hugging Face, checking files, licences and sizes…'));
  next.disabled = true;
  cc.modelsDiscover({ provider: wz.provider, agents, preferences: wzPrefs() })
    .then((r) => {
      wz.disc = r;
      wz.discFor = key;
      wz.choice = {};
      for (const a of r.agents) if (a.primary) wz.choice[a.agent] = { primary: a.primary, fallback: a.fallback };
      if (wz.step === 'discover') draw();
    })
    .catch((e) => box.replaceChildren(el('p', { class: 'note warn-note' }, `Couldn't reach Hugging Face (${e.message}). Check the internet connection, then press Back and Next to try again.`)));
}

/** Pins every agent's chosen models. Returns the starter model (installed and tested now). */
async function wzPin() {
  const prefs = wzPrefs();
  let starter = null;
  for (const a of wz.disc.agents) {
    const ch = wz.choice[a.agent];
    if (!a.applicable || !ch || !ch.primary) continue;
    await cc.modelsPin({ agent: a.agent, preference: prefs[a.agent], primary: ch.primary, fallback: ch.fallback || null, provider: wz.provider });
    if (!starter || a.agent === 'general') starter = ch.primary;
  }
  // the General assistant's model is the shared one; switching off restores each agent's own pins
  await cc.modelsSetShared({ on: !!wz.shared && !!starter, model: null }).catch(() => null);
  wz.pinned = true;
  return starter && { repo: starter.repo, file: starter.file, needGb: starter.needGb, quant: starter.quant, revision: starter.revision, sha256: starter.sha256, label: starter.repo.split('/')[1] };
}

// ------------------------------------------------------------ Install & test (live progress, smoke test)
const WZ_ICON = { running: '⏳', ok: '✅', fixed: '🛠️', warn: '⚠️', error: '❌' };
function wzRenderRun() {
  wzStepsBar();
  const body = $('wz-body');
  const next = $('wz-next');
  const r = wz.result;
  const head = wz.running
    ? [el('h2', { id: 'wz-title' }, 'Setting everything up…'), el('p', { class: 'muted' }, `Connecting to ${PNAME[wz.provider] || 'your GPU'}, installing the pinned libraries, downloading the starter model to the GPU machine, loading it and running a short test. The first time can take 5–15 minutes; you can close this window, setup keeps going.`)]
    : r
      ? [el('h2', { id: 'wz-title' }, r.ok ? '🎉 All set: your AI is ready' : 'Setup finished with problems'), el('p', { class: 'muted' }, r.ok ? `${r.ready.length} account(s) passed the test${r.fixes ? `; ${r.fixes} problem(s) were fixed automatically` : ''}. Your models are pinned; the next agents load the first time you use them.` : 'Some items need your help (see ❌ / ⚠️ below). Fix them and press “Run again”. Your choices are saved.')]
      : wz.migration && wz.pinned
        ? [el('h2', { id: 'wz-title' }, '✓ Saved'), el('p', { class: 'muted' }, 'Your agents now use pinned models. Everything else stayed as it was. You can install and test the starter model now, or later from Settings.')]
        : [el('h2', { id: 'wz-title' }, 'Ready to set up')];
  const list = el('ol', { class: 'wz-run' }, ...wz.steps.map((s) => el('li', { class: `st-${s.status}` },
    el('span', { class: 'wz-st' }, WZ_ICON[s.status] || '•'),
    el('div', { class: 'grow' }, el('b', {}, s.title),
      s.status === 'running' && s.progress != null ? el('div', { class: 'meter-track wz-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(s.progress) }, el('div', { class: 'meter-fill ok', style: `width:${s.progress}%` })) : '',
      s.detail ? el('pre', { class: 'wz-detail' }, s.detail) : '', ...(s.fixes || []).map((f) => el('div', { class: 'wz-fix' }, `🛠️ Fixed: ${f}`))))));
  body.replaceChildren(...head, list);
  $('wz-back').classList.toggle('hidden', wz.running || wz.calibrateOnly);
  next.className = 'btn primary';
  if (wz.running) {
    next.textContent = 'Stop';
    next.className = 'btn danger';
  } else if (r && r.ok) next.textContent = 'Open chat 💬';
  else if (wz.migration && wz.pinned && !r) next.textContent = 'Install & test now ⚡';
  else next.textContent = r ? 'Run again ⚡' : 'Start ⚡';
  if (wz.running && list.lastElementChild) list.lastElementChild.scrollIntoView({ block: 'nearest' });
  else body.scrollTop = 0;
}

async function wizardRun(model) {
  const m = model || wz.model || (state.setup && state.setup.model ? null : null);
  if (!m) {
    wz.step = 'discover';
    return wizardRender();
  }
  wz.model = m;
  wz.running = true;
  wz.result = null;
  wz.steps = [];
  wz.step = 'run';
  wizardRender();
  wizardBanner();
  try {
    wz.result = await cc.setupCalibrate({ providers: wzProviders(), model: m });
    wz.steps = wz.result.steps;
    if (wz.result.ok && chat) chat.model = (state.setup && state.setup.model) || chat.model;
    await wzSave(wz.result.ok ? { stage: 'done' } : {});
    if ($('wizard').classList.contains('hidden')) toast(wz.result.ok ? 'Setup finished: your AI is ready.' : 'Setup finished with problems. Open the setup wizard to see them.', !wz.result.ok);
  } catch (e) {
    wz.steps.push({ id: 'err', title: 'Setup', status: 'error', detail: e.message, fixes: [] });
    wz.result = { ok: false, steps: wz.steps, ready: [], fixes: 0 };
  } finally {
    wz.running = false;
    wizardRender();
    wizardBanner();
  }
}

async function wzNext() {
  const flow = wzFlow();
  const i = flow.indexOf(wz.step);
  if (wz.step === 'run') {
    if (wz.running) {
      cc.setupCancel();
      $('wz-next').disabled = true;
      return;
    }
    if (wz.result && wz.result.ok) {
      wizardClose();
      return showPage('chat');
    }
    if (wz.calibrateOnly && !wz.model) {
      // "Continue setup" from the start page: the saved starter model
      const s = state.setup || {};
      const gm = ((state.gateway && state.gateway.models) || []).find((x) => x.id === s.model);
      if (gm) wz.model = { repo: gm.hf, file: gm.file, needGb: gm.needGb, label: gm.id };
      else {
        wz.calibrateOnly = false;
        wz.step = 'discover';
        return wizardRender();
      }
    }
    return wizardRun(wz.model);
  }
  if (wz.step === 'gpus' && wz.gpusOnly) {
    wizardClose();
    return showPage('chat');
  }
  if (wz.step === 'discover') {
    await act($('wz-next'), async () => {
      const starter = await wzPin();
      wz.model = starter;
      if (wz.migration) {
        await wzSave({ migratedAt: Date.now(), stage: 'done', done: undefined });
        wz.step = 'run';
        wizardRender();
        return;
      }
      await wzSave({ stage: 'run' });
      await wizardRun(starter);
    });
    return;
  }
  if (wz.step === 'welcome' && wz.migration && !wz.provider) wzRestore();
  wz.step = flow[i + 1];
  // migration: accounts already exist, skip that step when it is satisfied
  if (wz.migration && wz.step === 'accounts' && wzAccountsReady()) wz.step = flow[i + 2];
  await wzSave();
  wizardRender();
}

function wizardWire() {
  $('wz-close').addEventListener('click', wizardClose);
  $('wizard').addEventListener('keydown', (e) => e.key === 'Escape' && wizardClose());
  $('wz-back').addEventListener('click', () => {
    const flow = wzFlow();
    const i = flow.indexOf(wz.step);
    if (i > 0) wz.step = flow[i - 1];
    if (wz.migration && wz.step === 'accounts' && wzAccountsReady() && i > 1) wz.step = flow[i - 2];
    wizardRender();
  });
  $('wz-next').addEventListener('click', () => wzNext());
  cc.onGpuTestProgress((rows) => {
    wz.gt = wzMergeTest(rows);
    if (wz.step === 'gpus' && !$('wizard').classList.contains('hidden')) wizardRender();
  });
  cc.onSetupProgress((steps) => {
    wz.steps = steps;
    if (wz.step === 'run' && !$('wizard').classList.contains('hidden')) wzRenderRun();
  });
  cc.onState(() => {
    // accounts added in another window/step: refresh the wizard and banner
    setTimeout(() => {
      if (!$('wizard').classList.contains('hidden') && wz.step === 'accounts') wizardRender();
      wizardBanner();
    }, 0);
  });
  $('btn-calibrate').addEventListener('click', () => (wz.running ? wizardOpen() : wizardOpen({ resume: (state.setup || {}).stage && (state.setup || {}).stage !== 'done' ? state.setup.stage : null, calibrate: !!(state.setup && state.setup.model && state.setup.stage === 'done') })));
  $('btn-calibrate-later').addEventListener('click', () => act(null, async () => {
    await cc.setupDismiss();
    $('start-calibrate').classList.add('hidden');
  }));
}
wizardWire();
// app.js signals when the first state has loaded
if (window.ccReady) wizardOnLaunch();
else window.addEventListener('cc-ready', () => wizardOnLaunch(), { once: true });
