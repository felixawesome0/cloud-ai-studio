'use strict';
/* global chat, $, saveChats */
// Modes (Cloud AI Studio plan §08): one assistant, different budgets and routing — not different apps.
//   Auto           the assistant decides (default)
//   Instant        fastest answer: Auto model leans on speed and what is already loaded, no thinking
//   Thinking       reasons first (thinking on), Auto model leans on quality
//   Deep Research  searches the web and cites sources, quality-first model
//   Agent          does a task on this PC with the tools you allowed (asks first)
//   Swarm          a supervisor splits the goal over a team of agents
//   Creative       freer, more varied writing (higher temperature)
// The mode is kept per chat. It lives in the same menu as "make an image / video / app".

const CAS_MODES = {
  auto: { label: 'Auto', hint: 'Ask anything or create a project…' },
  instant: { label: 'Instant', hint: 'Quick question? You get the fastest answer…' },
  thinking: { label: 'Thinking', hint: 'Ask something hard: it reasons it through first…' },
  research: { label: 'Deep Research', hint: 'What should I research? I search the web and cite sources…' },
  agent: { label: 'Agent', hint: 'Give it a task on this PC, e.g. “sort my Downloads folder by type”…' },
  swarm: { label: 'Swarm', hint: 'Describe a big goal: a team of agents splits it up and works on it together…' },
  creative: { label: 'Creative', hint: 'A story, a poem, names, ideas…' },
};

/** The chat's mode ('auto' when none). */
function casMode() {
  const m = chat && chat.casMode;
  return CAS_MODES[m] ? m : 'auto';
}

/** Sets the chat's mode (Agent also switches the composer to PC tasks). */
function setCasMode(m) {
  if (!chat) return;
  chat.casMode = CAS_MODES[m] ? m : 'auto';
  if (typeof saveChats === 'function') saveChats();
}

/**
 * What the mode changes for one message: the intent (Swarm → agent team, Deep Research → web), the request
 * settings (Thinking → thinking on, Creative → temperature 1 / top-p 0.95) and the Auto-model preference.
 * Commands ("/image …") always win.
 */
function applyCasMode(intent, req = {}) {
  const m = casMode();
  const out = { intent, temperature: req.temperature, sampling: { ...(req.sampling || {}) }, studio: false };
  if (intent && intent.command) return out;
  if (m === 'swarm' && intent && ['chat', 'crew', 'design', 'sheet', 'writing', 'app'].includes(intent.kind)) {
    out.intent = { kind: 'team', reason: 'Swarm mode' };
    out.studio = true;
  }
  if (m === 'research' && intent && intent.kind === 'chat') out.intent = { ...intent, web: true };
  if (m === 'thinking') out.sampling.thinking = true;
  if (m === 'instant') delete out.sampling.thinking;
  if (m === 'creative') {
    out.temperature = Math.max(1, Number(req.temperature) || 0);
    if (out.sampling.top_p == null) out.sampling.top_p = 0.95;
  }
  return out;
}

/**
 * The top bar's cloud light, from the app state (plan §04 state machine, in plain words):
 *   ready    a model is loaded on a GPU, or a Colab runtime with a GPU is online
 *   standby  Kaggle accounts are free: the first message starts a GPU session (a few minutes)
 *   starting a GPU session is starting / downloading / loading a model
 *   offline  no account can run anything now (none added, all paused, switched off or out of quota)
 * @returns {{tone: 'ok'|'standby'|'run'|'err', text: string, title: string}}
 */
function cloudStatus(st) {
  const s = st || {};
  const g = (s.accounts || []).filter((a) => !['disabled', 'paused'].includes(a.health));
  const k = (s.kaggle || []).filter((a) => !['disabled', 'paused', 'exhausted'].includes(a.health) && a.status !== 'invalid');
  const eng = ((s.live && s.live.engines) || []);
  const readyEng = eng.find((e) => e.state === 'ready');
  const startEng = eng.find((e) => e.state === 'starting');
  const colabOn = g.find((a) => (a.health === 'ready' || a.health === 'busy') && a.heartbeat && a.heartbeat.gpu);
  const who = (e) => `Kaggle · ${e.username}`;
  if (readyEng) return { tone: 'ok', text: 'Cloud ready', title: `${String(readyEng.model || '').split('/').pop().replace(/\.gguf$/i, '')} is loaded on ${who(readyEng)}: replies start at once.` };
  if (colabOn) return { tone: 'ok', text: 'Cloud ready', title: `Colab runtime online with a ${colabOn.heartbeat.gpu} (${colabOn.email}).` };
  if (startEng) return { tone: 'run', text: 'Starting GPU…', title: `${who(startEng)}: ${startEng.stage || 'starting'}` };
  if (k.length) return { tone: 'standby', text: 'Cloud on standby', title: `${k.length} Kaggle account${k.length > 1 ? 's' : ''} free: your first message starts a GPU session (a few minutes), then replies are fast.` };
  if (g.length) return { tone: 'standby', text: 'Colab not started', title: 'Open your Colab notebook and click “Run all” to start the GPU (Google requires this once per session).' };
  const total = (s.accounts || []).length + (s.kaggle || []).length;
  return { tone: 'err', text: total ? 'No free GPU' : 'Cloud offline', title: total ? 'Every account is busy, out of quota, paused or switched off. They are checked again every few minutes (GPU Cloud).' : 'Add a Kaggle or Google account to run models (Settings → Accounts).' };
}

if (typeof module !== 'undefined') module.exports = { CAS_MODES, applyCasMode, casMode, setCasMode, cloudStatus };
