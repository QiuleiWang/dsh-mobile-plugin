'use strict';

/**
 * Translate the small subset of the DSH host gateway that the AI-HUB mobile
 * plugin needs into Codex app-server calls.
 *
 * The mobile app still speaks the ordinary DSH mobile protocol (pairing, E2EE,
 * relay, /api/mobile/v1/*). The dsh-mobile-plugin route layer is reused as-is;
 * this file only supplies the host data normally owned by DSH.
 */

const { createHash } = require('node:crypto');
const fsp = require('node:fs/promises');

const DESKTOP_PROVIDER = 'codex-desktop';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hostError(code, message, extra) {
  return Object.assign(new Error(message), { code, ...(extra || {}) });
}

function basenameOf(value) {
  if (typeof value !== 'string' || !value) return '';
  return value.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || '';
}

function titleOfThread(thread) {
  for (const value of [thread?.name, thread?.title, thread?.preview]) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200);
  }
  return basenameOf(thread?.cwd) || thread?.id || '';
}

function secondsToMs(value) {
  return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : 0;
}

function threadUpdatedMs(thread) {
  return secondsToMs(thread?.recencyAt ?? thread?.updatedAt ?? thread?.createdAt);
}

/**
 * Codex does not have DSH's registered-workspace entity; its threads carry a
 * `cwd` instead. Group the visible threads by that directory and present the
 * result as DSH-shaped workspace rows so the mobile project list and its
 * session grouping keep working. The id is a stable digest of the normalized
 * path (case-insensitive for Windows drive/UNC paths).
 */
function workspaceKeyOfCwd(cwd) {
  const value = typeof cwd === 'string' ? cwd.trim() : '';
  if (!value) return '';
  let key = value.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(key) || key.startsWith('//')) key = key.toLowerCase();
  return key;
}

function isVisibleThread(thread) {
  return Boolean(thread && typeof thread.id === 'string'
    && !thread.ephemeral
    && thread.threadSource !== 'ambient_suggestions'
    && thread.threadSource !== 'chatgpt_hidden');
}

function threadWithinRoot(cwd, rootKey) {
  const key = workspaceKeyOfCwd(cwd);
  if (!key || !rootKey) return false;
  return key === rootKey || key.startsWith(`${rootKey}/`);
}

function workspacesFromThreads(threads) {
  const groups = new Map();
  const ordered = (Array.isArray(threads) ? threads : [])
    .filter(isVisibleThread)
    .slice()
    .sort((left, right) => threadUpdatedMs(right) - threadUpdatedMs(left));
  for (const thread of ordered) {
    if (typeof thread.cwd !== 'string') continue;
    const cwd = thread.cwd.trim();
    const key = workspaceKeyOfCwd(cwd);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = {
        workspaceId: `codex-${createHash('sha1').update(key).digest('hex').slice(0, 16)}`,
        path: cwd,
        title: basenameOf(cwd) || cwd,
        sessionIds: [],
        seen: new Set(),
        createdAtMs: 0,
        updatedAtMs: 0,
      };
      groups.set(key, group);
    }
    if (!group.seen.has(thread.id)) {
      group.seen.add(thread.id);
      group.sessionIds.push(thread.id);
    }
    const created = secondsToMs(thread.createdAt);
    if (created > 0 && (group.createdAtMs === 0 || created < group.createdAtMs)) group.createdAtMs = created;
    group.updatedAtMs = Math.max(group.updatedAtMs, threadUpdatedMs(thread));
  }
  return [...groups.values()]
    .sort((left, right) => (right.updatedAtMs - left.updatedAtMs) || left.title.localeCompare(right.title))
    .map((group) => ({
      workspaceId: group.workspaceId,
      path: group.path,
      title: group.title,
      sessionIds: group.sessionIds,
      ...(group.createdAtMs > 0 ? { createdAt: new Date(group.createdAtMs).toISOString() } : {}),
      ...(group.updatedAtMs > 0 ? { updatedAt: new Date(group.updatedAtMs).toISOString() } : {}),
    }));
}

/**
 * Merge first-class Codex projects (experimental `project/list`) with the
 * remaining visible threads grouped by cwd. Projects are useful even when
 * they have no visible conversation yet; cwd groups keep unfiled threads
 * reachable on Codex builds that do not expose projects.
 */
function workspaceItemsFromSources(projects, threads) {
  const ordered = (Array.isArray(threads) ? threads : [])
    .filter(isVisibleThread)
    .slice()
    .sort((left, right) => threadUpdatedMs(right) - threadUpdatedMs(left));
  const used = new Set();
  const items = [];
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!project || typeof project.id !== 'string' || !project.id) continue;
    const roots = Array.isArray(project.roots) ? project.roots : [];
    const rootPaths = roots
      .map((root) => (root && typeof root.path === 'string' ? root.path.trim() : ''))
      .filter(Boolean);
    const rootKeys = rootPaths.map(workspaceKeyOfCwd).filter(Boolean);
    const sessionIds = [];
    for (const thread of ordered) {
      if (used.has(thread.id)) continue;
      const byProject = typeof thread.projectId === 'string' && thread.projectId === project.id;
      const byCwd = !thread.projectId && typeof thread.cwd === 'string'
        && rootKeys.some((rootKey) => threadWithinRoot(thread.cwd, rootKey));
      if (byProject || byCwd) {
        used.add(thread.id);
        sessionIds.push(thread.id);
      }
    }
    const path = rootPaths[0] || '';
    const created = secondsToMs(project.createdAt);
    const updated = secondsToMs(project.recencyAt ?? project.updatedAt);
    items.push({
      workspaceId: `codex-project-${project.id}`,
      path,
      title: (typeof project.name === 'string' && project.name.trim()) || basenameOf(path) || project.id,
      sessionIds,
      ...(created > 0 ? { createdAt: new Date(created).toISOString() } : {}),
      ...(updated > 0 ? { updatedAt: new Date(updated).toISOString() } : {}),
    });
  }
  const remaining = ordered.filter((thread) => !used.has(thread.id));
  items.push(...workspacesFromThreads(remaining));
  return items;
}

function finiteCount(value) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function tokenBreakdown(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = finiteCount(raw.inputTokens ?? raw.input_tokens);
  const cachedInputTokens = finiteCount(raw.cachedInputTokens ?? raw.cached_input_tokens);
  const cacheWriteInputTokens = finiteCount(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const outputTokens = finiteCount(raw.outputTokens ?? raw.output_tokens);
  const reasoningOutputTokens = finiteCount(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens);
  const totalTokens = finiteCount(raw.totalTokens ?? raw.total_tokens) || (inputTokens + outputTokens);
  return { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

/** Normalize app-server notifications and persisted token_count info to one shape. */
function normalizeThreadTokenUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const total = tokenBreakdown(raw.total ?? raw.total_token_usage ?? raw.totalTokenUsage);
  const last = tokenBreakdown(raw.last ?? raw.last_token_usage ?? raw.lastTokenUsage) || total;
  if (!total && !last) return null;
  const window = raw.modelContextWindow ?? raw.model_context_window;
  return { total, last, modelContextWindow: Number.isFinite(window) && window > 0 ? Math.trunc(window) : null };
}

/**
 * Codex exposes cumulative token counters and the context-window size through
 * `thread/tokenUsage/updated`. The mobile app renders the same numbers from
 * DSH's session projections; translate the two shapes here.
 */
function dshSessionUsageProjection(tokenUsage) {
  const usage = normalizeThreadTokenUsage(tokenUsage);
  if (!usage) return null;
  const total = usage.total || usage.last;
  const last = usage.last || total;
  return {
    tokenUsage: {
      uncachedInputTokens: Math.max(0, total.inputTokens - total.cachedInputTokens - total.cacheWriteInputTokens),
      cacheReadTokens: total.cachedInputTokens,
      cacheWriteTokens: total.cacheWriteInputTokens,
      outputTokens: total.outputTokens,
    },
    contextPressure: {
      pressureTokens: last.totalTokens,
      contextWindow: usage.modelContextWindow || 0,
    },
  };
}

/**
 * The app-server has no RPC to re-read a thread's token counters after a
 * restart. Its own rollout file (path comes from thread/read) stores the same
 * `token_count` events, so read just the tail as a best-effort fallback.
 */
async function readPersistedTokenCount(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const stat = await handle.stat();
    const length = Math.min(stat.size, 2 * 1024 * 1024);
    if (length <= 0) return null;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, stat.size - length);
    const lines = buffer.toString('utf8').split(/\r?\n/);
    if (stat.size > length) lines.shift();
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].trim()) continue;
      let row;
      try { row = JSON.parse(lines[index]); } catch { continue; }
      if (row?.type === 'event_msg' && row.payload?.type === 'token_count' && row.payload.info) {
        return row.payload.info;
      }
    }
  } catch { /* an unavailable or rotated rollout just means no fallback */ }
  finally { try { await handle?.close(); } catch { /* ignore */ } }
  return null;
}

/**
 * Codex reports account token activity as daily buckets. Keep only the public
 * day/count pair, put them in ascending date order (the protocol does not
 * promise an order) and merge duplicate dates. Keeping the most recent 31
 * distinct days is enough for the mobile `30d` range plus today while also
 * bounding the payload sent to the phone.
 */
function normalizeDailyUsageBuckets(rows, limit = 31) {
  const byDay = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue;
    const day = typeof row.startDate === 'string' ? row.startDate.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (typeof row.tokens !== 'number' || !Number.isFinite(row.tokens)) continue;
    const tokens = Math.max(0, Math.trunc(row.tokens));
    byDay.set(day, (byDay.get(day) || 0) + tokens);
  }
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 31;
  return [...byDay.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .slice(-cap)
    .map(([startDate, tokens]) => ({ startDate, tokens }));
}

function summaryOfThread(thread) {
  const running = thread?.status?.type === 'active';
  const preview = typeof thread?.preview === 'string' ? thread.preview.trim().slice(0, 400) : '';
  return {
    sessionId: thread.id,
    cwd: typeof thread.cwd === 'string' ? thread.cwd : null,
    updatedAt: secondsToMs(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt),
    running,
    blank: false,
    projections: { values: { title: titleOfThread(thread) } },
    ...(preview ? { preview } : {}),
    ...(typeof thread.model === 'string' && thread.model ? { model: thread.model } : {}),
    ...(typeof thread.reasoningEffort === 'string' && thread.reasoningEffort
      ? { reasoningEffort: thread.reasoningEffort } : {}),
  };
}

class CodexGateway {
  constructor({ transport, logger, defaultCwd }) {
    this.transport = transport;
    this.logger = logger;
    this.defaultCwd = defaultCwd || process.cwd();
    this.selections = new Map();
    this.loaded = new Set();
    this.modelsCache = null;
    this.modelsCachedAt = 0;
    this.threadCache = new Map();
    this.projectsCache = [];
    this.projectsUnsupported = false;
    this.activeTurns = new Map();
    this.tokenUsage = new Map();
    this.turnSummaries = new Map();
  }

  /** Request handler used by the fake `typertGateway` service. */
  async invoke(request) {
    const namespace = request && request.namespace;
    const method = request && request.method;
    const args = isObject(request?.args) ? request.args : {};
    switch (`${namespace}.${method}`) {
      case 'session.list': return this.listSessions(args);
      case 'session.projections': return this.sessionProjections(args);
      case 'session.selectModel': return this.selectModel(args);
      case 'session.create': return this.createSession(args);
      case 'session.rename': return this.renameSession(args);
      case 'session.fork': return this.forkSession(args);
      case 'session.cancel': return this.cancelSession(args);
      case 'models.catalog': return this.modelCatalog();
      case 'session.modelCatalog': return this.modelCatalog();
      case 'llm.listProviders': return [{ id: DESKTOP_PROVIDER, name: 'Codex Desktop' }];
      case 'settings.describe': return { namespaces: [] };
      case 'workspace.list': {
        await this.listThreads();
        return this.getWorkspaceSnapshot();
      }
      case 'codex.usage': return this.readUsage();
      default:
        throw hostError('invocation-unavailable', `Codex 桥接暂未实现 ${namespace}/${method}`);
    }
  }

  async stream(request) {
    const key = `${request?.namespace}.${request?.method}`;
    const signal = request?.signal;
    const waitForAbort = () => new Promise((resolve) => {
      if (!signal) return;
      if (signal.aborted) return resolve();
      signal.addEventListener('abort', resolve, { once: true });
    });
    if (key === 'workspace.follow') {
      try { await this.listThreads(); } catch { /* keep the last known project snapshot */ }
      const baseline = this.getWorkspaceSnapshot();
      return (async function* () {
        yield { type: 'baseline', value: baseline };
        await waitForAbort();
      })();
    }
    if (key === 'session.follow') {
      // The Codex desktop adapters send the actual text events through the
      // native live tail. Keep the ordinary DSH follow stream alive with a
      // harmless empty snapshot so the mobile SSE route can stay open.
      return (async function* () {
        yield { type: 'snapshot', cursor: 0 };
        await waitForAbort();
      })();
    }
    if (key === 'session.control') {
      const projections = {};
      try {
        const threads = await this.listThreads();
        for (const thread of threads) {
          const summary = summaryOfThread(thread);
          projections[thread.id] = { asOfSeq: 0, values: { title: summary.projections.values.title, running: summary.running } };
        }
      } catch { /* an empty baseline is still a valid stream */ }
      return (async function* () {
        yield { type: 'baseline', value: { projections } };
        await waitForAbort();
      })();
    }
    throw hostError('invocation-unavailable', `Codex 桥接暂未实现流 ${key}`);
  }

  async listThreads(extra = {}) {
    const data = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = typeof extra.cursor === 'string' && extra.cursor ? extra.cursor : null;
    for (let page = 0; page < 500; page++) {
      const result = await this.transport('thread/list', {
        limit: 100,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        archived: false,
        useStateDbOnly: true,
        ...extra,
        ...(cursor ? { cursor } : {}),
      });
      const rows = Array.isArray(result?.data) ? result.data : [];
      for (const thread of rows) {
        if (thread && typeof thread.id === 'string' && !seenIds.has(thread.id)) {
          seenIds.add(thread.id);
          data.push(thread);
        }
      }
      const next = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!next || seenCursors.has(next) || next === cursor) break;
      seenCursors.add(next);
      cursor = next;
    }
    for (const thread of data) {
      if (thread && typeof thread.id === 'string') this.threadCache.set(thread.id, thread);
    }
    const seen = new Set(data.map((thread) => thread?.id));
    const merged = [...data];
    for (const thread of this.threadCache.values()) {
      if (!thread || typeof thread.id !== 'string' || seen.has(thread.id)) continue;
      if (thread.ephemeral || thread.threadSource === 'ambient_suggestions' || thread.threadSource === 'chatgpt_hidden') continue;
      merged.push(thread);
      seen.add(thread.id);
    }
    // project/list is an experimental RPC introduced after the first Codex
    // app-server versions. Keep the cwd fallback for builds that reject it.
    await this.refreshProjects();
    return merged;
  }

  async refreshProjects() {
    if (this.projectsUnsupported) return false;
    const data = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < 100; page++) {
      let result;
      try {
        result = await this.transport('project/list', {
          limit: 100,
          sortKey: 'position',
          ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        const message = String(error?.message || error).toLowerCase();
        if (error?.rpcCode === -32601 || message.includes('method not found') || message.includes('not supported')) {
          this.projectsUnsupported = true;
        } else {
          this.log(error);
        }
        return false;
      }
      for (const project of Array.isArray(result?.data) ? result.data : []) {
        if (project && typeof project.id === 'string' && Array.isArray(project.roots) && !seenIds.has(project.id)) {
          seenIds.add(project.id);
          data.push(project);
        }
      }
      const next = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!next || seenCursors.has(next) || next === cursor) break;
      seenCursors.add(next);
      cursor = next;
    }
    this.projectsCache = data;
    return true;
  }

  async listSessions() {
    const threads = await this.listThreads();
    return { items: threads.map(summaryOfThread) };
  }

  getWorkspaceItems() {
    const threads = [...this.threadCache.values()]
      .sort((left, right) => threadUpdatedMs(right) - threadUpdatedMs(left));
    return workspaceItemsFromSources(this.projectsUnsupported ? [] : this.projectsCache, threads);
  }

  getWorkspaceSnapshot() {
    return {
      items: this.getWorkspaceItems(),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    };
  }

  async getThread(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) throw hostError('bad-request', '缺少会话 ID');
    const cached = this.threadCache.get(sessionId);
    if (cached) return cached;
    const found = await this.listThreads({ limit: 100 });
    const hit = found.find((row) => row && row.id === sessionId);
    if (!hit) throw hostError('session-not-found', '该会话不在当前账号的可见目录中');
    return hit;
  }

  recordTokenUsage(threadId, raw) {
    if (typeof threadId !== 'string' || !threadId) return false;
    const usage = normalizeThreadTokenUsage(raw);
    if (!usage) return false;
    this.tokenUsage.set(threadId, usage);
    return true;
  }

  async tokenUsageForThread(threadId, thread) {
    if (this.tokenUsage.has(threadId)) return this.tokenUsage.get(threadId);
    let source = thread;
    if (!source?.path) {
      try {
        const read = await this.transport('thread/read', { threadId, includeTurns: false });
        if (read?.thread) source = read.thread;
      } catch { /* fall through to no usage */ }
    }
    const persisted = await readPersistedTokenCount(source?.path);
    const usage = normalizeThreadTokenUsage(persisted);
    if (usage) this.tokenUsage.set(threadId, usage);
    return usage;
  }

  async turnSummaryForThread(threadId, thread) {
    const key = `${threadId}\0${thread?.updatedAt ?? 0}\0${thread?.status?.type || ''}`;
    if (this.turnSummaries.has(key)) return this.turnSummaries.get(key);
    let turns = [];
    try {
      const read = await this.transport('thread/read', { threadId, includeTurns: true });
      turns = Array.isArray(read?.thread?.turns) ? read.thread.turns : [];
      if (read?.thread) this.threadCache.set(threadId, read.thread);
    } catch { /* stats are optional; the rest of the projections still work */ }
    let steps = 0;
    let llmMs = 0;
    for (const turn of turns) {
      const items = Array.isArray(turn?.items) ? turn.items : [];
      const assistantItems = items.filter((item) => item?.type === 'agentMessage').length;
      steps += Math.max(1, assistantItems);
      llmMs += finiteCount(turn?.durationMs);
    }
    const summary = { turns: turns.length, steps, llmMs, toolMs: 0 };
    this.turnSummaries.set(key, summary);
    if (this.turnSummaries.size > 500) this.turnSummaries.delete(this.turnSummaries.keys().next().value);
    return summary;
  }

  async sessionProjections(args) {
    const sessionId = args?.request?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return { values: {} };
    let thread;
    try { thread = await this.getThread(sessionId); } catch { return { values: {} }; }
    const selection = this.selectionOf(thread);
    const values = {
      ...(selection ? { modelSelection: { lastUsed: selection } } : {}),
    };
    const usage = await this.tokenUsageForThread(sessionId, thread);
    const usageProjection = dshSessionUsageProjection(usage);
    if (usageProjection) {
      const turns = await this.turnSummaryForThread(sessionId, thread);
      Object.assign(values, usageProjection, {
        sessionStats: {
          ...turns,
          decodeTokens: usageProjection.tokenUsage.outputTokens,
          decodeMs: turns.llmMs,
        },
      });
    }
    return { values };
  }

  selectionOf(thread) {
    const saved = this.selections.get(thread.id);
    if (saved) return saved;
    if (typeof thread.model === 'string' && thread.model) {
      return {
        provider: DESKTOP_PROVIDER,
        model: thread.model,
        ...(typeof thread.reasoningEffort === 'string' && thread.reasoningEffort
          ? { reasoningEffort: thread.reasoningEffort } : {}),
      };
    }
    return null;
  }

  async modelCatalog() {
    const now = Date.now();
    if (!this.modelsCache || now - this.modelsCachedAt > 10_000) {
      const result = await this.transport('model/list', { limit: 100 });
      const data = Array.isArray(result?.data) ? result.data : [];
      const visible = data.filter((model) => model && model.hidden !== true);
      const models = (visible.length ? visible : data).map((model) => ({
        id: model.model || model.id,
        name: model.displayName || model.model || model.id,
        ...(typeof model.description === 'string' && model.description
          ? { description: model.description.slice(0, 200) } : {}),
        ...(Array.isArray(model.supportedReasoningEfforts) && model.supportedReasoningEfforts.length
          ? {
              reasoning: {
                efforts: model.supportedReasoningEfforts
                  .filter((effort) => effort && typeof effort.reasoningEffort === 'string')
                  .map((effort) => ({
                    id: effort.reasoningEffort,
                    name: effort.reasoningEffort,
                    ...(typeof effort.description === 'string' && effort.description
                      ? { description: effort.description.slice(0, 200) } : {}),
                  })),
                ...(typeof model.defaultReasoningEffort === 'string' && model.defaultReasoningEffort
                  ? { defaultEffort: model.defaultReasoningEffort } : {}),
              },
            }
          : {}),
        _isDefault: model.isDefault === true,
        _defaultEffort: typeof model.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort : undefined,
      }));
      this.modelsCache = models;
      this.modelsCachedAt = now;
    }
    const models = this.modelsCache;
    const defaultModel = models.find((model) => model._isDefault) || models[0] || null;
    const strip = (model) => {
      const { _isDefault, _defaultEffort, ...clean } = model;
      return clean;
    };
    return {
      default: defaultModel
        ? {
            provider: DESKTOP_PROVIDER, model: defaultModel.id,
            ...(defaultModel._defaultEffort ? { reasoningEffort: defaultModel._defaultEffort } : {}),
          }
        : undefined,
      routableProviders: [DESKTOP_PROVIDER],
      groups: models.length
        ? [{ id: DESKTOP_PROVIDER, name: 'Codex Desktop', models: models.map(strip) }]
        : [],
    };
  }

  async selectModel(args) {
    const request = args?.request || {};
    const sessionId = request.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw hostError('bad-request', '缺少会话 ID');
    if (typeof request.model !== 'string' || !request.model) throw hostError('bad-request', '缺少模型');
    await this.getThread(sessionId);
    const catalog = await this.modelCatalog();
    const allowed = new Set((catalog.groups[0]?.models || []).map((model) => model.id));
    if (allowed.size && !allowed.has(request.model)) {
      throw hostError('session/model-unavailable', '该模型不在 Codex 模型目录中');
    }
    const selected = {
      provider: typeof request.provider === 'string' && request.provider ? request.provider : DESKTOP_PROVIDER,
      model: request.model,
      ...(typeof request.reasoningEffort === 'string' && request.reasoningEffort
        ? { reasoningEffort: request.reasoningEffort } : {}),
    };
    this.selections.set(sessionId, selected);
    return { selected };
  }

  async createSession(args) {
    const request = isObject(args?.request) ? args.request : {};
    let cwd = typeof request.cwd === 'string' && request.cwd ? request.cwd : null;
    if (typeof request.workspaceId === 'string' && request.workspaceId) {
      const workspace = this.getWorkspaceItems().find((item) => item.workspaceId === request.workspaceId);
      if (workspace?.path) cwd = workspace.path;
    }
    if (!cwd) cwd = this.defaultCwd;
    // Use the account's actual accessible catalog default. Codex's local
    // config.toml can name a model that is not allowed for the current plan;
    // letting thread/start inherit that name makes the first phone turn fail.
    let modelSelection = {};
    try {
      const catalog = await this.modelCatalog();
      if (catalog.default?.model) {
        modelSelection = { model: catalog.default.model };
      }
    } catch { /* fall back to the app-server default */ }
    const result = await this.transport('thread/start', { cwd, ...modelSelection });
    const id = result?.thread?.id;
    if (typeof id !== 'string' || !id) throw hostError('host-call-failed', 'Codex 没有返回新会话 ID');
    if (result.thread) this.threadCache.set(id, result.thread);
    this.loaded.add(id);
    return { sessionId: id };
  }

  async renameSession(args) {
    const request = isObject(args?.request) ? args.request : {};
    const sessionId = request.sessionId;
    const title = typeof request.title === 'string' ? request.title.trim() : '';
    if (!sessionId || !title) throw hostError('bad-request', '需要 sessionId 和 title');
    await this.transport('thread/name/set', { threadId: sessionId, name: title });
    const cached = this.threadCache.get(sessionId);
    if (cached) cached.name = title;
    return {};
  }

  async forkSession(args) {
    const request = isObject(args?.request) ? args.request : {};
    const sessionId = request.sessionId;
    if (!sessionId) throw hostError('bad-request', '需要 sessionId');
    const result = await this.transport('thread/fork', { threadId: sessionId });
    const id = result?.thread?.id;
    if (!id) throw hostError('host-call-failed', 'Codex 没有返回分叉会话 ID');
    if (result.thread) this.threadCache.set(id, result.thread);
    return { sessionId: id };
  }

  async cancelSession(args) {
    const sessionId = args?.request?.sessionId ?? args?.sessionId;
    if (!sessionId) throw hostError('bad-request', '需要 sessionId');
    let turnId = this.activeTurns.get(sessionId);
    if (!turnId) {
      try {
        const read = await this.transport('thread/read', { threadId: sessionId, includeTurns: true });
        const turns = Array.isArray(read?.thread?.turns) ? read.thread.turns : [];
        const active = [...turns].reverse().find((turn) => turn?.status === 'inProgress');
        turnId = active?.id;
      } catch (error) {
        this.log(error);
      }
    }
    if (!turnId) return { accepted: false };
    await this.transport('turn/interrupt', { threadId: sessionId, turnId });
    return { accepted: true };
  }

  /**
   * Account quota and token usage from the same authenticated app-server
   * connection. Only fields useful to a person are returned; account ids and
   * raw provider payloads are deliberately not forwarded.
   */
  async readUsage() {
    const [limitsResult, usageResult] = await Promise.allSettled([
      this.transport('account/rateLimits/read', {}),
      this.transport('account/usage/read', {}),
    ]);
    const errors = [];
    let rateLimits = null;
    if (limitsResult.status === 'fulfilled') {
      const row = isObject(limitsResult.value?.rateLimits) ? limitsResult.value.rateLimits : {};
      const windowOf = (value) => isObject(value)
        ? (Number.isFinite(value.usedPercent) ? {
            usedPercent: value.usedPercent,
            ...(Number.isFinite(value.windowDurationMins) ? { windowDurationMins: value.windowDurationMins } : {}),
            ...(Number.isFinite(value.resetsAt) ? { resetsAt: value.resetsAt } : {}),
          } : null)
        : null;
      rateLimits = {
        ...(typeof row.planType === 'string' ? { planType: row.planType } : {}),
        primary: windowOf(row.primary),
        secondary: windowOf(row.secondary),
        ...(isObject(row.credits) ? { credits: row.credits } : {}),
        ...(isObject(row.individualLimit) ? { individualLimit: row.individualLimit } : {}),
        ...(typeof row.rateLimitReachedType === 'string' ? { rateLimitReachedType: row.rateLimitReachedType } : {}),
        ...(typeof row.spendControlReached === 'boolean' ? { spendControlReached: row.spendControlReached } : {}),
      };
    } else {
      errors.push(String(limitsResult.reason?.message || limitsResult.reason || 'rateLimits'));
    }
    let usage = null;
    if (usageResult.status === 'fulfilled') {
      const result = isObject(usageResult.value) ? usageResult.value : {};
      usage = {
        summary: isObject(result.summary) ? result.summary : {},
        ...(Array.isArray(result.dailyUsageBuckets)
          ? { dailyUsageBuckets: normalizeDailyUsageBuckets(result.dailyUsageBuckets) }
          : {}),
      };
    } else {
      errors.push(String(usageResult.reason?.message || usageResult.reason || 'usage'));
    }
    return { ok: true, rateLimits, usage, ...(errors.length ? { errors } : {}) };
  }

  log(error) {
    try { this.logger?.warn?.('codex-host: gateway error', error?.message || error); } catch { /* ignore */ }
  }
}

module.exports = {
  CodexGateway, summaryOfThread, titleOfThread, normalizeDailyUsageBuckets,
  workspacesFromThreads, workspaceItemsFromSources, workspaceKeyOfCwd, DESKTOP_PROVIDER,
};
