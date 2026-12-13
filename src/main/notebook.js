'use strict';
const fs = require('fs');
const path = require('path');

const BRIDGE_VERSION = '1.7.0';
const COLAB_MIME = 'application/vnd.google.colaboratory';
const ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

function toSource(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return lines.map((l, i) => (i < lines.length - 1 ? `${l}\n` : l)).filter((l, i, a) => !(i === a.length - 1 && l === ''));
}

/** Builds the bridge notebook (.ipynb JSON) that the user runs inside Google Colab. */
function buildBridgeNotebook({ folderId, jobsFolderId, heartbeatId }) {
  for (const [k, v] of Object.entries({ folderId, jobsFolderId, heartbeatId })) {
    if (!ID_RE.test(String(v))) throw new Error(`Invalid Drive id for ${k}`);
  }
  const template = fs.readFileSync(path.join(__dirname, 'bridge_template.py'), 'utf8');
  const code = template
    .replace('__FOLDER_ID__', folderId)
    .replace('__JOBS_FOLDER_ID__', jobsFolderId)
    .replace('__HEARTBEAT_ID__', heartbeatId)
    .replace('__BRIDGE_VERSION__', BRIDGE_VERSION);

  const intro = [
    '# Colab Connect bridge',
    '',
    'This notebook links **this Colab runtime** to the **Colab Connect** app on your Windows PC.',
    '',
    '1. Runtime is set to **GPU** by default (check *Runtime → Change runtime type* if you want a different one).',
    '2. Click **Runtime → Run all** (or press `Ctrl+F9`).',
    '3. Approve the Google pop-up so this runtime can read the job files the app puts in your Drive folder **Colab Connect**.',
    '4. Leave the cell running and go back to the app. The status there turns green within ~15 seconds.',
    '',
    'Stop the cell (■) to disconnect. Free Colab runtimes stop after a period of inactivity or a maximum session length.',
  ].join('\n');

  return {
    nbformat: 4,
    nbformat_minor: 0,
    metadata: {
      colab: { provenance: [], name: 'Colab Connect Bridge.ipynb', gpuType: 'T4' },
      kernelspec: { name: 'python3', display_name: 'Python 3' },
      language_info: { name: 'python' },
      accelerator: 'GPU',
    },
    cells: [
      { cell_type: 'markdown', metadata: { id: 'cc-intro' }, source: toSource(intro) },
      { cell_type: 'code', metadata: { id: 'cc-bridge' }, execution_count: null, outputs: [], source: toSource(code) },
    ],
  };
}

const colabUrl = (notebookId) => `https://colab.research.google.com/drive/${encodeURIComponent(notebookId)}`;

module.exports = { buildBridgeNotebook, colabUrl, BRIDGE_VERSION, COLAB_MIME };
