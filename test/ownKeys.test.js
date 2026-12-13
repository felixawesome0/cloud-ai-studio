'use strict';
// The app has no keys of its own: every user imports theirs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadClient } = require('../src/main/config');

test('no Google key until the user imports one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-keys-'));
  const env = process.env.COLAB_CONNECT_CLIENT_ID;
  delete process.env.COLAB_CONNECT_CLIENT_ID;
  try {
    assert.equal(loadClient({ userDir: dir }), null);
    fs.writeFileSync(path.join(dir, 'oauth_client.json'), JSON.stringify({ installed: { client_id: 'mine.apps.googleusercontent.com', client_secret: 'x' } }));
    assert.equal(loadClient({ userDir: dir }).source, 'imported');
    fs.writeFileSync(path.join(dir, 'oauth_client.json'), 'damaged');
    assert.equal(loadClient({ userDir: dir }), null);
  } finally {
    if (env !== undefined) process.env.COLAB_CONNECT_CLIENT_ID = env;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the setup file never includes a key file', () => {
  const build = JSON.stringify(require('../package.json').build);
  assert.ok(!/oauth_client|kaggle\.json/.test(build));
});
