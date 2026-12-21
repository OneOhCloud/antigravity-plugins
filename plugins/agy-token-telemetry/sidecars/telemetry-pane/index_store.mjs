/**
 * @fileoverview Unified persistent v2 index store for Antigravity telemetry.
 * Maintains per-conversation incremental `lastGenIdx` checkpoints, 92-day daily
 * buckets (with automatic v1 ledger migration), and lifetime model aggregates.
 * Isolated per `geminiRoot` so temp homes never contaminate `~/.gemini`.
 */

import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { resolveModelInfo } from './model_catalog.mjs';
import { isValidChatStepRecord } from './proto_decoder.mjs';
import {
  APP_SURFACES,
  getGeminiRootDir,
  readGeneratorMetadataFromSqlite,
  readJsonFileSafe,
  readStepTimestampsByIndices,
  readStepTimestampsFromTranscriptTail,
  resolveStepTimestampInfo,
} from './sqlite_engine.mjs';

const LEDGER_V2_VERSION = 2;
const LEGACY_V1_VERSION = 1;
const MAX_RETENTION_DAYS = 92;
const PERSIST_DEBOUNCE_MS = 3000;
const INDEX_V2_FILENAME = 'agy-token-telemetry-index.v2.json';
const LEGACY_V1_FILENAME = 'agy-token-telemetry-history.json';
const DAY_FIELDS = ['inputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingTokens', 'responseTokens', 'requestCount'];
const MODEL_SUM_FIELDS = [
  'requestCount', 'inputTokens', 'cacheReadTokens', 'outputTokens', 'thinkingOutputTokens',
  'responseOutputTokens', 'validE2ECount', 'totalE2EDurationSec', 'totalValidOutTokens',
  'sumE2ERates', 'validStreamCount', 'totalStreamDurSec', 'totalStreamOutTokens',
  'sumStreamRates', 'totalTtftSec',
];
const ledgerByRoot = new Map();

const pad2 = (n) => String(n).padStart(2, '0');
export const formatLocalDateKey = (epochMs) => {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

export function computeEarliestRetainedDateKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const rolling = new Date(today.getTime());
  rolling.setDate(rolling.getDate() - (MAX_RETENTION_DAYS - 1));
  const threeMo = new Date(today.getFullYear(), today.getMonth() - 2, 1);
  return formatLocalDateKey((threeMo < rolling ? threeMo : rolling).getTime());
}

export function statDbSignature(dbPath) {
  if (!dbPath) return null;
  let st;
  try { st = statSync(dbPath); } catch { return null; }
  if (!st || st.size === 0) return null;
  let walMtime = 0, walSize = 0;
  try {
    const wp = `${dbPath}-wal`;
    if (existsSync(wp)) { const wst = statSync(wp); walMtime = wst.mtimeMs; walSize = wst.size; }
  } catch { walMtime = 0; walSize = 0; }
  return {
    sig: `${Math.round(st.mtimeMs)}:${st.size}:${Math.round(walMtime)}:${walSize}`,
    dbSize: st.size,
    walSize,
    fallbackMtimeMs: Math.max(st.mtimeMs, walMtime),
  };
}

export function parsePrevDbSize(sig) {
  if (typeof sig !== 'string' || !sig) return -1;
  const size = Number(sig.split(':')[1]);
  return Number.isFinite(size) && size >= 0 ? size : -1;
}

export function collectStepIndicesFromRecords(records) {
  const idxs = new Set();
  for (const s of records) {
    if (!isValidChatStepRecord(s)) continue;
    if (Number.isInteger(s.firstStepIndex) && s.firstStepIndex >= 0) idxs.add(s.firstStepIndex);
    if (Number.isInteger(s.lastStepIndex) && s.lastStepIndex >= 0) idxs.add(s.lastStepIndex);
    if (Array.isArray(s.stepIndices)) {
      for (const n of s.stepIndices) if (Number.isInteger(n) && n >= 0) idxs.add(n);
    }
  }
  return Array.from(idxs);
}

const emptyDayBucket = () => ({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0, requestCount: 0 });
const emptyTotals = () => ({ requestCount: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0, responseTokens: 0 });
const addFields = (dst, src, fields) => { for (const f of fields) dst[f] += Number(src?.[f] || 0); return dst; };
const pickNumbers = (src, fields) => Object.fromEntries(fields.map((f) => [f, Number(src?.[f] || 0)]));

function emptyModelAccum(step) {
  return {
    modelDisplayName: String(step.modelDisplayName || ''),
    responseModel: String(step.responseModel || 'unspecified'),
    modelEnum: String(step.modelEnum || 'UNKNOWN_MODEL'),
    apiProvider: String(step.apiProvider || 'UNSPECIFIED'),
    maxContextTokens: 0,
    ...Object.fromEntries(MODEL_SUM_FIELDS.map((f) => [f, 0])),
  };
}

function cloneDayMap(rawDays) {
  const out = {};
  if (!rawDays || typeof rawDays !== 'object') return out;
  for (const [k, b] of Object.entries(rawDays)) if (b) out[k] = pickNumbers(b, DAY_FIELDS);
  return out;
}

function buildTotalsFromDays(days) {
  const totals = emptyTotals();
  for (const b of Object.values(days || {})) addFields(totals, b, DAY_FIELDS);
  return totals;
}

function normalizeEntry(raw) {
  const days = cloneDayMap(raw?.days);
  const totals = raw?.totals ? pickNumbers(raw.totals, DAY_FIELDS) : buildTotalsFromDays(days);
  const models = raw?.models && typeof raw.models === 'object' ? { ...raw.models } : {};
  const lastGenIdx = typeof raw?.lastGenIdx === 'number' && Number.isFinite(raw.lastGenIdx) ? raw.lastGenIdx : -1;
  return { sig: String(raw?.sig || ''), lastGenIdx, totals, days, models };
}

function loadLedgerForRoot(geminiRoot) {
  if (ledgerByRoot.has(geminiRoot)) return ledgerByRoot.get(geminiRoot);
  const configDir = join(geminiRoot, 'config');
  const v2Path = join(configDir, INDEX_V2_FILENAME);
  const legacyPath = join(configDir, LEGACY_V1_FILENAME);
  const conversations = {};
  let migrated = false;

  const v2Disk = readJsonFileSafe(v2Path);
  if (v2Disk?.version === LEDGER_V2_VERSION && v2Disk.conversations && typeof v2Disk.conversations === 'object') {
    for (const [k, v] of Object.entries(v2Disk.conversations)) {
      if (v && typeof v === 'object') conversations[k] = normalizeEntry(v);
    }
  } else {
    const legacy = readJsonFileSafe(legacyPath);
    if (legacy?.version === LEGACY_V1_VERSION && legacy.conversations && typeof legacy.conversations === 'object') {
      for (const [k, v] of Object.entries(legacy.conversations)) {
        if (!v || typeof v !== 'object') continue;
        const days = cloneDayMap(v.days);
        conversations[k] = { sig: String(v.sig || ''), lastGenIdx: -1, totals: buildTotalsFromDays(days), days, models: {} };
      }
      migrated = true;
    }
  }

  const state = {
    geminiRoot, v2Path, conversations, dirty: migrated, revision: 0,
    persistTimer: null, writing: false, pendingWrite: false, warmupHandle: null,
  };
  ledgerByRoot.set(geminiRoot, state);
  return state;
}

const serializeLedger = (state) => JSON.stringify({
  version: LEDGER_V2_VERSION, updatedAt: Date.now(), conversations: state.conversations,
});

async function persistLedgerAsync(state) {
  if (!state.dirty || !existsSync(state.geminiRoot)) return;
  if (state.writing) { state.pendingWrite = true; return; }
  state.writing = true;
  state.dirty = false;
  const tmpPath = `${state.v2Path}.tmp.${process.pid}.${Date.now()}`;
  try {
    await mkdir(dirname(state.v2Path), { recursive: true });
    await writeFile(tmpPath, serializeLedger(state), 'utf-8');
    await rename(tmpPath, state.v2Path);
  } catch { state.dirty = true; } finally {
    state.writing = false;
    if (state.pendingWrite && state.dirty) { state.pendingWrite = false; scheduleDebouncedPersist(state); }
  }
}

function scheduleDebouncedPersist(state) {
  if (!state.dirty || state.persistTimer) return;
  state.persistTimer = setTimeout(() => { state.persistTimer = null; void persistLedgerAsync(state); }, PERSIST_DEBOUNCE_MS);
  state.persistTimer.unref?.();
}

export function flushIndexPersistSync(homeDirPath = homedir()) {
  const state = ledgerByRoot.get(getGeminiRootDir(homeDirPath));
  if (!state) return;
  if (state.persistTimer) { clearTimeout(state.persistTimer); state.persistTimer = null; }
  if (!state.dirty || !existsSync(state.geminiRoot)) return;
  const tmpPath = `${state.v2Path}.tmp.${process.pid}.${Date.now()}`;
  try {
    mkdirSync(dirname(state.v2Path), { recursive: true });
    writeFileSync(tmpPath, serializeLedger(state), 'utf-8');
    renameSync(tmpPath, state.v2Path);
    state.dirty = false;
  } catch { /* non-fatal on read-only filesystem */ }
}

export function stopIndexTimers() {
  for (const state of ledgerByRoot.values()) {
    if (state.persistTimer) { clearTimeout(state.persistTimer); state.persistTimer = null; }
    if (state.warmupHandle) { state.warmupHandle.stop(); state.warmupHandle = null; }
  }
}

export const getIndexRevision = (homeDirPath = homedir()) => ledgerByRoot.get(getGeminiRootDir(homeDirPath))?.revision || 0;
export const getIndexLedgerConversations = (homeDirPath = homedir()) => loadLedgerForRoot(getGeminiRootDir(homeDirPath)).conversations;

function accumulateStepsIntoEntry(entry, records, dbPath, geminiRoot, convId, fallbackMtimeMs, earliestKey) {
  const validRecords = records.filter(isValidChatStepRecord);
  if (validRecords.length > 0) {
    const needed = collectStepIndicesFromRecords(validRecords);
    const sqliteTsMap = needed.length > 0 ? readStepTimestampsByIndices(dbPath, needed) : new Map();
    const missing = new Set();
    for (const step of validRecords) {
      if (!resolveStepTimestampInfo(step, sqliteTsMap, null, 0).timestampMs) {
        if (Number.isInteger(step.lastStepIndex) && step.lastStepIndex >= 0) missing.add(step.lastStepIndex);
        if (Number.isInteger(step.firstStepIndex) && step.firstStepIndex >= 0) missing.add(step.firstStepIndex);
        for (const n of step.stepIndices || []) if (Number.isInteger(n) && n >= 0) missing.add(n);
      }
    }
    const transcriptTsMap = missing.size > 0 ? readStepTimestampsFromTranscriptTail(geminiRoot, convId, missing) : null;

    for (const step of validRecords) {
      const delta = {
        inputTokens: Number(step.inputTokens || 0),
        cacheReadTokens: Number(step.cacheReadTokens || 0),
        outputTokens: Number(step.outputTokens || 0),
        thinkingTokens: Number(step.thinkingOutputTokens || 0),
        responseTokens: Number(step.responseOutputTokens || 0),
        requestCount: 1,
      };
      addFields(entry.totals, delta, DAY_FIELDS);

      const { timestampMs } = resolveStepTimestampInfo(step, sqliteTsMap, transcriptTsMap, fallbackMtimeMs);
      if (timestampMs > 0) {
        const dayKey = formatLocalDateKey(timestampMs);
        if (!earliestKey || dayKey >= earliestKey) {
          if (!entry.days[dayKey]) entry.days[dayKey] = emptyDayBucket();
          addFields(entry.days[dayKey], delta, DAY_FIELDS);
        }
      }

      const groupKey = `${step.modelDisplayName || ''}||${step.responseModel || 'unspecified'}||${step.modelEnum || 'UNKNOWN_MODEL'}`;
      if (!entry.models[groupKey]) entry.models[groupKey] = emptyModelAccum(step);
      const m = entry.models[groupKey];
      m.requestCount += 1;
      m.inputTokens += delta.inputTokens;
      m.cacheReadTokens += delta.cacheReadTokens;
      m.outputTokens += delta.outputTokens;
      m.thinkingOutputTokens += delta.thinkingTokens;
      m.responseOutputTokens += delta.responseTokens;
      m.maxContextTokens = Math.max(m.maxContextTokens, Number(step.maxContextTokens || 0));

      const isE2E = step.isValidE2ESample !== undefined
        ? Boolean(step.isValidE2ESample)
        : delta.outputTokens > 0 && Number(step.totalDurationSec) > 0 && Number(step.e2eTokPerSec) > 0;
      if (isE2E) {
        m.validE2ECount += 1;
        m.totalE2EDurationSec += Number(step.totalDurationSec || 0);
        m.totalValidOutTokens += delta.outputTokens;
        m.sumE2ERates += Number(step.e2eTokPerSec || 0);
        m.totalTtftSec += Number(step.timeToFirstTokenSec || 0);
        if (step.isValidThroughputSample && Number(step.streamingDurationSec) > 0) {
          m.validStreamCount += 1;
          m.totalStreamDurSec += Number(step.streamingDurationSec || 0);
          m.totalStreamOutTokens += delta.outputTokens;
          m.sumStreamRates += Number(step.streamingTokPerSec || 0);
        }
      }
    }
  }
  for (const rec of records) {
    const idx = Number(rec.metadataIndex);
    if (Number.isInteger(idx) && idx > entry.lastGenIdx) entry.lastGenIdx = idx;
  }
}

function updateSingleConversationInLedger(state, { surfaceId, convId, dbPath, dbInfo, modelCatalog, earliestKey }) {
  const key = `${surfaceId}:${convId}`;
  const existing = state.conversations[key];
  if (existing && existing.sig === dbInfo.sig && existing.lastGenIdx >= 0) return false;

  const prevSize = parsePrevDbSize(existing?.sig);
  const canIncrement = Boolean(existing) && existing.lastGenIdx >= 0 && prevSize >= 0 && dbInfo.dbSize >= prevSize;
  const records = readGeneratorMetadataFromSqlite(dbPath, { afterIdx: canIncrement ? existing.lastGenIdx : -1, modelCatalog });
  const target = canIncrement ? existing : { sig: dbInfo.sig, lastGenIdx: -1, totals: emptyTotals(), days: {}, models: {} };

  if (records.length > 0) {
    accumulateStepsIntoEntry(target, records, dbPath, state.geminiRoot, convId, dbInfo.fallbackMtimeMs, earliestKey);
  }
  target.sig = dbInfo.sig;
  state.conversations[key] = target;
  state.dirty = true;
  state.revision += 1;
  return true;
}

function pruneExpiredDays(state, earliestKey) {
  let pruned = false;
  for (const [key, entry] of Object.entries(state.conversations)) {
    const days = entry?.days || {};
    for (const dKey of Object.keys(days)) {
      if (dKey < earliestKey) { delete days[dKey]; pruned = true; }
    }
    if (Object.keys(days).length === 0 && !entry?.sig && !(entry?.totals?.requestCount > 0)) {
      delete state.conversations[key];
      pruned = true;
    }
  }
  if (pruned) state.dirty = true;
}

function listDiskDbEntries(geminiRoot) {
  const list = [];
  for (const surface of APP_SURFACES) {
    const convDir = join(geminiRoot, surface.id, 'conversations');
    if (!existsSync(convDir)) continue;
    let files;
    try { files = readdirSync(convDir).filter((f) => f.endsWith('.db')); } catch { continue; }
    for (const file of files) {
      const dbPath = join(convDir, file);
      const dbInfo = statDbSignature(dbPath);
      if (dbInfo) list.push({ surfaceId: surface.id, convId: basename(file, '.db'), dbPath, dbInfo });
    }
  }
  return list;
}

export function ensureConversationIndexed(homeDirPath, surfaceId, convId, dbPath, { modelCatalog = null, nowMs = Date.now() } = {}) {
  if (!dbPath || !convId) return null;
  const dbInfo = statDbSignature(dbPath);
  if (!dbInfo) return null;
  const state = loadLedgerForRoot(getGeminiRootDir(homeDirPath));
  const changed = updateSingleConversationInLedger(state, {
    surfaceId: surfaceId || 'antigravity', convId, dbPath, dbInfo, modelCatalog,
    earliestKey: computeEarliestRetainedDateKey(nowMs),
  });
  if (changed) scheduleDebouncedPersist(state);
  return state.conversations[`${surfaceId || 'antigravity'}:${convId}`] || null;
}

export function getConversationSummaryTotals(homeDirPath, surfaceId, convId) {
  const convs = loadLedgerForRoot(getGeminiRootDir(homeDirPath)).conversations;
  const entry = convs[`${surfaceId || 'antigravity'}:${convId}`] || convs[`antigravity:${convId}`] || convs[`antigravity-cli:${convId}`];
  if (!entry?.totals) return null;
  const t = entry.totals;
  const inputTokens = Number(t.inputTokens || 0), cacheReadTokens = Number(t.cacheReadTokens || 0), outputTokens = Number(t.outputTokens || 0);
  const totalPromptTokens = inputTokens + cacheReadTokens;
  return { requestCount: Number(t.requestCount || 0), inputTokens, cacheReadTokens, outputTokens, totalPromptTokens, grandTotalTokens: totalPromptTokens + outputTokens };
}

export function syncIndexForHome({ homeDirPath = homedir(), nowMs = Date.now(), forceRefresh = false, modelCatalog = null, maxNewScans = Infinity } = {}) {
  const geminiRoot = getGeminiRootDir(homeDirPath);
  const state = loadLedgerForRoot(geminiRoot);
  const earliestKey = computeEarliestRetainedDateKey(nowMs);
  const diskEntries = listDiskDbEntries(geminiRoot);
  let updatedCount = 0;

  for (const item of diskEntries) {
    const existing = state.conversations[`${item.surfaceId}:${item.convId}`];
    if (existing && existing.sig === item.dbInfo.sig && existing.lastGenIdx >= 0) continue;
    if (updatedCount >= maxNewScans) continue;
    if (updateSingleConversationInLedger(state, { ...item, modelCatalog, earliestKey })) updatedCount += 1;
  }

  pruneExpiredDays(state, earliestKey);
  if (state.dirty) {
    if (forceRefresh) flushIndexPersistSync(homeDirPath);
    else scheduleDebouncedPersist(state);
  }
  return { geminiRoot, earliestKey, scannedDbFiles: diskEntries.length, updatedCount, revision: state.revision, conversations: state.conversations };
}

export function startBackgroundWarmup({ homeDirPath = homedir(), batchSize = 5, env = process.env, onProgress = null } = {}) {
  void env;
  const geminiRoot = getGeminiRootDir(homeDirPath);
  const state = loadLedgerForRoot(geminiRoot);
  if (state.warmupHandle) state.warmupHandle.stop();

  let stopped = false, immediateHandle = null, cursor = 0;
  const safeBatch = Math.max(1, Number(batchSize) || 5);
  const earliestKey = computeEarliestRetainedDateKey(Date.now());
  const pending = listDiskDbEntries(geminiRoot).filter((item) => {
    const ex = state.conversations[`${item.surfaceId}:${item.convId}`];
    return !ex || ex.sig !== item.dbInfo.sig || ex.lastGenIdx < 0;
  });

  const runBatch = () => {
    immediateHandle = null;
    if (stopped) return;
    let updatedInBatch = 0;
    const end = Math.min(pending.length, cursor + safeBatch);
    while (cursor < end && !stopped) {
      const item = pending[cursor++];
      try {
        if (updateSingleConversationInLedger(state, { ...item, modelCatalog: null, earliestKey })) updatedInBatch += 1;
      } catch { /* skip unreadable DB */ }
    }
    if (updatedInBatch > 0) {
      scheduleDebouncedPersist(state);
      onProgress?.({ updatedCount: updatedInBatch, done: cursor >= pending.length });
    }
    if (!stopped && cursor < pending.length) immediateHandle = setImmediate(runBatch);
    else if (state.warmupHandle === handle) {
      state.warmupHandle = null;
      if (updatedInBatch === 0 && pending.length > 0) onProgress?.({ updatedCount: 0, done: true });
    }
  };

  const handle = {
    stop() {
      stopped = true;
      if (immediateHandle) { clearImmediate(immediateHandle); immediateHandle = null; }
      if (state.warmupHandle === handle) state.warmupHandle = null;
    },
  };
  state.warmupHandle = handle;
  if (pending.length > 0) immediateHandle = setImmediate(runBatch);
  else state.warmupHandle = null;
  return handle;
}

export function getGlobalModelRegistrySnapshot({ homeDirPath = homedir(), maxConversations = 500, modelCatalog = null } = {}) {
  const state = loadLedgerForRoot(getGeminiRootDir(homeDirPath));
  const groupMap = new Map();
  let scannedConversations = 0, totalGlobalRequests = 0, totalGlobalInputTokens = 0;
  let totalGlobalCacheReadTokens = 0, totalGlobalOutputTokens = 0, totalGlobalThinkingTokens = 0, totalGlobalResponseTokens = 0;

  for (const [convKey, convEntry] of Object.entries(state.conversations)) {
    const modelEntries = convEntry?.models && typeof convEntry.models === 'object' ? Object.entries(convEntry.models) : [];
    if (modelEntries.length === 0) continue;
    scannedConversations += 1;
    if (maxConversations > 0 && scannedConversations > maxConversations) break;

    for (const [groupKey, m] of modelEntries) {
      if (!m?.requestCount) continue;
      if (!groupMap.has(groupKey)) {
        const cat = modelCatalog ? resolveModelInfo(modelCatalog, { modelEnum: m.modelEnum, modelDisplayName: m.modelDisplayName, responseModel: m.responseModel }) : null;
        groupMap.set(groupKey, {
          ...emptyModelAccum(m),
          configuredModelId: String(cat?.modelId || ''),
          remainingQuotaFraction: cat?.remainingFraction !== undefined ? cat.remainingFraction : null,
          quotaResetTime: String(cat?.resetTime || ''),
          conversationIds: new Set(),
        });
      }
      const dst = groupMap.get(groupKey);
      dst.conversationIds.add(convKey);
      addFields(dst, m, MODEL_SUM_FIELDS);
      dst.maxContextTokens = Math.max(dst.maxContextTokens, Number(m.maxContextTokens || 0));
      totalGlobalRequests += Number(m.requestCount || 0);
      totalGlobalInputTokens += Number(m.inputTokens || 0);
      totalGlobalCacheReadTokens += Number(m.cacheReadTokens || 0);
      totalGlobalOutputTokens += Number(m.outputTokens || 0);
      totalGlobalThinkingTokens += Number(m.thinkingOutputTokens || 0);
      totalGlobalResponseTokens += Number(m.responseOutputTokens || 0);
    }
  }

  const entries = Array.from(groupMap.values()).map((g) => {
    const totalPromptTokens = g.inputTokens + g.cacheReadTokens;
    return {
      modelDisplayName: g.modelDisplayName, responseModel: g.responseModel, configuredModelId: g.configuredModelId,
      modelEnum: g.modelEnum, apiProvider: g.apiProvider, remainingQuotaFraction: g.remainingQuotaFraction,
      quotaResetTime: g.quotaResetTime, maxContextTokens: g.maxContextTokens, requestCount: g.requestCount,
      conversationCount: g.conversationIds.size, validSampleCount: g.validE2ECount,
      inputTokens: g.inputTokens, cacheReadTokens: g.cacheReadTokens, totalPromptTokens,
      cacheHitRate: totalPromptTokens > 0 ? g.cacheReadTokens / totalPromptTokens : 0,
      outputTokens: g.outputTokens, thinkingOutputTokens: g.thinkingOutputTokens, responseOutputTokens: g.responseOutputTokens,
      weightedStreamingTokPerSec: g.totalStreamDurSec > 0 ? g.totalStreamOutTokens / g.totalStreamDurSec : 0,
      meanStreamingTokPerSec: g.validStreamCount > 0 ? g.sumStreamRates / g.validStreamCount : 0,
      weightedE2ETokPerSec: g.totalE2EDurationSec > 0 ? g.totalValidOutTokens / g.totalE2EDurationSec : 0,
      meanE2ETokPerSec: g.validE2ECount > 0 ? g.sumE2ERates / g.validE2ECount : 0,
      meanTtftSec: g.validE2ECount > 0 ? g.totalTtftSec / g.validE2ECount : 0,
    };
  }).sort((a, b) => b.requestCount - a.requestCount);

  const totalGlobalPromptTokens = totalGlobalInputTokens + totalGlobalCacheReadTokens;
  return {
    scannedConversations: Math.min(scannedConversations, maxConversations || scannedConversations),
    totalGlobalRequests, totalGlobalInputTokens, totalGlobalCacheReadTokens, totalGlobalPromptTokens,
    globalCacheHitRate: totalGlobalPromptTokens > 0 ? totalGlobalCacheReadTokens / totalGlobalPromptTokens : 0,
    totalGlobalOutputTokens, totalGlobalThinkingTokens, totalGlobalResponseTokens,
    grandTotalGlobalTokens: totalGlobalPromptTokens + totalGlobalOutputTokens,
    entries,
  };
}
