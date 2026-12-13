'use strict';
// Model registry: the models each agent uses, pinned so they don't change behind your back.
//   per agent:   preference (standard / less), primary and fallback model, when and how they were chosen
//   per model:   repository, exact revision (commit), file, SHA-256, size, quantization, licence, engine
//   measured:    real speed on your GPUs (tokens/s), kept apart from estimates
//   catalog:     the last discovery results (metadata only, never weights), refreshed weekly
// Newer or better models are only suggested ("upgrade available"); nothing is switched without your OK.

const ENGINE = 'llama.cpp (llama-cpp-python, CUDA)';
const WEEK = 7 * 24 * 3600_000;

/** Router task → the agent whose pinned model serves it. */
const TASK_AGENT = { chat: 'general', long: 'general', code: 'coding', reasoning: 'supervisor' };

const pinOf = (c) =>
  c && {
    repo: String(c.repo),
    file: String(c.file),
    revision: c.revision ? String(c.revision) : null,
    sha256: c.sha256 ? String(c.sha256) : null,
    quant: c.quant || null,
    needGb: c.needGb || null,
    sizeGb: c.sizeGb || null,
    license: c.license || null,
    lessRestrictive: !!c.lessRestrictive,
    score: c.total != null ? c.total : null,
    engine: ENGINE,
  };

class ModelRegistry {
  /** @param {{get,set}} settings  keeps settings.modelPins */
  constructor(settings, { now = () => Date.now() } = {}) {
    this.settings = settings;
    this.now = now;
  }

  get data() {
    const d = this.settings.get('modelPins') || {};
    return { agents: d.agents || {}, measurements: d.measurements || {}, catalog: d.catalog || null, upgrades: d.upgrades || {} };
  }

  save(d) {
    this.settings.set({ modelPins: d });
  }

  /** Every agent's pin. */
  pins() {
    return this.data.agents;
  }

  get(agent) {
    return this.data.agents[agent] || null;
  }

  /** Pins an agent's models (from a discovery result the user approved). */
  pin(agent, { preference, primary, fallback, provider }) {
    const d = this.data;
    d.agents[agent] = { preference: preference === 'less' ? 'less' : 'standard', primary: pinOf(primary), fallback: pinOf(fallback), provider: provider || null, pinnedAt: this.now() };
    delete d.upgrades[agent];
    this.save(d);
    return d.agents[agent];
  }

  unpin(agent) {
    const d = this.data;
    delete d.agents[agent];
    delete d.upgrades[agent];
    this.save(d);
  }

  /** Preference of an agent ('standard' when never chosen). */
  preferenceOf(agent) {
    const p = this.get(agent);
    return p ? p.preference : 'standard';
  }

  /** A real run's speed: replaces the estimate in rankings from now on. */
  record(repo, file, { tps = null, ms = null, account = null } = {}) {
    if (!repo || !file || !(tps > 0)) return;
    const d = this.data;
    d.measurements[`${repo}::${file}`] = { tps: Math.round(tps * 10) / 10, ms, account, at: this.now() };
    this.save(d);
  }

  measured(repo, file) {
    return this.data.measurements[`${repo}::${file}`] || null;
  }

  catalog() {
    return this.data.catalog;
  }

  catalogStale() {
    const c = this.catalog();
    return !c || this.now() - (c.at || 0) > WEEK;
  }

  /** Stores fresh discovery results and notes better models for pinned agents (suggestions only). */
  setCatalog(result) {
    const d = this.data;
    d.catalog = { at: this.now(), provider: result.provider, agents: result.agents.map((a) => ({ agent: a.agent, primary: a.primary ? pinOf(a.primary) : null })) };
    for (const a of result.agents) {
      const pin = d.agents[a.agent];
      if (!pin || !pin.primary || !a.primary) continue;
      const same = a.primary.repo === pin.primary.repo && a.primary.file === pin.primary.file;
      if (!same && a.preference === pin.preference && (a.primary.total || 0) > (pin.primary.score || 0) + 0.05) d.upgrades[a.agent] = { to: pinOf(a.primary), at: this.now() };
      else delete d.upgrades[a.agent];
    }
    this.save(d);
    return d.upgrades;
  }

  upgrades() {
    return this.data.upgrades;
  }

  /** The agent that serves a router task ('chat' → general assistant, 'code' → coding …). */
  agentForTask(task) {
    return TASK_AGENT[task] || 'general';
  }
}

module.exports = { ModelRegistry, pinOf, TASK_AGENT, ENGINE, WEEK };
