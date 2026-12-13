'use strict';
// Code: what OpenHands may do without asking, its sessions, and the addresses the built-in browser opens.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { OpenHands, decide } = require('../src/main/openhands');
const { toUrl, isLocal } = require('../src/main/codeBrowser');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-oh-'));
const tick = () => new Promise((r) => setTimeout(r, 15));

test('addresses: websites and this PC yes; files, scripts and sign-ins in the address no', () => {
  assert.equal(toUrl('localhost:3000'), 'http://localhost:3000/');
  assert.equal(toUrl('127.0.0.1:8080/a?b=1'), 'http://127.0.0.1:8080/a?b=1');
  assert.equal(toUrl('example.com'), 'https://example.com/');
  for (const bad of ['', 'two words', 'javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,x', 'about:blank', 'https://user:pw@example.com', 'nodots']) assert.equal(toUrl(bad), null, bad);
  assert.ok(isLocal('http://app.localhost:5173/') && isLocal('http://[::1]:3000'));
  assert.ok(!isLocal('http://localhost.evil.com') && !isLocal('http://127.0.0.1.nip.io') && !isLocal('nonsense'));
});

test('approvals: files, commands and websites', () => {
  const root = tmp();
  const d = (tool, args, o = {}) => decide({ mode: 'edits', root, tool, args, ...o });
  const file = (command, p) => ({ command, path: p });
  assert.deepEqual(d('file_editor', file('create', path.join(root, 'new', 'a.js'))), {});
  assert.ok(d('file_editor', file('create', path.join(root, 'a.js')), { mode: 'ask' }).ask);
  assert.deepEqual(d('file_editor', file('view', path.join(root, 'a.js')), { mode: 'ask' }), {});
  for (const p of [path.join(root, '..', 'x.txt'), `${root}-other\\x.txt`, 'C:\\Windows\\win.ini']) {
    assert.ok(d('file_editor', file('view', p), { mode: 'auto', allowAll: true }).ask, p);
  }
  // a link inside the project that leads out of it
  const out = tmp();
  fs.symlinkSync(out, path.join(root, 'link'), 'junction');
  assert.ok(d('file_editor', file('create', path.join(root, 'link', 'a.txt')), { mode: 'auto' }).ask);

  assert.ok(d('terminal', { command: 'npm test' }).ask);
  assert.deepEqual(d('terminal', { command: 'npm test' }, { mode: 'auto' }), {});
  assert.deepEqual(d('terminal', { command: 'npm test' }, { allowAll: true }), {});
  assert.ok(d('terminal', { command: 'Remove-Item C:\\x -Recurse -Force' }, { mode: 'auto', allowAll: true }).ask);
  assert.ok(d('terminal', { command: 'dir' }, { mode: 'auto', denied: { run_command: 'deny' } }).deny);
  assert.ok(d('file_editor', file('create', path.join(root, 'a.js')), { denied: { write_file: 'deny' } }).deny);

  const web = (args, o) => d('app_browser', args, { mode: 'auto', allowAll: true, ...o });
  assert.deepEqual(web({ command: 'open', url: 'localhost:3000' }), {});
  assert.deepEqual(web({ command: 'click', element: 1 }, { pageUrl: 'http://localhost:3000/' }), {});
  assert.ok(web({ command: 'open', url: 'https://example.com' }).ask);
  const known = { hosts: new Set(['example.com']), pageUrl: 'https://example.com/a' };
  assert.deepEqual(web({ command: 'read' }, known), {});
  assert.ok(web({ command: 'click', element: 1 }, known).ask, 'acting on a website always asks');
  assert.ok(d('something_new', {}, { mode: 'auto' }).ask);
});

/** An OpenHands whose engine is a stand-in we can talk through. */
function setup() {
  const dir = tmp();
  const root = tmp();
  fs.mkdirSync(path.join(dir, 'engine', 'Scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'engine', 'Scripts', 'python.exe'), '');
  fs.writeFileSync(path.join(dir, 'engine', 'installed.json'), '{"version":"1.66.0"}');
  const procs = [];
  const browser = { url: '', done: [], async agentDo(a) { this.done.push(a); if (a.command === 'open') this.url = this.next || a.url; return `page ${this.url}`; } };
  const context = { n: 32768 };
  const make = () =>
    new OpenHands({
      dir, browser, server: () => ({ baseUrl: 'http://127.0.0.1:1/v1', key: 'cc-secret', context: context.n }),
      spawnImpl: (exe, args, o) => {
        const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exe, args, o, got: [], kill() { this.killed = true; } });
        p.stdin.on('data', (d) => p.got.push(...String(d).trim().split('\n').map((l) => JSON.parse(l))));
        p.say = async (m) => { p.stdout.write(`${JSON.stringify(m)}\n`); await tick(); };
        procs.push(p);
        return p;
      },
    });
  return { oh: make(), make, root, procs, browser, context };
}

test('a session: asks, answers, remembers, and goes on after a restart', async () => {
  const { oh, make, root, procs } = setup();
  process.env.MY_API_TOKEN = 'do-not-pass';
  oh.send({ root, text: 'Build it', model: 'm', mode: 'edits' });
  delete process.env.MY_API_TOKEN;
  await tick();
  const p = procs[0];
  assert.ok(!('MY_API_TOKEN' in p.o.env), 'secrets of this PC are not handed to the engine');
  assert.ok(!JSON.stringify([p.args, p.o.env]).includes('cc-secret'), 'the key is not on the command line or in the environment');
  assert.equal(p.got[1].text, 'Build it');
  assert.throws(() => oh.send({ root, text: 'again', model: 'm' }), /still working/);

  const write = { command: 'create', path: path.join(root, 'a.js'), file_text: 'x' };
  await p.say({ type: 'ready' });
  await p.say({ type: 'action', call: 'c1', tool: 'file_editor', args: write, thought: 'First the file.' });
  await p.say({ type: 'confirm', id: 1, actions: [{ call: 'c1', tool: 'file_editor', args: write }] });
  assert.deepEqual(p.got.at(-1), { type: 'answer', id: 1, ok: true });
  await p.say({ type: 'result', call: 'c1', tool: 'file_editor', text: 'ok' });
  await p.say({ type: 'confirm', id: 2, actions: [{ call: 'c2', tool: 'terminal', args: { command: 'node a.js' } }] });
  assert.equal(oh.view(root).state, 'waiting');
  oh.answer(root, 1, 'once'); // an old question: changes nothing
  assert.equal(oh.view(root).state, 'waiting');
  oh.answer(root, 2, 'no', 'Use tests instead');
  await tick();
  assert.deepEqual(p.got.at(-1), { type: 'answer', id: 2, ok: false, reason: 'Use tests instead' });
  await p.say({ type: 'action', call: 'c3', tool: 'finish', args: { message: 'Done.' } });
  await p.say({ type: 'done', status: 'finished' });
  assert.deepEqual(oh.view(root).log.map((x) => x.k), ['goal', 'say', 'step', 'say', 'end']);
  assert.equal(oh.view(root).log[2].result, 'ok');

  const again = make(); // the app was restarted
  assert.equal(again.view(root).log.length, 5);
  again.send({ root, text: 'More', model: 'm', mode: 'edits' });
  await tick();
  assert.equal(procs[1].got[0].session, p.got[0].session, 'the same conversation');
  again.stop(root);
  assert.ok(procs[1].killed);
  assert.equal(again.view(root).state, 'idle');
  again.reset(root);
  assert.equal(again.view(root).log.length, 0);

  // the old session stays in the list and can be opened again
  const first = procs[0].got[0].session;
  assert.deepEqual(again.list(root).map((x) => [x.id, x.title, x.open]), [[first, 'Build it', false]]);
  again.send({ root, text: 'Another thing', model: 'm', mode: 'edits' });
  await tick();
  assert.notEqual(procs[2].got[0].session, first);
  assert.throws(() => again.open(root, first), /still working/);
  assert.throws(() => again.reset(root), /still working/);
  await procs[2].say({ type: 'usage', used: 9000, base: 8000, total: 32768, reserve: 8192 });
  again.stop(root);
  assert.equal(again.open(root, first).log[0].text, 'Build it');
  assert.equal(again.list(root).length, 2);
  const second = procs[2].got[0].session;
  assert.equal(make().open(root, second).usage.used, 9000, 'kept after a restart');
  again.sessions.clear();
  assert.equal(again.remove(root, second).log.length, 0);
  assert.deepEqual(again.list(root).map((x) => x.id), [first]);
  assert.throws(() => again.open(root, '../../../x'), /Unknown session/);
});

test('a crash of the engine is reported, and a short context is refused', async () => {
  const { oh, root, procs, context } = setup();
  oh.send({ root, text: 'x', model: 'm', mode: 'edits' });
  procs[0].stderr.write('ImportError: boom');
  await tick();
  procs[0].emit('close', 1);
  const end = oh.view(root).log.at(-1);
  assert.equal(end.status, 'error');
  assert.match(end.error, /boom/);
  context.n = 16384;
  assert.throws(() => oh.send({ root, text: 'x', model: 'm' }), /at least 24576/);
});

test('browser: another website is not read without your OK, also after a redirect', async () => {
  const { oh, root, procs, browser } = setup();
  oh.send({ root, text: 'x', model: 'm', mode: 'auto' });
  await tick();
  const p = procs[0];
  const open = (url) => ({ command: 'open', url });
  await p.say({ type: 'browser', id: 1, args: open('http://localhost:3000/') });
  assert.equal(p.got.at(-1).ok, true);
  browser.next = 'https://example.com/';
  await p.say({ type: 'browser', id: 2, args: open('http://localhost:3000/go') });
  assert.equal(p.got.at(-1).ok, false);
  assert.ok(!p.got.at(-1).text.includes('page https'), 'its text is held back');
  await p.say({ type: 'browser', id: 3, args: { command: 'click', element: 1 } });
  assert.equal(p.got.at(-1).ok, false);
  await p.say({ type: 'confirm', id: 4, actions: [{ call: 'c', tool: 'app_browser', args: { command: 'click', element: 1 } }] });
  assert.match(oh.view(root).confirm.actions[0].why, /example\.com/);
  oh.answer(root, 4, 'once');
  await p.say({ type: 'browser', id: 5, args: { command: 'click', element: 1 } });
  assert.equal(p.got.at(-1).ok, true);
  await p.say({ type: 'browser', id: 6, args: { command: 'click', element: 1 } });
  assert.equal(p.got.at(-1).ok, false, 'one OK is for one click');
  oh.stopAll();
});
