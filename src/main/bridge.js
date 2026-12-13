'use strict';
// Talks to the bridge notebook through a small job queue in the user's Drive:
//
//   My Drive/Colab Connect/
//     Colab Connect Bridge.ipynb   <- the user runs this in Colab
//     heartbeat.json               <- bridge writes runtime status every ~10 s
//     jobs/
//       job_<id>.json              <- app writes job (code, requirements, inputs); property ccState=queued
//       result_<id>.json           <- app creates it empty, bridge overwrites with log/status/outputs
//       in_<id>_<name>             <- input files uploaded by the app
//
// Every file is created by this app, so the narrow drive.file permission is enough.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { FOLDER_MIME } = require('./drive');
const { buildBridgeNotebook, colabUrl, BRIDGE_VERSION, COLAB_MIME } = require('./notebook');

const ONLINE_WINDOW_MS = 45_000;
const TERMINAL = new Set(['done', 'error', 'cancelled']);

function newJobId() {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function safeName(name) {
  const base = String(name).split(/[\\/]/).filter((p) => p && p !== '.' && p !== '..');
  return base.map((p) => p.replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 120)).join(path.sep) || 'file';
}

/** Moves the v1.0 single `settings.bridge` into the per-account `settings.bridges` map. */
function migrateBridgeSettings(settings) {
  const old = settings.get('bridge');
  const bridges = { ...(settings.get('bridges') || {}) };
  if (old && old.owner && !bridges[old.owner]) bridges[old.owner] = old;
  if (old !== null || !settings.get('bridges')) settings.set({ bridge: null, bridges });
}

/** One Bridge per Google account: each account has its own Drive folder, notebook and Colab runtime. */
class Bridge {
  /**
   * @param {import('./drive').Drive} drive  authorised as `email`
   * @param {import('./config').JsonStore} settings  holds settings.bridges[email]
   * @param {string} email
   */
  constructor(drive, settings, email) {
    this.drive = drive;
    this.settings = settings;
    this.email = email;
  }

  get info() {
    const b = (this.settings.get('bridges') || {})[this.email];
    if (!b) return null;
    return { ...b, notebookUrl: colabUrl(b.notebookId), folderUrl: `https://drive.google.com/drive/folders/${b.folderId}`, outdated: b.version !== BRIDGE_VERSION };
  }

  save(b) {
    this.settings.set({ bridges: { ...(this.settings.get('bridges') || {}), [this.email]: b } });
  }

  /** Creates (or repairs) the Drive folder, heartbeat file and bridge notebook. */
  async setup() {
    const owner = this.email;
    if (!owner) throw new Error('Connect your Google account first.');
    const prev = (this.settings.get('bridges') || {})[owner];
    const b = prev ? { ...prev } : { owner };
    const d = this.drive;

    if (!(await d.exists(b.folderId))) {
      b.folderId = (await d.createFolder('Colab Connect')).id;
      b.jobsFolderId = b.heartbeatId = b.notebookId = null;
    }
    if (!(await d.exists(b.jobsFolderId))) b.jobsFolderId = (await d.createFolder('jobs', b.folderId)).id;
    if (!(await d.exists(b.heartbeatId))) {
      b.heartbeatId = (await d.createFile({ name: 'heartbeat.json', parents: [b.folderId], mimeType: 'application/json' }, { state: 'never' })).id;
    }
    const nb = JSON.stringify(buildBridgeNotebook(b), null, 1);
    if (await d.exists(b.notebookId)) {
      await d.updateContent(b.notebookId, nb, COLAB_MIME);
    } else {
      b.notebookId = (await d.createFile({ name: 'Colab Connect Bridge.ipynb', parents: [b.folderId], mimeType: COLAB_MIME }, nb, COLAB_MIME)).id;
    }
    b.version = BRIDGE_VERSION;
    b.createdAt = b.createdAt || Date.now();
    this.save(b);
    return this.info;
  }

  forget() {
    const all = { ...(this.settings.get('bridges') || {}) };
    delete all[this.email];
    this.settings.set({ bridges: all });
  }

  async heartbeat() {
    const b = this.info;
    if (!b) return { state: 'not_setup' };
    let hb;
    try {
      hb = await this.drive.downloadJson(b.heartbeatId);
    } catch (e) {
      if (e.status === 404) return { state: 'missing' };
      throw e;
    }
    const ageMs = hb.ts ? Date.now() - hb.ts * 1000 : Infinity;
    const online = hb.state === 'online' && ageMs < ONLINE_WINDOW_MS;
    return { ...hb, ageMs: Number.isFinite(ageMs) ? ageMs : null, online, state: online ? 'online' : hb.state === 'never' ? 'never' : 'offline' };
  }

  /**
   * @param {{title:string, code:string, requirements:string[], inputs:string[], fresh:boolean, template?:string}} spec
   */
  async submit(spec, id = newJobId()) {
    const b = this.info;
    if (!b) throw new Error(`Set up the Colab bridge for ${this.email} first (Colab runtime page).`);
    if (!spec.code || !spec.code.trim()) throw new Error('There is no code to run.');
    const d = this.drive;

    const inputs = [];
    for (const p of spec.inputs || []) {
      const name = path.basename(p);
      const f = await d.createFile({ name: `in_${id}_${name}`, parents: [b.jobsFolderId] }, fs.readFileSync(p), 'application/octet-stream');
      inputs.push({ id: f.id, name });
    }
    const result = await d.createFile({ name: `result_${id}.json`, parents: [b.jobsFolderId], mimeType: 'application/json' }, { id, status: 'queued' });
    const job = {
      id,
      title: spec.title || 'Untitled job',
      code: spec.code,
      requirements: spec.requirements || [],
      inputs,
      fresh: !!spec.fresh,
      result_file_id: result.id,
      created_at: Date.now() / 1000,
      cancel: false,
    };
    const jobFile = await d.createFile(
      { name: `job_${id}.json`, parents: [b.jobsFolderId], mimeType: 'application/json', properties: { ccState: 'queued', ccJob: id } },
      job
    );
    return {
      id,
      account: this.email,
      title: job.title,
      template: spec.template || null,
      status: 'queued',
      createdAt: Date.now(),
      code: spec.code,
      requirements: job.requirements,
      inputs: inputs.map((i) => i.name),
      inputPaths: [...(spec.inputs || [])], // kept so the job can be re-sent to another account
      fresh: job.fresh,
      source: spec.source || { type: 'user' },
      drive: { job: jobFile.id, result: result.id, inputs: inputs.map((i) => i.id) },
    };
  }

  async poll(record) {
    return this.drive.downloadJson(record.drive.result);
  }

  /**
   * Sends the runtime a control request (bridge 1.7+):
   *   'stop'    clears the GPU and shuts the Colab runtime down (frees the GPU and its quota)
   *   'release' restarts the Python worker: loaded models and a hung job leave GPU memory
   */
  async control(action) {
    if (!['stop', 'release'].includes(action)) throw new Error('Unknown runtime control.');
    const b = this.info;
    if (!b) throw new Error(`The Colab bridge for ${this.email} is not set up.`);
    const id = newJobId();
    await this.drive.createFile(
      { name: `ctl_${id}.json`, parents: [b.jobsFolderId], mimeType: 'application/json', properties: { ccState: 'control', ccJob: id } },
      { id, action, created_at: Date.now() / 1000 }
    );
    return { id, outdated: b.outdated };
  }

  async cancel(record) {
    const d = this.drive;
    const job = await d.downloadJson(record.drive.job);
    job.cancel = true;
    await d.updateContent(record.drive.job, job);
    if (record.status === 'queued') {
      // Not picked up yet: withdraw it so the bridge never starts it.
      await d.updateMetadata(record.drive.job, { properties: { ccState: 'cancelled' } });
      await d.updateContent(record.drive.result, { id: record.id, status: 'cancelled', finished_at: Date.now() / 1000 });
    }
  }

  /** Removes a finished job's files from Drive (outputs are already saved locally). */
  async cleanup(record) {
    const ids = [record.drive.job, record.drive.result, ...(record.drive.inputs || [])];
    for (const id of ids) {
      try {
        await this.drive.delete(id);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
  }
}

/** Writes a finished job's outputs, log and code to disk. Returns [{name, path, size, mime}] */
function saveOutputs(dir, result, record) {
  fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  for (const f of result.outputs || []) {
    const rel = safeName(f.name);
    const p = path.join(dir, rel);
    if (!p.startsWith(dir)) continue;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.from(f.data, 'base64'));
    saved.push({ name: rel, path: p, size: f.size, mime: f.mime });
  }
  fs.writeFileSync(path.join(dir, '_log.txt'), result.log || '');
  fs.writeFileSync(path.join(dir, '_code.py'), record.code || '');
  return saved;
}

module.exports = { Bridge, migrateBridgeSettings, saveOutputs, newJobId, safeName, TERMINAL, ONLINE_WINDOW_MS, FOLDER_MIME };
