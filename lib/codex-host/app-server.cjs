'use strict';

/**
 * Minimal client for the Codex app-server JSON-RPC protocol.
 *
 * The Codex desktop integration in this fork talks to the user's own local
 * app-server. This module owns only the transport: it starts a stdio server (or
 * connects to an endpoint supplied by the launcher), performs the initialize
 * handshake and correlates requests by JSON-RPC id. It never reads or writes
 * CODEX_HOME files directly.
 */

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function safeLog(logger, level, message, ...rest) {
  try {
    const fn = logger && logger[level];
    if (typeof fn === 'function') fn.call(logger, `codex-host: ${message}`, ...rest);
  } catch {
    /* logging must never break the bridge */
  }
}

/**
 * Codex 0.152's app-server ignores or rejects a few fields that newer desktop
 * clients send. Keep compatibility in the transport boundary so the adapters
 * added by the Codex desktop PRs can stay unchanged.
 */
function adaptThreadListParams(params) {
  const source = isObject(params) ? { ...params } : {};
  const included = Array.isArray(source.includedThreadIds)
    ? source.includedThreadIds.filter((id) => typeof id === 'string' && id)
    : null;
  delete source.includedThreadIds;
  delete source.currentAccountOnly;
  return { params: source, included };
}

function hashIds(value) {
  try {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
  } catch {
    return '';
  }
}

class CodexAppServer extends EventEmitter {
  constructor({ bin, args = ['app-server', '--listen', 'stdio://'], env = process.env, cwd, logger, shell }) {
    super();
    this.bin = bin;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.logger = logger;
    this.shell = shell === true;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.ready = false;
  }

  async start() {
    if (this.child) return this;
    this.closed = false;
    this.ready = false;
    let child;
    try {
      child = spawn(this.bin, this.args, {
        cwd: this.cwd || process.cwd(),
        env: this.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: this.shell,
      });
    } catch (error) {
      throw Object.assign(new Error(`无法启动 Codex app-server：${error.message}`), { code: 'app-server-start-failed' });
    }
    this.child = child;
    child.once('error', (error) => this.#failAll(error));
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.closed = true;
      this.#failAll(Object.assign(new Error(`Codex app-server 已退出（${code ?? signal ?? 'unknown'}）`), {
        code: 'app-server-exited', exitCode: code, signal,
      }));
    });
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        const line = String(chunk).trim();
        if (line) safeLog(this.logger, 'debug', line.slice(0, 2000));
      });
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => this.#onLine(line));
    try {
      await this.request('initialize', {
        clientInfo: { name: 'dsh-mobile-codex-host', title: 'AI-HUB Codex Bridge', version: '0.1.4' },
        capabilities: { experimentalApi: true },
      });
    } catch (error) {
      await this.stop().catch(() => {});
      throw error;
    }
    this.notify('initialized', {});
    this.ready = true;
    return this;
  }

  #onLine(line) {
    if (!line || !line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      safeLog(this.logger, 'warn', 'Codex app-server 输出了非 JSON 行', line.slice(0, 500));
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.method !== undefined) {
      void this.#answerServerRequest(message);
      return;
    }
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      if (message.error) {
        const error = Object.assign(new Error(message.error.message || 'Codex app-server request failed'), {
          code: 'app-server-rpc-error',
          rpcCode: message.error.code,
          data: message.error.data,
        });
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === 'string') this.emit('notification', message);
  }

  /**
   * The first version does not proxy UI approvals through Codex yet. Decline
   * explicitly instead of leaving the native request hanging; this is safe and
   * makes the limitation visible in the desktop timeline.
   */
  async #answerServerRequest(message) {
    const reply = (result) => {
      if (this.closed || !this.child || !this.child.stdin.writable) return;
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
      } catch {
        /* the stdout loop will observe the exit */
      }
    };
    const method = String(message.method || '');
    safeLog(this.logger, 'debug', 'Codex server request', method);
    if (method.includes('requestApproval')) {
      reply({ decision: 'decline' });
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      reply({ answers: {} });
      return;
    }
    safeLog(this.logger, 'warn', '未处理的 Codex server request，已返回不支持', method);
    if (this.child && this.child.stdin.writable) {
      try {
        this.child.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id: message.id,
          error: { code: -32601, message: `Method not supported by the mobile bridge: ${method}` },
        }) + '\n');
      } catch {
        /* ignore */
      }
    }
  }

  #failAll(error) {
    for (const [, waiter] of this.pending) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  notify(method, params) {
    if (this.closed || !this.child || !this.child.stdin.writable) return false;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    return true;
  }

  request(method, params = {}, signal) {
    if (!this.child || this.closed) {
      return Promise.reject(Object.assign(new Error('Codex app-server 尚未启动'), { code: 'app-server-unavailable' }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        if (signal.aborted) {
          reject(Object.assign(new Error('操作已取消'), { code: 'aborted' }));
          return;
        }
        waiter.onAbort = () => {
          this.pending.delete(id);
          reject(Object.assign(new Error('操作已取消'), { code: 'aborted' }));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.pending.set(id, waiter);
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (error) {
        this.pending.delete(id);
        if (signal && waiter.onAbort) signal.removeEventListener('abort', waiter.onAbort);
        reject(error);
      }
    });
  }

  async stop() {
    if (!this.child) return;
    const child = this.child;
    this.closed = true;
    this.#failAll(Object.assign(new Error('Codex app-server 连接已关闭'), { code: 'app-server-closed' }));
    if (child.stdin && child.stdin.writable) {
      try { child.stdin.end(); } catch { /* ignore */ }
    }
    try { child.kill(); } catch { /* ignore */ }
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        timer.unref?.();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (this.child === child) this.child = null;
  }

  /** Restart the child process so its in-memory writer leases are released. */
  async restart() {
    await this.stop();
    return this.start();
  }
}

/**
 * Wrap raw app-server calls into the `transport(method, params, signal)` shape
 * expected by lib/host/codex-read-model.cjs and lib/host/codex-live-tail.cjs.
 */
function makeTransport(server, logger) {
  async function readAllThreads(params) {
    const out = [];
    const seen = new Set();
    let cursor = null;
    for (let page = 0; page < 100; page++) {
      const result = await server.request('thread/list', { ...params, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(result?.data)) return result;
      out.push(...result.data);
      if (!result.nextCursor || seen.has(result.nextCursor)) break;
      seen.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    return { data: out, nextCursor: null };
  }

  return async function transport(method, params, signal) {
    if (method === 'thread/list') {
      const adapted = adaptThreadListParams(params);
      let result;
      if (adapted.included && adapted.included.length > 0) {
        const all = await readAllThreads(adapted.params);
        const wanted = new Set(adapted.included);
        const rows = (all.data || []).filter((row) => wanted.has(row?.id));
        // A just-created thread may be loaded in this app-server generation but
        // not indexed in the persisted state DB yet. Authorization still comes
        // from this same current, account-bound app-server connection.
        const have = new Set(rows.map((row) => row?.id));
        for (const id of wanted) {
          if (have.has(id)) continue;
          try {
            const read = await server.request('thread/read', { threadId: id, includeTurns: false });
            if (read?.thread?.id === id) rows.push(read.thread);
          } catch { /* not visible in this account/connection */ }
        }
        result = { ...all, data: rows };
      } else {
        result = await server.request('thread/list', adapted.params);
      }
      return result;
    }
    if (method === 'thread/turns/list') {
      const source = isObject(params) ? { ...params } : {};
      delete source.deferImages;
      const result = await server.request('thread/turns/list', source);
      if (result && !result.itemsRevision) {
        result.itemsRevision = hashIds((result.data || []).map((turn) => [
          turn?.id, turn?.status, (turn?.items || []).map((item) => [item?.id, item?.type, item?.status, item?.phase]),
        ]));
      }
      return result;
    }
    if (signal) {
      signal.throwIfAborted?.();
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(Object.assign(new Error('操作已取消'), { code: 'aborted' }));
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        server.request(method, params || {}).then((value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        }, (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        });
      });
    }
    return server.request(method, params || {});
  };
}

module.exports = { CodexAppServer, makeTransport, adaptThreadListParams, safeLog };
