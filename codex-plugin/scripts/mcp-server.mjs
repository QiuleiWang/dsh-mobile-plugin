#!/usr/bin/env node
/**
 * Tiny stdio MCP server for the AI-HUB Codex bridge.
 *
 * Codex discovers it from .mcp.json. It intentionally has no SDK dependency so
 * the plugin works with the user's existing Node runtime.
 */

import readline from 'node:readline';
import {
  ensureBridge, stopBridge, openPairingPage, pairingQr, readStatus, healthOf, mobileHome, logFile,
} from './bridge-control.mjs';

const VERSION = '0.1.3';
const SERVER_NAME = 'ai-hub-codex-mobile';
const PROTOCOL_VERSION = '2025-06-18';

const TOOLS = [
  {
    name: 'codex_mobile_start',
    title: 'Start AI-HUB mobile bridge',
    description: 'Start the local AI-HUB mobile bridge for this Codex desktop. Returns the local pairing page URL. Idempotent.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'codex_mobile_open_pairing',
    title: 'Open phone pairing page',
    description: 'Start the bridge if needed and open the loopback-only AI-HUB pairing page in this computer browser. The user scans its QR code with the AI-HUB phone app.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'codex_mobile_pairing_qr',
    title: 'Show phone pairing QR in chat',
    description: 'Start the bridge if needed and return the AI-HUB phone pairing QR code as a PNG image inline in the conversation. Prefer this when the user asks to show the pairing QR code.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'codex_mobile_status',
    title: 'Check AI-HUB mobile bridge',
    description: 'Check whether the local AI-HUB mobile bridge is running and return its pairing page URL, PID and data directory.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'codex_mobile_usage',
    title: 'Check Codex quota and token usage',
    description: 'Read the current Codex account rate-limit windows (5-hour and weekly used percent/reset time) and token usage summary from the local Codex app-server. Use when the user asks about Codex usage, quota or remaining limits.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'codex_mobile_stop',
    title: 'Stop AI-HUB mobile bridge',
    description: 'Stop the local AI-HUB mobile bridge. Existing paired phones lose their connection until it is started again.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

function emit(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function fail(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

function toolResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(typeof value === 'object' && value !== null ? { structuredContent: value } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function formatUsage(data) {
  const lines = [];
  const rl = data.rateLimits || {};
  if (rl.planType) lines.push(`Codex 套餐：${rl.planType}`);
  for (const [label, key] of [['当前窗口', 'primary'], ['较长周期窗口', 'secondary']]) {
    const window = rl[key];
    if (!window || !Number.isFinite(window.usedPercent)) continue;
    let line = `${label}：已用 ${window.usedPercent}%`;
    if (Number.isFinite(window.resetsAt)) {
      const when = new Date(window.resetsAt < 1e12 ? window.resetsAt * 1000 : window.resetsAt);
      if (!Number.isNaN(when.getTime())) line += `，重置时间 ${when.toLocaleString()}`;
    }
    lines.push(line);
  }
  if (rl.rateLimitReachedType) lines.push(`额度状态：${rl.rateLimitReachedType}`);
  const summary = data.usage?.summary || {};
  if (Number.isFinite(summary.lifetimeTokens)) lines.push(`累计 token：${summary.lifetimeTokens}`);
  if (Number.isFinite(summary.currentStreakDays)) lines.push(`连续使用：${summary.currentStreakDays} 天`);
  const buckets = Array.isArray(data.usage?.dailyUsageBuckets) ? data.usage.dailyUsageBuckets : [];
  if (buckets.length) {
    lines.push('最近每日 token：' + buckets.slice(-7).map((row) => `${row.startDate || '?'} ${row.tokens ?? '?'}`).join('；'));
  }
  if (data.errors?.length) lines.push(`部分数据暂不可用：${data.errors.join('；')}`);
  if (!lines.length) lines.push('Codex 没有返回可展示的用量数据。');
  return lines.join('\n');
}

async function callTool(name) {
  try {
    if (name === 'codex_mobile_usage') {
      const result = await ensureBridge();
      const endpoint = `${new URL(result.status.url).origin}/codex-mobile/usage`;
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(15000) });
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { throw new Error(`用量接口返回非 JSON（HTTP ${response.status}）`); }
      if (!response.ok || data.ok !== true) throw new Error(data.error || `用量接口失败（HTTP ${response.status}）`);
      return {
        content: [{ type: 'text', text: formatUsage(data) }],
        structuredContent: data,
      };
    }
    if (name === 'codex_mobile_pairing_qr') {
      const result = await ensureBridge();
      const qr = await pairingQr(result.status);
      return {
        content: [
          { type: 'text', text: `用 AI-HUB 手机 App 扫描下面的配对二维码。\n\n电脑本机配对页：${result.status.url}\n\n手机和电脑需在同一局域网内；如果二维码已使用过，请重新生成。` },
          { type: 'image', data: qr.pngBase64, mimeType: 'image/png' },
        ],
        structuredContent: {
          ok: true,
          url: result.status.url,
          pid: result.status.pid,
          reused: result.reused === true,
          next: 'Scan the QR shown in this conversation with the AI-HUB phone app. The pairing payload is deliberately not returned as text.',
        },
      };
    }
    if (name === 'codex_mobile_start' || name === 'codex_mobile_open_pairing') {
      if (name === 'codex_mobile_open_pairing') {
        const result = await openPairingPage();
        return toolResult({
          ok: true,
          url: result.status.url,
          pid: result.status.pid,
          reused: result.reused === true,
          browserOpened: result.opened,
          next: 'Scan the QR code on that page with the AI-HUB phone app. Open the page only on this computer; it is loopback-only.',
        });
      }
      const result = await ensureBridge();
      return toolResult({
        ok: true,
        url: result.status.url,
        pid: result.status.pid,
        reused: result.reused === true,
        next: 'Open this URL on the computer and scan the QR code with AI-HUB on the phone.',
      });
    }
    if (name === 'codex_mobile_status') {
      const status = readStatus();
      const health = await healthOf(status);
      return toolResult({
        ok: true,
        running: Boolean(health),
        ...(status ? { url: status.url, pid: status.pid } : {}),
        ...(health ? { service: health.service, instanceId: health.instanceId, apiVersion: health.apiVersion } : {}),
        home: mobileHome(),
        log: logFile(),
      });
    }
    if (name === 'codex_mobile_stop') {
      const result = await stopBridge();
      return toolResult({ ok: true, ...result });
    }
    return toolResult({ ok: false, error: `未知工具：${name}` }, true);
  } catch (error) {
    return toolResult({ ok: false, error: String(error?.message || error), log: logFile() }, true);
  }
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0') return;
  const { id, method, params } = message;
  if (id === undefined || id === null) return; // notification
  if (method === 'initialize') {
    // Codex may load the plugin before the SessionStart hook has been trusted.
    // Start the bridge in the background so the plugin's Website link is usable
    // as soon as the user opens it. Errors stay local and the pairing tools
    // retry synchronously and report fuller diagnostics.
    void ensureBridge().catch((error) => {
      process.stderr.write(`[ai-hub-codex] background bridge start failed: ${error?.message || error}\n`);
    });
    const requested = params?.protocolVersion || PROTOCOL_VERSION;
    emit(id, {
      protocolVersion: requested,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: VERSION },
      instructions: 'AI-HUB mobile bridge for Codex desktop. When the user asks to connect their phone or show a pairing QR, call codex_mobile_pairing_qr so the QR PNG appears inline in this conversation (or codex_mobile_open_pairing to open the loopback browser page instead). When the user asks about Codex usage, quota or remaining limits, call codex_mobile_usage.',
    });
    return;
  }
  if (method === 'ping') { emit(id, {}); return; }
  if (method === 'tools/list') { emit(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') {
    if (!params || typeof params.name !== 'string') { fail(id, -32602, 'tools/call requires a tool name'); return; }
    if (!TOOLS.some((tool) => tool.name === params.name)) { fail(id, -32602, `Unknown tool: ${params.name}`); return; }
    emit(id, await callTool(params.name));
    return;
  }
  if (method === 'resources/list') { emit(id, { resources: [] }); return; }
  if (method === 'prompts/list') { emit(id, { prompts: [] }); return; }
  fail(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); }
  catch { process.stderr.write('[ai-hub-codex] ignoring non-JSON stdin line\n'); return; }
  void handle(message).catch((error) => {
    process.stderr.write(`[ai-hub-codex] MCP handler error: ${error?.stack || error}\n`);
    if (message?.id !== undefined && message?.id !== null) {
      fail(message.id, -32603, String(error?.message || error));
    }
  });
});
