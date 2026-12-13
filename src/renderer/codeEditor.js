'use strict';
// Code editor for projects: file tree, tabs, the Monaco editor (the editor of VS Code), Ctrl+S to save,
// a live preview beside the code, and a review of what the AI changed (side-by-side diff with
// Keep / Undo, per file or all) against the checkpoint taken before the change.
// Monaco is loaded on first use (it brings its own AMD loader, so it isn't loaded at start-up).

const CE = { monaco: null, loading: null, editor: null, diff: null, root: null, open: [], active: null, models: new Map(), dirty: new Set() };

const LANG = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less', json: 'json', md: 'markdown', yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql', sh: 'shell', ps1: 'powershell', bat: 'bat', java: 'java', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', kt: 'kotlin', swift: 'swift', dart: 'dart', lua: 'lua', r: 'r', vue: 'html', svelte: 'html', toml: 'ini', ini: 'ini', dockerfile: 'dockerfile' };
const langOf = (p) => LANG[String(p).split(/[\\/]/).pop().toLowerCase() === 'dockerfile' ? 'dockerfile' : String(p).split('.').pop().toLowerCase()] || 'plaintext';
const baseName = (p) => String(p).split(/[\\/]/).pop();
const relOf = (root, p) => String(p).slice(String(root).length).replace(/^[\\/]+/, '').replace(/\\/g, '/');

function loadMonaco() {
  if (CE.monaco) return Promise.resolve(CE.monaco);
  if (CE.loading) return CE.loading;
  CE.loading = new Promise((resolve, reject) => {
    const base = '../../node_modules/monaco-editor/min/vs';
    const s = document.createElement('script');
    s.src = `${base}/loader.js`;
    s.onload = () => {
      // the AMD loader of Monaco: only Monaco uses it
      window.require.config({ paths: { vs: base } });
      window.MonacoEnvironment = { getWorkerUrl: () => `${base}/base/worker/workerMain.js` };
      window.require(['vs/editor/editor.main'], () => {
        CE.monaco = window.monaco;
        defineThemes(CE.monaco);
        resolve(CE.monaco);
      }, reject);
    };
    s.onerror = () => reject(new Error('The code editor could not be loaded.'));
    document.head.append(s);
  });
  return CE.loading;
}

function defineThemes(m) {
  m.editor.defineTheme('cc-studio', {
    base: 'vs-dark',
    inherit: true,
    rules: [{ token: 'comment', foreground: '7b80b0', fontStyle: 'italic' }, { token: 'keyword', foreground: 'c4a7ff' }, { token: 'string', foreground: '86efac' }, { token: 'number', foreground: 'fbbf24' }],
    colors: { 'editor.background': '#0c0e1d', 'editor.lineHighlightBackground': '#161a36', 'editorLineNumber.foreground': '#4a4f80', 'editorGutter.background': '#0c0e1d', 'editor.selectionBackground': '#3b2f7a', 'diffEditor.insertedTextBackground': '#10b98133', 'diffEditor.removedTextBackground': '#f43f5e33' },
  });
}
const monacoTheme = () => {
  const t = document.documentElement.dataset.theme;
  if (t === 'cas') return document.documentElement.dataset.casMode === 'dark' ? 'vs-dark' : 'vs';
  return t === 'studio' ? 'cc-studio' : t === 'dark' || (!t && matchMedia('(prefers-color-scheme: dark)').matches) ? 'vs-dark' : 'vs';
};

/**
 * Puts the editor in a container for a project folder.
 * @param {HTMLElement} host
 * @param {string} root
 */
async function codeEditorMount(host, root, { project } = {}) {
  if (CE.root !== root) {
    for (const m of CE.models.values()) m.dispose();
    Object.assign(CE, { root, open: [], active: null, models: new Map(), dirty: new Set() });
  }
  const tree = el('div', { class: 'ce-tree', 'aria-label': 'Files' });
  const tabs = el('div', { class: 'ce-tabs', role: 'tablist' });
  const surface = el('div', { class: 'ce-editor' }, el('p', { class: 'muted small ce-hint' }, 'Loading the code editor…'));
  const preview = el('div', { class: 'ce-preview hidden' });
  const status = el('span', { class: 'muted tiny ce-status' });
  const reviewBtn = el('button', { class: 'btn small', onclick: () => act(null, () => openReview(host, root, project)) }, '⇆ Review AI changes');
  const bar = el('div', { class: 'ce-bar row between' },
    el('div', { class: 'row' }, el('button', { class: 'btn small primary', onclick: () => act(null, saveActive) }, '💾 Save'), el('button', { class: 'btn small ghost', onclick: () => act(null, () => togglePreview(preview, root)) }, '▶ Preview'), reviewBtn, el('button', { class: 'icon-btn', title: 'Refresh the file list', onclick: () => loadTree(tree, root) }, '↻')),
    status);
  host.replaceChildren(bar, el('div', { class: 'ce-split' }, tree, el('div', { class: 'ce-main' }, tabs, surface), preview));
  CE.tabsEl = tabs;
  CE.statusEl = status;
  loadTree(tree, root);
  let m;
  try {
    m = await loadMonaco();
  } catch (e) {
    surface.replaceChildren(el('p', { class: 'error-text' }, e.message));
    return;
  }
  if (CE.diff) {
    CE.diff.dispose();
    CE.diff = null;
  }
  if (CE.editor) CE.editor.dispose();
  surface.replaceChildren();
  CE.editor = m.editor.create(surface, { theme: monacoTheme(), automaticLayout: true, fontSize: 13.5, minimap: { enabled: true }, scrollBeyondLastLine: false, tabSize: 2, renderWhitespace: 'selection', smoothScrolling: true, model: null });
  CE.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => act(null, saveActive));
  CE.editor.onDidChangeCursorPosition((e) => setStatus(`Ln ${e.position.lineNumber}, Col ${e.position.column}`));
  // checkpoints: the newest one can be reviewed
  cc.devCheckpoints(root).then((cps) => { reviewBtn.disabled = !cps.length; reviewBtn.title = cps.length ? `Changes since ${new Date(cps[0].time).toLocaleString()}` : 'No AI changes recorded yet'; }).catch(() => {});
  if (typeof WB !== 'undefined' && WB.diffFrom) {
    const from = WB.diffFrom;
    WB.diffFrom = null;
    return openReview(host, root, project, from);
  }
  const want = typeof WB !== 'undefined' && WB.openFile ? WB.openFile : CE.active;
  if (typeof WB !== 'undefined') WB.openFile = null;
  if (want) openFile(want);
  else if (CE.open.length) openFile(CE.open[0]);
  else surface.append(el('p', { class: 'muted small ce-hint' }, 'Pick a file on the left. Ask the project’s chat to write or change code; its changes can be reviewed here.'));
}

function setStatus(t) {
  if (CE.statusEl) CE.statusEl.textContent = `${CE.active ? `${relOf(CE.root, CE.active)} · ${langOf(CE.active)} · ` : ''}${t || ''}`;
}

async function loadTree(tree, root) {
  tree.replaceChildren(el('p', { class: 'muted tiny' }, 'Loading…'));
  let list = [];
  try {
    list = await cc.devTree(root);
  } catch (e) {
    return tree.replaceChildren(el('p', { class: 'error-text small' }, e.message));
  }
  const collapsed = new Set();
  const draw = () => {
    tree.replaceChildren(
      ...list
        .filter((f) => ![...collapsed].some((c) => f.rel.startsWith(`${c}\\`) || f.rel.startsWith(`${c}/`)))
        .map((f) =>
          f.dir
            ? el('button', { class: 'ws-row dir', style: `padding-left:${f.depth * 12 + 6}px`, onclick: () => { if (!f.skipped) { collapsed.has(f.rel) ? collapsed.delete(f.rel) : collapsed.add(f.rel); draw(); } } }, `${f.skipped ? '📦' : collapsed.has(f.rel) ? '▸' : '▾'} ${baseName(f.rel)}`)
            : el('button', { class: `ws-row file${CE.active === f.path ? ' active' : ''}`, style: `padding-left:${f.depth * 12 + 18}px`, title: f.rel, onclick: () => act(null, () => openFile(f.path)) }, `${typeof fileIcon === 'function' ? fileIcon(f.rel) : '📄'} ${baseName(f.rel)}`)
        )
    );
  };
  if (!list.length) return tree.replaceChildren(el('p', { class: 'muted tiny' }, 'No files yet.'));
  draw();
  CE.redrawTree = draw;
}

async function openFile(file) {
  const m = await loadMonaco();
  if (!CE.editor) return;
  if (CE.diff) closeReview();
  let model = CE.models.get(file);
  if (!model) {
    const text = await cc.devRead(file);
    model = m.editor.createModel(text, langOf(file));
    model.onDidChangeContent(() => {
      CE.dirty.add(file);
      drawTabs();
    });
    CE.models.set(file, model);
  }
  if (!CE.open.includes(file)) CE.open.push(file);
  CE.active = file;
  CE.editor.setModel(model);
  CE.editor.focus();
  drawTabs();
  setStatus('');
  if (CE.redrawTree) CE.redrawTree();
}

function drawTabs() {
  if (!CE.tabsEl) return;
  CE.tabsEl.replaceChildren(
    ...CE.open.map((f) =>
      el('div', { class: `ce-tab${f === CE.active ? ' active' : ''}`, title: f, role: 'tab' },
        el('button', { class: 'ce-tab-name', onclick: () => act(null, () => openFile(f)) }, `${CE.dirty.has(f) ? '● ' : ''}${baseName(f)}`),
        el('button', { class: 'ce-tab-x', 'aria-label': `Close ${baseName(f)}`, onclick: () => closeTab(f) }, '×'))
    )
  );
}

function closeTab(f) {
  if (CE.dirty.has(f) && !confirm(`${baseName(f)} has unsaved changes. Close it anyway?`)) return;
  CE.open = CE.open.filter((x) => x !== f);
  CE.dirty.delete(f);
  const m = CE.models.get(f);
  if (m) m.dispose();
  CE.models.delete(f);
  if (CE.active === f) {
    CE.active = CE.open[CE.open.length - 1] || null;
    if (CE.active) openFile(CE.active);
    else if (CE.editor) CE.editor.setModel(null);
  }
  drawTabs();
}

async function saveActive() {
  if (!CE.active) return;
  const m = CE.models.get(CE.active);
  await cc.devWrite(CE.active, m.getValue());
  CE.dirty.delete(CE.active);
  drawTabs();
  toast(`Saved ${baseName(CE.active)}`);
}

async function togglePreview(box, root) {
  const show = box.classList.contains('hidden');
  box.classList.toggle('hidden', !show);
  if (!show) return box.replaceChildren();
  box.replaceChildren(el('p', { class: 'muted small' }, 'Starting the preview…'));
  const r = await cc.devPreview(root).catch((e) => ({ url: null, reason: e.message }));
  box.replaceChildren(r && r.url ? el('iframe', { class: 'ce-frame', src: r.url, sandbox: 'allow-scripts allow-forms allow-same-origin', title: 'Preview' }) : el('p', { class: 'muted small' }, (r && r.reason) || 'Nothing to preview: no index.html or start command.'));
}

// ------------------------------------------------------------ review the AI's changes
async function openReview(host, root, project, cpId) {
  const cps = await cc.devCheckpoints(root);
  if (!cps.length) throw new Error('No AI changes recorded for this project yet.');
  const id = cpId || cps[0].id;
  const cp = cps.find((c) => c.id === id) || cps[0];
  const changes = await cc.devDiff(root, cp.id);
  const m = await loadMonaco();
  const list = el('div', { class: 'ce-tree' });
  const surface = el('div', { class: 'ce-editor' });
  const head = el('div', { class: 'ce-bar row between' },
    el('div', { class: 'row' },
      el('b', {}, `${changes.length} file(s) changed since ${new Date(cp.time).toLocaleString()}`),
      el('select', { 'aria-label': 'Compare with', onchange: (e) => act(null, () => openReview(host, root, project, e.target.value)) }, ...cps.slice(0, 30).map((c) => el('option', { value: c.id, ...(c.id === cp.id ? { selected: '' } : {}) }, new Date(c.time).toLocaleString())))),
    el('div', { class: 'row' },
      el('button', { class: 'btn small primary', title: 'Keep every change (this checkpoint is no longer needed)', onclick: () => act(null, async () => { await cc.devDropCheckpoints(root, [cp.id]); toast('Kept the changes.'); codeEditorMount(host, root, { project }); }) }, '✓ Keep all'),
      el('button', { class: 'btn small danger', title: 'Put every file back as it was before the change', onclick: () => act(null, async () => { if (!confirm('Undo all these changes? Every file goes back to how it was.')) return; const r = await cc.devRestoreCheckpoint(root, cp.id); toast(`Undone: ${r.restored} file(s) restored, ${r.removed} removed.`); codeEditorMount(host, root, { project }); }) }, '↺ Undo all'),
      el('button', { class: 'btn small ghost', onclick: () => codeEditorMount(host, root, { project }) }, 'Back to the editor')));
  host.replaceChildren(head, el('div', { class: 'ce-split' }, list, el('div', { class: 'ce-main' }, surface)));
  if (CE.editor) {
    CE.editor.dispose();
    CE.editor = null;
  }
  if (CE.diff) CE.diff.dispose();
  CE.diff = m.editor.createDiffEditor(surface, { theme: monacoTheme(), automaticLayout: true, readOnly: false, originalEditable: false, renderSideBySide: true, fontSize: 13 });
  const show = async (ch) => {
    list.querySelectorAll('.ws-row').forEach((b) => b.classList.toggle('active', b.dataset.rel === ch.rel));
    const full = `${root.replace(/[\\/]+$/, '')}\\${ch.rel.replace(/\//g, '\\')}`;
    const before = ch.status === 'added' ? '' : await cc.devFileAt(root, cp.id, ch.rel);
    const after = ch.status === 'deleted' ? '' : await cc.devRead(full).catch(() => '(binary or unreadable file)');
    const old = CE.diff.getModel();
    CE.diff.setModel({ original: m.editor.createModel(before, langOf(ch.rel)), modified: m.editor.createModel(after, langOf(ch.rel)) });
    if (old) {
      old.original.dispose();
      old.modified.dispose();
    }
  };
  const undoFile = async (ch) => {
    const full = `${root.replace(/[\\/]+$/, '')}\\${ch.rel.replace(/\//g, '\\')}`;
    if (ch.status === 'added') {
      if (!confirm(`Undo: delete ${ch.rel} (the AI added it)?`)) return;
      await cc.devDelete(full);
      toast(`${ch.rel} deleted.`);
    } else {
      await cc.devWrite(full, await cc.devFileAt(root, cp.id, ch.rel));
      toast(`${ch.rel} put back.`);
    }
    openReview(host, root, project, cp.id);
  };
  list.replaceChildren(
    ...(changes.length
      ? changes.map((ch) =>
          el('div', { class: 'ws-row file', 'data-rel': ch.rel },
            el('button', { class: 'ce-ch', onclick: () => act(null, () => show(ch)) }, el('span', { class: `ce-badge ${ch.status}` }, ch.status[0].toUpperCase()), ` ${ch.rel}`),
            el('button', { class: 'icon-btn', title: 'Undo this file', 'aria-label': `Undo ${ch.rel}`, onclick: () => act(null, () => undoFile(ch)) }, '↺')))
      : [el('p', { class: 'muted small' }, 'No differences.')])
  );
  if (changes.length) show(changes[0]);
}

// keeps the editor's colours in step with the app's theme
new MutationObserver(() => CE.monaco && CE.monaco.editor.setTheme(monacoTheme())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-cas-mode'] });
