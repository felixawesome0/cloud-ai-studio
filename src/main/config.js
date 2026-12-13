'use strict';
const fs = require('fs');
const path = require('path');

/** Parses a Google Cloud "client_secret_*.json" download. Only "Desktop app" clients work. */
function parseClientJson(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch (_) {
    throw new Error('That file is not valid JSON.');
  }
  if (j.web) {
    throw new Error('This is a "Web application" OAuth client. In Google Cloud Console create a client of type "Desktop app" and download its JSON instead.');
  }
  const c = j.installed || (j.client_id ? j : null);
  if (!c || !c.client_id) throw new Error('No "installed.client_id" found. Download the JSON of a "Desktop app" OAuth client.');
  if (!/\.apps\.googleusercontent\.com$/.test(c.client_id)) throw new Error('The client_id does not look like a Google OAuth client id.');
  return { clientId: c.client_id, clientSecret: c.client_secret || '' };
}

/**
 * The Google sign-in key. The app has none of its own: every user imports theirs.
 *  1. env COLAB_CONNECT_CLIENT_ID / COLAB_CONNECT_CLIENT_SECRET (development)
 *  2. %APPDATA%\Colab Connect\oauth_client.json (imported in the setup wizard, Accounts or Settings)
 */
function loadClient({ userDir }) {
  if (process.env.COLAB_CONNECT_CLIENT_ID) {
    return { clientId: process.env.COLAB_CONNECT_CLIENT_ID, clientSecret: process.env.COLAB_CONNECT_CLIENT_SECRET || '', source: 'env' };
  }
  try {
    const file = path.join(userDir, 'oauth_client.json');
    return fs.existsSync(file) ? { ...parseClientJson(fs.readFileSync(file, 'utf8')), source: 'imported' } : null;
  } catch (_) {
    return null; // damaged: it has to be imported again
  }
}

class JsonStore {
  /** compact: no indentation (for big files that are rewritten often). */
  constructor(file, defaults, { compact = false } = {}) {
    this.file = file;
    this.compact = compact;
    this.timer = null;
    this.defaults = defaults;
    try {
      this.data = { ...defaults, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (_) {
      this.data = JSON.parse(JSON.stringify(defaults));
    }
  }
  get(key) {
    return key === undefined ? this.data : this.data[key];
  }
  set(patch) {
    Object.assign(this.data, patch);
    this.flush();
  }
  /** Saves within `ms`; many changes in a row become one write. Call flush() before quitting. */
  flushSoon(ms = 400) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.flush();
      } catch (_) {
        this.flushSoon(5000); // e.g. the file is locked by a virus scanner: try again
      }
    }, ms);
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, this.compact ? JSON.stringify(this.data) : JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { parseClientJson, loadClient, JsonStore };
