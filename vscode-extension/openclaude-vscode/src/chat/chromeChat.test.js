const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

test('@browser enables Chrome, chrome permission requests round-trip, and default config shares --chrome', { timeout: 20000 }, () => {
  const nodeExecutable = process.versions.bun ? 'node' : process.execPath;
  const result = spawnSync(nodeExecutable, ['-e', String.raw`
    const assert = require('node:assert/strict');
    const Module = require('node:module');
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaude-vscode-chrome-chat-'));
    process.env.OPENCLAUDE_CONFIG_DIR = temp;
    const spawns = [];
    class Emitter {
      constructor() {
        this.emitter = new EventEmitter();
        this.event = listener => {
          this.emitter.on('event', listener);
          return { dispose: () => this.emitter.off('event', listener) };
        };
      }
      fire(value) { this.emitter.emit('event', value); }
      dispose() { this.emitter.removeAllListeners(); }
    }
    const originalLoad = Module._load;
    Module._load = function(name, ...rest) {
      if (name === 'vscode') {
        return {
          EventEmitter: Emitter,
          workspace: {
            workspaceFolders: [],
            getConfiguration: () => ({ get: (_key, fallback) => fallback }),
          },
        };
      }
      if (name === 'child_process') {
        return {
          spawn(command, args, options) {
            const child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.stdin = new PassThrough();
            child.kill = () => { child.killed = true; };
            const writes = [];
            child.stdin.on('data', chunk => writes.push(chunk.toString()));
            spawns.push({ command, args, options, child, writes });
            setImmediate(() => {
              child.stdout.write(JSON.stringify({ type: 'system', session_id: 'sess-' + spawns.length }) + '\n');
            });
            return child;
          },
        };
      }
      return originalLoad.call(this, name, ...rest);
    };

    (async () => {
      const { ChatController } = require('./chatProvider');
      const controller = new ChatController({ getResumeTarget: async () => undefined });
      const events = [];
      controller.registerWebview({ postMessage: message => events.push(message) });
      try {
        await controller.sendMessage('@browser open example page');
        assert.ok(spawns.at(-1).args.includes('--chrome'));
        const sent = spawns.at(-1).writes.join('');
        assert.match(sent, /open example page/);
        assert.ok(!sent.includes('@browser'));

        controller._handleMessage({
          type: 'control_request',
          request_id: 'req-1',
          request: {
            subtype: 'chrome_permission',
            origin: 'https://example.com',
            category: 'action',
            tool_name: 'navigate',
            risk: 'sensitive',
          },
        });
        const permissionPrompt = events.find(event => event.type === 'chrome_permission_request');
        assert.ok(permissionPrompt);
        assert.equal(permissionPrompt.origin, 'https://example.com');
        assert.equal(permissionPrompt.risk, 'sensitive');
        controller.sendPermissionResponse('req-1', 'allow_site_session', null);
        const frame = JSON.parse(spawns.at(-1).writes.at(-1));
        assert.equal(frame.type, 'control_response');
        assert.equal(frame.response.request_id, 'req-1');
        assert.deepEqual(frame.response.response, { decision: 'allow_site_session' });
        controller.stopSession();

        fs.writeFileSync(
          path.join(temp, '.openclaude.json'),
          JSON.stringify({ openClaudeInChromeDefaultEnabled: true }),
        );
        const configured = new ChatController({ getResumeTarget: async () => undefined });
        await configured.sendMessage('hello');
        assert.ok(spawns.at(-1).args.includes('--chrome'));
        assert.match(spawns.at(-1).writes.join(''), /hello/);
        configured.stopSession();
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
      process.exit(0);
    })().catch(error => {
      console.error(error);
      process.exit(1);
    });
  `], { cwd: __dirname, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
