'use strict';
/* global cc, $, el, act, toast, chat, chats, saveChats, renderChat, showPage, richText, mainPage, VID, videoProjectOpen, devOpen, tlData, tlNewSession, tlRecord, tlSave, designThumbs, DESIGN_LABEL */
// Every studio from the chat: build and change apps (with a live preview), full videos with a storyboard,
// academic writing, plagiarism checks, design changes, deploying, and "/commands".
// Called by sendChat() in app.js; the cards (app preview, film progress, choice buttons) are drawn by renderChat().

const CS = { stage: null, busy: false, film: null }; // stage: progress text of the running chat job

// progress from the engines while a chat job runs
if (typeof cc !== 'undefined') {
  cc.onDevOutput((d) => {
    if (CS.busy && d && (d.id === 'chat-app' || d.id === 'deploy') && d.text) {
      CS.stage = String(d.text).trim().split('\n').pop().slice(0, 160);
      liveStep(d.text);
    }
  });
  cc.onWritingProgress((d) => {
    if (CS.busy && d && d.text) CS.stage = String(d.text).slice(0, 160);
  });
  cc.onVideoProgress((d) => {
    const f = CS.film;
    if (!f || !d || !d.text) return;
    if (f.msg.film) f.msg.film.stage = String(d.text).slice(0, 200);
    if (d.shots) f.msg.film.done = d.shots.filter((s) => s.state === 'done').length;
    if (Date.now() - (f.drawn || 0) > 1500) {
      f.drawn = Date.now();
      chatStudioRedraw(f.chatId);
    }
  });
}

/**
 * Builder progress as steps in the chat, the way a background task shows its work: each new stage
 * ("Creating the project", "Writing src/App.jsx", "Installing", "Building") becomes a step; tool output
 * (install / build logs) goes into the running step's details.
 */
function liveStep(text) {
  const L = CS.live;
  if (!L) return;
  const lines = String(text).replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return;
  const steps = L.msg.steps;
  const cur = steps[steps.length - 1];
  const stage = lines.length === 1 && lines[0].length < 140 && /^[A-Z“"✓✔⚠]/.test(lines[0]) && !/^(npm|added|up to date|found|audited|>|warn|info|\d)/i.test(lines[0]);
  if (stage) {
    if (cur && cur.kind === 'running') cur.kind = 'tool';
    if (!cur || cur.title !== lines[0]) steps.push({ kind: 'running', title: lines[0], detail: '' });
    if (steps.length > 60) steps.splice(1, steps.length - 60);
  } else if (cur) cur.detail = `${cur.detail ? `${cur.detail}\n` : ''}${lines.join('\n')}`.slice(-1200);
  if (Date.now() - (L.drawn || 0) > 400) {
    L.drawn = Date.now();
    chatStudioRedraw(L.chatId);
  }
}

/** Redraws the chat if that conversation is on screen. */
function chatStudioRedraw(chatId) {
  if (chat && chat.id === chatId && document.querySelector('#page-chat.active')) renderChat();
}

/** What this chat made last ('app' | 'design' | 'film' | null): follow-ups like "add a login page" change it. */
function chatLast() {
  if (!chat) return null;
  for (let i = chat.messages.length - 1, seen = 0; i >= 0 && seen < 12; i--, seen++) {
    const m = chat.messages[i];
    if (m.role !== 'assistant' || m.error) continue;
    if (m.app) return 'app';
    if (m.crew) return 'crew';
    if (m.film) return 'film';
    if (m.design) return 'design';
    if (m.office) return 'office';
    if ((m.files || []).some((f) => /^image\//.test(f.mime || ''))) return null; // a picture is newer
  }
  return null;
}
const lastWith = (key) => chat && [...chat.messages].reverse().find((m) => m.role === 'assistant' && m[key]);

/** Types a message for you and sends it (choice buttons, help examples). */
function chatQuick(text, send = true) {
  if (typeof chatBusy !== 'undefined' && chatBusy) return toast('Wait for the current reply to finish.', true);
  if (mainPage !== 'chat') showPage('chat');
  $('chat-text').value = text;
  if (send) $('chat-send').click();
  else {
    $('chat-text').focus();
    $('chat-text').setSelectionRange(text.length, text.length);
  }
}

const CHAT_HELP = `Everything works from this chat. Just say what you want, or start with a **/command** to pick the studio yourself.

| Ask for… | Example | Command |
|---|---|---|
| An app or game, with a live preview | “build me a budget tracker with charts” | \`/app\` |
| A plugin, module, integration or library made by the tool crew: architect → designer (mock-up) → coder → tester → debugger (attach screenshots or sketches to guide it) | “design a payment plugin” · “a WordPress booking plugin with tests” | \`/crew\` |
| An e-mail template: the logo is found on the web, the e-mail is designed, previewed and saved as .eml | “an email template with the logo of Acme, save it to D:\\Mail” | \`/email\` |
| Save what was made to a folder or drive | “save it to D:\\Projects” · “copy the files to my Desktop” | \`/save\` |
| Changes to that app | “add a dark mode switch”, “it shows a blank page” | \`/change\` |
| Run or publish the app | “run it”, “deploy it to Netlify” | \`/run\` · \`/deploy\` |
| A picture, or a change to one | “a lion at sunset, oil painting” · “make it night time” | \`/image\` · \`/edit\` |
| A short clip | “a video of waves on a beach” | \`/video\` |
| One of the Studio’s apps | \`/studio remove background\` with a picture attached | \`/studio\` |
| A full video (storyboard, voice, subtitles) | “a 1 minute explainer video about solar power” | \`/film\` · then “render it” |
| An Excel workbook (formulas, totals, several sheets) | “a budget spreadsheet for my shop in naira” | \`/excel\` |
| A Word document or PowerPoint deck | “a 10 slide deck on climate change” · “a Word document with our refund policy” | \`/word\` \`/powerpoint\` |
| Changes to that file, or to a file you attach (📎 .xlsx .docx .pptx) | “add a column for VAT”, “fix the spelling”, or ✎ Edit right in the preview | \`/change\` |
| A poster, website or logo | “a flyer for our Sunday concert” | \`/poster\` \`/site\` \`/logo\` |
| A presentation researched on the web | “a researched presentation on malaria in Africa” | \`/research\` |
| An academic project, thesis or paper | “write my final year project on …, APA style” | \`/project\` \`/thesis\` \`/paper\` |
| A plagiarism check | attach the file and say “check this for plagiarism” | \`/plagiarism\` |
| Any task on this PC: convert, compress, download, organise files, run code… (missing programs and libraries are installed automatically) | “convert the videos in Downloads to mp3” · “download and build github.com/owner/repo” | \`/agent\` \`/python\` \`/install\` |
| Questions about your files: PDF, Word, Excel, PowerPoint, OpenDocument, RTF, e-books, e-mails, notebooks, code, zip, audio and video (transcribed) | attach them (📎), then “what does the contract say about notice periods?” · “summarize chapter 3” | 📎 |
| Work on your files in the chat's workspace: unzip / zip, convert, edit, clean, analyse, chart, merge, split (uploads are unpacked and read in the background; every step shows here) | attach a .zip, then “unzip it and chart the sales by month” · “compress the results” | 🗂 Workspace |
| Notes that last through the chat | “put the key figures in the notes”, or open 🗂 Workspace → Notes and type | 🗂 |
| A web search | “latest news on …” | \`/web\` |
| Stop GPU activity (stuck or idle GPUs give their time back) | “stop all GPUs” · “free the GPU memory” | \`/stopgpu\` \`/freegpu\` |

After anything is made, keep talking to change it: the chat remembers the last app, design or video.`;

function chatHelp() {
  chat.messages.push({
    role: 'assistant',
    content: CHAT_HELP,
    choices: [
      { label: '🧩 Build an app', text: 'Build me a ', send: false },
      { label: '🎬 Make a video', text: '/film ', send: false },
      { label: '📊 Make a presentation', text: 'Create a presentation about ', send: false },
      { label: '📗 Make an Excel sheet', text: 'Make an Excel spreadsheet for ', send: false },
      { label: '🎓 Write a project', text: '/project ', send: false },
    ],
    meta: 'Help',
  });
}

/** Buttons under a message that send (or start typing) a reply. */
function choicesEl(list) {
  return el('div', { class: 'chat-choices' }, ...list.map((c) => el('button', { class: 'btn small', onclick: () => chatQuick(c.text, c.send !== false) }, c.label)));
}

// ------------------------------------------------------------------ apps
const TEMPLATE_LABEL = { website: 'web app (HTML, CSS, JavaScript)', react: 'React web app', vue: 'Vue web app', next: 'Next.js app', node: 'Node.js API', python: 'Python (Flask) app', electron: 'desktop app (Electron)', expo: 'mobile app (Expo)', flutter: 'Flutter app', dotnet: '.NET app' };

function appSummary(r, change) {
  const lines = [];
  lines.push(change ? `Updated **${r.name}**.` : `Built **${r.name}**, a ${TEMPLATE_LABEL[r.template] || 'app'}.`);
  if (r.plan) lines.push('', r.plan.replace(/^#+\s*/gm, ''));
  if (r.built === false) lines.push('', '⚠ The install or build still fails after two automatic fixes. Say “fix the build error” to try again, or open it in Code.');
  else if (!r.preview || !r.preview.url) lines.push('', r.preview && r.preview.reason ? `ℹ ${r.preview.reason}` : '');
  lines.push('', 'Keep talking to change it: “add a settings page”, “use a blue colour scheme”, “run it”, or “deploy it to Netlify”.');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function runAppInChat(text, intent) {
  const prev = intent.kind === 'app-change' ? lastWith('app') : null;
  if (intent.kind === 'app-change' && !prev) throw new Error('There is no app in this chat yet. Say what to build, e.g. “build me a todo app”.');
  const t0 = Date.now();
  CS.stage = prev ? `Changing ${prev.app.name}` : `Creating “${intent.name}”`;
  // the build shows its steps live in the chat, like a background task
  const live = { role: 'assistant', content: '', steps: [{ kind: 'running', title: CS.stage, detail: '' }], meta: `App builder · ${chat.model}` };
  chat.messages.push(live);
  CS.live = { msg: live, chatId: chat.id };
  renderChat();
  let r;
  try {
    // files in this chat's workspace: the builder is told about them (and can copy what it needs)
    const ws = typeof WS !== 'undefined' && WS.listFor === chat.id && WS.list && WS.list.dir ? WS.list : null;
    const wsNote = ws && ws.files.some((f) => !f.dir) ? `\n\nFiles the user gave in this chat (folder ${ws.dir}): ${ws.files.filter((f) => !f.dir).slice(0, 40).map((f) => f.path).join(', ')}` : '';
    // in a code project the app is built in the project's own folder
    const projRoot = !prev && typeof projectOf === 'function' && projectOf(chat) && projectOf(chat).kind === 'code' ? projectOf(chat).dir : null;
    r = await cc.chatApp(prev ? { root: prev.app.root, goal: text + wsNote, model: chat.model } : projRoot ? { root: projRoot, goal: text + wsNote, model: chat.model } : { goal: text + wsNote, name: intent.name, template: intent.template, model: chat.model });
  } catch (e) {
    for (const s of live.steps) if (s.kind === 'running') s.kind = 'error';
    live.steps.push({ kind: 'error', title: `⚠ ${String(e.message).slice(0, 200)}`, detail: '' });
    throw e;
  } finally {
    CS.live = null;
  }
  for (const s of live.steps) if (s.kind === 'running') s.kind = 'tool';
  live.steps.push({ kind: r.built === false ? 'error' : 'ok', title: r.built === false ? '⚠ The build still fails' : `✅ ${r.written.length} file(s) written${r.preview && r.preview.url ? ' · preview running' : ''}`, detail: (r.written || []).slice(0, 40).join('\n') });
  r.template = prev ? prev.app.template : intent.template;
  Object.assign(live, {
    content: appSummary(r, !!prev),
    app: { root: r.root, name: r.name, template: r.template, kinds: r.kinds, url: r.preview && r.preview.url, reason: r.preview && r.preview.reason, written: r.written, deleted: r.deleted, built: r.built, buildLog: r.built === false ? r.buildLog : '', run: r.run, checkpoint: r.checkpoint },
    meta: `App builder · ${r.model} · ${r.written.length} file${r.written.length === 1 ? '' : 's'} · ${Math.round((Date.now() - t0) / 1000)}s`,
  });
  if (typeof refreshWorkspace === 'function') refreshWorkspace(true);
}

async function runAppRun() {
  const prev = lastWith('app');
  if (!prev) throw new Error('There is no app in this chat yet. Say what to build first.');
  const a = prev.app;
  CS.stage = `Starting ${a.name}`;
  const p = await cc.chatAppPreview(a.root, true);
  if (p.url) {
    chat.messages.push({ role: 'assistant', content: `**${a.name}** is running at ${p.url}.`, app: { ...a, url: p.url, reason: null, checkpoint: null, written: [], deleted: [] }, meta: 'App builder · preview' });
    return;
  }
  // phone / desktop apps: start them on this PC
  const r = await cc.devStart(a.root);
  chat.messages.push({ role: 'assistant', content: `Started **${a.name}** on this PC.\n\n\`\`\`\n${String(r.text || '').slice(-1500)}\n\`\`\``, meta: 'App builder · run' });
  if (r.url) cc.openExternal(r.url);
}

const DEPLOY_LABEL = { netlify: 'Netlify', vercel: 'Vercel', 'github-pages': 'GitHub Pages', server: 'your server', docker: 'Docker' };

async function runAppDeploy(intent) {
  const prev = lastWith('app');
  if (!prev) throw new Error('There is no app in this chat to deploy yet. Build one first.');
  const a = prev.app;
  if (!intent.target) {
    chat.messages.push({
      role: 'assistant',
      content: `Where should **${a.name}** go live? Netlify and Vercel need their access token (Code → Deploy); GitHub Pages needs Git and a GitHub sign-in; “your server” uses a saved SSH or FTP connection.`,
      choices: Object.entries(DEPLOY_LABEL).map(([id, label]) => ({ label, text: `/deploy ${label}` })),
      meta: 'App builder · deploy',
    });
    return;
  }
  CS.stage = `Deploying to ${DEPLOY_LABEL[intent.target]}`;
  let connection;
  if (intent.target === 'server') {
    const c = await cc.devConnections();
    if (!c.list.length) throw new Error('Add your server first: Code → Servers (SSH or FTP). Then say “deploy it to my server” again.');
    connection = c.list[0].id;
  }
  const r = await cc.devDeploy({ root: a.root, target: intent.target, connection });
  chat.messages.push({
    role: 'assistant',
    content: `${r.url ? `🚀 **${a.name}** is live: ${r.url}` : `Deployed **${a.name}** to ${DEPLOY_LABEL[intent.target]}.`}\n\n<details><summary>Deploy log</summary>\n\n\`\`\`\n${String(r.log || '').slice(-2500)}\n\`\`\`\n</details>`,
    meta: `App builder · ${DEPLOY_LABEL[intent.target]}`,
  });
  if (r.url) cc.openExternal(r.url);
}

/** The app card: live preview with reload / open / Code / undo. */
function appCard(m) {
  const a = m.app;
  const box = el('div', { class: 'app-card' });
  const head = el('div', { class: 'app-card-head' },
    el('b', {}, `🧩 ${a.name}`),
    el('span', { class: 'muted tiny' }, TEMPLATE_LABEL[a.template] || (a.kinds || []).join(', ')),
    el('span', { class: 'grow' }));
  let frame = null;
  if (a.url) {
    frame = el('iframe', { class: 'app-frame', src: a.url, title: `${a.name} preview`, sandbox: 'allow-scripts allow-forms allow-modals allow-popups allow-same-origin allow-downloads' });
    head.append(
      el('button', { class: 'btn small', title: 'Reload the preview', onclick: () => { frame.src = a.url; } }, '↻'),
      el('button', { class: 'btn small', title: 'Taller preview', onclick: () => box.classList.toggle('tall') }, '⤢'),
      el('button', { class: 'btn small', onclick: () => cc.openExternal(a.url) }, '🌐 Open in browser'));
  } else head.append(el('button', { class: 'btn small primary', onclick: () => chatQuick('run it') }, '▶ Run'));
  head.append(
    el('button', { class: 'btn small', onclick: () => act(null, async () => { showPage('dev'); if (typeof devOpen === 'function') await devOpen(a.root); }) }, '⌨ Open in Code'),
    el('button', { class: 'btn small', onclick: () => chatQuick('deploy it') }, '🚀 Deploy'));
  if (a.checkpoint) {
    head.append(el('button', {
      class: 'btn small ghost',
      title: 'Put every file back the way it was before this change',
      onclick: (ev) => act(ev.currentTarget, async () => {
        if (!confirm(`Undo this change to ${a.name}? Its files go back to how they were before it.`)) return;
        const r = await cc.chatAppUndo(a.root, a.checkpoint);
        chat.messages.push({ role: 'assistant', content: `Undid that change: ${r.restored || 0} file(s) restored${r.removed ? `, ${r.removed} removed` : ''}.`, app: { ...a, url: r.preview && r.preview.url, checkpoint: null, written: [], deleted: [] }, meta: 'App builder · undo' });
        saveChats();
        renderChat();
      }),
    }, '↶ Undo'));
  }
  box.append(head);
  if (frame) box.append(frame);
  const files = (a.written || []).length + (a.deleted || []).length;
  if (files) {
    box.append(el('details', { class: 'app-files' },
      el('summary', { class: 'muted tiny' }, `${a.written.length} file${a.written.length === 1 ? '' : 's'} written${a.deleted && a.deleted.length ? `, ${a.deleted.length} deleted` : ''}`),
      el('div', { class: 'chips' }, ...a.written.map((f) => el('span', { class: 'chip' }, f)), ...(a.deleted || []).map((f) => el('span', { class: 'chip warn' }, `deleted ${f}`)))));
  }
  if (a.buildLog) box.append(el('details', { class: 'app-files' }, el('summary', { class: 'muted tiny' }, 'Build output'), el('pre', {}, a.buildLog.slice(-3000))));
  return box;
}

// ------------------------------------------------------------------ films (Video studio from the chat)
function filmSnap(o) {
  return {
    src: 'idea', type: o.type || 'auto', autoType: o.autoType || null, idea: o.idea, script: '', style: '', model: 'wan22', aspect: o.aspect || '16:9', steps: '', detail: '', output: '720', neg: '', enhance: true,
    voiceOn: o.voice !== false, voice: o.voiceId || '', rate: '0', subs: true, sfxOn: true, music: null, shots: o.shots, cast: {}, result: o.result || null,
  };
}

async function filmProject(id) {
  const d = await tlData('video');
  return d.sessions.find((s) => s.id === id) || null;
}

/** Keeps the Video studio's screen on the same project as the chat (so its autosave never mixes them up). */
async function filmShowInStudio(id) {
  if (typeof VID !== 'undefined' && VID.meta && typeof videoProjectOpen === 'function') await videoProjectOpen(id);
}

async function runFilmInChat(text, intent) {
  const o = intent.options || {};
  const meta = await cc.videoMeta();
  const voiceId = (meta.voices[0] || {}).id || '';
  CS.stage = 'Writing the storyboard';
  const sb = await cc.videoStoryboard({ script: `A video about: ${text}. Write the narration too.`, type: o.type || 'auto', maxShots: o.shots || 8, chatModel: chat.model });
  const shots = sb.shots.map((s) => ({ prompt: s.prompt, narration: s.narration, seconds: s.seconds, mode: 'ai' }));
  const title = text.replace(/^\/\w+\s*/, '').slice(0, 50) || 'Video from the chat';
  const s = await tlNewSession('video', { title });
  const snap = filmSnap({ idea: text, aspect: o.aspect, type: o.type, autoType: sb.type, voice: o.voice, voiceId, shots });
  await tlRecord('video', { prompt: text, kind: 'board', reply: `Storyboard from the chat: ${shots.length} shots in ${sb.typeLabel} style.`, snap });
  s.state = snap;
  tlSave('video');
  await filmShowInStudio(s.id);
  const secs = shots.reduce((n, x) => n + (Number(x.seconds) || 4), 0);
  const msg = {
    role: 'assistant',
    content: `Here is the storyboard: **${shots.length} shots**, about ${secs >= 90 ? `${Math.round(secs / 6) / 10} min` : `${Math.round(secs)} s`}, in ${sb.typeLabel} style${snap.voiceOn ? ', with narration and subtitles' : ''}.\n\n${shots.map((x, i) => `${i + 1}. ${x.prompt}${x.narration ? `\n   🗣 _${x.narration}_` : ''}`).join('\n')}\n\nAsk for changes (“make shot 3 a close-up”, “add a happier ending”), or say **render it** to make the video on your GPUs.`,
    film: { projectId: s.id, shots: shots.length, aspect: snap.aspect, status: 'board' },
    choices: [{ label: '🎞 Render it', text: 'render it' }, { label: '🎬 Open in Video studio', text: '', open: s.id }],
    meta: `Video studio · ${chat.model} · ${sb.typeLabel}`,
  };
  msg.choices = msg.choices.filter((c) => !c.open); // the card has its own Open button
  chat.messages.push(msg);
}

async function runFilmChange(text) {
  const prev = lastWith('film');
  if (!prev) throw new Error('There is no video in this chat yet. Describe one first.');
  const s = await filmProject(prev.film.projectId);
  if (!s || !s.state) throw new Error('That video project was deleted in the Video studio.');
  CS.stage = 'Changing the storyboard';
  const r = await cc.videoRevise({ shots: s.state.shots || [], instruction: text, type: s.state.type === 'auto' ? s.state.autoType : s.state.type, title: s.state.idea || s.title, chatModel: chat.model });
  const shots = r.shots || s.state.shots;
  const snap = { ...s.state, shots, result: null };
  await tlData('video').then((d) => (d.current = s.id));
  await tlRecord('video', { prompt: text, kind: 'chat', reply: r.note || 'Storyboard changed.', snap });
  s.state = snap;
  tlSave('video');
  await filmShowInStudio(s.id);
  chat.messages.push({
    role: 'assistant',
    content: `${r.note || 'Changed the storyboard.'}\n\n${shots.map((x, i) => `${i + 1}. ${x.prompt}${x.narration ? `\n   🗣 _${x.narration}_` : ''}`).join('\n')}\n\nSay **render it** when it looks right.`,
    film: { projectId: s.id, shots: shots.length, aspect: snap.aspect, status: 'board' },
    choices: [{ label: '🎞 Render it', text: 'render it' }],
    meta: `Video studio · ${chat.model}`,
  });
}

/** Starts the render and returns at once: the chat stays free while the GPUs work; the card shows progress. */
async function runFilmRender() {
  const prev = lastWith('film');
  if (!prev) throw new Error('There is no video in this chat yet. Describe one first.');
  if (CS.film || (typeof VID !== 'undefined' && VID.rendering)) throw new Error('A video is already rendering. Wait for it to finish.');
  const s = await filmProject(prev.film.projectId);
  if (!s || !s.state || !(s.state.shots || []).length) throw new Error('That video project has no shots any more.');
  const st = s.state;
  const msg = { role: 'assistant', content: `Rendering **${st.shots.length} shots** on your GPUs. This takes a while (often 10–40 minutes); you can keep chatting meanwhile.`, film: { projectId: s.id, shots: st.shots.length, aspect: st.aspect, status: 'rendering', stage: 'Starting the render workers', done: 0, t0: Date.now() }, meta: 'Video studio · render' };
  chat.messages.push(msg);
  const job = { msg, chatId: chat.id, drawn: 0 };
  CS.film = job;
  if (typeof VID !== 'undefined') VID.rendering = true;
  const finish = () => {
    CS.film = null;
    if (typeof VID !== 'undefined') VID.rendering = false;
    const c = chats.list.find((x) => x.id === job.chatId);
    if (c) c.updated = Date.now();
    saveChats();
    chatStudioRedraw(job.chatId);
  };
  cc.videoRender({
    title: (st.idea || s.title || 'video').split('\n')[0].slice(0, 60), model: st.model || 'wan22', aspect: st.aspect || '16:9', detail: st.detail || '', output: st.output || '720', style: st.style || '', negative: st.neg || '',
    type: st.type === 'auto' && st.autoType ? st.autoType : st.type, source: st.src || 'idea', enhance: st.enhance !== false, chatModel: chat.model,
    voice: { on: st.voiceOn !== false && !!st.voice, id: st.voice, rate: Number(st.rate) || 0 }, cast: st.cast || {}, sfx: st.sfxOn !== false, subtitles: st.subs !== false, music: st.music || null,
    shots: st.shots,
  }).then(async (r) => {
    const mins = Math.max(1, Math.round((Date.now() - msg.film.t0) / 60000));
    msg.film = { ...msg.film, status: 'done', stage: null, file: r.file };
    msg.content = `✅ Your video is ready: ${r.shots} shots, ${r.seconds >= 90 ? `${Math.round(r.seconds / 6) / 10} min` : `${r.seconds} s`}, made in ${mins} min. Ask for changes and say “render it” again for a new version.`;
    msg.files = [{ path: r.file, name: r.file.split(/[\\/]/).pop(), mime: 'video/mp4' }];
    msg.meta = 'Video studio · render';
    try {
      const d = await cc.videoRead(r.file);
      if (d && typeof mediaCache !== 'undefined') mediaCache[r.file] = d;
    } catch (_) {
      /* too large to preview: Open still works */
    }
    const res = { file: r.file, shots: r.shots, seconds: r.seconds, subtitles: r.subtitles, size: `${st.output || '720'}p`, minutes: mins };
    const p = await filmProject(s.id);
    if (p) {
      p.state = { ...p.state, result: res };
      const e = p.entries[p.entries.length - 1];
      p.entries.push({ id: `${Date.now().toString(36)}r`, time: Date.now(), prompt: 'Render the video', kind: 'render', reply: msg.content.slice(0, 300), snap: p.state });
      if (e) p.updated = Date.now();
      tlSave('video');
    }
    finish();
  }).catch((e) => {
    msg.film = { ...msg.film, status: 'error', stage: null };
    msg.error = true;
    msg.content = `The render failed: ${e.message}`;
    finish();
  });
}

function filmCard(m) {
  const f = m.film;
  const box = el('div', { class: 'film-card' });
  if (f.status === 'rendering') {
    const pct = f.shots ? Math.round(((f.done || 0) / f.shots) * 100) : 0;
    box.append(
      el('div', { class: 'typing' }, el('div', { class: 'spinner' }), el('span', {}, `${f.stage || 'Rendering'} · ${Math.round((Date.now() - f.t0) / 60000)} min`)),
      el('div', { class: 'meter-track' }, el('div', { class: 'meter-fill ok', style: `width:${Math.max(3, pct)}%` })),
      el('div', { class: 'muted tiny' }, `${f.done || 0} of ${f.shots} shots done`));
  }
  box.append(el('div', { class: 'media-actions' }, el('button', { class: 'btn small', onclick: () => act(null, async () => {
    showPage('video');
    await filmShowInStudio(f.projectId);
    if (typeof videoProjectOpen === 'function') await videoProjectOpen(f.projectId);
  }) }, '🎬 Open in Video studio')));
  return box;
}

// ------------------------------------------------------------------ writing & research
async function runWritingInChat(text, intent, atts) {
  const o = intent.options || {};
  if (!o.topic) throw new Error('Say the topic, e.g. “write my final year project on the effect of inflation on small businesses”.');
  const details = atts.filter((a) => a.kind === 'text' && a.text).map((a) => `${a.name}:\n${a.text}`).join('\n\n').slice(0, 6000);
  CS.stage = 'Planning the chapters';
  const t0 = Date.now();
  const r = await cc.writingProject({ topic: o.topic, type: o.type, level: o.level, style: o.style, length: o.length, details: details || undefined, model: chat.model, research: true });
  const p = r.project || {};
  const chapters = (p.chapters || []).length;
  const refs = (p.references || []).length;
  const name = String(r.file).split(/[\\/]/).pop();
  const preview = String(r.text || '').split('\n').filter((l) => l.trim()).slice(0, 14).join('\n');
  chat.messages.push({
    role: 'assistant',
    content: `Here is your ${o.type === 'thesis' ? 'thesis' : o.type === 'paper' ? 'research paper' : o.type === 'essay' || o.type === 'assignment' ? 'paper' : 'project'}: **“${p.title || o.topic}”**${chapters ? ` — ${chapters} chapters` : ''}${refs ? `, ${refs} references (${String(o.style || 'apa').toUpperCase()})` : ''}. It's saved as ${name}.\n\n${preview ? `> ${preview.replace(/\n/g, '\n> ').slice(0, 1600)}\n\n` : ''}Read it through and check every reference before you submit it. You can open it in the Writing & research page to change it, or say “check it for plagiarism”.`,
    files: [{ path: r.file, name, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
    writing: { file: r.file, text: String(r.text || '').slice(0, 60_000) },
    meta: `Writing & research · ${chat.model} · ${Math.round((Date.now() - t0) / 60000) || 1} min`,
  });
}

async function runPlagInChat(text, atts) {
  let src = atts.filter((a) => a.kind === 'text' && a.text).map((a) => a.text).join('\n\n');
  let from = atts.filter((a) => a.kind === 'text').map((a) => a.name).join(', ');
  if (!src) {
    const after = /[:\n]\s*([\s\S]{200,})$/.exec(text);
    if (after) {
      src = after[1];
      from = 'the text in your message';
    }
  }
  if (!src) {
    const w = lastWith('writing');
    if (w) {
      src = w.writing.text;
      from = w.files && w.files[0] ? w.files[0].name : 'the project above';
    }
  }
  if (!src) throw new Error('Attach the document (📎) or paste the text after “check for plagiarism:”, then send it again.');
  CS.stage = 'Searching the web for matching text';
  const r = await cc.writingPlagiarism(src.slice(0, 60_000));
  const verdict = r.score < 10 ? 'Looks original.' : r.score < 25 ? 'Some text matches pages on the web: check those sentences and cite the sources.' : 'A lot of text matches pages on the web: rewrite those parts in your own words and cite the sources.';
  const hits = (r.sentences || []).filter((s) => s.source).slice(0, 8);
  chat.messages.push({
    role: 'assistant',
    content: `**${r.score}% similarity** (${r.originality}% original) for ${from}. ${verdict}\n\n${r.words} words · ${r.checkedSentences} passages searched · ${r.searchedPages} pages compared.${hits.length ? `\n\n**Matching sentences**\n${hits.map((s) => `- “${s.text.slice(0, 220)}” [${s.source}]`).join('\n')}` : ''}`,
    sources: (r.sources || []).map((s) => ({ n: s.n, title: `${s.title || s.url} · ${s.percent}%`, url: s.url })),
    meta: `Plagiarism check · ${Math.round(r.ms / 1000)}s`,
  });
}

/** A presentation researched on the web (sources slide included). */
async function runResearchDeckInChat(text, intent) {
  const o = intent.options || {};
  CS.stage = 'Researching the topic on the web';
  const t0 = Date.now();
  const r = await cc.writingDeck({ topic: text.replace(/^\/\w+\s*/, ''), slides: o.slides || 10, tone: o.tone || 'professional', model: chat.model, research: true });
  const name = String(r.file).split(/[\\/]/).pop();
  const office = await officeFromDesign(r.file, r.projectId, r.title);
  chat.messages.push({
    ...(office ? { office } : {}),
    role: 'assistant',
    content: `Here is your researched presentation${r.title ? `: “${r.title}”` : ''} (${r.slides} slides, ${r.sources.length} web sources). It's saved as ${name}.`,
    files: [{ path: r.file, name, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }],
    design: { id: r.projectId, kind: 'deck' },
    sources: r.sources,
    meta: `Design studio · researched · ${Math.round((Date.now() - t0) / 1000)}s`,
  });
}

/** "make the slides darker" after a design: the Design studio changes it and saves the file again. */
async function runDesignChange(text) {
  const prev = lastWith('design');
  if (!prev) throw new Error('There is no design in this chat yet.');
  // a Word file you edited in the preview is changed as a file from then on (so your edits stay)
  if (prev.office && prev.office.kind === 'docx') {
    const cur = await cc.officeGet(prev.office.id).catch(() => null);
    if (cur && !cur.designId) return runOfficeChange(text, {}, []);
  }
  const t0 = Date.now();
  CS.stage = 'Applying your changes';
  const p = await cc.designLoad(prev.design.id);
  const next = await cc.designRevise(p, text, { model: chat.model || undefined });
  CS.stage = 'Saving the file';
  const kind = next.kind;
  const format = { deck: 'pptx', doc: 'docx', graphic: 'png', site: 'html', logo: 'png' }[kind];
  const file = await cc.designExport(next, format, kind === 'logo' ? { index: 0 } : {});
  if (typeof designThumbs !== 'undefined') delete designThumbs[next.id];
  const name = String(file).split(/[\\/]/).pop();
  const office = await officeFromDesign(file, next.id, next.spec && next.spec.title);
  chat.messages.push({
    ...(office ? { office } : {}),
    role: 'assistant',
    content: `Done: I changed your ${(typeof DESIGN_LABEL !== 'undefined' && DESIGN_LABEL[kind]) || 'design'} and saved it again as ${name}. Keep asking for changes, or open it in the Design studio.`,
    files: [{ path: file, name, mime: { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', png: 'image/png', html: 'text/html' }[format] }],
    design: { id: next.id, kind },
    meta: `Design studio · ${chat.model || ''} · ${Math.round((Date.now() - t0) / 1000)}s`,
  });
}

// ------------------------------------------------------------------ Office files (Excel, Word, PowerPoint)
const OFFICE_APP = { xlsx: ['📗', 'Excel'], docx: ['📘', 'Word'], pptx: ['📙', 'PowerPoint'] };
const officeLine = (o) => `${OFFICE_APP[o.kind][0]} **${o.title}** · ${o.name}${o.summary ? ` · ${o.summary}` : ''}`;

async function runSheetInChat(text, atts) {
  const t0 = Date.now();
  CS.stage = 'Designing the workbook';
  const source = atts.filter((a) => a.kind === 'text' && a.text).map((a) => `${a.name}:\n${a.text}`).join('\n\n').slice(0, 20000);
  const o = await cc.officeCreateSheet({ prompt: text, source, model: chat.model });
  chat.messages.push({
    role: 'assistant',
    content: `Here is your Excel workbook: ${officeLine(o)}.\n\nClick **✎ Edit cells** in the preview to type values or formulas yourself, or ask for changes here (“add a column for VAT”, “sort by date”, “add a chart sheet with monthly totals”).`,
    office: o,
    meta: `Excel · ${chat.model} · ${Math.round((Date.now() - t0) / 1000)}s`,
  });
}

/** The newest card for a file, its "office" record replaced (after a save, an undo or a change). */
function officeUpdate(info) {
  for (const c of chats.list) for (const m of c.messages) if (m.office && m.office.id === info.id) m.office = { ...info };
  saveChats();
}

async function runOfficeOpen(atts) {
  const att = atts.find((a) => a.office && a.path);
  if (!att) throw new Error('Attach a Word (.docx), Excel (.xlsx) or PowerPoint (.pptx) file first (📎).');
  CS.stage = `Opening ${att.name}`;
  const o = await cc.officeOpen(att.path);
  chat.messages.push({ role: 'assistant', content: `Opened ${officeLine(o)}.${o.editable ? ' Click ✎ Edit in the preview to change it yourself, or ask me for changes.' : ' Ask me for changes and I will rebuild the deck in the Design studio.'}`, office: o, meta: `${OFFICE_APP[o.kind][1]} · preview` });
}

async function runOfficeChange(text, intent, atts) {
  const t0 = Date.now();
  let o;
  if (intent.attached) {
    const att = atts.find((a) => a.office && a.path);
    if (!att) throw new Error('Attach the Office file you want to change (📎).');
    if (att.office === 'pptx') {
      // decks are rebuilt by the Design studio from their slide text plus your change
      return runDesignInChat(`${text}. Rebuild the attached presentation "${att.name}" with this change, keeping its content and order.`, { kind: 'design', design: 'deck', options: {} }, atts);
    }
    CS.stage = `Opening ${att.name}`;
    o = await cc.officeOpen(att.path);
  } else {
    const prev = lastWith('office');
    if (!prev) throw new Error('There is no Excel, Word or PowerPoint file in this chat yet. Make one first, or attach one (📎).');
    o = prev.office;
  }
  if (o.kind === 'pptx' && o.designId) return runDesignChange(text);
  if (o.kind === 'pptx') {
    const slides = await cc.officeText(o.id);
    return runDesignInChat(`${text}. Rebuild this presentation with that change, keeping its content and order.`, { kind: 'design', design: 'deck', options: {} }, [{ kind: 'text', name: o.name, text: slides }]);
  }
  CS.stage = o.kind === 'xlsx' ? 'Changing the workbook' : 'Changing the document';
  const next = await cc.officeRevise(o.id, text, chat.model);
  officeUpdate(next);
  chat.messages.push({ role: 'assistant', content: `Done. ${officeLine(next)}. Not right? Press ↶ Undo on the card, or ask again.`, office: next, meta: `${OFFICE_APP[next.kind][1]} · ${chat.model} · ${Math.round((Date.now() - t0) / 1000)}s` });
}

/** The Office card: live preview (with its own Edit mode), open in Office, save as, undo. */
function officeCard(m) {
  const o = m.office;
  const [icon, appName] = OFFICE_APP[o.kind] || ['📄', 'Office'];
  const box = el('div', { class: 'app-card office-card' });
  const frame = o.url ? el('iframe', { class: `app-frame office-frame ${o.kind}`, src: o.url, title: `${o.title} preview`, 'data-id': o.id, sandbox: 'allow-scripts allow-same-origin allow-modals' }) : null;
  const head = el('div', { class: 'app-card-head' },
    el('b', {}, `${icon} ${o.title}`),
    el('span', { class: 'muted tiny' }, o.name),
    el('span', { class: 'grow' }),
    frame ? el('button', { class: 'btn small', title: 'Reload the preview', onclick: () => act(null, async () => { const info = await cc.officeGet(o.id); officeUpdate(info); frame.src = info.url; }) }, '↻') : '',
    frame ? el('button', { class: 'btn small', title: 'Taller preview', onclick: () => box.classList.toggle('tall') }, '⤢') : '',
    el('button', { class: 'btn small primary', title: `Open the file in Microsoft ${appName} (or the app that opens ${o.kind} files)`, onclick: () => cc.studioOpen(o.file, false) }, `Open in ${appName}`),
    el('button', { class: 'btn small', onclick: () => act(null, async () => { const to = await cc.studioSaveAs(o.file); if (to) toast(`Saved to ${to}`); }) }, '💾 Save as…'),
    el('button', { class: 'btn small ghost', onclick: () => cc.studioOpen(o.file, true) }, 'Show in folder'),
    m.design ? el('button', { class: 'btn small ghost', onclick: () => act(null, async () => {
      const p = await cc.designLoad(m.design.id);
      showPage('design');
      if (typeof designLoadPreview === 'function') await designLoadPreview(p);
    }) }, '🎨 Design studio') : '');
  if (o.canUndo) {
    head.append(el('button', {
      class: 'btn small ghost', title: 'Go back to the version before the last change',
      onclick: (ev) => act(ev.currentTarget, async () => {
        const info = await cc.officeUndo(o.id);
        officeUpdate(info);
        renderChat();
        toast('Went back to the previous version.');
      }),
    }, '↶ Undo'));
  }
  box.append(head);
  if (frame) box.append(frame);
  return box;
}

// Edits saved inside a preview ("💾 Save" in its toolbar) come here; only our own Office previews may save.
window.addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || d.type !== 'cc-office-save' || typeof d.id !== 'string') return;
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(e.origin)) return;
  const frame = [...document.querySelectorAll('iframe.office-frame')].find((f) => f.contentWindow === e.source);
  if (!frame || frame.dataset.id !== d.id) return;
  try {
    const info = await cc.officeSave(d.id, d.data);
    e.source.postMessage({ type: 'cc-office-saved', id: d.id }, e.origin);
    officeUpdate(info);
    toast(`Saved ${info.name}`);
    setTimeout(() => chatStudioRedraw(chat && chat.id), 700);
  } catch (err) {
    e.source.postMessage({ type: 'cc-office-saved', id: d.id, error: err.message }, e.origin);
    toast(err.message, true);
  }
});

/** A Word or PowerPoint file the Design studio just made: shown with the same live preview. */
async function officeFromDesign(file, designId, title) {
  if (!/\.(docx|pptx)$/i.test(String(file))) return null;
  try {
    return await cc.officeOpen(file, { designId, title });
  } catch (_) {
    return null;
  }
}

const STUDIO_LABEL = {
  studio: '🎞 Running a Studio app',
  app: '🧩 Building the app', 'app-change': '🧩 Changing the app', 'app-run': '▶ Running the app', 'app-deploy': '🚀 Deploying the app',
  film: '🎬 Writing the storyboard', 'film-change': '🎬 Changing the storyboard', 'film-render': '🎞 Rendering the video',
  writing: '🎓 Writing the project', plag: '🔎 Checking for plagiarism', 'design-change': '🎨 Changing the design', help: '💡 What I can do',
  sheet: '📗 Making the Excel workbook', 'office-change': '✏️ Changing the file', 'office-open': '📂 Opening the file',
  'gpu-stop': '■ Stopping GPU activity', 'gpu-free': '■ Clearing GPU memory',
  crew: '🛠 The tool crew is working', 'crew-change': '🛠 The tool crew is changing it', 'save-to': '💾 Saving the files', team: '👥 The agent team is working',
};

// ------------------------------------------------------------------ the tool crew
/** "design a payment plugin" / "an email template with Acme's logo": several tools work together, live in the chat. */
async function runCrewInChat(text, intent, atts) {
  const prev = intent.kind === 'crew-change' ? lastWith('crew') : null;
  if (intent.kind === 'crew-change' && !prev) throw new Error('There is nothing from the crew in this chat yet. Ask for something first, e.g. “design a payment plugin”.');
  const kind = prev ? prev.crew.kind : intent.crew === 'email' ? 'email' : 'software';
  const images = atts.filter((a) => a.kind === 'image' && a.path).map((a) => a.path);
  const forChat = chat;
  const t0 = Date.now();
  const projRoot = typeof projectRootOf === 'function' ? projectRootOf(chat) : null;
  if (projRoot) await cc.devCheckpoint(projRoot).catch(() => null);
  const msg = { role: 'assistant', content: '', steps: [{ kind: 'running', title: kind === 'email' ? '📧 Starting: researcher → designer → builder → preview' : '🛠 Starting: architect → designer → coder → tester → debugger', detail: '' }], wsPending: true, meta: `Tool crew · ${chat.model}` };
  forChat.messages.push(msg);
  renderChat();
  // "continue" / "try again" after a crew run that failed: the same request again (files made so far are kept)
  const goal = intent.retryGoal || text;
  let r;
  try {
    r = await cc.crewRun({ chatId: forChat.id, title: forChat.title, goal, kind, images, model: forChat.model, prior: prev ? prev.crew : null });
  } catch (e) {
    msg.crewRetry = { goal, kind }; // remembered, so "continue" / "try again" runs it again
    throw e;
  } finally {
    msg.wsPending = false;
  }
  msg.crew = r;
  msg.files = (r.files || []).filter((f) => f.mime !== 'inode/directory').slice(0, 6).map((f) => ({ path: f.path, name: f.name, mime: f.mime }));
  const lines = [];
  if (r.kind === 'email') {
    lines.push(`Here is the e-mail: **${r.subject}**${r.logoSource ? ` (logo from ${r.logoSource})` : ''}. The preview below is what a mail program shows; the .eml opens in Outlook / Thunderbird / Windows Mail ready to send.`);
  } else if (r.checks) {
    // a platform with its own checks (WordPress, WooCommerce, browser extension)
    const name = (r.root || '').split(/[\\/]/).pop();
    lines.push(`**${name}** (${r.platformLabel}) is ready: ${r.written.length} file(s). ${r.checks.ok ? 'The automatic checks **pass** ✓' : `**${r.checks.issues.length} problem(s)** are left after two fix rounds (say “fix the problems” to try again):`}${r.checks.ok && r.checks.php === false ? ' (WordPress rules checked; PHP syntax not run because PHP isn’t installed on this PC).' : ''}`);
    if (!r.checks.ok) lines.push(...r.checks.issues.slice(0, 8).map((i) => `- \`${i.file}\`: ${i.problem}`));
    if (r.zip && /^wp-|woocommerce/.test(r.platform || '')) lines.push('', `**Install it:** WordPress admin → Plugins → Add New → Upload Plugin → choose **${r.zip.split(/[\\/]/).pop()}** → Install Now → Activate. Try it on a test site first.`);
    else if (r.zip) lines.push('', `Packed as **${r.zip.split(/[\\/]/).pop()}**.`);
    lines.push('The plan is in docs/ARCHITECTURE.md (not included in the zip).');
  } else {
    lines.push(`**${(r.root || '').split(/[\\/]/).pop()}** is ready: ${r.written.length} file(s), tests ${r.tests === 'pass' ? '**pass** ✓' : r.tests === 'fail' ? '**still fail** after two debugging rounds (say “fix the failing tests” to try again)' : 'were not run'}.`);
    lines.push('The plan is in docs/ARCHITECTURE.md and the look in design/mockup.html (preview below).');
  }
  if (r.saved && r.saved.length) lines.push(`Saved to ${r.saved.join(', ')}.`);
  lines.push('', 'Keep talking to change it (you can attach a screenshot or sketch too), or say “save it to D:\\Folder”.');
  msg.content = lines.join('\n');
  msg.meta = `Tool crew · ${r.model || forChat.model} · ${Math.round((Date.now() - t0) / 1000)}s`;
  forChat.wsCount = (forChat.wsCount || 0) + 1;
  if (typeof refreshWorkspace === 'function') refreshWorkspace(true);
}

/** The crew's result in the chat: a live preview and buttons. */
function crewCard(m) {
  const c = m.crew;
  const url = c.previewUrl || c.mockupUrl;
  const box = el('div', { class: 'app-card crew-card' });
  if (url) box.append(el('iframe', { class: `app-frame${c.kind === 'email' ? ' email-frame' : ''}`, src: url, sandbox: 'allow-scripts allow-forms', title: 'Preview' }));
  box.append(
    el('div', { class: 'media-actions' },
      url ? el('span', { class: 'muted tiny' }, c.previewUrl ? (c.kind === 'email' ? 'E-mail preview' : 'App preview') : 'Design mock-up') : '',
      el('button', { class: 'btn small', onclick: () => act(null, async () => { const to = await cc.pickFolder('Save to which folder?'); if (to) toast(`Saved: ${(await cc.saveFilesTo(crewMain(c), to)).join(', ')}`); }) }, '💾 Save to folder…'),
      el('button', { class: 'link', onclick: () => cc.studioOpen(c.root, false) }, 'Open folder'),
      ...(c.kind === 'email' ? [' · ', el('button', { class: 'link', title: 'Opens the .eml in your mail program', onclick: () => cc.studioOpen(crewMain(c)[0], false) }, 'Open in mail program')] : []),
      ...(c.mockup ? [' · ', el('button', { class: 'link', onclick: () => cc.studioOpen(c.mockup, false) }, 'Open mock-up in browser')] : [])
    )
  );
  return box;
}
function crewMain(c) {
  const main = (c.files || []).filter((f) => f.main).map((f) => f.path);
  return main.length ? main : [c.root];
}

/** "save it to D:\Mail": the latest files made in this chat go to that folder. */
async function runSaveTo(intent) {
  const target = intent.target || '';
  if (!target) throw new Error('Say where to save it, e.g. “save it to D:\\Mail” or “to my Desktop”.');
  let files = [];
  for (let i = chat.messages.length - 1; i >= 0 && !files.length; i--) {
    const m = chat.messages[i];
    if (m.role !== 'assistant') continue;
    if (m.crew) files = crewMain(m.crew);
    else if (m.app && m.app.root) files = [m.app.root];
    else if (m.office && m.office.file) files = [m.office.file];
    else if (m.files && m.files.length) files = m.files.map((f) => f.path);
  }
  if (!files.length) throw new Error('Nothing has been made in this chat yet, so there is nothing to save.');
  const saved = await cc.saveFilesTo(files, target);
  chat.messages.push({ role: 'assistant', content: `Saved ${saved.length === 1 ? 'it' : `${saved.length} items`} to:\n${saved.map((p) => `- ${p}`).join('\n')}`, files: saved.filter((p) => /\.\w{2,5}$/.test(p)).map((p) => ({ path: p, name: p.split(/[\\/]/).pop(), mime: '' })), meta: '💾 Saved' });
}

/** "stop all GPUs" / "/stopgpu [account]" / "free the GPU memory": stops GPU work right from the chat. */
async function runGpuStopInChat(intent) {
  const free = intent.kind === 'gpu-free';
  const want = String(intent.text || '').toLowerCase();
  const runtimes = typeof allRuntimes === 'function' ? allRuntimes() : [];
  // an account named in the message ("stop the gpu on kaggle bob"), else every account with GPU work
  const named = runtimes.filter((r) => want && [r.id, r.email, r.username].filter(Boolean).some((n) => want.includes(String(n).toLowerCase())));
  let results;
  if (named.length) results = await Promise.all(named.map((r) => cc.gpuStop(r.id, free ? 'release' : 'stop')));
  else if (free) {
    const online = runtimes.filter((r) => r.provider === 'google' && (r.heartbeat || {}).state === 'online');
    results = await Promise.all(online.map((r) => cc.gpuStop(r.id, 'release')));
  } else results = await cc.gpuStopAll();
  const lines = (results || []).map((r) => `- **${String(r.account).replace(/^kaggle:/, 'Kaggle ')}**: ${(r.steps || []).join(' ')}`);
  chat.messages.push({
    role: 'assistant',
    content: lines.length
      ? `${free ? 'Cleared the GPU memory' : 'Stopped the GPU activity'}:\n\n${lines.join('\n')}\n\nYou can also stop single accounts, and turn on automatic stopping of idle or stuck GPUs, on the **Accounts** page.`
      : free
        ? 'No Colab runtime is online, so there is no GPU memory to clear.'
        : 'Nothing is running on your GPUs right now.',
    meta: free ? 'GPU memory' : 'Stop GPU',
  });
}
const STUDIO_KINDS = new Set(Object.keys(STUDIO_LABEL));

/** "/studio relight: warm light" with a picture: one of the Studio's apps, its result in the chat. */
async function runStudioAppInChat(text, atts) {
  const files = atts.map((a) => a.path).filter(Boolean);
  const last = files.length ? null : lastChatImage(chat.messages.length - 1);
  const r = await cc.stAsk(text, files.length ? files : last ? [last] : []);
  if (r.choices) {
    chat.messages.push({ role: 'assistant', content: r.choices.length ? 'Which Studio app do you mean? Attach your picture or clip, then send the command with its name.' : 'Name the Studio app after the command, e.g. `/studio remove background`. Every app is on the Studio page.', choices: r.choices.map((c) => ({ label: `${c.name} · ${c.what}`, text: `/studio ${c.name}: `, send: false })), meta: 'Studio' });
    return;
  }
  if (r.missing.length) {
    chat.messages.push({ role: 'assistant', content: `**${r.name}** still needs: ${r.missing.join(', ')}. Attach it and send the command again, or fill in the form on the Studio page.`, meta: 'Studio' });
    return;
  }
  const item = await cc.stRun({ id: `chat-${Date.now().toString(36)}`, app: r.app, values: r.values });
  for (const f of item.files) if (f.mime.startsWith('video/')) mediaCache[f.path] = await cc.comfyRead(f.path).catch(() => null);
  chat.messages.push({ role: 'assistant', content: item.note || '', files: item.files, meta: `Studio · ${item.name} · ${String(item.account || '').replace(/^kaggle:/, 'Kaggle · ')} · ${Math.round(item.ms / 1000)}s` });
}

/** Runs a studio request from the chat; returns false when the intent isn't one of these. */
async function runStudioInChat(intent, text, atts) {
  CS.busy = true;
  CS.stage = null;
  try {
    switch (intent.kind) {
      case 'help':
        chatHelp();
        break;
      case 'gpu-stop':
      case 'gpu-free':
        await runGpuStopInChat(intent);
        break;
      case 'studio':
        await runStudioAppInChat(text, atts);
        break;
      case 'crew':
      case 'crew-change':
        await runCrewInChat(text, intent, atts);
        break;
      case 'save-to':
        await runSaveTo(intent);
        break;
      case 'team':
        await runTeamInChat(text, atts);
        break;
      case 'app':
      case 'app-change':
        await runAppInChat(text, intent);
        break;
      case 'app-run':
        await runAppRun();
        break;
      case 'app-deploy':
        await runAppDeploy(intent);
        break;
      case 'film':
        await runFilmInChat(text, intent);
        break;
      case 'film-change':
        await runFilmChange(text);
        break;
      case 'film-render':
        await runFilmRender();
        break;
      case 'writing':
        await runWritingInChat(text, intent, atts);
        break;
      case 'plag':
        await runPlagInChat(text, atts);
        break;
      case 'design-change':
        await runDesignChange(text);
        break;
      case 'sheet':
        await runSheetInChat(text, atts);
        break;
      case 'office-change':
        await runOfficeChange(text, intent, atts);
        break;
      case 'office-open':
        await runOfficeOpen(atts);
        break;
      default:
        return false;
    }
    return true;
  } finally {
    CS.busy = false;
    CS.stage = null;
  }
}
