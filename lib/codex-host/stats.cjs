'use strict';

/**
 * Map Codex account usage into the existing mobile stats/overview shape.
 *
 * AI-HUB's usage page already knows how to render dsh-mobile-plugin's ledger
 * summary. Codex only reports daily total tokens (no input/output/cache split
 * or per-thread daily histogram), so we build a small synthetic ledger whose
 * total lands in uncachedInputTokens; every total shown by the page still
 * equals the Codex token count. If Codex later exposes richer buckets this is
 * the only file that needs to change.
 */

const ledgerLib = require('../mobile/stats-ledger.cjs');

const RANGE_LIST = ['today', 'yesterday', '3d', '7d', '30d', 'all'];
const DEFAULT_USAGE_CACHE_MS = 15_000;

function usageFromTokens(tokens) {
  const count = Number.isFinite(tokens) && tokens > 0 ? Math.trunc(tokens) : 0;
  return {
    uncachedInputTokens: count,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    turns: count > 0 ? 1 : 0,
    steps: count > 0 ? 1 : 0,
    llmMs: 0,
    toolMs: 0,
  };
}

function dayRecord(tokens) {
  return { ...usageFromTokens(tokens), requests: tokens > 0 ? 1 : 0 };
}

function buildLedger(usageData, now) {
  const days = {};
  const daily = {};
  const dailyTotals = new Map();
  const buckets = Array.isArray(usageData?.usage?.dailyUsageBuckets)
    ? usageData.usage.dailyUsageBuckets
    : [];
  for (const bucket of buckets) {
    const day = bucket && typeof bucket.startDate === 'string' ? bucket.startDate : '';
    const tokens = Number.isFinite(bucket?.tokens) && bucket.tokens > 0 ? Math.trunc(bucket.tokens) : 0;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || tokens <= 0) continue;
    // Upstream normally returns one bucket per day, but keep the fold exact if
    // a future Codex build splits a day across adjacent buckets.
    dailyTotals.set(day, (dailyTotals.get(day) || 0) + tokens);
  }
  let bucketTotal = 0;
  for (const [day, tokens] of dailyTotals) {
    days[day] = dayRecord(tokens);
    daily[day] = usageFromTokens(tokens);
    bucketTotal += tokens;
  }
  const activeDays = dailyTotals.size;

  const summary = usageData?.usage?.summary || {};
  const reportedLifetime = Number.isFinite(summary.lifetimeTokens) && summary.lifetimeTokens > 0
    ? Math.trunc(summary.lifetimeTokens)
    : 0;
  const lifetime = Math.max(reportedLifetime, bucketTotal);
  const historicalGap = Math.max(0, lifetime - bucketTotal);

  // One aggregate session/model card keeps the usage page usable with the
  // aggregate data Codex reports. It is deliberately labelled as an aggregate,
  // not as a real thread.
  const sessions = {};
  const models = {};
  if (lifetime > 0) {
    const billed = usageFromTokens(lifetime);
    billed.turns = activeDays;
    billed.steps = activeDays;
    const sharedDaily = Object.fromEntries(Object.entries(daily).map(([day, value]) => [day, { ...value }]));
    sessions['codex-all'] = {
      billed: { ...billed },
      daily: sharedDaily,
      title: 'Codex（全部会话）',
      lastAt: now,
      lastText: '来自 Codex app-server 的每日 token 汇总',
      ...(historicalGap > 0
        ? { history: { ...usageFromTokens(historicalGap), turns: 0, steps: 0 } }
        : {}),
    };
    models['codex-desktop:codex'] = {
      provider: 'codex-desktop',
      providerName: 'Codex',
      model: 'codex',
      modelName: 'Codex',
      billed: { ...billed },
      daily: sharedDaily,
      lastAt: now,
    };
  }

  return {
    version: ledgerLib.VERSION,
    updatedAt: now,
    days,
    sessions,
    models,
    composition: null,
  };
}

function buildCodexStats(usageData, { range = '7d', now = Date.now(), heatOnce = false } = {}) {
  const selected = RANGE_LIST.includes(range) ? range : '7d';
  const ledger = buildLedger(usageData, now);
  const overview = ledgerLib.summarize(ledger, selected, now);
  const ranges = {};
  for (const item of RANGE_LIST) {
    if (item === selected) continue;
    const full = ledgerLib.summarize(ledger, item, now);
    if (heatOnce) {
      const { heatmap, ...lean } = full;
      ranges[item] = lean;
    } else {
      ranges[item] = full;
    }
  }
  return { overview, ranges };
}

/**
 * Stateful adapter used by the bridge host. A DSH stats page can poll quickly
 * while Codex account usage is a remote app-server call, so keep a short-lived
 * cache and coalesce concurrent reads. `fresh: true` bypasses the cache (the
 * mobile API's `fresh=1`) but still shares an already-running upstream read.
 */
function createCodexStatsService({ readUsage, now = Date.now, cacheMs = DEFAULT_USAGE_CACHE_MS } = {}) {
  if (typeof readUsage !== 'function') throw new TypeError('createCodexStatsService requires readUsage');
  if (typeof now !== 'function') throw new TypeError('createCodexStatsService now must be a function');
  let cached = null;
  let cachedAt = 0;
  let pending = null;

  function read() {
    if (!pending) {
      pending = Promise.resolve()
        .then(readUsage)
        .then((data) => {
          if (!data || !data.usage || typeof data.usage !== 'object') {
            const detail = Array.isArray(data?.errors) && data.errors.length
              ? `：${data.errors.join('；')}`
              : '';
            throw Object.assign(new Error(`Codex 用量暂不可用${detail}`), { code: 'codex-usage-unavailable' });
          }
          cached = data;
          cachedAt = now();
          return data;
        })
        .finally(() => { pending = null; });
    }
    return pending;
  }

  return {
    async overview({ range, heatOnce, fresh } = {}) {
      const checkedAt = now();
      const cacheAge = checkedAt - cachedAt;
      const useCache = !fresh && cacheMs > 0 && cached !== null && cacheAge >= 0 && cacheAge < cacheMs;
      const usageData = useCache ? cached : await read();
      return buildCodexStats(usageData, {
        range,
        heatOnce,
        now: useCache ? checkedAt : now(),
      });
    },
  };
}

module.exports = {
  buildCodexStats,
  buildLedger,
  createCodexStatsService,
  DEFAULT_USAGE_CACHE_MS,
  RANGE_LIST,
};
