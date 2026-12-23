'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexGateway, summaryOfThread } = require('../lib/codex-host/gateway.cjs');
const { makeTransport, adaptThreadListParams } = require('../lib/codex-host/app-server.cjs');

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
