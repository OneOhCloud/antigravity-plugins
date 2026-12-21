/**
 * @fileoverview 3-month global historical token usage aggregator backed by
 * `index_store.mjs`. Computes MTD / WTD / Today KPIs with fair trend
 * comparisons plus daily, weekly, and monthly slices with a 2s hot cache
 * invalidated on index revision bumps or `forceRefresh`.
 */

import { homedir } from 'node:os';
import {
  formatLocalDateKey,
  getIndexLedgerConversations,
  getIndexRevision,
  syncIndexForHome,
} from './index_store.mjs';
import { getGeminiRootDir } from './sqlite_engine.mjs';

export { formatLocalDateKey };

const HOT_CACHE_TTL_MS = 2000;
const MAX_RETENTION_DAYS = 92;
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const memoryResultCache = new Map();

const pad2 = (n) => String(n).padStart(2, '0');
const addDaysLocal = (base, delta) => { const d = new Date(base.getTime()); d.setDate(d.getDate() + delta); return d; };
const emptyBucket = () => ({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, requestCount: 0 });
const computeDeltaRatio = (cur, prev) => (!Number.isFinite(prev) || prev <= 0 ? null : (cur - prev) / prev);

function addBucketInto(target, src) {
  if (!src) return target;
  target.inputTokens += Number(src.inputTokens || 0);
  target.cacheReadTokens += Number(src.cacheReadTokens || 0);
  target.outputTokens += Number(src.outputTokens || 0);
  target.thinkingTokens += Number(src.thinkingTokens || 0);
  target.responseTokens += Number(src.responseTokens || 0);
  target.requestCount += Number(src.requestCount || 0);
  return target;
}

function finalizeBucketTotals(b) {
  const inputTokens = Number(b?.inputTokens || 0);
  const cacheReadTokens = Number(b?.cacheReadTokens || 0);
  const promptTokens = inputTokens + cacheReadTokens;
  const outputTokens = Number(b?.outputTokens || 0);
  return {
    totalTokens: promptTokens + outputTokens,
    promptTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    thinkingTokens: Number(b?.thinkingTokens || 0),
    responseTokens: Number(b?.responseTokens || 0),
    requestCount: Number(b?.requestCount || 0),
    cacheHitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : 0,
  };
}

function getIsoWeekNumber(dateObj) {
  const tmp = new Date(Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()));
  tmp.setUTCDate(tmp.getUTCDate() + 4 - (tmp.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  return Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7);
}

function getMondayOf(dateObj) {
  const d = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
  d.setDate(d.getDate() + (d.getDay() === 0 ? -6 : 1 - d.getDay()));
  return d;
}

function buildDailyTotalsMap(conversations, earliestKey, todayKey) {
  const dailyMap = new Map();
  for (const convEntry of Object.values(conversations || {})) {
    for (const [dKey, bucket] of Object.entries(convEntry?.days || {})) {
      if (dKey < earliestKey || dKey > todayKey) continue;
      if (!dailyMap.has(dKey)) dailyMap.set(dKey, emptyBucket());
      addBucketInto(dailyMap.get(dKey), bucket);
    }
  }
  return dailyMap;
}

function buildSumRange(dailyMap) {
  return (startDate, endDate) => {
    const acc = emptyBucket();
    let activeDays = 0;
    for (let cur = new Date(startDate.getTime()); cur <= endDate; cur = addDaysLocal(cur, 1)) {
      const b = dailyMap.get(formatLocalDateKey(cur.getTime()));
      if (b && (b.requestCount > 0 || b.inputTokens > 0 || b.outputTokens > 0)) {
        activeDays += 1;
        addBucketInto(acc, b);
      }
    }
    return { ...finalizeBucketTotals(acc), activeDays };
  };
}

function buildDailySlices(todayMidnight, dailyMap) {
  const days = [];
  for (let i = MAX_RETENTION_DAYS - 1; i >= 0; i -= 1) {
    const d = addDaysLocal(todayMidnight, -i);
    const key = formatLocalDateKey(d.getTime());
    const m = d.getMonth() + 1, dom = d.getDate();
    const totals = finalizeBucketTotals(dailyMap.get(key));
    const prevTotals = days.length > 0 ? days[days.length - 1].totalTokens : 0;
    days.push({
      key, startDateKey: key, endDateKey: key,
      zhLabel: `${pad2(m)}月${pad2(dom)}日`, zhShort: `${pad2(dom)}日`,
      enLabel: `${EN_MONTHS[m - 1]} ${dom}`, enShort: `${m}/${dom}`,
      ...totals, deltaRatio: computeDeltaRatio(totals.totalTokens, prevTotals),
    });
  }
  return days;
}

function buildWeeklySlices(rollingCutoff, thisMonday, todayMidnight, sumRange, prevWtdTotal) {
  const weeks = [];
  for (let mon = getMondayOf(rollingCutoff); mon <= thisMonday; mon = addDaysLocal(mon, 7)) {
    const isCur = mon.getTime() === thisMonday.getTime();
    const sun = isCur ? todayMidnight : addDaysLocal(mon, 6);
    const stats = sumRange(mon, sun);
    const wk = getIsoWeekNumber(mon);
    const [sm, sd, em, ed] = [pad2(mon.getMonth() + 1), pad2(mon.getDate()), pad2(sun.getMonth() + 1), pad2(sun.getDate())];
    const prev = isCur ? prevWtdTotal : (weeks.length > 0 ? weeks[weeks.length - 1].totalTokens : 0);
    weeks.push({
      key: `${mon.getFullYear()}-W${pad2(wk)}`,
      startDateKey: formatLocalDateKey(mon.getTime()), endDateKey: formatLocalDateKey(sun.getTime()),
      zhLabel: isCur ? `本周 (${sm}.${sd}—${em}.${ed})` : `${wk}周 (${sm}.${sd}—${em}.${ed})`,
      zhShort: isCur ? '本周' : `${wk}周`,
      enLabel: isCur ? `This Wk (${sm}/${sd}–${em}/${ed})` : `W${wk} (${sm}/${sd}–${em}/${ed})`,
      enShort: isCur ? 'WTD' : `W${wk}`,
      ...stats, deltaRatio: computeDeltaRatio(stats.totalTokens, prev),
    });
  }
  return weeks;
}

function buildMonthlySlices(todayMidnight, sumRange, mtdDeltaRatio) {
  const months = [];
  for (let offset = 2; offset >= 0; offset -= 1) {
    const mStart = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth() - offset, 1);
    const isCur = offset === 0;
    const mEnd = isCur ? todayMidnight : new Date(mStart.getFullYear(), mStart.getMonth() + 1, 0);
    const stats = sumRange(mStart, mEnd);
    const yr = mStart.getFullYear(), mo = mStart.getMonth() + 1;
    const prevMo = months.length > 0 ? months[months.length - 1].totalTokens : 0;
    months.push({
      key: `${yr}-${pad2(mo)}`,
      startDateKey: formatLocalDateKey(mStart.getTime()), endDateKey: formatLocalDateKey(mEnd.getTime()),
      zhLabel: `${yr}年${pad2(mo)}月`, zhShort: `${mo}月`,
      enLabel: `${EN_MONTHS[mo - 1]} ${yr}`, enShort: EN_MONTHS[mo - 1],
      ...stats, deltaRatio: isCur ? mtdDeltaRatio : computeDeltaRatio(stats.totalTokens, prevMo),
    });
  }
  return months;
}

export function collectGlobalTokenHistory({ homeDirPath = homedir(), nowMs = Date.now(), forceRefresh = false, maxNewScans = Infinity, onPartialScan = null } = {}) {
  const geminiRoot = getGeminiRootDir(homeDirPath);
  const dNow = new Date(nowMs);
  const todayMidnight = new Date(dNow.getFullYear(), dNow.getMonth(), dNow.getDate());
  const todayKey = formatLocalDateKey(todayMidnight.getTime());
  const cacheKey = `${geminiRoot}:${todayKey}`;
  const currentRev = getIndexRevision(homeDirPath);

  if (!forceRefresh) {
    const hot = memoryResultCache.get(cacheKey);
    if (hot && hot.indexRev === currentRev && Date.now() - hot.computedAtMs < HOT_CACHE_TTL_MS) return hot.payload;
  }

  const syncResult = syncIndexForHome({ homeDirPath, nowMs, forceRefresh, maxNewScans });
  const isPartial = Number.isFinite(maxNewScans) && syncResult.updatedCount >= maxNewScans;
  if (isPartial) onPartialScan?.(syncResult);
  const earliestKey = syncResult.earliestKey;
  const rollingCutoff = addDaysLocal(todayMidnight, -(MAX_RETENTION_DAYS - 1));
  const dailyMap = buildDailyTotalsMap(syncResult.conversations, earliestKey, todayKey);
  const sumRange = buildSumRange(dailyMap);

  const todayStats = sumRange(todayMidnight, todayMidnight);
  const yesterdayStats = sumRange(addDaysLocal(todayMidnight, -1), addDaysLocal(todayMidnight, -1));
  const thisMonday = getMondayOf(todayMidnight);
  const wtdSpanDays = Math.round((todayMidnight.getTime() - thisMonday.getTime()) / 86400000) + 1;
  const prevMonday = addDaysLocal(thisMonday, -7);
  const wtdStats = sumRange(thisMonday, todayMidnight);
  const prevWtdStats = sumRange(prevMonday, addDaysLocal(prevMonday, wtdSpanDays - 1));

  const thisMonthStart = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth(), 1);
  const prevMonthStart = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth() - 1, 1);
  const prevMonthLastDay = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth(), 0);
  const prevMonthSameEnd = new Date(prevMonthStart.getFullYear(), prevMonthStart.getMonth(), Math.min(todayMidnight.getDate(), prevMonthLastDay.getDate()));
  const mtdStats = sumRange(thisMonthStart, todayMidnight);
  const prevMonthSameSpan = sumRange(prevMonthStart, prevMonthSameEnd);
  const prevMonthFull = sumRange(prevMonthStart, prevMonthLastDay);

  let mtdDeltaRatio = null, mtdPrevBaseline = prevMonthSameSpan.totalTokens, mtdComparisonMode = 'same_span';
  if (prevMonthSameSpan.totalTokens > 0) {
    mtdDeltaRatio = computeDeltaRatio(mtdStats.totalTokens, prevMonthSameSpan.totalTokens);
  } else if (prevMonthFull.totalTokens > 0 && prevMonthFull.activeDays > 0) {
    mtdDeltaRatio = computeDeltaRatio(
      mtdStats.totalTokens / Math.max(1, mtdStats.activeDays || todayMidnight.getDate()),
      prevMonthFull.totalTokens / prevMonthFull.activeDays
    );
    mtdPrevBaseline = prevMonthFull.totalTokens;
    mtdComparisonMode = 'daily_avg';
  }

  const days = buildDailySlices(todayMidnight, dailyMap);
  const weeks = buildWeeklySlices(rollingCutoff, thisMonday, todayMidnight, sumRange, prevWtdStats.totalTokens);
  const months = buildMonthlySlices(todayMidnight, sumRange, mtdDeltaRatio);

  const payload = {
    retentionDays: MAX_RETENTION_DAYS, earliestDate: earliestKey, latestDate: todayKey,
    scannedConversations: syncResult.scannedDbFiles,
    periods: {
      mtd: { key: months[months.length - 1]?.key || '', ...mtdStats, prevTotalTokens: mtdPrevBaseline, deltaRatio: mtdDeltaRatio, comparisonMode: mtdComparisonMode },
      wtd: { key: weeks[weeks.length - 1]?.key || '', ...wtdStats, prevTotalTokens: prevWtdStats.totalTokens, deltaRatio: computeDeltaRatio(wtdStats.totalTokens, prevWtdStats.totalTokens), comparisonMode: 'same_span' },
      today: { key: todayKey, ...todayStats, prevTotalTokens: yesterdayStats.totalTokens, deltaRatio: computeDeltaRatio(todayStats.totalTokens, yesterdayStats.totalTokens), comparisonMode: 'prev_day' },
    },
    days, weeks, months,
  };
  if (!isPartial) memoryResultCache.set(cacheKey, { computedAtMs: Date.now(), indexRev: syncResult.revision, payload });
  return payload;
}

export function attachHistoryTotalsToConversations(rootConversations, { homeDirPath = homedir(), nowMs = Date.now() } = {}) {
  if (!Array.isArray(rootConversations) || rootConversations.length === 0) return rootConversations;
  const ledgerConvs = getIndexLedgerConversations(homeDirPath);
  const todayKey = formatLocalDateKey(nowMs);

  return rootConversations.map((rootConv) => {
    const days = {};
    let totalTokens = 0, outputTokens = 0, requestCount = 0;
    for (const node of [rootConv, ...(rootConv.subagents || [])]) {
      const entry =
        ledgerConvs[`${node.surfaceId || 'antigravity'}:${node.conversationId}`] ||
        ledgerConvs[`antigravity:${node.conversationId}`] ||
        ledgerConvs[`antigravity-cli:${node.conversationId}`];
      for (const [dKey, b] of Object.entries(entry?.days || {})) {
        if (dKey > todayKey) continue;
        const tok = Number(b.inputTokens || 0) + Number(b.cacheReadTokens || 0) + Number(b.outputTokens || 0);
        const out = Number(b.outputTokens || 0), reqs = Number(b.requestCount || 0);
        if (tok === 0 && reqs === 0) continue;
        totalTokens += tok; outputTokens += out; requestCount += reqs;
        if (!days[dKey]) days[dKey] = { totalTokens: 0, outputTokens: 0, requestCount: 0 };
        days[dKey].totalTokens += tok; days[dKey].outputTokens += out; days[dKey].requestCount += reqs;
      }
    }
    const today = days[todayKey] || { totalTokens: 0, outputTokens: 0, requestCount: 0 };
    return {
      ...rootConv,
      historyTotals: { totalTokens, outputTokens, requestCount, todayTokens: today.totalTokens, todayOutputTokens: today.outputTokens, todayRequestCount: today.requestCount, days },
    };
  });
}
