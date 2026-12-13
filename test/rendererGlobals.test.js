'use strict';
// The renderer scripts share one global scope: a top-level name defined in two scripts silently replaces the
// first (canvas.js's render() once replaced the app's, so screens stopped refreshing).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('no top-level name is defined in two renderer scripts', () => {
  const dir = path.join(__dirname, '..', 'src', 'renderer');
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const files = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]).filter((f) => fs.existsSync(path.join(dir, f)));
  assert.ok(files.length > 10);
  const seen = new Map();
  const clashes = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) {
      const name = m[1] || m[2];
      if (seen.has(name) && seen.get(name) !== f) clashes.push(`${name}: ${seen.get(name)} and ${f}`);
      else seen.set(name, f);
    }
  }
  assert.deepStrictEqual(clashes, []);
});
