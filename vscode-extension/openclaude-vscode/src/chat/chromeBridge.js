/**
 * Lightweight native-host socket client for the VS Code /chrome dialog.
 * Probes OpenClaude in Chrome native hosts for the extension identity and
 * session state, and asks live hosts to reconnect the extension port.
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SOCKET_PREFIX = 'claude-mcp-browser-bridge-';
const MAX_FRAME_SIZE = 1024 * 1024;

function getUsername(options = {}) {
  if (options.username) return options.username;
  try {
    return os.userInfo().username || 'default';
  } catch {
    return process.env.USER || process.env.USERNAME || 'default';
  }
}

function getSocketPaths(options = {}) {
  const platform = options.platform || process.platform;
  const username = getUsername(options);
  if (platform === 'win32') {
    return [`\\\\.\\pipe\\${SOCKET_PREFIX}${username}`];
  }
  const tmpdir = options.tmpdir || '/tmp';
  const socketDir = options.socketDir || path.join(tmpdir, SOCKET_PREFIX + username);
  const paths = [];
  try {
    for (const file of fs.readdirSync(socketDir)) {
      if (file.endsWith('.sock')) {
        paths.push(path.join(socketDir, file));
      }
    }
  } catch {
    // Socket directory does not exist yet.
  }
  const legacy = path.join(os.tmpdir(), SOCKET_PREFIX + username);
  if (options.includeLegacy !== false && !paths.includes(legacy)) {
    paths.push(legacy);
  }
  return paths;
}

function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME_SIZE) {
    throw new Error('Browser bridge message exceeds the 1MB frame limit');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readUInt32LE(offset);
    if (length === 0 || length > MAX_FRAME_SIZE) {
      throw new Error(`Invalid browser bridge frame length: ${length}`);
    }
    if (buffer.length - offset < 4 + length) break;
    const body = buffer.subarray(offset + 4, offset + 4 + length);
    messages.push(JSON.parse(body.toString('utf8')));
    offset += 4 + length;
  }
  return { messages, rest: buffer.subarray(offset) };
}

function probeSocket(socketPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? 700;
  const afterIdentityMs = options.afterIdentityMs ?? 150;
  return new Promise(resolve => {
    let buffer = Buffer.alloc(0);
    let identity = null;
    let sessionState = null;
    let settled = false;
    let identityTimer = null;
    let totalTimer = null;
    const socket = net.createConnection(socketPath);

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      if (identityTimer) clearTimeout(identityTimer);
      try {
        socket.end();
      } catch {
        // Socket already closed.
      }
      setTimeout(() => {
        try {
          socket.destroy();
        } catch {
          // Ignore destroy errors.
        }
      }, 0);
      resolve(result);
    };

    const result = () =>
      identity ? { socketPath, identity, sessionState } : null;

    totalTimer = setTimeout(() => finish(result()), timeoutMs);
    socket.on('data', chunk => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      let decoded;
      try {
        decoded = decodeFrames(buffer);
      } catch {
        finish(null);
        return;
      }
      buffer = decoded.rest;
      for (const message of decoded.messages) {
        if (!message || typeof message !== 'object') continue;
        if (message.type === 'identity') identity = message;
        if (message.type === 'session_state') sessionState = message;
      }
      if (identity) {
        if (identityTimer) clearTimeout(identityTimer);
        identityTimer = setTimeout(
          () => finish(result()),
          sessionState ? 20 : afterIdentityMs,
        );
      }
    });
    socket.once('error', () => finish(null));
    socket.once('close', () => finish(result()));
  });
}

async function listConnectedBrowsers(options = {}) {
  const paths = options.paths || getSocketPaths(options);
  const results = await Promise.all(
    paths.map(socketPath =>
      probeSocket(socketPath, options).catch(() => null),
    ),
  );
  return results.filter(Boolean);
}

function sendReconnectControl(socketPath, timeoutMs = 400) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        // Ignore.
      }
      finish(false);
    }, timeoutMs);
    socket.once('connect', () => {
      try {
        socket.write(encodeFrame({ type: 'reconnect' }));
        finish(true);
      } catch {
        finish(false);
      }
      try {
        socket.end();
      } catch {
        // Ignore.
      }
    });
    socket.once('error', () => {
      try {
        socket.destroy();
      } catch {
        // Ignore.
      }
      finish(false);
    });
  });
}

async function reconnectChrome(options = {}) {
  const paths = options.paths || getSocketPaths(options);
  const results = await Promise.all(
    paths.map(socketPath =>
      sendReconnectControl(socketPath, options.controlTimeoutMs ?? 400).catch(
        () => false,
      ),
    ),
  );
  const reconnectedHosts = results.filter(Boolean).length;
  if (reconnectedHosts > 0) {
    await new Promise(resolve => setTimeout(resolve, options.waitMs ?? 600));
  }
  const browsers = await listConnectedBrowsers(options);
  return { browsers, reconnectedHosts };
}

module.exports = {
  SOCKET_PREFIX,
  getUsername,
  getSocketPaths,
  encodeFrame,
  decodeFrames,
  probeSocket,
  listConnectedBrowsers,
  sendReconnectControl,
  reconnectChrome,
};
