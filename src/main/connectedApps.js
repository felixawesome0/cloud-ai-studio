'use strict';
// Connected apps: GitHub, Google Drive, Notion and Slack, for the chat and the agent.
//
//   GitHub  a fine-grained personal access token (you choose its repositories and rights)
//   Notion  an internal integration token (share the pages it may use with the integration)
//   Slack   a bot token (xoxb-…) of a Slack app you add to your workspace
//   Drive   your Google account connected in Colab Connect (only files this app creates: drive.file)
//
// Tokens are kept encrypted with the other connection secrets (Windows protects them for your account),
// never shown again, and only sent to the service they belong to. Anything that posts, creates or uploads
// is an agent tool that asks you first.

const fs = require('fs');
const path = require('path');

const APPS = {
  github: { name: 'GitHub', token: 'GITHUB_TOKEN', help: 'https://github.com/settings/personal-access-tokens/new', hint: 'Fine-grained token: pick the repositories, and give "Contents" and "Issues" read/write.' },
  notion: { name: 'Notion', token: 'NOTION_TOKEN', help: 'https://www.notion.so/profile/integrations', hint: 'Create an internal integration, copy its secret, then share pages with it (••• → Connections).' },
  slack: { name: 'Slack', token: 'SLACK_BOT_TOKEN', help: 'https://api.slack.com/apps', hint: 'Create an app, add the chat:write and channels:read bot scopes, install it, copy the Bot User OAuth Token (xoxb-…), and invite the bot to the channels.' },
  drive: { name: 'Google Drive', token: null, help: null, hint: 'Uses the Google account you connected on the Accounts page (it can only see files Colab Connect creates).' },
};
const TOKEN_RX = { github: /^(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,255}$/, notion: /^(secret_|ntn_)[A-Za-z0-9]{20,100}$/, slack: /^xox[bp]-[A-Za-z0-9-]{20,200}$/ };

class ConnectedApps {
  /**
   * @param {object} d
   * @param {import('./connections').ConnectionStore} d.store   encrypted token store
   * @param {() => {email:string, drive:object, folderId:string|null}|null} d.google   the active Google account's Drive
   * @param {(url, init) => Promise<Response>} [d.fetchImpl]
   */
  constructor({ store, google = () => null, fetchImpl = (...a) => fetch(...a) }) {
    Object.assign(this, { store, google, fetchImpl });
  }

  async http(app, url, { method = 'GET', body, headers = {} } = {}) {
    const token = this.store.token(APPS[app].token);
    if (!token) throw new Error(`${APPS[app].name} is not connected (Connected apps page).`);
    const auth = { github: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, notion: { Authorization: `Bearer ${token}`, 'Notion-Version': '2022-06-28' }, slack: { Authorization: `Bearer ${token}` } }[app];
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const r = await this.fetchImpl(url, { method, signal: ctrl.signal, headers: { 'User-Agent': 'ColabConnect', ...auth, ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const j = await r.json().catch(() => ({}));
      if (app === 'slack' && j && j.ok === false) throw new Error(`Slack: ${j.error}`);
      if (!r.ok) throw new Error(`${APPS[app].name}: ${(j && (j.message || j.error)) || `HTTP ${r.status}`}`);
      return j;
    } finally {
      clearTimeout(t);
    }
  }

  /** Who each app is connected as (never the token). */
  status() {
    const g = this.google();
    return Object.entries(APPS).map(([id, a]) => ({
      id,
      name: a.name,
      help: a.help,
      hint: a.hint,
      connected: id === 'drive' ? !!g : !!this.store.token(a.token),
      as: id === 'drive' ? (g ? g.email : null) : this.store.token(`${a.token}__who`) || null,
      needsToken: !!a.token,
    }));
  }

  /** Checks a token with the service, then keeps it. */
  async connect(id, token) {
    const a = APPS[id];
    if (!a || !a.token) throw new Error('This app connects through your Google account (Accounts page).');
    const t = String(token || '').trim();
    if (!TOKEN_RX[id].test(t)) throw new Error(`That doesn't look like a ${a.name} token. ${a.hint}`);
    this.store.setToken(a.token, t);
    try {
      let who;
      if (id === 'github') who = (await this.http('github', 'https://api.github.com/user')).login;
      if (id === 'notion') {
        const me = await this.http('notion', 'https://api.notion.com/v1/users/me');
        who = (me.bot && me.bot.workspace_name) || me.name || 'Notion';
      }
      if (id === 'slack') {
        const me = await this.http('slack', 'https://slack.com/api/auth.test', { method: 'POST' });
        who = `${me.team} (${me.user})`;
      }
      this.store.setToken(`${a.token}__who`, String(who || a.name).slice(0, 120));
    } catch (e) {
      this.store.setToken(a.token, '');
      throw e;
    }
    return this.status().find((x) => x.id === id);
  }

  disconnect(id) {
    const a = APPS[id];
    if (!a || !a.token) return this.status();
    this.store.setToken(a.token, '');
    this.store.setToken(`${a.token}__who`, '');
    return this.status();
  }

  /** The connected apps, for the agent's tool list. */
  connected() {
    return this.status().filter((s) => s.connected).map((s) => s.id);
  }

  // ---------------------------------------------------------------- GitHub
  async githubRepos() {
    const list = await this.http('github', 'https://api.github.com/user/repos?per_page=50&sort=updated');
    return list.map((r) => ({ full_name: r.full_name, private: r.private, description: r.description, url: r.html_url, default_branch: r.default_branch, updated: r.updated_at }));
  }
  async githubIssue(repo, title, body = '') {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error('Give the repository as owner/name.');
    const r = await this.http('github', `https://api.github.com/repos/${repo}/issues`, { method: 'POST', body: { title: String(title).slice(0, 250), body: String(body).slice(0, 60_000) } });
    return { number: r.number, url: r.html_url };
  }
  async githubFile(repo, file, ref) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error('Give the repository as owner/name.');
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const r = await this.http('github', `https://api.github.com/repos/${repo}/contents/${String(file).split('/').map(encodeURIComponent).join('/')}${q}`);
    if (Array.isArray(r)) return r.map((x) => `${x.type === 'dir' ? '📁' : '📄'} ${x.path}`).join('\n');
    return Buffer.from(r.content || '', 'base64').toString('utf8');
  }

  // ---------------------------------------------------------------- Notion
  async notionSearch(query) {
    const r = await this.http('notion', 'https://api.notion.com/v1/search', { method: 'POST', body: { query: String(query || ''), page_size: 20 } });
    return (r.results || []).map((p) => ({ id: p.id, type: p.object, title: titleOf(p), url: p.url }));
  }
  async notionPage(parentId, title, markdown) {
    const r = await this.http('notion', 'https://api.notion.com/v1/pages', { method: 'POST', body: { parent: { page_id: String(parentId) }, properties: { title: { title: [{ text: { content: String(title).slice(0, 200) } }] } }, children: mdBlocks(markdown).slice(0, 100) } });
    return { id: r.id, url: r.url };
  }

  // ---------------------------------------------------------------- Slack
  async slackChannels() {
    const r = await this.http('slack', 'https://slack.com/api/conversations.list?limit=200&exclude_archived=true&types=public_channel,private_channel');
    return (r.channels || []).map((c) => ({ id: c.id, name: c.name, member: c.is_member }));
  }
  async slackPost(channel, text) {
    const r = await this.http('slack', 'https://slack.com/api/chat.postMessage', { method: 'POST', body: { channel: String(channel).replace(/^#/, ''), text: String(text).slice(0, 39_000) } });
    return { channel: r.channel, ts: r.ts };
  }

  // ---------------------------------------------------------------- Google Drive
  async driveUpload(file) {
    const g = this.google();
    if (!g) throw new Error('Connect a Google account first (Accounts page).');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('That file was not found.');
    if (fs.statSync(file).size > 200 * 1024 * 1024) throw new Error('Files over 200 MB are not uploaded.');
    const folder = g.folderId || null;
    const f = await g.drive.createFile({ name: path.basename(file), ...(folder ? { parents: [folder] } : {}) }, fs.readFileSync(file), 'application/octet-stream');
    return { id: f.id, name: path.basename(file), url: `https://drive.google.com/file/d/${f.id}/view`, folder: folder ? 'Colab Connect' : 'My Drive' };
  }
}

function titleOf(p) {
  const props = p.properties || {};
  for (const v of Object.values(props)) if (v && v.type === 'title' && v.title && v.title.length) return v.title.map((t) => t.plain_text).join('');
  return (p.title && p.title.map && p.title.map((t) => t.plain_text).join('')) || '(untitled)';
}

/** Markdown → Notion blocks (headings, bullets, numbered items, quotes, code, paragraphs). */
function mdBlocks(md) {
  const rt = (s) => [{ type: 'text', text: { content: String(s).slice(0, 1900) } }];
  const out = [];
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) continue;
    if (/^```/.test(l)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      out.push({ object: 'block', type: 'code', code: { rich_text: rt(code.join('\n')), language: 'plain text' } });
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(l);
    if (h) out.push({ object: 'block', type: `heading_${h[1].length}`, [`heading_${h[1].length}`]: { rich_text: rt(h[2]) } });
    else if (/^\s*[-*•]\s+/.test(l)) out.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rt(l.replace(/^\s*[-*•]\s+/, '')) } });
    else if (/^\s*\d+[.)]\s+/.test(l)) out.push({ object: 'block', type: 'numbered_list_item', numbered_list_item: { rich_text: rt(l.replace(/^\s*\d+[.)]\s+/, '')) } });
    else if (/^>\s?/.test(l)) out.push({ object: 'block', type: 'quote', quote: { rich_text: rt(l.replace(/^>\s?/, '')) } });
    else out.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rt(l) } });
  }
  return out;
}

module.exports = { ConnectedApps, APPS, mdBlocks, TOKEN_RX };
