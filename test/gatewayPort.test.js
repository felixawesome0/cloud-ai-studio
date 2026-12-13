// When another program has the local API port, the gateway reports EADDRINUSE so the app can move to a free port.
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { Gateway } = require('../src/main/gateway');

test('a taken port is reported as EADDRINUSE, a free one clears it', async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const taken = blocker.address().port;
  let port = taken;
  const gw = new Gateway({ config: () => ({ port, models: [] }), apps: null, runJob: async () => ({}), readOutput: () => null, outputPath: () => null });
  await gw.start();
  assert.strictEqual(gw.running, false);
  assert.strictEqual(gw.lastErrorCode, 'EADDRINUSE');
  port = 0; // any free port
  await gw.start();
  assert.strictEqual(gw.running, true);
  assert.strictEqual(gw.lastErrorCode, null);
  await gw.stop();
  await new Promise((r) => blocker.close(r));
});
