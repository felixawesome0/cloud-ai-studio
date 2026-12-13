'use strict';
/* global cc, $, el, toast, act, chat, codeKeep, codeOpenSession, codeRemoveSession, envMakeRoom */
// Code (projects side): projects, the quick builder and the built-in agent, files, terminal,
// deploy (own server / Vercel / Netlify / GitHub Pages / Docker), SSH / FTP connections and developer tools.

const DV = { meta: null, root: null, file: null, dirty: false, task: null, taskRoot: null, tab: 'browser', conns: [] };

async function devShow() {
  if (!DV.meta) {
    try {
      DV.meta = await cc.devTemplates();
    } catch (e) {
      return toast(e.message, true);
    }
    $('dv-new-template').replaceChildren(...DV.meta.templates.map((t) => el('option', { value: t.id }, t.label)));
    $('dd-target').replaceChildren(...DV.meta.targets.map((t) => el('option', { value: t.id }, t.label)));
    devTargetUi();
  }
  devProjects();
  devConnections();
  await codeShow();
}

/** The sidebar of Code: every project with its sessions below it. */
async function devProjects() {
  const turn = (DV.listing = (DV.listing || 0) + 1);
  const list = await cc.devProjects().catch(() => []);
  const sessions = await cc.codeSessions(list.map((p) => p.dir)).catch(() => ({}));
  if (turn !== DV.listing) return; // a newer one is on its way
  const box = $('dv-projects');
  if (!list.length) return box.replaceChildren(el('p', { class: 'muted small side-note' }, 'No projects yet.'));
  const shut = new Set(JSON.parse(codeKeep('shut') || '[]'));
  const fold = (dir) => (e) => {
    shut[e.currentTarget.open ? 'delete' : 'add'](dir);
    codeKeep('shut', JSON.stringify([...shut]));
  };
  box.replaceChildren(...list.map((p) => {
    const mine = sessions[p.dir] || [];
    const here = p.dir === DV.root;
    const blank = !mine.some((s) => s.open); // the open session has nothing in it yet
    const row = (s, on) => el('div', { class: `studio-item${on ? ' active' : ''}`, title: s.title, onclick: () => act(null, () => (s.id ? codeOpenSession(p.dir, s.id) : devOpen(p.dir))) },
      el('div', { class: 'title' }, s.title), s.state && s.state !== 'idle' ? el('span', { class: 'dot warn', title: 'OpenHands is working' }) : '',
      s.id ? el('button', { class: 'icon-btn del', title: 'Delete this session', 'aria-label': 'Delete this session', onclick: (e) => { e.stopPropagation(); act(null, () => codeRemoveSession(p.dir, s.id)); } }, '✕') : '');
    return el('details', { class: 'side-group', ...(shut.has(p.dir) ? {} : { open: '' }), ontoggle: fold(p.dir) },
      el('summary', { title: `${p.dir}\n${p.kinds.join(', ') || 'Empty project'}` }, p.name),
      ...((here && blank) || !mine.length ? [row({ title: 'New session' }, here)] : []),
      ...mine.map((s) => row(s, here && s.open)));
  }));
}

/** What kind of project it is and how it starts (both change while the AI builds it). */
async function devKinds(dir) {
  const info = await cc.devInfo(dir).catch(() => null);
  if (DV.root !== dir) return;
  DV.runCmd = (info && info.run) || null;
  $('dv-kinds').textContent = info ? info.kinds.join(', ') || 'Empty project' : '';
  $('dv-kinds').title = dir;
  $('dv-run-app').title = DV.runCmd ? `Runs: ${DV.runCmd}` : 'Shows the project in the browser';
}

async function devOpen(dir) {
  if (DV.dirty && !confirm('Discard unsaved changes to the open file?')) return;
  DV.root = dir;
  DV.file = null;
  DV.dirty = false;
  $('dv-empty').classList.add('hidden');
  $('dv-project').classList.remove('hidden');
  $('dv-name').textContent = dir.split(/[\\/]/).pop();
  $('dv-editor').value = '';
  $('dv-editor').disabled = true;
  $('dv-file').textContent = 'Choose a file';
  await devKinds(dir);
  codeOpened(dir).catch((e) => toast(e.message, true));
  devProjects();
  if (DV.tab === 'files') devTree();
  devProcs();
  // the timeline follows the open project
  if (typeof tlSession === 'function') {
    const s = await tlSession('dev', { key: dir, create: false });
    if (!s) (await tlData('dev')).current = null;
    tlRefresh('dev');
  }
}

function devTab(t) {
  if (t === 'ai') return $('dv-goal').focus(); // the conversation is always there
  DV.tab = t;
  $('dv-project').classList.remove('side-closed');
  envMakeRoom();
  document.querySelectorAll('[data-dtab]').forEach((b) => b.classList.toggle('active', b.dataset.dtab === t));
  for (const id of ['browser', 'files', 'term', 'deploy', 'conn', 'tools']) $(`dtab-${id}`).classList.toggle('hidden', id !== t);
  if (t === 'files') devTree();
  if (t === 'tools') devTools();
  if (t === 'term') devProcs();
  if (t === 'conn' || t === 'deploy') devConnections();
  codeBrowserPlace();
}

// ---- AI builder
function devStepEl(s) {
  return el('div', { class: `agent-step ${s.kind}` }, el('b', {}, s.title), s.detail ? el('pre', {}, s.detail) : '');
}
function devRenderTask(t) {
  const log = $('dv-log');
  const here = DV.taskRoot === DV.root; // you can look at another project meanwhile
  let box = document.getElementById(`dvt-${t.id}`);
  if (!box) {
    box = el('div', { class: 'dev-task', id: `dvt-${t.id}` });
    if (here) log.append(box);
  }
  box.replaceChildren(
    el('div', { class: 'dev-goal' }, t.goal),
    ...t.steps.map(devStepEl),
    t.status === 'running' || t.status === 'waiting' ? el('div', { class: 'typing' }, el('div', { class: 'spinner' }), el('span', {}, t.status === 'waiting' ? 'Waiting for your OK (see the pop-up)…' : 'Working…')) : '',
    t.result ? el('div', { class: `dev-result ${t.status}` }, t.result) : '');
  if (here) $('cd-scroll').scrollTop = $('cd-scroll').scrollHeight;
  const running = t.status === 'running' || t.status === 'waiting';
  if (!running && DV.task === t.id) {
    DV.task = null;
    if (typeof tlUpdateLast === 'function' && t.result) tlUpdateLast('dev', { reply: String(t.result).slice(0, 300) });
    if (DV.tab === 'files') devTree();
    devProjects();
  }
  codeButtons();
}

async function devBuild() {
  const goal = $('dv-goal').value.trim();
  if (!goal || !DV.root) return;
  const model = codeModel();
  if (!model) return toast('Add a model on the Models page first.', true);
  const asAgent = codeEngine() === 'agent';
  $('dv-goal').value = '';
  await devCheckpointStep(goal, asAgent ? 'agent' : 'build');
  if (asAgent) {
    DV.taskRoot = DV.root;
    DV.task = await cc.devBuild({ root: DV.root, goal, model });
    return;
  }
  // builder: complete files in one go, then install + build (errors go back to the model)
  const box = el('div', { class: 'dev-task' }, el('div', { class: 'dev-goal' }, goal));
  const status = el('div', { class: 'typing' }, el('div', { class: 'spinner' }), el('span', { id: 'dv-bstage' }, 'Writing the code…'));
  box.append(status);
  $('dv-log').append(box);
  $('cd-scroll').scrollTop = $('cd-scroll').scrollHeight;
  DV.building = true;
  codeButtons();
  const t0 = Date.now();
  try {
    const r = await cc.devBuildApp({ root: DV.root, goal, model });
    status.remove();
    box.append(
      r.plan ? el('div', { class: 'bubble md dev-plan' }, typeof richText === 'function' ? richText(r.plan) : r.plan) : '',
      el('div', { class: 'dev-files-out' }, el('b', {}, `✏️ ${r.written.length} file${r.written.length === 1 ? '' : 's'} written`), ...r.written.map((f) => el('button', { class: 'chip link', onclick: () => { devTab('files'); devOpenFile(`${DV.root}\\${f.replace(/\//g, '\\')}`); } }, f)), ...r.deleted.map((f) => el('span', { class: 'chip warn' }, `deleted ${f}`))),
      r.built === null ? '' : el('div', { class: `dev-result ${r.built ? 'done' : 'error'}` }, r.built ? '✅ Installed and built without errors.' : `⚠ The build still fails after 2 fixes:\n${r.buildLog.slice(-1500)}`),
      el('div', { class: 'row' }, el('span', { class: 'muted tiny' }, `${Math.round((Date.now() - t0) / 1000)} s${r.run ? ` · start with: ${r.run}` : ''}`), el('span', { class: 'grow' }), r.run ? el('button', { class: 'btn small primary', onclick: () => $('dv-run-app').click() }, '▶ Run it') : ''));
    devProjects();
    if (DV.tab === 'files') devTree();
    if (typeof tlUpdateLast === 'function') tlUpdateLast('dev', { reply: `${r.written.length} file(s) written${r.built === null ? '' : r.built ? ' · built OK' : ' · build failing'}` });
  } catch (e) {
    status.remove();
    box.append(el('div', { class: 'dev-result error' }, `⚠ ${e.message}`));
    if (typeof tlUpdateLast === 'function') tlUpdateLast('dev', { reply: `Failed: ${e.message.slice(0, 200)}` });
  } finally {
    DV.building = false;
    codeButtons();
    $('cd-scroll').scrollTop = $('cd-scroll').scrollHeight;
  }
}

// ---- timeline: one session per project; every AI build is a step with a copy of the files from before it.
// "Back to this step" puts the project's files back the way they were right after that step.
async function devCheckpointStep(goal, kind) {
  if (typeof tlRecord !== 'function') return;
  let cp;
  try {
    cp = await cc.devCheckpoint(DV.root);
  } catch (e) {
    toast(`No checkpoint for this step (${e.message}); rewinding it will not restore files.`, true);
    return;
  }
  const key = DV.root;
  const s = await tlSession('dev', { key, title: DV.root.split(/[\\/]/).pop() });
  if (!s.entries.length) await tlRecord('dev', { key, prompt: 'Starting point (the project before the first AI change)', kind: 'start', snap: { root: DV.root, before: cp.id } });
  await tlRecord('dev', { key, prompt: goal, kind, snap: { root: DV.root, before: cp.id } });
}
if (typeof tlStoreProvider === 'function') {
  const p = tlStoreProvider('dev', {
    title: 'Code',
    rewindHint: 'Put the project files back the way they were right after this step (changes made later are undone).',
    async restore(e, s, later) {
      if (DV.root !== e.snap.root) await devOpen(e.snap.root);
      const next = later.find((x) => x.snap && x.snap.before);
      if (next) {
        const r = await cc.devRestoreCheckpoint(e.snap.root, next.snap.before);
        toast(`Files restored: ${r.restored} put back, ${r.removed} removed.`);
      }
      if (e.kind !== 'start') $('dv-goal').value = e.prompt;
      devTab('files');
      devTree();
    },
    async drop(removed, s) {
      const keep = new Set(s.entries.map((x) => x.snap && x.snap.before));
      const ids = [...new Set(removed.map((x) => x.snap && x.snap.before).filter((id) => id && !keep.has(id)))];
      if (ids.length) await cc.devDropCheckpoints(removed[0].snap.root, ids);
    },
    async onSwitch(s) {
      if (s.key) await devOpen(s.key);
    },
  });
  p.newSession = async () => toast('A Code session belongs to a project: open or create another project to start a new one.');
}

// ---- files
async function devTree() {
  if (!DV.root) return;
  const list = await cc.devTree(DV.root).catch((e) => (toast(e.message, true), []));
  $('dv-tree').replaceChildren(...list.map((f) => el('button', { class: `tree-item${f.dir ? ' dir' : ''}${f.path === DV.file ? ' on' : ''}${f.skipped ? ' skipped' : ''}`, style: `padding-left:${8 + f.depth * 14}px`, title: f.rel, onclick: () => !f.dir && devOpenFile(f.path) }, `${f.dir ? '📁' : '📄'} ${f.rel.split(/[\\/]/).pop()}`)));
}
async function devOpenFile(p) {
  if (DV.dirty && !confirm('Discard unsaved changes?')) return;
  try {
    const text = await cc.devRead(p);
    DV.file = p;
    DV.dirty = false;
    $('dv-editor').value = text;
    $('dv-editor').disabled = false;
    $('dv-save').disabled = true;
    $('dv-file').textContent = p.slice(DV.root.length + 1);
    document.querySelectorAll('#dv-tree .tree-item').forEach((b) => b.classList.toggle('on', b.title === p.slice(DV.root.length + 1)));
  } catch (e) {
    toast(e.message, true);
  }
}

// ---- terminal
let termOut = '';
async function devRunCmd(cmd) {
  if (!DV.root || !cmd) return;
  const id = `term-${Date.now()}`;
  termOut += `\n> ${cmd}\n`;
  $('dv-term').textContent = termOut.slice(-60000);
  DV.termId = id;
  DV.termBase = termOut;
  try {
    const r = await cc.devRun(DV.root, cmd, id);
    termOut = `${DV.termBase}${r.out}\n[exit code ${r.code}]\n`;
  } catch (e) {
    termOut += `\n${e.message}\n`;
  }
  DV.termId = null;
  const t = $('dv-term');
  t.textContent = termOut.slice(-60000);
  t.scrollTop = t.scrollHeight;
}
async function devProcs() {
  const list = (await cc.devProcs().catch(() => [])).filter((p) => p.running);
  $('dv-procs').replaceChildren(...(list.length ? list.map((p) => el('div', { class: 'dev-proc' }, el('div', { class: 'grow' }, el('b', {}, p.command), el('div', { class: 'muted tiny' }, p.dir)), p.url ? el('button', { class: 'btn small', onclick: () => codeBrowserOpen(p.url) }, `Open ${p.url}`) : '', el('button', { class: 'btn danger small', onclick: () => act(null, async () => { await cc.devStop(p.id); devProcs(); }) }, 'Stop'))) : [el('p', { class: 'muted small' }, 'Nothing running.')]));
}

// ---- deploy
function devTargetUi() {
  const t = $('dd-target').value;
  document.querySelectorAll('.dd-server').forEach((x) => x.classList.toggle('hidden', t !== 'server'));
  const meta = DV.meta && DV.meta.targets.find((x) => x.id === t);
  $('dd-help').textContent = { server: 'Uploads the built site/app (dist, build or the project folder) over SFTP or FTP, then optionally runs a command on the server.', vercel: `Needs a Vercel token (${meta ? meta.help : ''}).`, netlify: `Needs a Netlify token (${meta ? meta.help : ''}).`, 'github-pages': 'Publishes the build folder to the gh-pages branch; the project must be a GitHub repository you can push to.', docker: 'Builds a container image from the project’s Dockerfile (needs Docker Desktop).' }[t] || '';
}
async function devDeploy() {
  if (!DV.root) return;
  const log = $('dd-log');
  log.classList.remove('hidden');
  log.textContent = 'Starting…';
  DV.deploying = true;
  $('dd-go').disabled = true;
  try {
    const r = await cc.devDeploy({ root: DV.root, target: $('dd-target').value, connection: $('dd-conn').value || undefined, remoteDir: $('dd-remote').value.trim() || undefined, afterCommand: $('dd-after').value.trim() || undefined, build: $('dd-build').checked });
    log.textContent = `${r.log}\n\n✅ Deployed${r.url ? ` — ${r.url}` : ''}`;
    if (r.url) toast(`Live at ${r.url}`);
  } catch (e) {
    log.textContent += `\n\n⚠ ${e.message}`;
  } finally {
    DV.deploying = false;
    $('dd-go').disabled = false;
  }
}

// ---- connections
async function devConnections() {
  const r = await cc.devConnections().catch(() => ({ list: [], tokens: [] }));
  DV.conns = r.list;
  $('dt-have').textContent = r.tokens.length ? `Saved: ${r.tokens.map((t) => (t === 'VERCEL_TOKEN' ? 'Vercel' : 'Netlify')).join(', ')}` : 'No tokens saved yet.';
  const opts = () => r.list.map((c) => el('option', { value: c.id }, `${c.name} (${c.type.toUpperCase()} · ${c.user}@${c.host})`));
  $('dd-conn').replaceChildren(...(r.list.length ? opts() : [el('option', { value: '' }, 'Add a connection first')]));
  $('dr-conn').replaceChildren(...(r.list.filter((c) => c.type === 'ssh').length ? r.list.filter((c) => c.type === 'ssh').map((c) => el('option', { value: c.id }, c.name)) : [el('option', { value: '' }, 'No SSH connection')]));
  $('dc-list').replaceChildren(...(r.list.length
    ? r.list.map((c) => el('div', { class: 'dev-conn' },
      el('span', { class: 'conn-ic' }, c.type === 'ssh' ? '🖥' : '📁'),
      el('div', { class: 'grow' }, el('b', {}, c.name), el('div', { class: 'muted tiny' }, `${c.type === 'ssh' ? 'SSH / SFTP' : c.secure ? 'FTPS' : 'FTP'} · ${c.user}@${c.host}:${c.port}${c.remoteDir ? ` · ${c.remoteDir}` : ''}${c.fingerprint ? ` · host key ${c.fingerprint.slice(0, 20)}…` : ''}`)),
      el('button', { class: 'btn small', onclick: (e) => act(e.currentTarget, async () => { const t = await cc.devTestConnection(c.id); toast(t.ok ? `✅ ${t.text.split('\n').slice(0, 2).join(' · ')}` : `⚠ ${t.text}`, !t.ok); devConnections(); }) }, 'Test'),
      el('button', { class: 'btn ghost small', onclick: () => devEditConn(c) }, 'Edit'),
      el('button', { class: 'btn ghost small', onclick: () => act(null, async () => { if (confirm(`Remove the connection "${c.name}"? Its saved password is deleted from this PC.`)) { await cc.devRemoveConnection(c.id); devConnections(); } }) }, 'Remove')))
    : [el('p', { class: 'muted small' }, 'No connections yet. Add your server, hosting FTP account or VPS below.')]));
}
function devConnUi() {
  const ssh = $('dc-type').value === 'ssh';
  const key = ssh && $('dc-auth').value === 'key';
  document.querySelectorAll('.dc-ssh').forEach((x) => x.classList.toggle('hidden', !ssh));
  document.querySelectorAll('.dc-key').forEach((x) => x.classList.toggle('hidden', !key));
  document.querySelectorAll('.dc-ftp').forEach((x) => x.classList.toggle('hidden', ssh));
  $('dc-secret').placeholder = key ? 'Key passphrase (if it has one)' : 'Password';
  if (!$('dc-port').value) $('dc-port').placeholder = ssh ? '22' : '21';
}
function devEditConn(c) {
  $('dc-form-box').open = true;
  $('dc-id').value = c ? c.id : '';
  $('dc-name').value = c ? c.name : '';
  $('dc-type').value = c ? c.type : 'ssh';
  $('dc-host').value = c ? c.host : '';
  $('dc-port').value = c ? c.port : '';
  $('dc-user').value = c ? c.user : '';
  $('dc-auth').value = c ? c.auth : 'password';
  $('dc-key').value = c ? c.keyPath : '';
  $('dc-remote').value = c ? c.remoteDir : '';
  $('dc-secure').checked = c ? c.secure : false;
  $('dc-secret').value = '';
  $('dc-secret-hint').classList.toggle('hidden', !(c && c.hasSecret));
  devConnUi();
}

// ---- tools
async function devTools() {
  $('dt-list').replaceChildren(el('p', { class: 'muted small' }, 'Checking what is installed…'));
  const list = await cc.devTools().catch(() => []);
  $('dt-list').replaceChildren(...list.map((t) => el('div', { class: 'dev-tool' },
    el('span', { class: `tool-dot ${t.installed ? 'ok' : ''}` }),
    el('div', { class: 'grow' }, el('b', {}, t.label), el('div', { class: 'muted tiny' }, t.installed ? 'Installed' : t.auto ? 'Not installed' : 'Not installed — manual download')),
    t.installed ? el('span', { class: 'pill ok' }, '✓') : el('button', { class: 'btn small', onclick: (e) => act(e.currentTarget, async () => {
      e.currentTarget.textContent = 'Installing…';
      const r = await cc.devInstall(t.id);
      toast(r.code === 0 ? `${t.label}: done.` : `${t.label}: installer finished with code ${r.code}.`, r.code !== 0);
      devTools();
    }) }, t.auto ? 'Install' : 'Download page'))));
}

function devWire() {
  document.querySelectorAll('[data-dtab]').forEach((b) => b.addEventListener('click', () => devTab(b.dataset.dtab)));
  $('dv-new').onclick = () => $('dv-new-form').classList.toggle('hidden');
  $('dv-new-cancel').onclick = () => $('dv-new-form').classList.add('hidden');
  $('dv-new-go').onclick = () => act($('dv-new-go'), async () => {
    toast('Creating the project…');
    const dir = await cc.devCreate({ name: $('dv-new-name').value, template: $('dv-new-template').value });
    $('dv-new-form').classList.add('hidden');
    $('dv-new-name').value = '';
    await devOpen(dir);
    $('dv-goal').focus();
  });
  $('dv-open').onclick = () => act(null, async () => {
    const d = await cc.devOpenFolder();
    if (d) devOpen(d);
  });
  $('dv-clone').onclick = () => act($('dv-clone'), async () => {
    const u = $('dv-clone-url').value.trim();
    if (!u) return;
    toast('Downloading the repository…');
    const d = await cc.devClone(u);
    $('dv-clone-url').value = '';
    $('dv-new-form').classList.add('hidden');
    await devOpen(d);
  });
  cc.onAgent((evt) => {
    if (evt.type === 'task' && evt.task && (evt.task.id === DV.task || document.getElementById(`dvt-${evt.task.id}`))) devRenderTask(evt.task);
  });
  $('dv-run-app').onclick = () => act($('dv-run-app'), async () => {
    await devKinds(DV.root);
    if (!DV.runCmd) {
      const p = await cc.devPreview(DV.root);
      if (!p || !p.url) throw new Error((p && p.reason) || 'There is nothing to run yet: no start command and no index.html.');
      return codeBrowserOpen(p.url);
    }
    const r = await cc.devStart(DV.root);
    devTab('term');
    termOut += `\n${r.text}\n`;
    $('dv-term').textContent = termOut.slice(-60000);
    if (r.url) await codeBrowserOpen(r.url);
    devProcs();
  });
  $('dv-vscode').onclick = () => cc.devOpenInEditor(DV.root);
  $('dv-editor').addEventListener('input', () => {
    DV.dirty = true;
    $('dv-save').disabled = false;
  });
  $('dv-editor').addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      e.target.setRangeText('  ', e.target.selectionStart, e.target.selectionEnd, 'end');
      DV.dirty = true;
      $('dv-save').disabled = false;
    }
    if (e.key.toLowerCase() === 's' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $('dv-save').click();
    }
  });
  $('dv-save').onclick = () => act($('dv-save'), async () => {
    if (!DV.file) return;
    await cc.devWrite(DV.file, $('dv-editor').value);
    DV.dirty = false;
    $('dv-save').disabled = true;
    toast('Saved.');
  });
  $('dv-refresh').onclick = devTree;
  $('dv-cmd-go').onclick = () => {
    const c = $('dv-cmd').value.trim();
    $('dv-cmd').value = '';
    devRunCmd(c);
  };
  $('dv-cmd').addEventListener('keydown', (e) => e.key === 'Enter' && $('dv-cmd-go').click());
  cc.onDevOutput((o) => {
    if (o.id === DV.termId) {
      const t = $('dv-term');
      t.textContent = `${DV.termBase}${o.text}`.slice(-60000);
      t.scrollTop = t.scrollHeight;
    } else if (o.id === 'deploy' && DV.deploying) {
      const l = $('dd-log');
      l.textContent = `${l.textContent}\n${o.text}`.slice(-40000);
      l.scrollTop = l.scrollHeight;
    } else if (o.id === DV.sshId) {
      $('dr-out').textContent = o.text.slice(-40000);
    } else if (o.id === 'builder' && DV.building) {
      const s = document.getElementById('dv-bstage');
      if (s) s.textContent = `${o.text}…`;
    } else if (o.id === 'create') toast(o.text);
  });
  $('dd-target').onchange = devTargetUi;
  $('dd-go').onclick = devDeploy;
  $('dt-vercel-save').onclick = () => act(null, async () => { await cc.devSetToken('VERCEL_TOKEN', $('dt-vercel').value.trim()); $('dt-vercel').value = ''; devConnections(); toast('Vercel token saved (encrypted).'); });
  $('dt-netlify-save').onclick = () => act(null, async () => { await cc.devSetToken('NETLIFY_AUTH_TOKEN', $('dt-netlify').value.trim()); $('dt-netlify').value = ''; devConnections(); toast('Netlify token saved (encrypted).'); });
  $('dc-type').onchange = devConnUi;
  $('dc-auth').onchange = devConnUi;
  $('dc-key-pick').onclick = () => act(null, async () => {
    const k = await cc.devPickKey();
    if (k) $('dc-key').value = k;
  });
  $('dc-save').onclick = () => act($('dc-save'), async () => {
    await cc.devSaveConnection({ id: $('dc-id').value || undefined, name: $('dc-name').value, type: $('dc-type').value, host: $('dc-host').value, port: $('dc-port').value, user: $('dc-user').value, auth: $('dc-auth').value, keyPath: $('dc-key').value, remoteDir: $('dc-remote').value, secure: $('dc-secure').checked, secret: $('dc-secret').value });
    $('dc-secret').value = '';
    $('dc-form-box').open = false;
    toast('Connection saved. Click Test to check it.');
    devConnections();
  });
  $('dr-go').onclick = () => act($('dr-go'), async () => {
    const id = $('dr-conn').value;
    const cmd = $('dr-cmd').value.trim();
    if (!id || !cmd) return;
    DV.sshId = `ssh-${Date.now()}`;
    $('dr-out').textContent = `$ ${cmd}\n`;
    const r = await cc.devSsh(id, cmd, null, DV.sshId);
    $('dr-out').textContent = `$ ${cmd}\n${r.out}\n[exit code ${r.code}]`;
  });
  devConnUi();
}

if (window.ccReady) devWire();
else window.addEventListener('cc-ready', () => devWire(), { once: true });
