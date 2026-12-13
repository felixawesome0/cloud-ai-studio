'use strict';
// Agent team: a supervisor turns a goal into a small task graph, the agents do the tasks (independent ones at the
// same time), and the supervisor checks and combines the results.
//
//   plan      the supervisor writes tasks: {id, agent, title, instructions, deps}
//   run       tasks whose dependencies are done start, up to "active agents" at a time; model calls are limited
//             to "concurrent model requests" (agents share the loaded model, so this protects GPU memory)
//   combine   the supervisor reads every result and writes the answer, listing the files made
//
// States: queued → running → completed | failed | cancelled (waiting_for_approval while an agent asks you).
// Text tasks (thinking, research) get one retry; tasks that change things (code, files) are never retried
// automatically. Each run is saved, step by step, in <data folder>\Agents\runs.

const fs = require('fs');
const path = require('path');

const OWN_ENGINE = new Set(['vision', 'design', 'media']); // not language models: never use the shared model

class Limiter {
  constructor(n) {
    this.n = n;
    this.active = 0;
    this.queue = [];
  }
  async run(fn) {
    if (this.active >= this.n) await new Promise((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const SUPERVISOR = (agents, maxTasks) => `You are the SUPERVISOR of a team of AI agents. Split the user's goal into tasks for these agents:
${agents.map((a) => `- ${a.id}: ${a.job}`).join('\n')}

Reply with JSON only:
{"summary": "<one sentence: what the team will deliver>", "tasks": [{"id": "t1", "agent": "<agent id>", "title": "<short title>", "instructions": "<exactly what to do and deliver>", "deps": ["<ids of tasks whose results this task needs>"]}]}

Rules: 1-${maxTasks} tasks; only the agents listed; give independent tasks no deps so they run at the same time; a task that uses another's result lists it in deps; files (Word, Excel, slides, pictures, code) are made by their agents; no task for "combining" or "summarising" (you do that at the end); for a simple question use one task.`;

const parseJson = (text) => {
  const t = String(text || '').replace(/```(json)?/gi, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch (_) {
    return null;
  }
};

/** A valid task graph: known agents, known deps, no cycles, at most max tasks. */
function cleanPlan(plan, agents, max) {
  const ids = new Set(agents.map((a) => a.id));
  let tasks = (plan && Array.isArray(plan.tasks) ? plan.tasks : []).slice(0, max).map((t, i) => ({
    id: String(t.id || `t${i + 1}`).replace(/[^\w-]/g, '').slice(0, 20) || `t${i + 1}`,
    agent: ids.has(t.agent) && t.agent !== 'supervisor' ? t.agent : 'general',
    title: String(t.title || t.instructions || 'Task').slice(0, 120),
    instructions: String(t.instructions || t.title || '').slice(0, 4000),
    deps: Array.isArray(t.deps) ? t.deps.map(String) : [],
  }));
  const seen = new Set();
  tasks = tasks.filter((t) => !seen.has(t.id) && seen.add(t.id));
  const known = new Set(tasks.map((t) => t.id));
  for (const t of tasks) t.deps = [...new Set(t.deps.filter((d) => known.has(d) && d !== t.id))];
  // break cycles: a dep must come earlier in the list
  const order = new Map(tasks.map((t, i) => [t.id, i]));
  for (const t of tasks) t.deps = t.deps.filter((d) => order.get(d) < order.get(t.id));
  return tasks;
}

class Team {
  /**
   * @param {object} d
   * @param {import('./agentRegistry').AgentRegistry} d.registry
   * @param {(messages, o:{model, maxTokens}) => Promise<string>} d.complete
   * @param {(question) => Promise<{context:string, sources:object[]}>} d.research
   * @param {(o, onProgress) => Promise<{status, result, id?}>} d.runAgent
   * @param {(id) => void} [d.stopAgent]
   * @param {(o:{kind, brief, source, model}) => Promise<string>} d.makeDesign     returns the file
   * @param {(o:{prompt, source, model}) => Promise<string>} d.makeSheet          returns the file
   * @param {(images, question) => Promise<string>} [d.vision]
   * @param {(prompt) => Promise<string>} [d.image]                               returns the file
   * @param {import('./workspace').Workspaces} d.workspaces
   * @param {() => string} d.runsDir
   */
  constructor(d) {
    this.d = d;
    this.runs = new Map();
  }

  save(run) {
    try {
      fs.mkdirSync(this.d.runsDir(), { recursive: true });
      fs.writeFileSync(path.join(this.d.runsDir(), `${run.id}.json`), JSON.stringify(this.public(run), null, 1));
    } catch (_) {
      /* the run still goes on */
    }
  }

  public(run) {
    return { id: run.id, chatId: run.chatId, goal: run.goal, model: run.model, state: run.state, summary: run.summary || '', created: run.created, finished: run.finished || null, answer: run.answer || null, files: run.files || [], tasks: run.tasks.map((t) => ({ id: t.id, agent: t.agent, title: t.title, deps: t.deps, state: t.state, started: t.started || null, finished: t.finished || null, output: t.output ? String(t.output).slice(0, 4000) : '', files: t.files || [], error: t.error || null, tries: t.tries || 0 })) };
  }

  list() {
    let saved = [];
    try {
      saved = fs.readdirSync(this.d.runsDir()).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(this.d.runsDir(), n), 'utf8')));
    } catch (_) {
      saved = [];
    }
    const live = [...this.runs.values()].map((r) => this.public(r));
    const ids = new Set(live.map((r) => r.id));
    return [...live, ...saved.filter((r) => !ids.has(r.id))].sort((a, b) => b.created - a.created).slice(0, 50);
  }

  cancel(id) {
    const run = this.runs.get(id);
    if (!run || ['completed', 'failed', 'cancelled'].includes(run.state)) return false;
    run.cancelled = true;
    for (const t of run.tasks) {
      if (t.state === 'queued') t.state = 'cancelled';
      if (t.state === 'running' && t.agentTask && this.d.stopAgent) this.d.stopAgent(t.agentTask);
    }
    this.save(run);
    return true;
  }

  /**
   * Runs a goal with the team. Progress shows as steps in the chat (one per task).
   * @param {{chatId, title, goal, model, images?: string[]}} o
   */
  async run(o) {
    const reg = this.d.registry;
    const limits = reg.limits();
    const agents = reg.enabled();
    const ws = this.d.workspaces;
    const dir = ws.dirFor(o.chatId, o.title);
    const run = { id: `run${Date.now().toString(36)}`, chatId: o.chatId, goal: String(o.goal), model: o.model, state: 'planning', created: Date.now(), tasks: [], files: [] };
    this.runs.set(run.id, run);
    const wt = ws.task(o.chatId, `Agent team: ${String(o.goal).slice(0, 70)}`);
    wt.dir = dir;
    const infer = new Limiter(limits.inference);
    // "All agents share one model": every text agent uses the shared model (one download, one loaded engine);
    // vision / design / media keep their own engines
    const shared = this.d.sharedModel ? this.d.sharedModel() : null;
    const modelFor = (agentId) => (shared && !OWN_ENGINE.has(agentId) ? shared : null) || (reg.get(agentId) || {}).model || o.model;
    const ask = (messages, maxTokens, agentId) => infer.run(() => this.d.complete(messages, { model: modelFor(agentId), maxTokens }));

    // ---- plan
    const sp = ws.step(wt, '🧭 Supervisor: planning the work', '', 'running');
    this.save(run);
    let plan = parseJson(await ask([{ role: 'system', content: SUPERVISOR(agents, limits.maxTasks) }, { role: 'user', content: `Goal: ${o.goal}${o.images && o.images.length ? `\n(The user attached ${o.images.length} picture(s); the vision agent can read them.)` : ''}` }], 1500, 'supervisor'));
    let tasks = cleanPlan(plan, agents, limits.maxTasks);
    if (!tasks.length) tasks = [{ id: 't1', agent: 'general', title: 'Answer', instructions: o.goal, deps: [] }];
    run.summary = String((plan && plan.summary) || '').slice(0, 300);
    run.tasks = tasks.map((t) => ({ ...t, state: 'queued', tries: 0 }));
    const byId = new Map(run.tasks.map((t) => [t.id, t]));
    Object.assign(sp, { kind: 'tool', title: `🧭 Supervisor: ${run.tasks.length} task(s) for ${new Set(run.tasks.map((t) => t.agent)).size} agent(s)`, detail: run.tasks.map((t) => `${t.id} · ${(reg.get(t.agent) || {}).name || t.agent}: ${t.title}${t.deps.length ? `  (after ${t.deps.join(', ')})` : ''}`).join('\n') });
    ws.push(wt);
    run.state = 'running';
    this.save(run);

    // one chat step per task
    const stepOf = new Map();
    for (const t of run.tasks) {
      const r = reg.get(t.agent) || { icon: '•', name: t.agent };
      stepOf.set(t.id, ws.step(wt, `${r.icon} ${r.name}: ${t.title}`, t.deps.length ? `waits for ${t.deps.join(', ')}` : 'queued', 'pending'));
    }
    const setStep = (t, kind, detail) => {
      const s = stepOf.get(t.id);
      Object.assign(s, { kind, ...(detail != null ? { detail: String(detail).slice(0, 1500) } : {}) });
      ws.push(wt);
    };

    // ---- run the graph
    const execTask = async (t) => {
      const role = reg.get(t.agent) || reg.get('general');
      const inputs = t.deps.map((d) => byId.get(d)).filter(Boolean).map((d) => `### Result of ${d.id} (${d.title})\n${String(d.output || '').slice(0, 6000)}${d.files && d.files.length ? `\nFiles: ${d.files.join(', ')}` : ''}`).join('\n\n');
      const brief = `${t.instructions}\n\nThe overall goal: ${o.goal}${inputs ? `\n\nWhat the other agents found / made:\n${inputs}` : ''}`;
      const timeoutMs = limits.taskMinutes * 60_000;
      const work = (async () => {
        switch (role.runner) {
          case 'research': {
            setStep(t, 'running', 'Searching the web');
            const r = await this.d.research(`${t.instructions}`);
            const text = await ask([{ role: 'system', content: 'You are a research agent. Answer from the sources given, cite them as [n], note disagreements, and say what is uncertain.' }, { role: 'user', content: `${brief}\n\nSources:\n${r.context || '(no web results)'}` }], 1500, t.agent);
            return { output: `${text}\n\nSources:\n${(r.sources || []).map((s) => `[${s.n}] ${s.title} — ${s.url}`).join('\n')}` };
          }
          case 'agent': {
            setStep(t, 'running', 'Working in the workspace');
            const r = await this.d.runAgent({ goal: brief, context: `You are the ${role.name} agent of a team. Your job: ${role.job}`, chatId: o.chatId, title: o.title, model: modelFor(t.agent), maxSteps: role.maxSteps }, (line, id) => {
              if (id) t.agentTask = id;
              setStep(t, /Waiting for your OK/.test(line) ? 'waiting' : 'running', line);
              t.state = /Waiting for your OK/.test(line) ? 'waiting_for_approval' : 'running';
            });
            if (r.status !== 'done') throw new Error(r.result || `The ${role.name} agent ${r.status}.`);
            return { output: r.result || '', files: r.files || [] };
          }
          case 'document':
          case 'presentation':
          case 'graphic': {
            setStep(t, 'running', 'Writing and laying it out');
            const kind = role.runner === 'document' ? 'doc' : role.runner === 'presentation' ? 'deck' : 'graphic';
            const file = await this.d.makeDesign({ kind, brief: brief.slice(0, 6000), source: inputs.slice(0, 20000), model: modelFor(t.agent) });
            return { output: `Made ${path.basename(file)}.`, files: [file] };
          }
          case 'spreadsheet': {
            setStep(t, 'running', 'Building the workbook');
            const file = await this.d.makeSheet({ prompt: brief.slice(0, 6000), source: inputs.slice(0, 20000), model: modelFor(t.agent) });
            return { output: `Made ${path.basename(file)}.`, files: [file] };
          }
          case 'vision': {
            if (!o.images || !o.images.length || !this.d.vision) return { output: 'No picture was attached, so there was nothing to read.' };
            setStep(t, 'running', 'Reading the pictures');
            return { output: await this.d.vision(o.images, t.instructions) };
          }
          case 'image': {
            if (!this.d.image) throw new Error('Image generation is not available.');
            setStep(t, 'running', 'Generating on a GPU');
            const file = await this.d.image(t.instructions);
            return { output: `Made ${path.basename(file)}.`, files: [file] };
          }
          default: {
            setStep(t, 'running', 'Thinking');
            return { output: await ask([{ role: 'system', content: `You are the ${role.name} agent of a team. ${role.job} Deliver exactly what the task asks.` }, { role: 'user', content: brief }], 1800, t.agent) };
          }
        }
      })();
      let timer;
      const timeout = new Promise((_, rej) => (timer = setTimeout(() => rej(new Error(`took longer than ${limits.taskMinutes} min`)), timeoutMs)));
      try {
        return await Promise.race([work, timeout]);
      } finally {
        clearTimeout(timer);
      }
    };

    await new Promise((resolve) => {
      let active = 0;
      const pump = () => {
        if (run.cancelled) {
          if (!active) resolve();
          return;
        }
        // tasks whose deps failed cannot run
        for (const t of run.tasks) if (t.state === 'queued' && t.deps.some((d) => ['failed', 'cancelled'].includes(byId.get(d).state))) {
          t.state = 'cancelled';
          t.error = 'a task it needed did not finish';
          setStep(t, 'denied', `Skipped: ${t.error}`);
        }
        const ready = run.tasks.filter((t) => t.state === 'queued' && t.deps.every((d) => byId.get(d).state === 'completed'));
        if (!ready.length && !active) return resolve();
        for (const t of ready) {
          if (active >= limits.activeAgents) break;
          active++;
          t.state = 'running';
          t.started = Date.now();
          t.tries++;
          setStep(t, 'running', 'Starting');
          this.save(run);
          execTask(t)
            .then((r) => {
              t.output = r.output;
              t.files = r.files || [];
              t.state = 'completed';
              setStep(t, 'tool', `${String(r.output || '').slice(0, 600)}${t.files.length ? `\n${t.files.map((f) => path.basename(f)).join(', ')}` : ''}`);
            })
            .catch((e) => {
              const role = reg.get(t.agent) || {};
              const safe = ['think', 'research'].includes(role.runner); // no side effects: one more try
              if (safe && t.tries < 2 && !run.cancelled) {
                t.state = 'queued';
                setStep(t, 'running', `Retrying (${e.message})`);
              } else {
                t.state = run.cancelled ? 'cancelled' : 'failed';
                t.error = e.message;
                setStep(t, 'error', e.message);
              }
            })
            .finally(() => {
              t.finished = Date.now();
              active--;
              this.save(run);
              pump();
            });
        }
      };
      pump();
    });

    // ---- combine
    run.files = run.tasks.flatMap((t) => t.files || []);
    if (run.cancelled) {
      run.state = 'cancelled';
      wt.status = 'error';
      ws.step(wt, '■ Stopped', '', 'denied');
    } else {
      const cs = ws.step(wt, '🧭 Supervisor: checking and combining the results', '', 'running');
      const results = run.tasks.map((t) => `## ${t.id} · ${t.agent} · ${t.state}\n${t.title}\n${t.state === 'completed' ? String(t.output || '').slice(0, 5000) : `Not done: ${t.error || t.state}`}${t.files && t.files.length ? `\nFiles: ${t.files.map((f) => path.basename(f)).join(', ')}` : ''}`).join('\n\n');
      run.answer = await ask([
        { role: 'system', content: 'You are the SUPERVISOR. Check the agents\' results against the goal, then write the final answer for the user: the result itself (not a description of the process), the files made (by name), and anything that failed or still needs the user. Be concise and well organised.' },
        { role: 'user', content: `Goal: ${o.goal}\n\nResults:\n${results}` },
      ], 2500, 'supervisor').catch((e) => `The team finished, but combining the results failed: ${e.message}\n\n${results.slice(0, 6000)}`);
      const failed = run.tasks.filter((t) => t.state !== 'completed').length;
      run.state = failed === run.tasks.length ? 'failed' : 'completed';
      Object.assign(cs, { kind: failed ? 'denied' : 'ok', title: `🧭 Supervisor: done — ${run.tasks.length - failed} of ${run.tasks.length} task(s) completed`, detail: '' });
      wt.status = 'done';
    }
    run.finished = Date.now();
    wt.finished = Date.now();
    ws.push(wt);
    this.save(run);
    this.runs.delete(run.id);
    return { ...this.public(run), taskId: wt.id };
  }
}

module.exports = { Team, Limiter, cleanPlan, SUPERVISOR, parseJson };
