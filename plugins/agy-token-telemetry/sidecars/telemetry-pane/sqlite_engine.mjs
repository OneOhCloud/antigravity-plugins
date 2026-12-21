/**
 * @fileoverview Read-only SQLite engine using built-in `node:sqlite`
 * (`DatabaseSync`) with graceful `sqlite3` CLI fallback, bounded LRU caches,
 * tail-bounded transcript reads, and Connect RPC client.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { decodeCheckpointStepMetadata, decodeGeneratorMetadataProto, decodeStepTimestampMetadata, decodeTrajectoryHierarchyMetadata } from './proto_decoder.mjs';

let DatabaseSyncCtor = null;
try { const mod = await import('node:sqlite'); if (typeof mod?.DatabaseSync === 'function') DatabaseSyncCtor = mod.DatabaseSync; } catch { DatabaseSyncCtor = null; }

const RPC_TIMEOUT_MS = 4000;
const SQLITE_TIMEOUT_MS = 5000;
const TRANSCRIPT_TAIL_MAX_BYTES = 512 * 1024;
const CLI_STEP_IN_BATCH = 200;

export const APP_SURFACES = Object.freeze([
  { id: 'antigravity', label: 'Antigravity 2.0 (App)' },
  { id: 'antigravity-cli', label: 'Antigravity CLI (agy)' },
]);

function createLru(maxEntries) {
  const store = new Map();
  return {
    get(k) { if (!store.has(k)) return undefined; const v = store.get(k); store.delete(k); store.set(k, v); return v; },
    set(k, v) { if (store.has(k)) store.delete(k); store.set(k, v); if (store.size > maxEntries) store.delete(store.keys().next().value); },
  };
}

const sqliteFileCache = createLru(64);
const sqliteCheckpointCache = createLru(128);
const sqliteHierarchyCache = createLru(512);
const sqliteStepTimestampCache = createLru(64);
const transcriptFileCache = createLru(32);

export const isNativeSqliteAvailable = () => DatabaseSyncCtor !== null;
export const getGeminiRootDir = (customHomeDir) => join(customHomeDir || homedir(), '.gemini');

export function readJsonFileSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf-8').trim();
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

const encodeSqlitePath = (p) => encodeURI(String(p || '')).replace(/\?/g, '%3F').replace(/#/g, '%23');

export function buildReadOnlySqliteUri(dbPath) {
  return `file:${encodeSqlitePath(dbPath)}?${existsSync(`${dbPath}-wal`) ? 'mode=ro' : 'immutable=1'}`;
}

function getDbStatSig(dbPath) {
  try {
    const st = statSync(dbPath);
    if (st.size <= 0) return { size: 0, cacheKey: '' };
    const wp = `${dbPath}-wal`;
    const ws = existsSync(wp) ? statSync(wp) : null;
    return { size: st.size, cacheKey: `${st.mtimeMs}:${st.size}:${ws?.mtimeMs || 0}:${ws?.size || 0}` };
  } catch { return { size: -1, cacheKey: '' }; }
}

export function openReadOnlyDb(dbPath) {
  if (!DatabaseSyncCtor || !dbPath || !existsSync(dbPath)) return null;
  const enc = encodeSqlitePath(dbPath);
  const candidates = existsSync(`${dbPath}-wal`)
    ? [`file:${enc}?mode=ro`, dbPath, `file:${enc}?immutable=1`]
    : [`file:${enc}?immutable=1`, `file:${enc}?mode=ro`, dbPath];
  for (const target of candidates) {
    let db = null;
    try { db = new DatabaseSyncCtor(target, { readOnly: true }); return db; }
    catch { try { db?.close(); } catch { /* ignore */ } }
  }
  return null;
}

function withReadOnlyDb(dbPath, fn) {
  const db = openReadOnlyDb(dbPath);
  if (!db) return { ok: false, value: null };
  try { return { ok: true, value: fn(db) }; }
  catch { return { ok: false, value: null }; }
  finally { try { db.close(); } catch { /* ignore */ } }
}

function runCliJson(dbPath, sqlQuery) {
  const enc = encodeSqlitePath(dbPath);
  const hasWal = existsSync(`${dbPath}-wal`);
  const primary = `file:${enc}?${hasWal ? 'mode=ro' : 'immutable=1'}`;
  const attempts = hasWal
    ? [['-cmd', '.timeout 2000', '-json', primary, sqlQuery], ['-json', `file:${enc}?immutable=1`, sqlQuery]]
    : [['-cmd', '.timeout 2000', '-json', primary, sqlQuery]];
  for (const args of attempts) {
    try {
      const out = execFileSync('sqlite3', args, { encoding: 'utf-8', timeout: SQLITE_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const parsed = out ? JSON.parse(out) : [];
      return { ok: true, rows: Array.isArray(parsed) ? parsed : [] };
    } catch { /* retry next URI mode */ }
  }
  return { ok: false, rows: [] };
}

function queryRows(dbPath, nativeSql, cliSql = nativeSql, params = []) {
  if (!dbPath || !existsSync(dbPath)) return { ok: false, rows: [] };
  if (DatabaseSyncCtor) {
    const res = withReadOnlyDb(dbPath, (db) => {
      const stmt = db.prepare(nativeSql);
      const rows = params.length > 0 ? stmt.all(...params) : stmt.all();
      return Array.isArray(rows) ? rows : [];
    });
    return { ok: res.ok, rows: res.ok ? res.value : [] };
  }
  return params.length > 0 ? { ok: false, rows: [] } : runCliJson(dbPath, cliSql);
}

export const runSqliteQuery = (dbPath, sqlQuery, params = []) =>
  queryRows(dbPath, sqlQuery, sqlQuery, params).rows;

export const runSqliteJsonQuery = (dbPath, sqlQuery) => runSqliteQuery(dbPath, sqlQuery);

export async function callLanguageServerRpc(methodName, payload = {}, env = process.env, timeoutMs = RPC_TIMEOUT_MS) {
  const lsAddress = env?.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env?.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) return null;
  try {
    const res = await fetch(`http://${lsAddress}/exa.language_server_pb.LanguageServerService/${methodName}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrfToken },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

export function readTrajectoryHierarchyFromSqlite(dbPath) {
  const empty = { parentConversationId: '', rootConversationId: '', nestingDepth: 0, agentName: '', agentRole: '', projectId: '', workspaceUris: [] };
  if (!dbPath || !existsSync(dbPath)) return empty;
  const sig = getDbStatSig(dbPath);
  if (sig.size <= 0) return empty;
  const cached = sig.cacheKey ? sqliteHierarchyCache.get(dbPath) : null;
  if (cached?.cacheKey === sig.cacheKey) return cached.hierarchy;
  const res = queryRows(dbPath, "SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1", "SELECT hex(data) AS data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1;");
  const hierarchy = decodeTrajectoryHierarchyMetadata(res.rows[0]?.data || null);
  if (sig.cacheKey) sqliteHierarchyCache.set(dbPath, { cacheKey: sig.cacheKey, hierarchy });
  return hierarchy;
}

export function readGeneratorMetadataFromSqlite(dbPath, { afterIdx = -1, modelCatalog = null } = {}) {
  if (!dbPath || !existsSync(dbPath)) return [];
  const after = Number.isFinite(afterIdx) && afterIdx >= 0 ? Math.floor(afterIdx) : -1;
  const sig = getDbStatSig(dbPath);
  if (sig.size <= 0) return [];
  const cacheKey = after < 0 && sig.cacheKey ? `${sig.cacheKey}:${modelCatalog?.fetchedAtMs || 0}` : '';
  if (cacheKey) {
    const cached = sqliteFileCache.get(dbPath);
    if (cached?.cacheKey === cacheKey) return cached.records;
  }
  const res = DatabaseSyncCtor
    ? queryRows(dbPath, 'SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC', '', [after])
    : queryRows(dbPath, '', `SELECT idx, hex(data) AS data FROM gen_metadata WHERE idx > ${after} ORDER BY idx ASC;`);
  if (!res.ok) return [];
  const records = [];
  for (const row of res.rows) {
    if (!row?.data) continue;
    try { const d = decodeGeneratorMetadataProto(row.data, { modelCatalog }); d.metadataIndex = Number(row.idx); records.push(d); }
    catch { /* skip malformed row */ }
  }
  if (cacheKey) sqliteFileCache.set(dbPath, { cacheKey, records });
  return records;
}

function readTranscriptTailEntries(geminiRoot, conversationId) {
  if (!geminiRoot || !conversationId) return null;
  for (const surface of APP_SURFACES) {
    const p = join(geminiRoot, surface.id, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(p)) continue;
    try {
      const st = statSync(p);
      const cacheKey = `${st.mtimeMs}:${st.size}:${st.ino}`;
      const cached = transcriptFileCache.get(p);
      if (cached?.cacheKey === cacheKey) return cached;
      const bytes = Math.min(st.size, TRANSCRIPT_TAIL_MAX_BYTES);
      const offset = Math.max(0, st.size - bytes);
      const buf = Buffer.allocUnsafe(bytes);
      const fd = openSync(p, 'r');
      let len = 0;
      try { len = readSync(fd, buf, 0, bytes, offset); } finally { closeSync(fd); }
      let text = buf.subarray(0, len).toString('utf-8');
      if (offset > 0) { const nl = text.indexOf('\n'); text = nl >= 0 ? text.slice(nl + 1) : ''; }
      const map = new Map();
      let latestCheckpoint = null;
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed.step_index === 'number' && typeof parsed.created_at === 'string') map.set(parsed.step_index, parsed.created_at);
          if (parsed.type === 'CHECKPOINT' && parsed.status === 'DONE') {
            const outTok = Number(parsed.output_tokens || 0);
            latestCheckpoint = { stepIndex: Number(parsed.step_index), createdAt: String(parsed.created_at || ''), inputTokens: Number(parsed.input_tokens || 0), outputTokens: outTok, cacheReadTokens: Number(parsed.cache_read_tokens || 0), thinkingOutputTokens: 0, responseOutputTokens: outTok };
          }
        } catch { /* ignore malformed tail line */ }
      }
      const entry = { cacheKey, map, latestCheckpoint };
      transcriptFileCache.set(p, entry);
      return entry;
    } catch { /* ignore unreadable transcript */ }
  }
  return null;
}

export function readLatestCheckpointFromSqlite(dbPath, geminiRoot = '', conversationId = '') {
  if (dbPath && existsSync(dbPath)) {
    const sig = getDbStatSig(dbPath);
    if (sig.size > 0) {
      const cached = sig.cacheKey ? sqliteCheckpointCache.get(dbPath) : null;
      if (cached?.cacheKey === sig.cacheKey) return cached.checkpoint;
      const res = queryRows(
        dbPath,
        'SELECT idx, status, metadata FROM steps WHERE step_type = 23 AND status IN (3, 5) ORDER BY idx DESC LIMIT 1',
        'SELECT idx, status, hex(metadata) AS metadata FROM steps WHERE step_type = 23 AND status IN (3, 5) ORDER BY idx DESC LIMIT 1;'
      );
      if (res.ok) {
        const row = res.rows[0] || null;
        let checkpoint = null;
        if (row && row.idx !== undefined) {
          try { checkpoint = decodeCheckpointStepMetadata(row.metadata, Number(row.idx)) || { stepIndex: Number(row.idx), createdAt: '', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingOutputTokens: 0, responseOutputTokens: 0 }; }
          catch { checkpoint = null; }
        }
        if (sig.cacheKey) sqliteCheckpointCache.set(dbPath, { cacheKey: sig.cacheKey, checkpoint });
        return checkpoint;
      }
    }
  }
  return geminiRoot && conversationId ? readTranscriptTailEntries(geminiRoot, conversationId)?.latestCheckpoint || null : null;
}

export function readStepTimestampsFromTranscriptTail(geminiRoot, conversationId, neededStepIndices = null) {
  const fullMap = readTranscriptTailEntries(geminiRoot, conversationId)?.map || new Map();
  if (!neededStepIndices) return fullMap;
  const filtered = new Map();
  for (const raw of neededStepIndices) {
    const idx = Number(raw);
    if (Number.isInteger(idx) && idx >= 0 && fullMap.has(idx)) filtered.set(idx, fullMap.get(idx));
  }
  return filtered;
}

export const readStepTimestampsFromTranscript = (geminiRoot, conversationId) =>
  readStepTimestampsFromTranscriptTail(geminiRoot, conversationId, null);

function recordStepTs(targetMap, idx, meta) {
  if (idx === undefined || !meta) return;
  try { const d = decodeStepTimestampMetadata(meta); if (d.timestampMs > 0) targetMap.set(Number(idx), d); }
  catch { /* ignore malformed metadata header */ }
}

export function readStepTimestampsByIndices(dbPath, stepIndices) {
  const result = new Map();
  if (!dbPath || !existsSync(dbPath) || !stepIndices) return result;
  const unique = new Set();
  for (const raw of stepIndices) { const n = Number(raw); if (Number.isInteger(n) && n >= 0) unique.add(n); }
  if (unique.size === 0) return result;
  if (DatabaseSyncCtor) {
    withReadOnlyDb(dbPath, (db) => {
      const stmt = db.prepare('SELECT substr(metadata, 1, 64) AS meta FROM steps WHERE idx = ?');
      for (const idx of unique) recordStepTs(result, idx, stmt.get(idx)?.meta);
    });
    return result;
  }
  const all = Array.from(unique);
  for (let i = 0; i < all.length; i += CLI_STEP_IN_BATCH) {
    const batch = all.slice(i, i + CLI_STEP_IN_BATCH);
    for (const row of runCliJson(dbPath, `SELECT idx, hex(substr(metadata, 1, 64)) AS meta FROM steps WHERE idx IN (${batch.join(',')});`).rows) {
      recordStepTs(result, row.idx, row.meta);
    }
  }
  return result;
}

export function readStepTimestampsFromSqlite(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return new Map();
  const sig = getDbStatSig(dbPath);
  if (sig.size <= 0) return new Map();
  const cached = sig.cacheKey ? sqliteStepTimestampCache.get(dbPath) : null;
  if (cached?.cacheKey === sig.cacheKey) return cached.map;
  const map = new Map();
  const res = queryRows(dbPath, 'SELECT idx, substr(metadata, 1, 64) AS meta FROM steps', 'SELECT idx, hex(substr(metadata, 1, 64)) AS meta FROM steps;');
  for (const row of res.rows) recordStepTs(map, row.idx, row.meta);
  if (sig.cacheKey) sqliteStepTimestampCache.set(dbPath, { cacheKey: sig.cacheKey, map });
  return map;
}

function buildSummarySelectSql(colSet, useHex) {
  const pick = (n, d = "''") => (colSet.has(n) ? n : `${d} AS ${n}`);
  const raw = colSet.has('raw_summary') ? (useHex ? 'hex(raw_summary) AS raw_summary' : 'raw_summary') : 'NULL AS raw_summary';
  const order = colSet.has('last_modified_time') ? ' ORDER BY last_modified_time DESC' : '';
  return `SELECT ${[
    pick('conversation_id'), pick('title'), pick('preview'), pick('step_count', '0'), pick('last_modified_time'),
    pick('workspace_uris'), pick('status'), pick('not_fully_idle', '0'), pick('killed', '0'), pick('agent_name'),
    pick('parent_conversation_id'), pick('nesting_depth', '0'), pick('project_id'), pick('group_id'), raw,
  ].join(', ')} FROM conversation_summaries${order}`;
}

function toRawBytes(val) {
  if (val instanceof Uint8Array) return val;
  if (typeof val === 'string' && val.length > 0) return new Uint8Array(Buffer.from(val, 'hex'));
  return val ? new Uint8Array(val) : null;
}

export function readConversationSummariesFromSqlite(summaryDbPath) {
  const empty = { rows: [], parentsMap: new Map() };
  if (!summaryDbPath || !existsSync(summaryDbPath) || getDbStatSig(summaryDbPath).size <= 0) return empty;
  const parentsMap = new Map();
  const addParents = (list) => {
    for (const p of list) {
      const cid = String(p?.conversation_id || '').trim();
      const pid = String(p?.parent_id || '').trim();
      if (cid && pid) parentsMap.set(cid, pid);
    }
  };
  if (DatabaseSyncCtor) {
    const res = withReadOnlyDb(summaryDbPath, (db) => {
      const cols = db.prepare('PRAGMA table_info(conversation_summaries)').all();
      if (!Array.isArray(cols) || cols.length === 0) return null;
      const colSet = new Set(cols.map((c) => String(c.name || '')));
      const rows = db.prepare(buildSummarySelectSql(colSet, false)).all();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents' LIMIT 1").get()) {
        addParents(db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all());
      }
      return rows.map((r) => ({ ...r, raw_summary: toRawBytes(r?.raw_summary) }));
    });
    return res.ok && res.value ? { rows: res.value, parentsMap } : empty;
  }
  const colsRes = runCliJson(summaryDbPath, 'PRAGMA table_info(conversation_summaries);');
  if (!colsRes.ok || colsRes.rows.length === 0) return empty;
  const colSet = new Set(colsRes.rows.map((c) => String(c.name || '')));
  const sumRes = runCliJson(summaryDbPath, `${buildSummarySelectSql(colSet, true)};`);
  if (runCliJson(summaryDbPath, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents' LIMIT 1;").rows.length > 0) {
    addParents(runCliJson(summaryDbPath, 'SELECT conversation_id, parent_id FROM conversation_parents;').rows);
  }
  return { rows: sumRes.rows.map((r) => ({ ...r, raw_summary: toRawBytes(r?.raw_summary) })), parentsMap };
}

export function findConversationDbOnDisk(geminiRoot, conversationId) {
  for (const surface of APP_SURFACES) {
    const candidate = join(geminiRoot, surface.id, 'conversations', `${conversationId}.db`);
    if (!existsSync(candidate)) continue;
    try { if (statSync(candidate).size === 0) continue; } catch { continue; }
    return { dbPath: candidate, surfaceId: surface.id, surfaceLabel: surface.label };
  }
  return null;
}

export function resolveStepTimestampInfo(step, sqliteTsByStep, transcriptTsByStep, fallbackMtimeMs = 0) {
  const hit = sqliteTsByStep?.get(step?.lastStepIndex) || sqliteTsByStep?.get(step?.firstStepIndex);
  let timestampIso = hit?.timestampIso || '';
  let timestampMs = hit?.timestampMs || 0;
  const indices = Array.isArray(step?.stepIndices) ? step.stepIndices : [];
  for (let i = indices.length - 1; !timestampMs && sqliteTsByStep && i >= 0; i -= 1) {
    const s = sqliteTsByStep.get(indices[i]);
    if (s?.timestampMs > 0) { timestampIso = s.timestampIso; timestampMs = s.timestampMs; }
  }
  if (!timestampMs && transcriptTsByStep) {
    let iso = transcriptTsByStep.get(step?.lastStepIndex) || transcriptTsByStep.get(step?.firstStepIndex) || '';
    for (let i = indices.length - 1; !iso && i >= 0; i -= 1) iso = transcriptTsByStep.get(indices[i]) || '';
    const parsed = iso ? Date.parse(iso) : 0;
    if (Number.isFinite(parsed) && parsed > 0) { timestampIso = iso; timestampMs = parsed; }
  }
  if ((!Number.isFinite(timestampMs) || timestampMs <= 0) && fallbackMtimeMs > 0) {
    timestampMs = fallbackMtimeMs;
    timestampIso = new Date(fallbackMtimeMs).toISOString();
  }
  return { timestampIso, timestampMs: Number.isFinite(timestampMs) && timestampMs > 0 ? timestampMs : 0 };
}
