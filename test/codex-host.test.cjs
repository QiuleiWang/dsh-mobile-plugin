'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CodexGateway, summaryOfThread, normalizeDailyUsageBuckets, workspacesFromThreads,
  workspaceItemsFromSources,
} = require('../lib/codex-host/gateway.cjs');
const { makeTransport, adaptThreadListParams } = require('../lib/codex-host/app-server.cjs');
const { buildCodexStats, createCodexStatsService } = require('../lib/codex-host/stats.cjs');
const statsLedger = require('../lib/mobile/stats-ledger.cjs');
const { handleStatsOverview } = require('../lib/mobile/stats.js');

function gatewayWith(transport) {
  return new CodexGateway({ transport, logger: null, defaultCwd: 'C:/work' });
}

test('CodexGateway: session.list paginates and maps Codex threads to mobile summaries', async () => {
  const calls = [];
  const gateway = gatewayWith(async (method, params) => {
    calls.push([method, params]);
    if (params.cursor === 'p2') {
      return { data: [{ id: 't2', cwd: 'C:/b', name: 'second', updatedAt: 20, status: { type: 'idle' } }], nextCursor: null };
    }
    return {
      data: [{ id: 't1', cwd: 'C:/a', preview: 'hello', updatedAt: 10, status: { type: 'active' } }],
      nextCursor: 'p2',
    };
  });
  const result = await gateway.invoke({ namespace: 'session', method: 'list', args: {} });
  assert.deepEqual(result.items.map((item) => item.sessionId), ['t1', 't2']);
  assert.equal(result.items[0].cwd, 'C:/a');
  assert.equal(result.items[0].projections.values.title, 'hello');
  assert.equal(result.items[0].running, true);
  assert.equal(result.items[1].projections.values.title, 'second');
  assert.equal(calls.filter(([method]) => method === 'thread/list').length, 2);
  assert.equal(calls[1][1].cursor, 'p2');
});

test('CodexGateway: model catalog, selection validation and session projections', async () => {
  const calls = [];
  const gateway = gatewayWith(async (method, params) => {
    calls.push([method, params]);
    if (method === 'model/list') {
      return { data: [
        { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT A', description: 'a', isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'm' }] },
        { id: 'gpt-b', model: 'gpt-b', displayName: 'GPT B', hidden: true },
      ] };
    }
    if (method === 'thread/list') {
      return { data: [{ id: 't1', model: 'gpt-a', reasoningEffort: 'medium' }], nextCursor: null };
    }
    return {};
  });
  const catalog = await gateway.invoke({ namespace: 'models', method: 'catalog', args: {} });
  assert.equal(catalog.default.provider, 'codex-desktop');
  assert.equal(catalog.default.model, 'gpt-a');
  assert.equal(catalog.groups[0].models.length, 1);
  assert.equal(catalog.groups[0].models[0].reasoning.defaultEffort, 'medium');

  const projections = await gateway.invoke({ namespace: 'session', method: 'projections', args: { request: { sessionId: 't1' } } });
  assert.deepEqual(projections.values.modelSelection.lastUsed, {
    provider: 'codex-desktop', model: 'gpt-a', reasoningEffort: 'medium',
  });

  const selected = await gateway.invoke({ namespace: 'session', method: 'selectModel',
    args: { request: { sessionId: 't1', provider: 'codex-desktop', model: 'gpt-a', reasoningEffort: 'high' } } });
  assert.equal(selected.selected.reasoningEffort, 'high');
  await assert.rejects(
    () => gateway.invoke({ namespace: 'session', method: 'selectModel',
      args: { request: { sessionId: 't1', provider: 'codex-desktop', model: 'unknown' } } }),
    (error) => error.code === 'session/model-unavailable',
  );
});

test('CodexGateway: a new session uses the accessible catalog default model', async () => {
  let started = null;
  const gateway = gatewayWith(async (method, params) => {
    if (method === 'model/list') {
      return { data: [{ id: 'gpt-a', model: 'gpt-a', displayName: 'GPT A', isDefault: true,
        supportedReasoningEfforts: [] }] };
    }
    if (method === 'thread/start') {
      started = params;
      return { thread: { id: 'new-thread', cwd: params.cwd } };
    }
    return {};
  });
  const created = await gateway.invoke({ namespace: 'session', method: 'create', args: { request: { cwd: 'C:/work' } } });
  assert.deepEqual(created, { sessionId: 'new-thread' });
  assert.equal(started.cwd, 'C:/work');
  assert.equal(started.model, 'gpt-a');
});

test('CodexGateway: unknown gateway methods are rejected without pretending to succeed', async () => {
  const gateway = gatewayWith(async () => { throw new Error('must not be called'); });
  await assert.rejects(
    () => gateway.invoke({ namespace: 'schedule', method: 'list', args: {} }),
    (error) => error.code === 'invocation-unavailable',
  );
});

test('Codex transport: strips newer fields and resolves a just-created thread from thread/read', async () => {
  assert.deepEqual(adaptThreadListParams({ includedThreadIds: ['t1'], currentAccountOnly: true, limit: 1 }),
    { params: { limit: 1 }, included: ['t1'] });
  const calls = [];
  const server = {
    async request(method, params) {
      calls.push([method, params]);
      if (method === 'thread/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') return { thread: { id: params.threadId, ephemeral: false } };
      if (method === 'thread/turns/list') return { data: [{ id: 'turn-1', items: [] }] };
      throw new Error(`unexpected ${method}`);
    },
  };
  const transport = makeTransport(server, null);
  const list = await transport('thread/list', { includedThreadIds: ['t1'], currentAccountOnly: true });
  assert.deepEqual(list.data.map((row) => row.id), ['t1']);
  const turns = await transport('thread/turns/list', { threadId: 't1', deferImages: true });
  assert.equal(typeof turns.itemsRevision, 'string');
  assert.ok(turns.itemsRevision.length > 0);
  assert.equal(calls.some(([, params]) => Object.hasOwn(params, 'includedThreadIds')), false);
  assert.equal(calls.some(([, params]) => Object.hasOwn(params, 'deferImages')), false);
});

test('summaryOfThread: keeps the mobile-visible title fallback order', () => {
  assert.equal(summaryOfThread({ id: 'x', name: 'Named', preview: 'preview' }).projections.values.title, 'Named');
  assert.equal(summaryOfThread({ id: 'x', preview: ' preview ', cwd: 'C:/p' }).projections.values.title, 'preview');
  assert.equal(summaryOfThread({ id: 'x', cwd: 'C:/p' }).projections.values.title, 'p');
});

test('Codex workspaces: groups visible threads by cwd into stable DSH-shaped projects', () => {
  const threads = [
    { id: 't1', cwd: 'C:\\Work\\Alpha', name: 'one', createdAt: 100, updatedAt: 200 },
    { id: 't2', cwd: 'c:/work/alpha/', name: 'two', createdAt: 150, updatedAt: 300 },
    { id: 't3', cwd: 'C:\\Work\\Beta', name: 'three', createdAt: 50, updatedAt: 250 },
    { id: 'hidden', cwd: 'C:\\Work\\Alpha', threadSource: 'chatgpt_hidden' },
    { id: 'ephemeral', cwd: 'C:\\Work\\Alpha', ephemeral: true },
    { id: 'no-cwd', cwd: '' },
  ];
  const first = workspacesFromThreads(threads);
  assert.equal(first.length, 2);
  const alpha = first.find((workspace) => workspace.sessionIds.includes('t2'));
  assert.deepEqual(alpha.sessionIds, ['t2', 't1']);
  assert.equal(alpha.title.toLowerCase(), 'alpha');
  assert.equal(alpha.path.toLowerCase(), 'c:/work/alpha/');
  assert.match(alpha.workspaceId, /^codex-[0-9a-f]{16}$/);
  assert.equal(alpha.createdAt, new Date(100_000).toISOString());
  assert.equal(alpha.updatedAt, new Date(300_000).toISOString());
  const beta = first.find((workspace) => workspace.title === 'Beta');
  assert.deepEqual(beta.sessionIds, ['t3']);
  assert.equal(first[0].workspaceId, alpha.workspaceId, 'projects are ordered by their most recent thread');
  const reversed = workspacesFromThreads([...threads].reverse());
  assert.deepEqual(reversed, first, 'workspace output is stable across list order and path casing');
});

test('CodexGateway workspace.list returns projects derived from the current account threads', async () => {
  const calls = [];
  const gateway = gatewayWith(async (method, params) => {
    calls.push([method, params]);
    if (method === 'thread/list') {
      return {
        data: [
          { id: 't1', cwd: 'C:\\Work\\Alpha', preview: 'one', updatedAt: 20, status: { type: 'idle' } },
          { id: 't2', cwd: 'C:\\Work\\Alpha', preview: 'two', updatedAt: 30, status: { type: 'idle' } },
          { id: 't3', cwd: 'C:\\Work\\Beta', preview: 'three', updatedAt: 25, status: { type: 'idle' } },
        ],
        nextCursor: null,
      };
    }
    if (method === 'thread/start') return { thread: { id: 'new', cwd: params.cwd, updatedAt: 40 } };
    if (method === 'model/list') return { data: [] };
    return {};
  });

  const response = await gateway.invoke({ namespace: 'workspace', method: 'list', args: {} });
  assert.equal(response.items.length, 2);
  assert.equal(response.items[0].title, 'Alpha');
  assert.deepEqual(response.items[0].sessionIds, ['t2', 't1']);
  assert.deepEqual(response.archivedSessionIds, []);
  assert.deepEqual(response.pinnedSessionIds, []);
  assert.equal(calls.filter(([method]) => method === 'thread/list').length, 1);

  await gateway.invoke({ namespace: 'session', method: 'create', args: { request: { cwd: 'C:\\Work\\Gamma' } } });
  assert.deepEqual(gateway.getWorkspaceItems().map((workspace) => workspace.title), ['Gamma', 'Alpha', 'Beta'],
    'a newly created session adds its directory without waiting for a list refresh');
});

test('Codex workspaces: first-class projects stay visible even with no conversations and keep membership', () => {
  const projects = [
    { id: 'p-empty', name: '空项目', roots: [{ path: 'D:\\empty' }], createdAt: 100, updatedAt: 100, recencyAt: null },
    { id: 'p-kbe', name: 'kbe-rust', roots: [{ path: 'D:\\docker_imags\\kbe-rust' }], createdAt: 200, updatedAt: 300, recencyAt: 400 },
  ];
  const threads = [
    { id: 'in-project', projectId: 'p-kbe', cwd: 'D:\\docker_imags\\kbe-rust\\sub', updatedAt: 450 },
    { id: 'unfiled', cwd: 'D:\\scratch\\demo', updatedAt: 350 },
  ];
  const items = workspaceItemsFromSources(projects, threads);
  assert.equal(items.length, 3);
  assert.equal(items[0].workspaceId, 'codex-project-p-empty');
  assert.equal(items[0].title, '空项目');
  assert.deepEqual(items[0].sessionIds, []);
  assert.equal(items[0].path, 'D:\\empty');
  assert.equal(items[1].workspaceId, 'codex-project-p-kbe');
  assert.equal(items[1].title, 'kbe-rust');
  assert.deepEqual(items[1].sessionIds, ['in-project']);
  assert.equal(items[1].updatedAt, new Date(400_000).toISOString());
  assert.equal(items[2].title, 'demo');
  assert.deepEqual(items[2].sessionIds, ['unfiled']);
});

test('CodexGateway: project/list projects win over cwd groups, and workspaceId selects the project directory', async () => {
  let started = null;
  const gateway = gatewayWith(async (method, params) => {
    if (method === 'project/list') {
      return {
        data: [{
          id: 'p-kbe', name: 'kbe-rust', roots: [{ path: 'D:\\docker_imags\\kbe-rust' }],
          createdAt: 100, updatedAt: 200, recencyAt: null,
        }],
        nextCursor: null,
      };
    }
    if (method === 'thread/list') {
      return {
        data: [
          { id: 't1', projectId: 'p-kbe', cwd: 'D:\\docker_imags\\kbe-rust', updatedAt: 20 },
          { id: 't2', cwd: 'D:\\loose\\project', updatedAt: 10 },
        ],
        nextCursor: null,
      };
    }
    if (method === 'model/list') return { data: [] };
    if (method === 'thread/start') { started = params; return { thread: { id: 'new', cwd: params.cwd, updatedAt: 30 } }; }
    return {};
  });
  const listed = await gateway.invoke({ namespace: 'workspace', method: 'list', args: {} });
  assert.equal(listed.items.length, 2);
  assert.equal(listed.items[0].workspaceId, 'codex-project-p-kbe');
  assert.deepEqual(listed.items[0].sessionIds, ['t1']);
  assert.equal(listed.items[1].title, 'project');
  assert.deepEqual(listed.items[1].sessionIds, ['t2']);

  await gateway.invoke({
    namespace: 'session', method: 'create',
    args: { request: { workspaceId: 'codex-project-p-kbe' } },
  });
  assert.equal(started.cwd, 'D:\\docker_imags\\kbe-rust');
});

test('Codex session projections: exposes token usage, context pressure and stats for the mobile usage ring', async () => {
  const gateway = gatewayWith(async (method, params) => {
    if (method === 'thread/list') {
      return { data: [{ id: 't-usage', cwd: 'C:\\work', model: 'gpt-a', updatedAt: 10, status: { type: 'idle' } }], nextCursor: null };
    }
    if (method === 'thread/read' && params.includeTurns) {
      return {
        thread: {
          id: 't-usage', updatedAt: 10, status: { type: 'idle' },
          turns: [{ id: 'turn-1', durationMs: 1500, items: [{ type: 'userMessage' }, { type: 'agentMessage' }] }],
        },
      };
    }
    return {};
  });
  assert.equal(gateway.recordTokenUsage('t-usage', {
    total: {
      inputTokens: 17_128, cachedInputTokens: 1_000, cacheWriteInputTokens: 28,
      outputTokens: 13, reasoningOutputTokens: 0, totalTokens: 17_141,
    },
    last: {
      inputTokens: 2_000, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 2_000,
    },
    modelContextWindow: 258_400,
  }), true);
  const result = await gateway.invoke({
    namespace: 'session', method: 'projections', args: { request: { sessionId: 't-usage' } },
  });
  assert.deepEqual(result.values.tokenUsage, {
    uncachedInputTokens: 16_100, cacheReadTokens: 1_000, cacheWriteTokens: 28, outputTokens: 13,
  });
  assert.deepEqual(result.values.contextPressure, { pressureTokens: 2_000, contextWindow: 258_400 });
  assert.equal(result.values.sessionStats.turns, 1);
  assert.equal(result.values.sessionStats.steps, 1);
  assert.equal(result.values.sessionStats.llmMs, 1500);
  assert.equal(result.values.sessionStats.decodeTokens, 13);
  assert.equal(result.values.modelSelection.lastUsed.model, 'gpt-a');
});

test('Codex session projections: recovers token usage from a Codex rollout tail after restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-codex-rollout-'));
  const file = path.join(dir, 'rollout.jsonl');
  try {
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'event_msg', payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 100, cached_input_tokens: 10, cache_write_input_tokens: 0, output_tokens: 5, total_tokens: 105 },
          last_token_usage: { input_tokens: 40, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, total_tokens: 45 },
          model_context_window: 1_000,
        },
      } }),
    ].join('\n') + '\n');
    const gateway = gatewayWith(async (method) => {
      if (method === 'thread/read') {
        return { thread: { id: 't-persisted', updatedAt: 10, status: { type: 'idle' }, turns: [] } };
      }
      return {};
    });
    gateway.threadCache.set('t-persisted', {
      id: 't-persisted', cwd: 'C:\\work', path: file, updatedAt: 10, status: { type: 'idle' },
    });
    const result = await gateway.invoke({
      namespace: 'session', method: 'projections', args: { request: { sessionId: 't-persisted' } },
    });
    assert.deepEqual(result.values.tokenUsage, {
      uncachedInputTokens: 90, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 5,
    });
    assert.deepEqual(result.values.contextPressure, { pressureTokens: 45, contextWindow: 1_000 });
    assert.equal(result.values.sessionStats.turns, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexGateway usage: reads quota windows and token summary without forwarding account ids', async () => {
  const gateway = gatewayWith(async (method) => {
    if (method === 'account/rateLimits/read') {
      return {
        accountId: 'private-account-id',
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798009999 },
          secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1798500000 },
          credits: { hasCredits: false, unlimited: false },
        },
      };
    }
    if (method === 'account/usage/read') {
      return {
        summary: { lifetimeTokens: 12345, currentStreakDays: 3 },
        dailyUsageBuckets: [{ startDate: '2026-12-22', tokens: 100 }, { startDate: '2026-12-23', tokens: 200 }],
      };
    }
    throw new Error(`unexpected ${method}`);
  });
  const usage = await gateway.invoke({ namespace: 'codex', method: 'usage', args: {} });
  assert.equal(usage.ok, true);
  assert.equal(usage.rateLimits.planType, 'plus');
  assert.equal(usage.rateLimits.primary.usedPercent, 12);
  assert.equal(usage.rateLimits.secondary.usedPercent, 4);
  assert.equal(usage.usage.summary.lifetimeTokens, 12345);
  assert.equal(usage.usage.dailyUsageBuckets.length, 2);
  assert.equal(JSON.stringify(usage).includes('private-account-id'), false);
});

test('Codex usage stats: maps daily token buckets onto the existing stats overview shape', () => {
  const now = new Date(2026, 11, 23, 12, 0, 0).getTime();
  const today = statsLedger.dayKeyOf(now);
  const yesterday = statsLedger.addDays(today, -1);
  const usage = {
    usage: {
      summary: { lifetimeTokens: 300, currentStreakDays: 2 },
      dailyUsageBuckets: [
        { startDate: yesterday, tokens: 50 },
        { startDate: today, tokens: 100 },
      ],
    },
  };
  const result = buildCodexStats(usage, { range: '7d', now, heatOnce: true });
  assert.equal(result.overview.range, '7d');
  assert.equal(result.overview.kpi.uncachedInputTokens, 150);
  assert.equal(result.overview.kpi.sessions, 1);
  assert.equal(result.overview.sessions[0].title, 'Codex（全部会话）');
  assert.equal(result.overview.sessions[0].billedTokens, 150);
  assert.equal(result.overview.models[0].providerName, 'Codex');
  assert.equal(result.overview.models[0].billedTokens, 150);
  assert.equal(result.overview.heatmap.length, 364);
  assert.equal(result.overview.days.length, 7);
  assert.equal(result.ranges.all.kpi.uncachedInputTokens, 300);
  assert.equal(Object.hasOwn(result.ranges.all, 'heatmap'), false);
  assert.equal(Object.hasOwn(result.ranges.today, 'heatmap'), false);
});

test('Codex usage stats: merges duplicate days and keeps undated lifetime in the all range only', () => {
  const now = new Date(2026, 11, 23, 12, 0, 0).getTime();
  const today = statsLedger.dayKeyOf(now);
  const yesterday = statsLedger.addDays(today, -1);
  const usage = {
    usage: {
      summary: { lifetimeTokens: 500 },
      dailyUsageBuckets: [
        { startDate: today, tokens: 100 },
        { startDate: yesterday, tokens: 50 },
        { startDate: today, tokens: 20 },
        { startDate: 'not-a-date', tokens: 9999 },
        { startDate: statsLedger.addDays(today, -45), tokens: 70 },
      ],
    },
  };
  const result = buildCodexStats(usage, { range: '7d', now });
  assert.equal(result.overview.kpi.uncachedInputTokens, 170);
  assert.equal(result.overview.sessions[0].turns, 2);
  assert.equal(result.overview.days.find((row) => row.day === today).uncachedInputTokens, 120);
  assert.equal(result.overview.historyBilled, 260);
  assert.equal(result.ranges.all.kpi.uncachedInputTokens, 500);
  assert.equal(result.ranges.all.kpi.sessions, 1);
  assert.equal(result.ranges.all.historyBilled, 260);
  assert.equal(result.ranges.all.sessions[0].billedTokens, 500);
});

test('Codex usage stats service: caches briefly, coalesces reads and honors fresh=1', async () => {
  let clock = 10_000;
  let reads = 0;
  const today = statsLedger.dayKeyOf(clock);
  const service = createCodexStatsService({
    now: () => clock,
    cacheMs: 5_000,
    readUsage: async () => {
      reads += 1;
      await Promise.resolve();
      return {
        usage: {
          summary: { lifetimeTokens: 42 },
          dailyUsageBuckets: [{ startDate: today, tokens: 42 }],
        },
      };
    },
  });

  const [first, concurrent] = await Promise.all([service.overview({ range: '7d' }), service.overview({ range: 'today' })]);
  assert.equal(reads, 1);
  assert.equal(first.overview.kpi.uncachedInputTokens, 42);
  assert.equal(concurrent.overview.range, 'today');

  clock += 4_999;
  await service.overview({ range: '7d' });
  assert.equal(reads, 1, 'a request within the TTL reuses the cached account usage');

  clock += 1;
  await service.overview({ range: '7d' });
  assert.equal(reads, 2, 'the cache expires after its TTL');

  await service.overview({ range: '7d', fresh: true });
  assert.equal(reads, 3, 'fresh bypasses a still-fresh cache');
});

test('Codex usage stats service: reports missing account usage and retries after a failure', async () => {
  let reads = 0;
  const service = createCodexStatsService({
    now: () => 1_000,
    readUsage: async () => {
      reads += 1;
      return reads === 1
        ? { ok: true, usage: null, errors: ['account/usage/read offline'] }
        : { ok: true, usage: { summary: { lifetimeTokens: 0 }, dailyUsageBuckets: [] } };
    },
  });
  await assert.rejects(
    () => service.overview({ range: '7d' }),
    (error) => error.code === 'codex-usage-unavailable' && error.message.includes('account/usage/read offline'),
  );
  const result = await service.overview({ range: '7d' });
  assert.equal(reads, 2, 'a failed read is not cached');
  assert.equal(result.overview.kpi.uncachedInputTokens, 0);
  assert.deepEqual(result.overview.sessions, []);
});

test('Codex usage stats route: uses the bridge service and preserves range/heat arguments', async () => {
  const now = Date.now();
  const today = statsLedger.dayKeyOf(now);
  let seen = null;
  const inner = createCodexStatsService({
    readUsage: async () => ({ usage: { summary: { lifetimeTokens: 42 }, dailyUsageBuckets: [{ startDate: today, tokens: 42 }] } }),
  });
  const ctx = {
    get(name) {
      assert.equal(name, 'codexMobileStats');
      return {
        overview(args) {
          seen = args;
          return inner.overview(args);
        },
      };
    },
  };
  const res = {
    status: null,
    body: null,
    writeHead(status) { this.status = status; },
    end(payload) { this.body = JSON.parse(payload); },
  };
  await handleStatsOverview(ctx, {
    url: '/api/mobile/v1/stats/overview?range=unknown&fresh=1&heat=once',
  }, res);
  assert.deepEqual(seen, { range: '7d', fresh: true, heatOnce: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.overview.range, '7d');
  assert.equal(res.body.overview.kpi.uncachedInputTokens, 42);
  assert.equal(Object.hasOwn(res.body.overview, 'heatmap'), true);
  assert.equal(Object.hasOwn(res.body.ranges.today, 'heatmap'), false);
});

test('Codex usage stats route: surfaces upstream and malformed-data failures as 502', async () => {
  async function responseFor(overview) {
    const res = {
      status: null,
      body: null,
      writeHead(status) { this.status = status; },
      end(payload) { this.body = JSON.parse(payload); },
    };
    await handleStatsOverview({ get: () => ({ overview }) }, { url: '/api/mobile/v1/stats/overview?range=7d' }, res);
    return res;
  }
  const unavailable = await responseFor(async () => { throw new Error('Codex 掉线'); });
  assert.equal(unavailable.status, 502);
  assert.equal(unavailable.body.ok, false);
  assert.equal(unavailable.body.error.code, 'codex-usage-unavailable');
  assert.match(unavailable.body.error.message, /Codex 掉线/);

  const invalid = await responseFor(async () => ({ overview: null }));
  assert.equal(invalid.status, 502);
  assert.equal(invalid.body.error.code, 'codex-usage-invalid');
});

test('Codex daily usage normalization sorts, merges and trims to recent public buckets', async () => {
  assert.deepEqual(normalizeDailyUsageBuckets([
    { startDate: '2026-12-24', tokens: 7, private: 'drop-me' },
    { startDate: '2026-12-21', tokens: 5 },
    { startDate: 'bad', tokens: 9 },
    { startDate: '2026-12-23', tokens: 10 },
    { startDate: '2026-12-23', tokens: 2 },
  ], 2), [
    { startDate: '2026-12-23', tokens: 12 },
    { startDate: '2026-12-24', tokens: 7 },
  ]);

  const gateway = gatewayWith(async (method) => {
    if (method === 'account/rateLimits/read') return { rateLimits: {} };
    if (method === 'account/usage/read') {
      return {
        summary: { lifetimeTokens: 19 },
        dailyUsageBuckets: [
          { startDate: '2026-12-24', tokens: 7, private: 'drop-me' },
          { startDate: '2026-12-23', tokens: 12 },
        ],
      };
    }
    throw new Error(`unexpected ${method}`);
  });
  const result = await gateway.invoke({ namespace: 'codex', method: 'usage', args: {} });
  assert.deepEqual(result.usage.dailyUsageBuckets, [
    { startDate: '2026-12-23', tokens: 12 },
    { startDate: '2026-12-24', tokens: 7 },
  ]);
  assert.equal(JSON.stringify(result).includes('drop-me'), false);
});
