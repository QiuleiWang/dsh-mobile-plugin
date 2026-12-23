/**
 * Shared lifecycle helpers for the AI-HUB Codex bridge.
 *
 * Kept deliberately free of third-party imports: this file is executed by the
 * tiny MCP server and by the SessionStart hook with whatever Node the user has.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, '..');

export function mobileHome() {
  return process.env.CODEX_MOBILE_HOME || path.join(os.homedir(), '.dsh-codex-mobile');
}

export function statusFile() {
  return path.join(mobileHome(), 'codex-host.json');
}

export function logFile() {
  return path.join(mobileHome(), 'bridge.log');
}

export function readStatus() {
  try {
    const data = JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
    if (!data || typeof data.url !== 'string' || !Number.isInteger(data.pid)) return null;
    return data;
  } catch {
    return null;
  }
}

export async function healthOf(status, timeoutMs = 1500) {
  if (!status || typeof status.url !== 'string') return null;
  let base;
  try { base = new URL(status.url).origin; } catch { return null; }
  try {
    const response = await fetch(`${base}/api/mobile/v1/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body && body.ok === true ? body : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function tryAcquireStartLock(lockDir) {
  try {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
    return true;
  } catch {
    return false;
  }
}

function clearStaleStartLock(lockDir) {
  try {
    const age = Date.now() - fs.statSync(lockDir).mtimeMs;
    let owner = 0;
    try { owner = Number(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8')); } catch { /* owner may still be writing it */ }
    // A live owner that has held the lock for more than 30s is presumed stuck.
    // A dead owner can be cleared immediately instead of making the user wait.
    const ownerGone = Number.isInteger(owner) && owner > 0 && !isAlive(owner);
    if (age <= 30000 && !ownerGone) return false;
    fs.rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function tailLog(max = 4000) {
  try {
    const text = fs.readFileSync(logFile(), 'utf8');
    return text.slice(-max);
  } catch {
    return '';
  }
}

export { tryAcquireStartLock, clearStaleStartLock };

function spawnHost() {
  const home = mobileHome();
  fs.mkdirSync(home, { recursive: true });
  const hostPath = path.join(PLUGIN_ROOT, 'lib', 'codex-host', 'host.mjs');
  if (!fs.existsSync(hostPath)) {
    throw new Error(`找不到 Codex 移动桥入口：${hostPath}`);
  }
  const major = Number(process.versions.node.split('.')[0]) || 0;
  const args = [];
  if (major < 23 && process.allowedNodeEnvironmentFlags?.has('--experimental-require-module')) {
    args.push('--experimental-require-module');
  }
  args.push(hostPath);
  const out = fs.openSync(logFile(), 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, CODEX_MOBILE_HOME: home },
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(out);
  }
  let earlyExit = null;
  child.once('error', (error) => { earlyExit = error; });
  child.once('exit', (code, signal) => {
    earlyExit = Object.assign(new Error(`Codex 移动桥提前退出（${code ?? signal ?? 'unknown'}）`));
  });
  child.unref();
  return { child, earlyExit: () => earlyExit };
}

/**
 * Start the bridge if it is not already healthy. Returns {idempotent,status,health}.
 * This is intentionally idempotent: hook, MCP tool and manual runs may overlap.
 */
export async function ensureBridge({ waitMs = 20000 } = {}) {
  fs.mkdirSync(mobileHome(), { recursive: true });
  const existing = readStatus();
  if (existing) {
    const health = await healthOf(existing);
    if (health) return { status: existing, health, reused: true };
  }
  // Avoid two concurrent starts: use a tiny lock directory with a stale check.
  const lockDir = path.join(mobileHome(), 'bridge-start.lock');
  let locked = tryAcquireStartLock(lockDir);
  if (!locked && clearStaleStartLock(lockDir)) locked = tryAcquireStartLock(lockDir);
  if (!locked) {
    // Another caller is starting the bridge; wait for its result.
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      const status = readStatus();
      if (status) {
        const health = await healthOf(status);
        if (health) return { status, health, reused: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('另一个进程正在启动 Codex 移动桥，请稍后重试');
  }
  try {
    const before = readStatus();
    if (before && !isAlive(before.pid)) {
      try { fs.unlinkSync(statusFile()); } catch { /* ignore */ }
    }
    const started = spawnHost();
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      const error = started.earlyExit();
      if (error) {
        const tail = tailLog(1500);
        throw new Error(`${error.message}${tail ? `\n${tail}` : ''}`);
      }
      const status = readStatus();
      if (status) {
        const health = await healthOf(status);
        if (health) return { status, health, reused: false };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const tail = tailLog(1500);
    throw new Error(`Codex 移动桥在 ${Math.round(waitMs / 1000)} 秒内没有就绪。${tail ? `\n${tail}` : ''}`);
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function stopBridge() {
  const status = readStatus();
  if (!status) return { stopped: false, reason: 'not-running' };
  try { process.kill(status.pid, 'SIGTERM'); } catch { /* already gone */ }
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (!isAlive(status.pid)) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  try { fs.unlinkSync(statusFile()); } catch { /* ignore */ }
  return { stopped: true, pid: status.pid };
}

export async function openPairingPage() {
  const result = await ensureBridge();
  const url = result.status.url;
  const command = process.platform === 'win32'
    ? { bin: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', url], shell: false }
    : process.platform === 'darwin'
      ? { bin: 'open', args: [url], shell: false }
      : { bin: 'xdg-open', args: [url], shell: false };
  let opened = false;
  try {
    const child = spawn(command.bin, command.args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', () => {});
    child.unref();
    opened = true;
  } catch { opened = false; }
  return { ...result, opened };
}

/**
 * Build the same one-time pairing payload as the loopback page, then return a
 * PNG QR that an MCP host can display inline in the conversation. The payload
 * itself is never put in the tool's text/structured output because it contains
 * the one-time pairing ticket.
 */
export async function pairingQr(status) {
  if (!status || !Number.isInteger(status.port)) throw new Error('移动桥状态里没有端口');
  // lib/relay/core.js snapshots its state path at require time. This process is
  // the MCP server, not the bridge host, so point it at the Codex bridge home
  // before requiring it.
  const previousDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = mobileHome();
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const core = require(path.join(PLUGIN_ROOT, 'lib', 'relay', 'core.js'));
    const { pairingPayload } = require(path.join(PLUGIN_ROOT, 'lib', 'relay', 'pairing-payload.cjs'));
    const QRCode = require('qrcode');
    const state = core.loadState();
    const { payload, text } = pairingPayload({ ...state, lanEnabled: true }, status.port);
    const png = await QRCode.toBuffer(text, { type: 'png', width: 560, margin: 1, errorCorrectionLevel: 'M' });
    return { pngBase64: png.toString('base64'), payload };
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
  }
}
