'use strict';
// Timelines: every tool (image, video, writing, design, dev…) keeps its steps (prompt + a snapshot of the
// result) in sessions, so you can come back to a project later and rewind it to any earlier step.
// The renderer owns the logic; this file stores one JSON file per tool and keeps it to a sane size.
//
// Dev studio projects are files on disk, so their steps also keep file checkpoints (see checkpoints.js).

const fs = require('fs');
const path = require('path');

const TOOLS = ['images', 'video', 'writing', 'design', 'dev'];
const MAX_BYTES = 40 * 1024 * 1024;
const MAX_SESSIONS = 200;

class TimelineStore {
  constructor(dir) {
    this.dir = dir;
  }

  file(tool) {
    if (!TOOLS.includes(tool)) throw new Error(`Unknown timeline "${tool}".`);
    return path.join(this.dir, `${tool}.json`);
  }

  load(tool) {
    try {
      const d = JSON.parse(fs.readFileSync(this.file(tool), 'utf8'));
      if (d && Array.isArray(d.sessions)) return d;
    } catch (_) {
      /* none yet, or unreadable */
    }
    return { sessions: [], current: null };
  }

  save(tool, data) {
    const d = trim(clean(data));
    fs.mkdirSync(this.dir, { recursive: true });
    const f = this.file(tool);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d));
    fs.renameSync(tmp, f);
    return { sessions: d.sessions.length, bytes: fs.statSync(f).size };
  }
}

function clean(data) {
  const d = data && typeof data === 'object' ? data : {};
  const sessions = (Array.isArray(d.sessions) ? d.sessions : [])
    .filter((s) => s && typeof s.id === 'string')
    .map((s) => ({ ...s, entries: (Array.isArray(s.entries) ? s.entries : []).filter((e) => e && typeof e.id === 'string') }))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0))
    .slice(0, MAX_SESSIONS);
  return { sessions, current: sessions.some((s) => s.id === d.current) ? d.current : sessions[0] ? sessions[0].id : null };
}

/** Over the size limit: drop the snapshots of the oldest steps first (their prompts stay listed). */
function trim(d) {
  let size = Buffer.byteLength(JSON.stringify(d));
  if (size <= MAX_BYTES) return d;
  const steps = [];
  d.sessions.forEach((s) => s.entries.forEach((e) => steps.push(e)));
  steps.sort((a, b) => (a.time || 0) - (b.time || 0));
  for (const e of steps) {
    if (size <= MAX_BYTES) break;
    if (!e.snap) continue;
    size -= Buffer.byteLength(JSON.stringify(e.snap));
    e.snap = null;
    e.trimmed = true;
  }
  return d;
}

module.exports = { TimelineStore, TOOLS, trim, clean };
