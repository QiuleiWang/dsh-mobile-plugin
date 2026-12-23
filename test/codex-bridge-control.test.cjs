'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const CONTROL_URL = pathToFileURL(path.resolve(__dirname, '../codex-plugin/scripts/bridge-control.mjs')).href;

test('Codex bridge lock: a dead or expired owner is replaced instead of blocking startup', async () => {
  const control = await import(CONTROL_URL);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-codex-lock-'));
  const lockDir = path.join(root, 'bridge-start.lock');
  try {
    assert.equal(control.tryAcquireStartLock(lockDir), true);
    assert.equal(control.tryAcquireStartLock(lockDir), false);
    assert.equal(control.clearStaleStartLock(lockDir), false, 'a fresh lock held by a live process stays in place');

    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(lockDir, old, old);
    assert.equal(control.clearStaleStartLock(lockDir), true, 'a lock held past the timeout is stale');
    assert.equal(fs.existsSync(lockDir), false);

    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), '4294967295');
    assert.equal(control.clearStaleStartLock(lockDir), true, 'a lock whose owner is gone is stale immediately');
    assert.equal(control.tryAcquireStartLock(lockDir), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex app-server restart: a new child process serves requests after the writer-lease restart', async () => {
  const { CodexAppServer } = require('../lib/codex-host/app-server.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-codex-appserver-'));
  const script = path.join(dir, 'echo-app-server.cjs');
  fs.writeFileSync(script, [
    "let buffer = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buffer += chunk;",
    "  let end;",
    "  while ((end = buffer.indexOf('\\n')) >= 0) {",
    "    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);",
    "    if (!line.trim()) continue;",
    "    let message; try { message = JSON.parse(line); } catch { continue; }",
    "    if (message.id === undefined) continue;",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true, pid: process.pid, method: message.method } }) + '\\n');",
    "  }",
    "});",
  ].join('\n'));
  const server = new CodexAppServer({
    bin: process.execPath, args: [script], shell: false, env: process.env, cwd: dir, logger: null,
  });
  try {
    await server.start();
    const firstPid = server.child.pid;
    const first = await server.request('ping', { n: 1 });
    assert.equal(first.ok, true);
    await server.restart();
    const second = await server.request('ping', { n: 2 });
    assert.equal(second.ok, true);
    assert.notEqual(second.pid, firstPid);
    assert.equal(server.closed, false);
  } finally {
    await server.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
