/**
 * @fileoverview Reactive LRU telemetry store with scope-targeted collection,
 * incremental `afterIdx` SQLite reads, live LS generator delta overlay,
 * monotonic revision/long-poll notifications, and deterministic ETags.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { attachHistoryTotalsToConversations, collectGlobalTokenHistory } from './history_aggregator.mjs';
import { collectHostSystemMetrics, markHostMetricsClientActive } from './host_metrics.mjs';
import { collectStepIndicesFromRecords, ensureConversationIndexed, getConversationSummaryTotals, getGlobalModelRegistrySnapshot, parsePrevDbSize, startBackgroundWarmup, statDbSignature } from './index_store.mjs';
import { fetchGeneratorMetadataDelta } from './ls_stream_client.mjs';
import { getModelCatalog, resolveModelInfo } from './model_catalog.mjs';
import { isValidChatStepRecord } from './proto_decoder.mjs';
import { collectRuntimeEnvironment } from './runtime_env.mjs';
import { bumpLiveSummaryOverlayRevision, listAvailableConversations, resolveConversationLifecycleStatus, resolveWorkspaceScopedConversations } from './session_tree.mjs';
import { findConversationDbOnDisk, getGeminiRootDir, readGeneratorMetadataFromSqlite, readLatestCheckpointFromSqlite, readStepTimestampsByIndices, readStepTimestampsFromTranscriptTail, resolveStepTimestampInfo } from './sqlite_engine.mjs';
import { aggregateScopedTokensAndModels, buildThroughputPayload, computeThroughputWindowSummary, isStepValidForE2E } from './throughput_aggregator.mjs';

const MAX_DETAILED_CONVS = 12;
const MAX_SESSION_MEMO_ENTRIES = 8;
const SESSION_MEMO_TTL_MS = 1000;
const GLOBAL_COLD_MAX_NEW_SCANS = 12;
const DEFAULT_GLOBAL_LIMIT = 500;
const DEFAULT_LIVE_WINDOW_MS = 60_000;
const DEFAULT_STEPS_LIMIT = 80;
const STEP_NUM_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalPromptTokens', 'outputTokens', 'thinkingOutputTokens', 'responseOutputTokens', 'timeToFirstTokenSec', 'streamingDurationSec', 'totalDurationSec', 'streamingTokPerSec', 'responseStreamingTokPerSec', 'e2eTokPerSec', 'retryCount', 'estimatedTokensUsed', 'maxContextTokens', 'plannerMaxOutputTokens'];
const STEP_BOOL_FIELDS = ['isSinglePacketFlush', 'isValidThroughputSample', 'isValidE2ESample'];
const detailedNodeCache = new Map(), sessionSnapshotMemo = new Map(), revisionWaiters = new Set();
let currentRev = 1, activeColdWarmup = null;

const normalizeTreeMode = (mode) => (mode === 'live_1m' ? 'live_1m' : 'active_full');
const shortEtag = (obj) => createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
const isRecentStep = (step, nowMs, winMs) => Number(step?.timestampMs || 0) > 0 && nowMs - Number(step.timestampMs) <= winMs;
const hasRealLsCredentials = (env = process.env) => {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  return Boolean(addr && String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim() && addr !== '127.0.0.1:1');
};
const parseLastStepIndexMeta = (rec) => {
  const raw = rec?.customMetadata?.last_step_index;
  const metaNum = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : -1;
  return Math.max(Number(rec?.lastStepIndex ?? -1), Number.isFinite(metaNum) ? metaNum : -1);
};

function touchLru(key, value) {
  if (detailedNodeCache.has(key)) detailedNodeCache.delete(key);
  detailedNodeCache.set(key, value);
  while (detailedNodeCache.size > MAX_DETAILED_CONVS) detailedNodeCache.delete(detailedNodeCache.keys().next().value);
}

export const getCurrentRevision = () => currentRev;

export function notifyRevision(conversationId = '', reason = 'update') {
  currentRev += 1;
  for (const w of Array.from(revisionWaiters)) {
    if ((!w.conversationId || !conversationId || w.conversationId === conversationId) && currentRev > w.sinceRev) {
      clearTimeout(w.timer);
      revisionWaiters.delete(w);
      w.resolve({ changed: true, rev: currentRev, reason });
    }
  }
}

function touchSessionMemo(key, value) {
  if (sessionSnapshotMemo.has(key)) sessionSnapshotMemo.delete(key);
  sessionSnapshotMemo.set(key, value);
  while (sessionSnapshotMemo.size > MAX_SESSION_MEMO_ENTRIES) sessionSnapshotMemo.delete(sessionSnapshotMemo.keys().next().value);
}

export function notifySummaryBatch(updates = [], deletes = []) {
  if ((Array.isArray(updates) && updates.length > 0) || (Array.isArray(deletes) && deletes.length > 0)) {
    bumpLiveSummaryOverlayRevision();
    notifyRevision('', 'summary_stream');
  }
}

export function waitForRevision({ conversationId = '', sinceRev = 0, timeoutMs = 12_000, signal = null } = {}) {
  const safeSince = Number.isFinite(Number(sinceRev)) ? Number(sinceRev) : 0;
  if (safeSince < currentRev) return Promise.resolve({ changed: true, rev: currentRev, reason: 'already_updated' });
  if (signal?.aborted) return Promise.resolve({ changed: false, rev: currentRev, reason: 'aborted' });
  const boundedMs = Math.min(20_000, Math.max(100, Number(timeoutMs) || 12_000));
  return new Promise((resolve) => {
    const waiter = { conversationId: String(conversationId || '').trim(), sinceRev: safeSince, resolve, timer: null };
    const finish = (res) => {
      if (!revisionWaiters.has(waiter)) return;
      clearTimeout(waiter.timer);
      revisionWaiters.delete(waiter);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => finish({ changed: false, rev: currentRev, reason: 'aborted' });
    waiter.timer = setTimeout(() => finish({ changed: false, rev: currentRev, reason: 'timeout' }), boundedMs);
    waiter.timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    revisionWaiters.add(waiter);
  });
}

export function shutdownTelemetryStore() {
  for (const w of Array.from(revisionWaiters)) {
    clearTimeout(w.timer);
    revisionWaiters.delete(w);
    w.resolve({ changed: false, rev: currentRev, reason: 'shutdown' });
  }
  activeColdWarmup?.stop();
  activeColdWarmup = null;
  sessionSnapshotMemo.clear();
  detailedNodeCache.clear();
}

function compactStep(rec, node, { modelCatalog, timestampIso, timestampMs }) {
  const cat = modelCatalog ? resolveModelInfo(modelCatalog, { modelEnum: rec.modelEnum, modelDisplayName: rec.modelDisplayName, responseModel: rec.responseModel }) : null;
  const nums = Object.fromEntries(STEP_NUM_FIELDS.map((k) => [k, Number(rec[k] || 0)]));
  const bools = Object.fromEntries(STEP_BOOL_FIELDS.map((k) => [k, Boolean(rec[k])]));
  return {
    hasChatModel: true, metadataIndex: Number(rec.metadataIndex ?? -1),
    stepIndices: Array.isArray(rec.stepIndices) ? rec.stepIndices : [],
    firstStepIndex: Number(rec.firstStepIndex ?? -1), lastStepIndex: Number(rec.lastStepIndex ?? -1),
    lastStepIndexMeta: parseLastStepIndexMeta(rec),
    trajectoryId: node.conversationId, isSubagent: Boolean(node.isSubagent), nestingDepth: Number(node.nestingDepth || 0),
    agentName: String(node.agentName || ''), agentRole: String(node.agentRole || ''), trajectoryDisplayTitle: String(node.displayTitle || node.title || ''),
    modelDisplayName: String(rec.modelDisplayName || ''), responseModel: String(rec.responseModel || 'unspecified'),
    configuredModelId: String(cat?.modelId || ''), modelEnum: String(rec.modelEnum || 'UNKNOWN_MODEL'), apiProvider: String(rec.apiProvider || 'UNSPECIFIED'),
    remainingQuotaFraction: cat?.remainingFraction !== undefined ? cat.remainingFraction : null, quotaResetTime: String(cat?.resetTime || ''),
    ...nums, ...bools, createdAt: timestampIso, timestampMs: Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : 0,
  };
}

const emptyPersisted = (sig = '') => ({
  sig, lastGenIdx: -1, chatSteps: [], plannerMaxOutputTokens: 0, firstContextStep: null,
  latestContextStepRaw: null, latestCompletedPromptStep: null, latestBreakdownGroups: [],
  maxCoveredStepIndex: -1, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, latestCheckpoint: null, source: 'none',
});

const pickKeys = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));
const SLIM_CONV_KEYS = [
  'conversationId', 'surfaceId', 'surfaceLabel', 'title', 'displayTitle', 'workspaceName',
  'workspaceProjectKey', 'worktreeBranch', 'projectId', 'lifecycleStatus', 'rootOwnLifecycleStatus',
  'treeLifecycleStatus', 'stepCount', 'subagentCount', 'maxNestingDepth', 'lastModifiedTime', 'treeLastModifiedTime',
];
const slimConversation = (c) => pickKeys(c, SLIM_CONV_KEYS);

function foldRecordsIntoState(state, records, node, { dbPath, geminiRoot, modelCatalog, isLiveDelta, isActive, nowMs }) {
  const valid = records.filter(isValidChatStepRecord);
  const sqliteTs = dbPath && valid.length > 0 && !isLiveDelta ? readStepTimestampsByIndices(dbPath, collectStepIndicesFromRecords(valid)) : new Map();
  let transcriptTs = null;
  for (const rec of records) {
    if (rec.plannerMaxOutputTokens > state.plannerMaxOutputTokens) state.plannerMaxOutputTokens = rec.plannerMaxOutputTokens;
    const idx = Number(rec.metadataIndex);
    if (!isLiveDelta && Number.isInteger(idx) && idx > state.lastGenIdx) state.lastGenIdx = idx;
    if (!isValidChatStepRecord(rec)) continue;
    let { timestampIso, timestampMs } = resolveStepTimestampInfo(rec, sqliteTs, transcriptTs, 0);
    if (!timestampMs && !isLiveDelta) {
      if (!transcriptTs) transcriptTs = readStepTimestampsFromTranscriptTail(geminiRoot, node.conversationId);
      ({ timestampIso, timestampMs } = resolveStepTimestampInfo(rec, sqliteTs, transcriptTs, 0));
    }
    if (!timestampMs && isLiveDelta && isActive) { timestampMs = nowMs; timestampIso = new Date(nowMs).toISOString(); }
    const step = compactStep(rec, node, { modelCatalog, timestampIso, timestampMs });
    state.chatSteps.push(step);
    state.inputTokens += step.inputTokens; state.cacheReadTokens += step.cacheReadTokens; state.outputTokens += step.outputTokens;
    if (step.lastStepIndexMeta > state.maxCoveredStepIndex) state.maxCoveredStepIndex = step.lastStepIndexMeta;
    if (step.totalPromptTokens > 0) state.latestCompletedPromptStep = step;
    if (step.maxContextTokens > 0 || step.estimatedTokensUsed > 0 || step.totalPromptTokens > 0) {
      if (!state.firstContextStep && (step.totalPromptTokens > 0 || step.estimatedTokensUsed > 0)) state.firstContextStep = step;
      state.latestContextStepRaw = step;
      if (Array.isArray(rec.breakdownGroups) && rec.breakdownGroups.length > 0) state.latestBreakdownGroups = rec.breakdownGroups;
    }
  }
}

function loadOrUpdatePersistedNode(node, geminiRoot, modelCatalog, nowMs) {
  const key = `${geminiRoot}:${node.conversationId}`;
  const dbInfo = statDbSignature(node.dbPath);
  if (!dbInfo) return emptyPersisted('');
  const cached = detailedNodeCache.get(key);
  if (cached && cached.sig === dbInfo.sig) { touchLru(key, cached); return cached; }

  const prevSize = parsePrevDbSize(cached?.sig);
  const canInc = Boolean(cached) && cached.lastGenIdx >= 0 && prevSize >= 0 && dbInfo.dbSize >= prevSize;
  const state = canInc ? cached : emptyPersisted(dbInfo.sig);
  const newRecs = readGeneratorMetadataFromSqlite(node.dbPath, { afterIdx: canInc ? cached.lastGenIdx : -1, modelCatalog });
  if (newRecs.length > 0) {
    foldRecordsIntoState(state, newRecs, node, { dbPath: node.dbPath, geminiRoot, modelCatalog, isLiveDelta: false, isActive: false, nowMs });
    state.source = `sqlite_gen_metadata (${node.surfaceId})`;
  } else if (!canInc && state.chatSteps.length === 0) state.source = 'none';
  state.latestCheckpoint = readLatestCheckpointFromSqlite(node.dbPath, geminiRoot, node.conversationId);
  state.sig = dbInfo.sig;
  touchLru(key, state);
  return state;
}

function computeCalibratedContextStep(state) {
  let ctx = state.latestContextStepRaw;
  if (ctx) {
    const rawH = ctx.estimatedTokensUsed || 0;
    let used = rawH;
    if (ctx.totalPromptTokens > 0) used = ctx.totalPromptTokens;
    else if (state.latestCompletedPromptStep) {
      const prevH = state.latestCompletedPromptStep.estimatedTokensUsed || 0;
      used = state.latestCompletedPromptStep.totalPromptTokens + (rawH > 0 && prevH > 0 ? Math.max(0, rawH - prevH) : 0);
    }
    ctx = { ...ctx, contextTokensUsed: used, heuristicTokensUsed: rawH, breakdownGroups: state.latestBreakdownGroups || [] };
  }
  const cp = state.latestCheckpoint;
  if (cp && cp.stepIndex > state.maxCoveredStepIndex) {
    const maxCtx = ctx?.maxContextTokens || 256000;
    const nonChat = (state.latestBreakdownGroups || []).filter((g) => g.name !== 'Chat Messages' && g.totalTokens > 0);
    const baseNonChat = nonChat.length > 0
      ? nonChat.reduce((s, g) => s + g.totalTokens, 0)
      : Math.max(0, (state.firstContextStep?.estimatedTokensUsed || state.firstContextStep?.totalPromptTokens || 24000) - 1000);
    const cpChat = (cp.responseOutputTokens || cp.outputTokens || 4500) + 1800;
    const postTokens = Math.min(maxCtx, baseNonChat + cpChat);
    ctx = {
      ...(ctx || {}), contextTokensUsed: postTokens, estimatedTokensUsed: postTokens, heuristicTokensUsed: postTokens,
      maxContextTokens: maxCtx,
      breakdownGroups: nonChat.length > 0 ? [...nonChat, { name: 'Chat Messages', totalTokens: cpChat }] : (ctx?.breakdownGroups || []),
      compactedAtStepIndex: cp.stepIndex,
    };
  }
  return ctx;
}

function buildNodeSummary(node, rootConv, { requestCount, totalPromptTokens, outputTokens, weightedE2ETokPerSec, latestContextStep }) {
  const ctxUsed = latestContextStep?.contextTokensUsed ?? latestContextStep?.estimatedTokensUsed ?? 0;
  return {
    conversationId: node.conversationId, parentConversationId: node.parentConversationId || '', rootConversationId: rootConv.conversationId,
    nestingDepth: Number(node.nestingDepth || 0), isSubagent: Boolean(node.isSubagent), title: node.title, displayTitle: node.displayTitle || node.title,
    agentName: node.agentName || '', agentRole: node.agentRole || '', status: node.status || '',
    lifecycleStatus: resolveConversationLifecycleStatus({ ...node, requestCount }), lastModifiedTime: node.lastModifiedTime || '',
    requestCount, totalPromptTokens, outputTokens, grandTotalTokens: totalPromptTokens + outputTokens, weightedE2ETokPerSec,
    contextTokensUsed: ctxUsed, estimatedTokensUsed: ctxUsed,
    heuristicTokensUsed: latestContextStep?.heuristicTokensUsed ?? latestContextStep?.estimatedTokensUsed ?? 0, maxContextTokens: latestContextStep?.maxContextTokens || 0,
  };
}

async function collectDetailedNodeEntry(node, rootConv, { geminiRoot, env, modelCatalog, nowMs }) {
  const persisted = loadOrUpdatePersistedNode(node, geminiRoot, modelCatalog, nowMs);
  let source = persisted.source;
  let current = persisted;
  if (resolveConversationLifecycleStatus(node) === 'active' && hasRealLsCredentials(env)) {
    const delta = await fetchGeneratorMetadataDelta(node.conversationId, { offset: Math.max(0, persisted.lastGenIdx + 1), env, modelCatalog, timeoutMs: 2500 });
    const fresh = delta.filter((rec) => {
      const metaMax = parseLastStepIndexMeta(rec);
      return Number(rec.metadataIndex) > persisted.lastGenIdx && !(metaMax >= 0 && metaMax <= persisted.maxCoveredStepIndex);
    });
    if (fresh.length > 0) {
      current = { ...persisted, chatSteps: persisted.chatSteps.slice(), latestBreakdownGroups: persisted.latestBreakdownGroups.slice() };
      foldRecordsIntoState(current, fresh, node, { dbPath: '', geminiRoot, modelCatalog, isLiveDelta: true, isActive: true, nowMs });
      source = 'language_server_rpc';
    }
  }
  const latestContextStep = computeCalibratedContextStep(current);
  const validStepRecords = current.chatSteps.filter(isStepValidForE2E);
  const tp = computeThroughputWindowSummary(validStepRecords);
  const totalPromptTokens = current.inputTokens + current.cacheReadTokens;
  return { source, entry: { node, chatStepRecords: current.chatSteps, validStepRecords, plannerMaxOutputTokens: current.plannerMaxOutputTokens, latestContextStep, summary: buildNodeSummary(node, rootConv, { requestCount: current.chatSteps.length, totalPromptTokens, outputTokens: current.outputTokens, weightedE2ETokPerSec: tp.weightedE2ETokPerSec, latestContextStep }) } };
}

function buildIndexedNodeEntry(node, rootConv, { homeDirPath, modelCatalog, nowMs, lazyIndexMissing }) {
  let totals = getConversationSummaryTotals(homeDirPath, node.surfaceId, node.conversationId);
  if (!totals && lazyIndexMissing && node.dbPath) {
    ensureConversationIndexed(homeDirPath, node.surfaceId, node.conversationId, node.dbPath, { modelCatalog, nowMs });
    totals = getConversationSummaryTotals(homeDirPath, node.surfaceId, node.conversationId);
  }
  return {
    node, chatStepRecords: [], validStepRecords: [], plannerMaxOutputTokens: 0, latestContextStep: null,
    summary: buildNodeSummary(node, rootConv, {
      requestCount: totals ? totals.requestCount : Number(node.stepCount || 0),
      totalPromptTokens: totals ? totals.totalPromptTokens : 0,
      outputTokens: totals ? totals.outputTokens : 0,
      weightedE2ETokPerSec: 0, latestContextStep: null,
    }),
  };
}

function resolveTargetRootAndScope(rawId, scope, globalConvs, geminiRoot) {
  let rootConv = globalConvs.find((c) => c.conversationId === rawId) || null;
  let matchedSub = null;
  if (!rootConv) {
    for (const c of globalConvs) {
      const sub = (c.subagents || []).find((s) => s.conversationId === rawId);
      if (sub) { rootConv = c; matchedSub = sub; break; }
    }
  }
  if (!rootConv) {
    const disk = findConversationDbOnDisk(geminiRoot, rawId);
    rootConv = {
      conversationId: rawId, title: `会话 ${rawId.slice(0, 8)}`, displayTitle: `会话 ${rawId.slice(0, 8)}`,
      surfaceId: disk?.surfaceId || 'antigravity', surfaceLabel: disk?.surfaceLabel || 'Antigravity 2.0 (App)',
      dbPath: disk?.dbPath || '', isSubagent: false, nestingDepth: 0, parentConversationId: '',
      rootConversationId: rawId, agentName: '', agentRole: '', subagentCount: 0, maxNestingDepth: 0, subagents: [],
    };
  }
  const subs = Array.isArray(rootConv.subagents) ? rootConv.subagents : [];
  const subById = new Map(subs.map((s) => [s.conversationId, s]));
  const ns = String(scope || '').trim();
  const activeScope = ['root', 'tree', 'tree_all'].includes(ns)
    ? ns : (ns && subById.has(ns)) ? ns : (matchedSub && !ns) ? matchedSub.conversationId : 'root';
  return { rootConv, subagentsList: subs, activeScope };
}

function summarizeContextEntries(entries, defaultMaxCtx) {
  let sumUsed = 0, sumH = 0, sumMax = 0;
  const bd = new Map();
  for (const e of entries) {
    const c = e?.latestContextStep;
    sumUsed += c?.contextTokensUsed ?? c?.estimatedTokensUsed ?? 0;
    sumH += c?.heuristicTokensUsed ?? c?.estimatedTokensUsed ?? 0;
    sumMax += c?.maxContextTokens || defaultMaxCtx;
    for (const g of c?.breakdownGroups || []) if (g?.name) bd.set(g.name, (bd.get(g.name) || 0) + (g.totalTokens || 0));
  }
  return {
    contextTokensUsed: sumUsed, estimatedTokensUsed: sumUsed, heuristicTokensUsed: sumH,
    maxContextTokens: sumMax || defaultMaxCtx,
    breakdownGroups: Array.from(bd.entries()).map(([name, totalTokens]) => ({ name, totalTokens })),
  };
}

function selectScopedEntries(activeScope, rootConv, allNodes, nodeDataById, { nowMs, liveWindowMs, treeMode }) {
  if (activeScope === 'tree' || activeScope === 'tree_all') {
    const all = allNodes.map((n) => nodeDataById.get(n.conversationId)).filter(Boolean);
    const active = all.filter((e) => e.summary?.lifecycleStatus === 'active');
    const selected = [], steps = [];
    for (const entry of (activeScope === 'tree_all' ? all : active)) {
      const liveFilter = activeScope === 'tree' && treeMode === 'live_1m';
      const scoped = liveFilter ? entry.chatStepRecords.filter((s) => isRecentStep(s, nowMs, liveWindowMs)) : entry.chatStepRecords;
      if (liveFilter && scoped.length === 0) continue;
      steps.push(...scoped);
      selected.push({ ...entry, chatStepRecords: scoped, validStepRecords: scoped.filter(isStepValidForE2E) });
    }
    if (selected.length > 1) steps.sort((a, b) => (a.timestampMs !== b.timestampMs ? (a.timestampMs || 0) - (b.timestampMs || 0) : (a.firstStepIndex || 0) - (b.firstStepIndex || 0)));
    const rootEntry = nodeDataById.get(rootConv.conversationId);
    const ctxEntries = activeScope === 'tree_all' ? (active.length > 0 ? active : (rootEntry ? [rootEntry] : [])) : selected;
    return {
      selectedNodeEntries: selected,
      plannerMaxOutputTokens: ctxEntries.reduce((s, e) => s + (e.plannerMaxOutputTokens || 0), 0),
      chatStepRecords: steps,
      latestContextStep: summarizeContextEntries(ctxEntries, rootEntry?.latestContextStep?.maxContextTokens || 256000),
    };
  }
  const target = (activeScope !== 'root' && nodeDataById.get(activeScope)) || nodeDataById.get(rootConv.conversationId);
  return {
    selectedNodeEntries: target ? [target] : [],
    plannerMaxOutputTokens: target?.plannerMaxOutputTokens || 0,
    chatStepRecords: target ? target.chatStepRecords : [],
    latestContextStep: target?.latestContextStep || null,
  };
}

function buildHierarchySummary(rootConv, subagentsList, activeScope, allNodes, nodeDataById, { nowMs, liveWindowMs }) {
  const all = allNodes.map((n) => nodeDataById.get(n.conversationId)).filter(Boolean);
  const nodes = all.map((e) => e.summary).filter(Boolean);
  const rootSum = nodeDataById.get(rootConv.conversationId)?.summary || { requestCount: 0, totalPromptTokens: 0, outputTokens: 0, grandTotalTokens: 0 };
  const treeTotals = { requestCount: 0, totalPromptTokens: 0, outputTokens: 0, grandTotalTokens: 0 };
  for (const x of nodes) { treeTotals.requestCount += x.requestCount; treeTotals.totalPromptTokens += x.totalPromptTokens; treeTotals.outputTokens += x.outputTokens; treeTotals.grandTotalTokens += x.grandTotalTokens; }
  let activeNodeCount = 0, activeRequestCount = 0, activeGrandTotalTokens = 0, liveNodeCount = 0, liveRequestCount = 0, liveGrandTotalTokens = 0;
  for (const e of all) {
    if (e.summary?.lifecycleStatus !== 'active') continue;
    activeNodeCount += 1; activeRequestCount += e.summary.requestCount || 0; activeGrandTotalTokens += e.summary.grandTotalTokens || 0;
    const recent = e.chatStepRecords.filter((s) => isRecentStep(s, nowMs, liveWindowMs));
    if (recent.length > 0) {
      liveNodeCount += 1; liveRequestCount += recent.length;
      for (const s of recent) liveGrandTotalTokens += (s.inputTokens || 0) + (s.cacheReadTokens || 0) + (s.outputTokens || 0);
    }
  }
  const excludedNodeCount = Math.max(0, nodes.length - activeNodeCount);
  return {
    rootConversationId: rootConv.conversationId, rootTitle: rootConv.title,
    rootLifecycleStatus: rootSum.lifecycleStatus || rootConv.rootOwnLifecycleStatus || rootConv.lifecycleStatus || 'inactive',
    treeLifecycleStatus: activeNodeCount > 0 ? 'active' : (rootConv.treeLifecycleStatus || rootConv.lifecycleStatus || 'inactive'),
    activeScope, subagentCount: subagentsList.length, maxNestingDepth: rootConv.maxNestingDepth || 0, treeTotals,
    activeTreeTotals: { activeNodeCount, excludedNodeCount, requestCount: activeRequestCount, grandTotalTokens: activeGrandTotalTokens },
    liveTreeTotals: { liveWindowSec: Math.round(liveWindowMs / 1000), activeNodeCount, liveNodeCount, excludedNodeCount, requestCount: liveRequestCount, grandTotalTokens: liveGrandTotalTokens },
    rootTotals: pickKeys(rootSum, ['requestCount', 'totalPromptTokens', 'outputTokens', 'grandTotalTokens']),
    nodes,
  };
}

async function computeScopedSessionState(conversationId, opts = {}) {
  const homeDirPath = opts.homeDirPath || homedir(), env = opts.env || process.env, nowMs = opts.nowMs || Date.now();
  const normalizedTreeMode = normalizeTreeMode(opts.treeMode);
  const geminiRoot = getGeminiRootDir(homeDirPath);
  const globalConversations = opts.globalConversationsOverride || listAvailableConversations({ homeDirPath, limit: DEFAULT_GLOBAL_LIMIT });
  const { currentWorkspace, workspaceConversations, defaultConversationId: rawId } = resolveWorkspaceScopedConversations(globalConversations, {
    workspaceUris: opts.workspaceUris?.length ? opts.workspaceUris : env.ANTIGRAVITY_WORKSPACE_URI || [],
    requestedConversationId: conversationId || env.ANTIGRAVITY_CONVERSATION_ID || '',
  });
  const [modelCatalog, runtimeEnv] = await Promise.all([getModelCatalog({ env }), collectRuntimeEnvironment({ homeDirPath, env })]);
  if (!rawId) return { empty: true, normalizedTreeMode, currentWorkspace, workspaceConversations, globalConversations, runtimeEnv, modelCatalog };

  const { rootConv, subagentsList, activeScope } = resolveTargetRootAndScope(rawId, opts.scope, globalConversations, geminiRoot);
  const allNodes = [rootConv, ...subagentsList];
  const nodeDataById = new Map();
  const detailNodes = [];
  for (const node of allNodes) {
    const isTarget = activeScope !== 'root' && activeScope !== 'tree' && activeScope !== 'tree_all' && node.conversationId === activeScope;
    const needsDetail = activeScope === 'tree_all' || node.conversationId === rootConv.conversationId || isTarget || resolveConversationLifecycleStatus(node) === 'active';
    if (needsDetail) detailNodes.push(node);
    else nodeDataById.set(node.conversationId, buildIndexedNodeEntry(node, rootConv, { homeDirPath, modelCatalog, nowMs, lazyIndexMissing: Boolean(opts.lazyIndexMissing) }));
  }
  const detailResults = await Promise.all(
    detailNodes.map((node) => collectDetailedNodeEntry(node, rootConv, { geminiRoot, env, modelCatalog, nowMs }))
  );
  let dataSource = 'none';
  for (let i = 0; i < detailNodes.length; i += 1) {
    const { source, entry } = detailResults[i];
    if (source && source !== 'none' && (dataSource === 'none' || source === 'language_server_rpc')) dataSource = source;
    nodeDataById.set(detailNodes[i].conversationId, entry);
  }

  const scoped = selectScopedEntries(activeScope, rootConv, allNodes, nodeDataById, { nowMs, liveWindowMs: opts.liveWindowMs || DEFAULT_LIVE_WINDOW_MS, treeMode: normalizedTreeMode });
  const validSteps = scoped.chatStepRecords.filter(isStepValidForE2E);
  const { tokenTotals, modelsUsed } = aggregateScopedTokensAndModels(scoped.chatStepRecords, validSteps, { sumAcrossNodes: activeScope === 'tree' });
  const latestCtx = scoped.latestContextStep;
  const maxCtx = latestCtx?.maxContextTokens || 0;
  const ctxUsed = latestCtx?.contextTokensUsed ?? latestCtx?.estimatedTokensUsed ?? 0;
  const single = (activeScope !== 'root' && activeScope !== 'tree' && activeScope !== 'tree_all' && nodeDataById.get(activeScope)) || nodeDataById.get(rootConv.conversationId);

  return {
    empty: false, rootConv, activeScope, normalizedTreeMode, dataSource, runtimeEnv, modelCatalog,
    scopedConversationId: ['tree', 'tree_all', 'root'].includes(activeScope) ? rootConv.conversationId : activeScope,
    sessionHierarchy: buildHierarchySummary(rootConv, subagentsList, activeScope, allNodes, nodeDataById, { nowMs, liveWindowMs: opts.liveWindowMs || DEFAULT_LIVE_WINDOW_MS }),
    currentWorkspace, workspaceConversations, globalConversations, tokenTotals, modelsUsed, stepRecords: scoped.chatStepRecords,
    contextWindowState: {
      cliConfiguredValue: runtimeEnv.contextWindowConfig.configuredValue, cliDisplayValue: runtimeEnv.contextWindowConfig.displayValue,
      contextTokensUsed: ctxUsed, estimatedTokensUsed: ctxUsed, heuristicTokensUsed: latestCtx?.heuristicTokensUsed ?? latestCtx?.estimatedTokensUsed ?? 0,
      maxContextTokens: maxCtx, plannerMaxOutputTokens: scoped.plannerMaxOutputTokens,
      singleAgentMaxContextTokens: single?.latestContextStep?.maxContextTokens || scoped.selectedNodeEntries[0]?.latestContextStep?.maxContextTokens || 0,
      singleAgentPlannerMaxOutputTokens: single?.plannerMaxOutputTokens || scoped.selectedNodeEntries[0]?.plannerMaxOutputTokens || 0,
      usageRatio: maxCtx > 0 ? ctxUsed / maxCtx : 0, remainingContextTokens: Math.max(0, maxCtx - ctxUsed),
      breakdownGroups: latestCtx?.breakdownGroups || [],
    },
    throughput: buildThroughputPayload(validSteps, opts.recentWindowSize || 5, { activeScope, treeMode: normalizedTreeMode, selectedNodeEntries: scoped.selectedNodeEntries }),
  };
}

const loadGlobalSessions = (homeDirPath, nowMs, { maxNewScans = Infinity, forceRefresh = false, onPartialScan = null } = {}) => {
  const globalTokenHistory = collectGlobalTokenHistory({ homeDirPath, nowMs, forceRefresh, maxNewScans, onPartialScan });
  const globalConversations = attachHistoryTotalsToConversations(listAvailableConversations({ homeDirPath, limit: DEFAULT_GLOBAL_LIMIT }), { homeDirPath, nowMs });
  return { globalTokenHistory, globalConversations };
};

const stripClientModelConfigs = (runtimeEnv) => {
  if (!runtimeEnv || typeof runtimeEnv !== 'object') return runtimeEnv;
  const { clientModelConfigs: _omitted, ...rest } = runtimeEnv;
  return rest;
};

const buildWsKey = (workspaceUris) => (Array.isArray(workspaceUris) ? workspaceUris.join(',') : String(workspaceUris || ''));

function triggerColdGlobalWarmup(homeDirPath) {
  if (activeColdWarmup) return;
  activeColdWarmup = startBackgroundWarmup({
    homeDirPath,
    batchSize: 5,
    onProgress: ({ updatedCount, done }) => {
      if (updatedCount > 0) notifyRevision('', 'index_warmup');
      if (done) activeColdWarmup = null;
    },
  });
}

function formatBaseSessionFields(state, nowMs) {
  const e = state.empty;
  return {
    conversationId: e ? '' : state.rootConv.conversationId, activeScope: e ? 'root' : state.activeScope,
    treeMode: state.normalizedTreeMode, scopedConversationId: e ? '' : state.scopedConversationId,
    conversationMeta: e ? null : state.rootConv, sessionHierarchy: e ? null : state.sessionHierarchy,
    dataSource: e ? 'none' : state.dataSource, collectedAt: new Date(nowMs).toISOString(),
    runtimeEnv: state.runtimeEnv, currentWorkspace: state.currentWorkspace,
    tokenTotals: e ? null : state.tokenTotals, contextWindowState: e ? null : state.contextWindowState,
    throughput: e ? null : state.throughput, modelsUsed: e ? [] : state.modelsUsed,
  };
}

export async function getSessionSnapshot(conversationId, opts = {}) {
  markHostMetricsClientActive();
  const homeDirPath = opts.homeDirPath || homedir();
  const hasExplicitNow = opts.nowMs !== undefined && opts.nowMs !== null;
  const nowMs = hasExplicitNow ? opts.nowMs : Date.now();
  const stepsLimit = Math.min(500, Math.max(1, Number(opts.stepsLimit) || DEFAULT_STEPS_LIMIT));
  const useMemo = homeDirPath === homedir() && !hasExplicitNow && !opts.globalConversationsOverride;
  const memoKey = useMemo
    ? `${homeDirPath}|${String(conversationId || '')}|${String(opts.scope || '')}|${normalizeTreeMode(opts.treeMode)}|${buildWsKey(opts.workspaceUris)}|${stepsLimit}`
    : '';

  if (useMemo) {
    const memo = sessionSnapshotMemo.get(memoKey);
    if (memo && memo.rev === currentRev && nowMs - memo.computedAtMs < SESSION_MEMO_TTL_MS) {
      const currentDbSig = memo.rootDbPath ? (statDbSignature(memo.rootDbPath)?.sig || '') : '';
      if (currentDbSig === memo.rootDbSig) {
        touchSessionMemo(memoKey, memo);
        const systemMetrics = await collectHostSystemMetrics({ homeDirPath });
        const collectedAt = new Date(nowMs).toISOString();
        if (opts.etag && opts.etag === memo.etag) return { unchanged: true, etag: memo.etag, rev: currentRev, collectedAt, systemMetrics };
        return { ...memo.payload, collectedAt, systemMetrics };
      }
    }
  }

  const [state, systemMetrics] = await Promise.all([
    computeScopedSessionState(conversationId, { ...opts, homeDirPath, nowMs, lazyIndexMissing: false }),
    collectHostSystemMetrics({ homeDirPath }),
  ]);
  const last = state.empty ? null : state.stepRecords[state.stepRecords.length - 1];
  const etag = shortEtag(state.empty ? { empty: true, rev: currentRev, avail: state.workspaceConversations.length } : {
    rev: currentRev, id: state.rootConv.conversationId, scope: state.activeScope, treeMode: state.normalizedTreeMode,
    totals: state.tokenTotals, ctxUsed: state.contextWindowState.contextTokensUsed, ctxMax: state.contextWindowState.maxContextTokens,
    treeTotals: state.sessionHierarchy.treeTotals, activeTree: state.sessionHierarchy.activeTreeTotals, liveTree: state.sessionHierarchy.liveTreeTotals,
    steps: state.stepRecords.length, lastStepTs: last?.timestampMs || 0, lastStepIdx: last?.lastStepIndex ?? -1, stepsLimit,
  });
  const collectedAt = new Date(nowMs).toISOString();
  const baseFields = formatBaseSessionFields(state, nowMs);
  const payload = {
    rev: currentRev, etag, ...baseFields,
    conversationMeta: state.empty ? null : slimConversation(state.rootConv),
    runtimeEnv: stripClientModelConfigs(baseFields.runtimeEnv),
    systemMetrics,
    availableConversations: state.workspaceConversations.map(slimConversation),
    stepRecords: state.empty ? [] : state.stepRecords.slice(-stepsLimit),
  };
  if (useMemo) {
    const targetNode = (!state.empty && state.activeScope !== 'root' && state.activeScope !== 'tree' && state.activeScope !== 'tree_all')
      ? (state.rootConv.subagents || []).find((s) => s.conversationId === state.activeScope) || state.rootConv
      : state.rootConv;
    const rootDbPath = state.empty ? '' : String(targetNode?.dbPath || state.rootConv?.dbPath || '');
    const rootDbSig = rootDbPath ? (statDbSignature(rootDbPath)?.sig || '') : '';
    touchSessionMemo(memoKey, { rev: currentRev, computedAtMs: nowMs, rootDbPath, rootDbSig, etag, payload });
  }
  if (opts.etag && opts.etag === etag) return { unchanged: true, etag, rev: currentRev, collectedAt, systemMetrics };
  return payload;
}

export async function getGlobalSnapshot(opts = {}) {
  const tab = String(opts.tab || 'all').trim().toLowerCase();
  const homeDirPath = opts.homeDirPath || homedir(), env = opts.env || process.env, nowMs = opts.nowMs || Date.now();
  const stepsLimit = Math.min(500, Math.max(1, Number(opts.stepsLimit) || DEFAULT_STEPS_LIMIT));
  const result = { rev: currentRev, collectedAt: new Date(nowMs).toISOString() };
  const sig = { rev: currentRev, tab };

  if (tab === 'sessions' || tab === 'all') {
    const useNonBlocking = homeDirPath === homedir() && !opts.forceRefresh;
    const { globalTokenHistory, globalConversations } = loadGlobalSessions(homeDirPath, nowMs, {
      forceRefresh: Boolean(opts.forceRefresh),
      maxNewScans: useNonBlocking ? GLOBAL_COLD_MAX_NEW_SCANS : Infinity,
      onPartialScan: useNonBlocking ? () => triggerColdGlobalWarmup(homeDirPath) : null,
    });
    result.globalTokenHistory = globalTokenHistory; result.globalConversations = globalConversations;
    sig.hist = globalTokenHistory.periods; sig.count = globalConversations.length; sig.top = globalConversations[0]?.treeLastModifiedTime || '';
  }
  if (tab === 'models' || tab === 'all') {
    const globalModelRegistry = getGlobalModelRegistrySnapshot({ homeDirPath, maxConversations: DEFAULT_GLOBAL_LIMIT, modelCatalog: await getModelCatalog({ env }) });
    result.globalModelRegistry = globalModelRegistry;
    sig.reqs = globalModelRegistry.totalGlobalRequests; sig.models = globalModelRegistry.entries.length;
  }
  if (tab === 'steps' || tab === 'all') {
    const state = await computeScopedSessionState(opts.conversationId || '', { ...opts, homeDirPath, env, nowMs, lazyIndexMissing: false });
    result.runtimeEnv = state.runtimeEnv; result.contextWindowState = state.empty ? null : state.contextWindowState;
    result.stepRecords = state.empty ? [] : state.stepRecords.slice(-stepsLimit);
    sig.stepsLen = result.stepRecords.length; sig.lastStep = result.stepRecords[result.stepRecords.length - 1]?.lastStepIndex ?? -1;
    sig.maxCtx = result.contextWindowState?.singleAgentMaxContextTokens || 0;
  }
  const etag = shortEtag(sig);
  return opts.etag && opts.etag === etag ? { unchanged: true, etag, rev: currentRev, collectedAt: result.collectedAt } : { ...result, etag };
}

export async function getFullLegacySnapshot(conversationId, opts = {}) {
  const homeDirPath = opts.homeDirPath || homedir(), env = opts.env || process.env, nowMs = opts.nowMs || Date.now();
  const { globalTokenHistory, globalConversations } = loadGlobalSessions(homeDirPath, nowMs);
  const [state, systemMetrics] = await Promise.all([
    computeScopedSessionState(conversationId, { ...opts, homeDirPath, env, nowMs, lazyIndexMissing: true, globalConversationsOverride: globalConversations }),
    collectHostSystemMetrics({ homeDirPath }),
  ]);
  const base = { ...formatBaseSessionFields(state, nowMs), systemMetrics, globalTokenHistory, availableConversations: state.workspaceConversations, globalConversations, stepRecords: state.empty ? [] : state.stepRecords };
  if (!state.empty) base.globalModelRegistry = getGlobalModelRegistrySnapshot({ homeDirPath, maxConversations: DEFAULT_GLOBAL_LIMIT, modelCatalog: state.modelCatalog });
  return base;
}
