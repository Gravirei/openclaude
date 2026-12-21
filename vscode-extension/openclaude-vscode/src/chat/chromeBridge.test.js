const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  encodeFrame,
  decodeFrames,
  probeSocket,
  listConnectedBrowsers,
  reconnectChrome,
} = require('./chromeBridge');

test('frame codec round-trips and rejects invalid lengths', () => {
  const encoded = encodeFrame({ type: 'identity', deviceId: 'dev' });
  const decoded = decodeFrames(Buffer.concat([encoded, encoded]));
  assert.deepEqual(decoded.messages, [
    { type: 'identity', deviceId: 'dev' },
    { type: 'identity', deviceId: 'dev' },
  ]);
  assert.equal(decoded.rest.length, 0);
  const bad = Buffer.alloc(4);
  bad.writeUInt32LE(0, 0);
  assert.throws(() => decodeFrames(bad), /Invalid browser bridge frame length/);
});

test('probes native host sockets for identity and session state and sends reconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaude-vscode-bridge-'));
  const socketPath = path.join(dir, 'host.sock');
  const received = [];
  let reconnecting = false;
  const server = net.createServer(socket => {
    socket.write(encodeFrame({
      type: 'identity',
      protocolVersion: 2,
      extensionVersion: '0.39.0',
      deviceId: reconnecting ? 'device-2' : 'device-1',
      browser: reconnecting ? 'edge' : 'chrome',
    }));
    socket.write(encodeFrame({
      type: 'session_state',
      permissionMode: 'ask',
      sessionGrants: { read: [], action: [] },
      sessionDenies: { read: [], action: [] },
    }));
    socket.on('data', chunk => {
      try {
        for (const msg of decodeFrames(chunk).messages) {
          received.push(msg);
          if (msg.type === 'reconnect') {
            reconnecting = true;
          }
        }
      } catch {
        // Partial frame; next chunk will complete it.
      }
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    const probed = await probeSocket(socketPath);
    assert.equal(probed.identity.deviceId, 'device-1');
    assert.equal(probed.sessionState.permissionMode, 'ask');

    const browsers = await listConnectedBrowsers({ paths: [socketPath] });
    assert.equal(browsers.length, 1);
    assert.equal(browsers[0].identity.browser, 'chrome');

    const result = await reconnectChrome({
      paths: [socketPath],
      waitMs: 50,
      controlTimeoutMs: 200,
      timeoutMs: 400,
    });
    assert.equal(result.reconnectedHosts, 1);
    assert.ok(received.some(message => message.type === 'reconnect'));
    assert.equal(result.browsers.length, 1);
    assert.equal(result.browsers[0].identity.deviceId, 'device-2');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
