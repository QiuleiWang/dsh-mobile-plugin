#!/usr/bin/env node
/**
 * AI-HUB Codex host bridge (beta).
 *
 * Runs the ordinary dsh-mobile-plugin HTTP/E2EE/pairing layer without DSH and
 * backs its session gateway with the local Codex app-server. It is started by
 * the Codex desktop plugin wrapper, not by the DSH plugin entry point.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '../..');

// dsh-mobile-plugin resolves its state file when relay/core is first required.
// Keep Codex-host state away from the user's DSH profile unless explicitly set.
const mobileHome = process.env.CODEX_MOBILE_HOME
  || path.join(os.homedir(), '.dsh-codex-mobile');
if (!process.env.CODEX_MOBILE_PRESERVE_DSH_HOME) process.env.DSH_HOME = mobileHome;
fs.mkdirSync(process.env.DSH_HOME, { recursive: true });

const { CodexAppServer, makeTransport, safeLog } = require('./app-server.cjs');
const { CodexGateway } = require('./gateway.cjs');
const { createCodexStatsService } = require('./stats.cjs');
const { bindDesktopHistory, NATIVE_AUTHORITY, visibleDesktopThread, readDesktopDialogue } = require('../host/codex-read-model.cjs');
const { createLiveTail, LIVE } = require('../host/codex-live-tail.cjs');
const { createDesktopDelivery, DESKTOP_DELIVERY } = require('../host/codex-delivery.cjs');

const logger = {
  debug: (...args) => { if (process.env.CODEX_MOBILE_DEBUG === '1') console.error(...args); },
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
};

function findCodexCommand() {
  const explicit = process.env.CODEX_MOBILE_CODEX_BIN || process.env.CODEX_CLI_PATH;
  if (explicit) {
    const args = ['app-server', '--listen', 'stdio://'];
    if (/\.(c?m?js)$/i.test(explicit)) {
      return { bin: process.execPath, args: [explicit, ...args], shell: false };
    }
    return { bin: explicit, args, shell: false };
  }
  // `codex` on PATH is a .cmd shim on Windows; spawn through the shell there.
  return {
    bin: 'codex',
    args: ['app-server', '--listen', 'stdio://'],
    shell: process.platform === 'win32',
  };
}

function readListenConfig() {
  const port = Number(process.env.CODEX_MOBILE_PORT || 51890);
  const host = process.env.CODEX_MOBILE_HOST || '0.0.0.0';
  return { port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 51890, host };
}

async function main() {
  const listen = readListenConfig();
  const codex = findCodexCommand();
  const server = new CodexAppServer({
    bin: codex.bin, args: codex.args, shell: codex.shell, logger,
    env: process.env, cwd: process.env.CODEX_MOBILE_DEFAULT_CWD || process.cwd(),
  });
  await server.start();
  safeLog(logger, 'info', 'Codex app-server 已连接');
  const transport = makeTransport(server, logger);
  const gateway = new CodexGateway({
    transport, logger, defaultCwd: process.env.CODEX_MOBILE_DEFAULT_CWD || process.cwd(),
  });
  // The workspace snapshot is read synchronously by the reusable mobile API
  // shim, while Codex threads are fetched asynchronously. Prime the thread
  // cache before listening so the first /workspaces request already has the
  // real Codex projects instead of an empty list.
  try { await gateway.listThreads(); } catch (error) {
    logger.warn('codex-host: 初始 Codex 项目/会话预读失败', error?.message || error);
  }

  const routes = new Map();
  const upgrades = [];
  const services = new Map();
  const disposers = [];
  const exactRoutes = [];

  services.set('typertGateway', {
    invoke: (request) => gateway.invoke(request),
    stream: (request) => gateway.stream(request),
  });
  const workspaceRegistry = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    list() {
      // The shim expects the DSH registry row shape (`id`), then maps it to
      // the public mobile API shape (`workspaceId`) for /workspaces.
      return gateway.getWorkspaceItems().map((workspace) => ({
        id: workspace.workspaceId,
        path: workspace.path,
        title: workspace.title,
        sessionIds: [...workspace.sessionIds],
        ...(workspace.createdAt ? { createdAt: workspace.createdAt } : {}),
        ...(workspace.updatedAt ? { updatedAt: workspace.updatedAt } : {}),
      }));
    },
  };
  services.set('workspaceRegistry', workspaceRegistry);
  services.set('codexMobileStats', createCodexStatsService({
    readUsage: () => gateway.readUsage(),
  }));

  /** Minimal Cordis-compatible facade: enough for dsh-mobile-plugin's routes. */
  function makeContext(parent) {
    const localServices = new Map();
    const ctx = Object.create(parent || Object.prototype);
    Object.assign(ctx, {
      logger,
      effect(fn, label) {
        try {
          const result = fn();
          if (typeof result === 'function') disposers.push(result);
          else if (result && typeof result.then === 'function') {
            result.then((dispose) => { if (typeof dispose === 'function') disposers.push(dispose); })
              .catch((error) => logger.warn(`codex-host: effect ${label || ''} failed`, error?.message || error));
          }
        } catch (error) {
          const message = String(error?.message || error);
          // These registrations are DSH agent tools. A Codex bridge has no DSH
          // tools service or @deepseek-ai/dsh-tools package, so their absence is
          // expected and must not look like a bridge startup failure.
          if (message.includes("@deepseek-ai/dsh-tools") || message.includes('without inject')) {
            logger.debug(`codex-host: optional DSH tool skipped (${label || ''})`, message);
          } else {
            logger.error(`codex-host: effect ${label || ''} failed`, error?.stack || error?.message || error);
          }
        }
        return () => {};
      },
      get(name) {
        if (localServices.has(name)) return localServices.get(name);
        if (parent) return parent.get(name);
        return services.get(name) ?? null;
      },
      reflect: {
        provide(name, value) {
          localServices.set(name, value);
          Object.defineProperty(ctx, name, {
            configurable: true,
            get() { return localServices.get(name); },
          });
          return () => {
            localServices.delete(name);
            delete ctx[name];
          };
        },
      },
      isolate() {
        return makeContext(ctx);
      },
      inject(names, callback) {
        const scoped = makeContext(ctx);
        for (const name of names) {
          Object.defineProperty(scoped, name, {
            configurable: true,
            get() { return scoped.get(name); },
          });
        }
        // Match Cordis injection: wait for every requested service instead of
        // calling the callback with missing services. The Codex facade has no
        // DSH `tools` service, so DSH-only tool registrations are skipped.
        if (!names.every((name) => scoped.get(name) != null)) return;
        try { callback(scoped); } catch (error) { logger.error('codex-host: inject failed', error?.stack || error); }
      },
      on() {},
      provide(name, value) {
        services.set(name, value);
        return () => services.delete(name);
      },
    });
    ctx.webServer = {
      port: listen.port,
      host: listen.host,
      register(route) {
        if (!route || typeof route.path !== 'string') return () => {};
        const entry = { ...route, __owner: ctx };
        exactRoutes.push(entry);
        if (!routes.has(route.path)) routes.set(route.path, []);
        routes.get(route.path).push(entry);
        return () => {
          const at = exactRoutes.indexOf(entry);
          if (at >= 0) exactRoutes.splice(at, 1);
          const list = routes.get(route.path);
          if (list) { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); }
        };
      },
      registerUpgrade(route) {
        upgrades.push(route);
        return () => { const i = upgrades.indexOf(route); if (i >= 0) upgrades.splice(i, 1); };
      },
    };
    for (const name of services.keys()) {
      Object.defineProperty(ctx, name, {
        configurable: true,
        get() { return ctx.get(name); },
      });
    }
    return ctx;
  }

  const rootContext = makeContext(null);

  // Bind the native Codex adapters before routes are exercised. The route layer
  // gets an isolated child context; these properties are inherited through its
  // prototype chain just like real Cordis context services.
  bindDesktopHistory(rootContext, () => transport);
  Object.defineProperty(rootContext, NATIVE_AUTHORITY, { value: true, configurable: true });
  rootContext[LIVE] = createLiveTail({
    current: () => transport,
    reader: { visibleDesktopThread, readDesktopDialogue },
  });

  const delivery = createDesktopDelivery({
    directory: path.join(process.env.DSH_HOME, 'codex-delivery-receipts'),
    current: () => transport,
    authorize: (peer, sessionId) => visibleDesktopThread(peer, sessionId),
    submit: async (peer, query, row, take) => {
      const id = query.clientMessageId;
      const threadId = query.sessionId;
      const content = Array.isArray(query.content) ? query.content : [];
      const input = [];
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          input.push({ type: 'text', text: block.text });
        }
      }
      if (!input.length) {
        throw Object.assign(new Error('Codex 桥接目前只支持文本消息'), {
          code: 'unsupported', stage: 'admission', ambiguous: false, desktopPublic: true,
        });
      }
      const selection = query.modelSelection || gateway.selectionOf(row);
      const params = {
        threadId,
        input,
        ...(id ? { clientUserMessageId: id } : {}),
        ...(selection?.model ? { model: selection.model } : {}),
        ...(selection?.reasoningEffort ? { effort: selection.reasoningEffort } : {}),
      };
      // A persisted thread must be loaded before it can accept a new turn.
      if (!gateway.loaded.has(threadId)) {
        try {
          await peer('thread/resume', { threadId, excludeTurns: true });
        } catch (error) {
          if (!String(error?.message || '').toLowerCase().includes('already')) throw error;
        }
        gateway.loaded.add(threadId);
      }
      let result;
      const active = gateway.activeTurns.get(threadId);
      if (active && query.mode !== 'queue') {
        await peer('turn/steer', { threadId, expectedTurnId: active, input });
        result = { turnId: active };
        take({ disposition: 'steered', turnId: active });
      } else {
        result = await peer('turn/start', params);
        const turnId = result?.turn?.id;
        if (turnId) {
          gateway.activeTurns.set(threadId, turnId);
          take({ disposition: 'started', turnId });
        } else {
          throw new Error('Codex 没有返回 turnId');
        }
      }
      return { disposition: active && query.mode !== 'queue' ? 'steered' : 'started', turnId: result.turnId || result?.turn?.id };
    },
    reconcile: async (peer, sessionId, clientMessageId) => {
      let cursor = null;
      const seen = new Set();
      for (let page = 0; page < 50; page++) {
        const result = await peer('thread/turns/list', {
          threadId: sessionId, limit: 50, sortDirection: 'desc', itemsView: 'full',
          ...(cursor ? { cursor } : {}),
        });
        for (const turn of result?.data || []) {
          for (const item of turn?.items || []) {
            if (item?.type === 'userMessage' && item.clientId === clientMessageId) {
              return { disposition: 'started', turnId: turn.id };
            }
          }
        }
        if (!result?.nextCursor || seen.has(result.nextCursor)) break;
        seen.add(result.nextCursor);
        cursor = result.nextCursor;
      }
      return null;
    },
    report: (event) => safeLog(logger, 'debug', 'delivery', JSON.stringify(event)),
  });
  rootContext[DESKTOP_DELIVERY] = delivery;

  server.on('notification', (message) => {
    const { method, params } = message;
    const threadId = params?.threadId || params?.thread?.id;
    if (method === 'turn/started' && params?.turn?.id) {
      if (threadId) gateway.activeTurns.set(threadId, params.turn.id);
    } else if (method === 'turn/completed' && threadId) {
      const active = gateway.activeTurns.get(threadId);
      if (!active || active === params?.turn?.id) gateway.activeTurns.delete(threadId);
    } else if (method === 'thread/name/updated' && threadId && params?.name) {
      const cached = gateway.threadCache.get(threadId);
      if (cached) cached.name = params.name;
    } else if (method === 'thread/deleted' && threadId) {
      gateway.threadCache.delete(threadId);
      gateway.activeTurns.delete(threadId);
      gateway.selections.delete(threadId);
      gateway.loaded.delete(threadId);
    }
  });

  // DSH's own mobile plugin owns LAN 51887 (and relay sidecar state). The
  // Codex bridge serves its mobile API directly on its own HTTP port instead,
  // so keep the reused DSH sidecar facade off. This avoids two sidecars or two
  // relay registrations for the same machine.
  const core = require('../relay/core.js');
  const initialState = core.loadState();
  if (initialState.enabled !== false || initialState.lanEnabled !== false) {
    initialState.enabled = false;
    initialState.lanEnabled = false;
    core.saveState(initialState);
  }

  const impl = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'lib/impl.js')).href);
  impl.apply(rootContext);
  safeLog(logger, 'info', `移动路由已装载（${exactRoutes.length} 条）`);

  // A human-friendly pairing page served locally. The QR payload is exactly
  // the one the real DSH plugin emits, so the AI-HUB app needs no Codex mode.
  const { pairingPayload } = require('../relay/pairing-payload.cjs');
  const QRCode = require('qrcode');

  async function pairingPage(req, res) {
    let state;
    try { state = core.loadState(); } catch (error) { state = null; }
    if (!state) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('无法读取移动配对状态');
      return;
    }
    // Do not persist lanEnabled=true: the reused sidecar stays disabled. Only
    // the payload view advertises our own already-listening HTTP port.
    const { payload, text } = pairingPayload({ ...state, lanEnabled: true }, listen.port);
    let svg = '';
    try { svg = await QRCode.toString(text, { type: 'svg', margin: 1, width: 320 }); } catch { /* show text */ }
    safeLog(logger, 'info', 'Codex mobile pairing page opened');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI-HUB · Codex 配对</title>
<style>
body{font-family:"Microsoft YaHei",system-ui,sans-serif;margin:0;background:#f7f7f8;color:#1b1b1f}
main{max-width:640px;margin:32px auto;padding:24px 28px;background:#fff;border:1px solid #e5e5e8;border-radius:14px}
h1{font-size:21px;margin:0 0 8px}p{line-height:1.7;margin:8px 0;color:#40414a}
.qr{display:flex;justify-content:center;margin:18px 0;background:#fff;padding:8px}
code{display:block;word-break:break-all;white-space:pre-wrap;background:#f3f3f5;padding:10px;border-radius:8px;font-size:12px}
small{color:#6b6c76}
</style>
<main>
<h1>AI-HUB 连接 Codex 桌面端</h1>
<p>1. 在手机 AI-HUB App 里点击“扫码配对”。<br>2. 扫描下方二维码。电脑和手机尽量在同一 Wi-Fi 内。</p>
<div class="qr">${svg}</div>
<p><strong>没有条件扫码时</strong>，可把下面的配对文本复制到支持手输配对码的 App 入口（新版 App 以扫码为准）：</p>
<code>${escapeHtml(text)}</code>
<p><small>这是本机 Codex 插件的本地配对页，不经过公网。手机连接后仍会按 AI-HUB 原本的协议做端到端加密。若二维码里没有局域网地址，请检查 Windows 防火墙是否允许 Node/Codex 监听端口 ${listen.port}。</small></p>
</main></html>`);
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const remote = String(req.socket?.remoteAddress || '');
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (url.pathname === '/codex-mobile' || url.pathname === '/codex-mobile/') {
      if (!loopback) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('配对页只能在这台电脑上打开');
        return;
      }
      void pairingPage(req, res).catch((error) => {
        logger.error('codex-host: pairing page failed', error?.stack || error);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('配对页暂时不可用');
      });
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (loopback) res.writeHead(302, { location: '/codex-mobile' });
      else res.writeHead(404);
      res.end();
      return;
    }
    if (url.pathname === '/codex-mobile/usage') {
      if (!loopback) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'usage is loopback-only' }));
        return;
      }
      if (String(req.method || 'GET').toUpperCase() !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        return;
      }
      try {
        const usage = await gateway.readUsage();
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(usage));
      } catch (error) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }));
      }
      return;
    }
    if (url.pathname === '/codex-mobile/workspaces') {
      if (!loopback) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'workspaces is loopback-only' }));
        return;
      }
      if (String(req.method || 'GET').toUpperCase() !== 'GET') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        return;
      }
      try {
        await gateway.listThreads();
        const snapshot = gateway.getWorkspaceSnapshot();
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, ...snapshot }));
      } catch (error) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }));
      }
      return;
    }
    const list = routes.get(url.pathname) || [];
    const route = list.find((candidate) => {
      if (!candidate) return false;
      if (candidate.kind && candidate.kind !== 'exact') return false;
      if (candidate.method && String(candidate.method).toUpperCase() !== String(req.method || 'GET').toUpperCase()) return false;
      return typeof candidate.handler === 'function';
    });
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'not-found', message: '接口不存在' } }));
      return;
    }
    try {
      const result = route.handler(req, res);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => {
          logger.error('codex-host: route failed', url.pathname, error?.stack || error);
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error?.message || error) } }));
        });
      }
    } catch (error) {
      logger.error('codex-host: route threw', url.pathname, error?.stack || error);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error?.message || error) } }));
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(listen.port, listen.host, resolve);
  });
  const addr = httpServer.address();
  safeLog(logger, 'info',
    `Codex 移动桥已启动：http://127.0.0.1:${addr.port}/codex-mobile （监听 ${listen.host}）`);
  // Handy for the outer Codex plugin MCP tools.
  fs.writeFileSync(path.join(process.env.DSH_HOME, 'codex-host.json'), JSON.stringify({
    pid: process.pid, host: listen.host, port: addr.port, url: `http://127.0.0.1:${addr.port}/codex-mobile`,
    startedAt: new Date().toISOString(),
  }, null, 2));

  let stopping = false;
  async function stop(signal) {
    if (stopping) return;
    stopping = true;
    safeLog(logger, 'info', `Codex 移动桥停止中（${signal}）`);
    try { httpServer.close(); } catch { /* ignore */ }
    try { rootContext[LIVE]?.dispose?.(); } catch { /* ignore */ }
    for (const dispose of disposers.reverse()) {
      try { if (typeof dispose === 'function') await dispose(); } catch { /* ignore */ }
    }
    try { await server.stop(); } catch { /* ignore */ }
    try { fs.unlinkSync(path.join(process.env.DSH_HOME, 'codex-host.json')); } catch { /* ignore */ }
    process.exit(0);
  }
  process.once('SIGINT', () => { void stop('SIGINT'); });
  process.once('SIGTERM', () => { void stop('SIGTERM'); });
}

main().catch((error) => {
  console.error('codex-host: fatal', error?.stack || error);
  process.exit(1);
});
