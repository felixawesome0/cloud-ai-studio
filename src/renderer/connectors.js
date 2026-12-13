'use strict';
// Connected apps page: GitHub, Google Drive, Notion and Slack. Connect with a token (kept encrypted on this PC),
// try the connection, and use them from the chat ("post the summary to #team on Slack", "open a GitHub issue…").
// Shares globals with app.js: el, $, cc, act, toast, showPage.

const APP_ICON = { github: '🐙', drive: '☁️', notion: '📝', slack: '💬' };
const APP_DESC = {
  github: 'Read your repositories, open issues, and download projects to build.',
  drive: 'Save files the chat makes to your Google Drive.',
  notion: 'Search pages and write new ones from the chat.',
  slack: 'Post summaries and results to your channels.',
};
const APP_EXAMPLE = {
  github: '“list my GitHub repos” · “open a GitHub issue in owner/repo about the failing test”',
  drive: '“upload the report to my Google Drive”',
  notion: '“save these meeting notes in Notion under Team Wiki”',
  slack: '“post the summary to #general on Slack”',
};

PAGE_SHOW.connectors = () => drawConnectors();
async function drawConnectors() {
  const root = $('connectors-root');
  let list = [];
  try {
    list = await cc.appsStatus();
  } catch (e) {
    return root.replaceChildren(el('p', { class: 'error-text' }, e.message));
  }
  root.replaceChildren(
    el('header', { class: 'wb-head' }, el('h1', { class: 'm0' }, 'Connected apps'), el('p', { class: 'muted m0' }, 'Let the chat and the agent work with your apps. Reading is automatic; anything that posts, creates or uploads asks you first.')),
    el('div', { class: 'card inst-list' }, ...list.map(appRow)),
    el('p', { class: 'muted tiny' }, 'Tokens are encrypted on this PC with your Windows account, are never shown again, and only go to the service they belong to. Remove a connection here, and revoke the token on the service’s website if you no longer use it.')
  );
}

function appRow(a) {
  const out = el('div', { class: 'muted tiny app-out' });
  const actions = a.connected
    ? [
        el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { out.textContent = 'Checking…'; const r = await cc.appsTry(a.id); out.textContent = r.length ? r.join(' · ') : 'Connected, nothing to list yet.'; }) }, 'Test'),
        ...(a.needsToken ? [el('button', { class: 'btn small ghost', onclick: () => act(null, async () => { if (!confirm(`Disconnect ${a.name}?`)) return; await cc.appsDisconnect(a.id); toast(`${a.name} disconnected.`); drawConnectors(); }) }, 'Disconnect')] : [el('button', { class: 'btn small ghost', onclick: () => showPage('account') }, 'Accounts')]),
      ]
    : a.needsToken
      ? [el('button', { class: 'btn small primary', onclick: () => act(null, () => connectDialog(a)) }, 'Connect')]
      : [el('button', { class: 'btn small primary', onclick: () => showPage('account') }, 'Connect Google')];
  return el('div', { class: 'inst-row app-row' },
    el('div', { class: 'inst-ic app-ic' }, APP_ICON[a.id] || '🔌'),
    el('div', { class: 'inst-main' }, el('b', {}, a.name), el('div', { class: 'muted tiny' }, APP_DESC[a.id] || ''), el('div', { class: 'muted tiny' }, `Try: ${APP_EXAMPLE[a.id] || ''}`), out),
    el('span', { class: `pill ${a.connected ? 'ok' : ''}` }, a.connected ? `Connected${a.as ? ` · ${a.as}` : ''}` : 'Not connected'),
    el('div', {}),
    el('div', { class: 'row' }, ...actions));
}

function connectDialog(a) {
  const input = el('input', { type: 'password', class: 'wide', placeholder: a.id === 'github' ? 'github_pat_…' : a.id === 'notion' ? 'ntn_… or secret_…' : 'xoxb-…', 'aria-label': `${a.name} token`, autocomplete: 'off' });
  const err = el('p', { class: 'error-text small m0' });
  const save = el('button', { class: 'btn small primary' }, 'Connect');
  const dlg = el('dialog', { class: 'doc-view wb-dialog' },
    el('h3', { class: 'm0' }, `${APP_ICON[a.id] || ''} Connect ${a.name}`),
    el('p', { class: 'muted small' }, a.hint),
    el('button', { class: 'link', onclick: () => cc.openExternal(a.help).catch(() => toast(`Open ${a.help} in your browser.`)) }, `Create a token on ${a.name} ↗`),
    el('label', { class: 'small' }, 'Token', input), err,
    el('div', { class: 'row' }, el('span', { class: 'grow' }), el('button', { class: 'btn small ghost', onclick: () => dlg.close() }, 'Cancel'), save));
  save.onclick = () => act(save, async () => {
    err.textContent = '';
    try {
      const s = await cc.appsConnect(a.id, input.value);
      input.value = '';
      dlg.close();
      toast(`${a.name} connected${s.as ? ` as ${s.as}` : ''}.`);
      drawConnectors();
    } catch (e) {
      err.textContent = e.message;
    }
  });
  input.addEventListener('keydown', (e) => e.key === 'Enter' && save.click());
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  input.focus();
}
