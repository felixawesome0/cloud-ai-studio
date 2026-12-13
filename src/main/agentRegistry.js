'use strict';
// Agent registry: agents are configurations, not running models. Every agent shares the loaded model(s);
// what differs is its job, its tools, its permissions and its limits. You can switch agents off, give one a
// preferred model, and set limits on the Agents page.

const ROLES = [
  { id: 'supervisor', name: 'Supervisor', icon: '🧭', job: 'Plans the work, hands parts to the other agents, checks and combines the results.', needs: [], tools: [], runner: 'think', locked: true },
  { id: 'general', name: 'General assistant', icon: '💬', job: 'Answers, explains and writes text.', needs: [], tools: [], runner: 'think' },
  { id: 'research', name: 'Research', icon: '🔎', job: 'Searches the web, compares sources and writes findings with citations.', needs: [], tools: ['web_search', 'web_fetch'], runner: 'research' },
  { id: 'coding', name: 'Coding', icon: '💻', job: 'Reads and writes code in the workspace, runs it, debugs and tests.', needs: ['code'], tools: ['list_dir', 'read_file', 'write_file', 'run_script', 'run_command', 'install_package', 'build_project'], runner: 'agent' },
  { id: 'browser', name: 'Browser', icon: '🌐', job: 'Opens web pages and pulls out the information asked for.', needs: [], tools: ['web_search', 'web_fetch'], runner: 'agent' },
  { id: 'document', name: 'Document', icon: '📘', job: 'Writes Word documents and reports.', needs: [], tools: [], runner: 'document' },
  { id: 'spreadsheet', name: 'Spreadsheet', icon: '📗', job: 'Builds Excel workbooks with formulas, totals and analysis.', needs: [], tools: [], runner: 'spreadsheet' },
  { id: 'presentation', name: 'Presentation', icon: '📊', job: 'Makes slide decks with an editable layout.', needs: [], tools: [], runner: 'presentation' },
  { id: 'vision', name: 'Vision', icon: '👁', job: 'Reads pictures and screenshots you attached.', needs: ['vision'], tools: [], runner: 'vision' },
  { id: 'design', name: 'Design', icon: '🎨', job: 'Makes visual concepts: posters, social graphics, logos.', needs: [], tools: [], runner: 'graphic' },
  { id: 'media', name: 'Media', icon: '🖼', job: 'Generates pictures on your GPU accounts.', needs: [], tools: [], runner: 'image' },
  { id: 'automation', name: 'Automation', icon: '⚙️', job: 'Writes and runs scripts that do repetitive work on files in the workspace.', needs: [], tools: ['list_dir', 'read_file', 'write_file', 'run_script', 'extract_archive', 'create_archive'], runner: 'agent' },
];

const LIMITS = { activeAgents: 3, inference: 2, maxTasks: 8, taskMinutes: 25 };

const clampInt = (v, lo, hi, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
};

class AgentRegistry {
  /** @param {{get,set}} settings  keeps settings.agentsCfg */
  constructor(settings) {
    this.settings = settings;
  }

  get cfg() {
    const c = this.settings.get('agentsCfg') || {};
    return { roles: c.roles || {}, limits: c.limits || {} };
  }

  /** Every agent with your settings applied. */
  list() {
    const c = this.cfg;
    return ROLES.map((r) => {
      const o = c.roles[r.id] || {};
      return { ...r, enabled: r.locked ? true : o.enabled !== false, model: o.model || null, maxSteps: clampInt(o.maxSteps, 3, 60, r.runner === 'agent' ? 25 : 1), approveWrites: true };
    });
  }

  get(id) {
    return this.list().find((r) => r.id === id) || null;
  }

  enabled() {
    return this.list().filter((r) => r.enabled);
  }

  limits() {
    const l = this.cfg.limits;
    return {
      activeAgents: clampInt(l.activeAgents, 1, 6, LIMITS.activeAgents),
      inference: clampInt(l.inference, 1, 4, LIMITS.inference),
      maxTasks: clampInt(l.maxTasks, 2, 12, LIMITS.maxTasks),
      taskMinutes: clampInt(l.taskMinutes, 3, 120, LIMITS.taskMinutes),
    };
  }

  /** Changes one agent ({enabled, model, maxSteps}) or the limits ({limits: {...}}). */
  set(patch) {
    const c = this.cfg;
    const p = patch || {};
    if (p.limits) c.limits = { ...c.limits, ...p.limits };
    if (p.id) {
      const r = ROLES.find((x) => x.id === p.id);
      if (!r) throw new Error('Unknown agent.');
      const o = { ...(c.roles[p.id] || {}) };
      if (typeof p.enabled === 'boolean' && !r.locked) o.enabled = p.enabled;
      if (p.model !== undefined) o.model = p.model ? String(p.model).slice(0, 200) : null;
      if (p.maxSteps !== undefined) o.maxSteps = clampInt(p.maxSteps, 3, 60, 25);
      c.roles[p.id] = o;
    }
    this.settings.set({ agentsCfg: c });
    return { agents: this.list(), limits: this.limits() };
  }
}

module.exports = { AgentRegistry, ROLES, LIMITS };
