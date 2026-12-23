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
