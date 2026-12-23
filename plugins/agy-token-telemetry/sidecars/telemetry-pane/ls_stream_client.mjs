/**
 * @fileoverview Antigravity 2.43.0 Language Server Connect streaming client
 * (`JetboxSubscribeToSummaries`) and targeted delta/metadata RPC helpers.
 */

import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { normalizeStepRecord } from './proto_decoder.mjs';
import { callLanguageServerRpc } from './sqlite_engine.mjs';

const STREAM_PATH = '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries';
const INITIAL_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 30_000;
const CONNECT_REQUEST_FRAME = Buffer.concat([Buffer.from([0, 0, 0, 0, 2]), Buffer.from('{}')]);

const TERMINATION_REASON_MAP = Object.freeze({
  EXECUTOR_TERMINATION_REASON_UNSPECIFIED: 0,
  EXECUTOR_TERMINATION_REASON_ERROR: 1,
  EXECUTOR_TERMINATION_REASON_USER_CANCELED: 2,
  EXECUTOR_TERMINATION_REASON_MAX_INVOCATIONS: 3,
  EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL: 4,
  EXECUTOR_TERMINATION_REASON_MAX_FORCED_INVOCATIONS: 6,
  EXECUTOR_TERMINATION_REASON_EARLY_CONTINUE: 7,
  EXECUTOR_TERMINATION_REASON_TERMINAL_STEP_TYPE: 8,
  EXECUTOR_TERMINATION_REASON_TERMINAL_CUSTOM_HOOK: 9,
  EXECUTOR_TERMINATION_REASON_INJECTED_RESPONSE: 10,
  EXECUTOR_TERMINATION_REASON_MAX_TOKEN_BUDGET_EXCEEDED: 11,
  EXECUTOR_TERMINATION_REASON_CHAINED: 12,
});

function parseLsEndpoint(lsAddress) {
  if (!lsAddress || typeof lsAddress !== 'string') return null;
  try {
    const parsed = new URL(`http://${lsAddress.trim()}`);
    const port = Number(parsed.port || 80);
    return parsed.hostname && Number.isInteger(port) && port > 0
      ? { hostname: parsed.hostname, port }
      : null;
  } catch {
    return null;
  }
}

function mapTerminationReason(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.floor(raw));
  return typeof raw === 'string' && raw in TERMINATION_REASON_MAP ? TERMINATION_REASON_MAP[raw] : 0;
}

function collectWorkspaceUris(entry, trajMeta) {
  const out = [];
  const push = (u) => { const s = String(u || '').trim(); if (s && !out.includes(s)) out.push(s); };
  for (const ws of Array.isArray(entry?.workspaces) ? entry.workspaces : []) push(ws?.workspaceFolderAbsoluteUri || ws?.uri);
  for (const uri of Array.isArray(trajMeta?.workspaceUris) ? trajMeta.workspaceUris : []) push(uri);
  for (const ws of Array.isArray(trajMeta?.workspaces) ? trajMeta.workspaces : []) push(ws?.workspaceFolderAbsoluteUri || ws?.uri);
  return out;
}

function normalizeSummaryUpdate(conversationId, entry) {
  const trajMeta = entry?.trajectoryMetadata || {};
  const spec = trajMeta?.subagentSpec || {};
  const summary = String(entry?.summary || '').trim();
  const parentConversationId = String(trajMeta?.parentConversationId || '').trim();
  return {
    conversationId: String(conversationId),
    title: summary || String(entry?.annotations?.title || '').trim(),
    summary,
    stepCount: Math.max(0, Number(entry?.stepCount || 0)),
    lastModifiedTime: String(entry?.lastModifiedTime || ''),
    status: String(entry?.status || ''),
    killed: Boolean(entry?.killed),
    notFullyIdle: Boolean(entry?.notFullyIdle),
    terminationReason: mapTerminationReason(entry?.latestExecutorTerminationReason ?? entry?.terminationReason),
    workspaceUris: collectWorkspaceUris(entry, trajMeta),
    parentConversationId,
    rootConversationId: String(trajMeta?.rootConversationId || '').trim(),
    nestingDepth: Math.max(0, Number(trajMeta?.nestingDepth || (parentConversationId ? 1 : 0))),
    agentName: String(spec?.typeName || trajMeta?.agentScript?.name || entry?.agentName || '').trim(),
    agentRole: String(spec?.role || entry?.agentRole || '').trim(),
    projectId: String(trajMeta?.projectId || entry?.projectId || '').trim(),
  };
}

function extractDeleteIds(frame) {
  const raw = frame?.deletes || frame?.deletedIds;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : typeof raw === 'object' ? Object.keys(raw) : [];
  return list.map((id) => String(id || '').trim()).filter(Boolean);
}

function safeDestroy(handle) {
  try { handle?.destroy(); } catch { /* ignore */ }
}

function notifySafe(fn, arg) {
  if (typeof fn !== 'function') return;
  try { fn(arg); } catch { /* guard listener errors */ }
}

export function createSummaryStreamClient({ env = process.env, onBatchUpdate, onDelete, onStatusChange } = {}) {
  const snapshotMap = new Map();
  let stopped = true;
  let connected = false;
  let activeReq = null;
  let activeRes = null;
  let reconnectTimer = null;
  let backoffMs = INITIAL_RECONNECT_MS;

  const setConnected = (next) => {
    if (connected === next) return;
    connected = next;
    notifySafe(onStatusChange, next);
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(MAX_RECONNECT_MS, backoffMs * 2);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  };

  const handleFrame = (flags, rawPayload) => {
    if ((flags & 2) !== 0) return;
    let body = rawPayload;
    if ((flags & 1) !== 0) {
      try { body = gunzipSync(rawPayload); } catch { return; }
    }
    if (body.length === 0) return;
    let frame = null;
    try { frame = JSON.parse(body.toString('utf-8')); } catch { return; }

    const updated = [];
    if (frame?.updates && typeof frame.updates === 'object') {
      for (const [convId, rawEntry] of Object.entries(frame.updates)) {
        if (!convId || !rawEntry || typeof rawEntry !== 'object') continue;
        const normalized = normalizeSummaryUpdate(convId, rawEntry);
        snapshotMap.set(convId, normalized);
        updated.push(normalized);
      }
    }
    const deleted = extractDeleteIds(frame);
    for (const id of deleted) snapshotMap.delete(id);
    if (updated.length > 0) notifySafe(onBatchUpdate, updated);
    if (deleted.length > 0) notifySafe(onDelete, deleted);
  };

  const connect = () => {
    if (stopped) return;
    const endpoint = parseLsEndpoint(env?.ANTIGRAVITY_LS_ADDRESS);
    const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (!endpoint || !csrfToken) return;

    const req = http.request({
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: STREAM_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/connect+json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrfToken,
        'Content-Length': CONNECT_REQUEST_FRAME.length,
      },
    }, (res) => {
      activeRes = res;
      if (res.statusCode !== 200) {
        res.resume();
        setConnected(false);
        scheduleReconnect();
        return;
      }
      backoffMs = INITIAL_RECONNECT_MS;
      setConnected(true);
      let pending = Buffer.alloc(0);

      res.on('data', (chunk) => {
        if (stopped) return;
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        while (pending.length >= 5) {
          const flags = pending[0];
          const len = pending.readUInt32BE(1);
          if (pending.length < 5 + len) break;
          const payload = pending.subarray(5, 5 + len);
          pending = 5 + len === pending.length ? Buffer.alloc(0) : pending.subarray(5 + len);
          handleFrame(flags, payload);
        }
      });

      const onDrop = () => {
        if (activeRes === res) activeRes = null;
        setConnected(false);
        scheduleReconnect();
      };
      res.on('end', onDrop);
      res.on('error', onDrop);
    });

    activeReq = req;
    req.on('error', () => {
      if (activeReq === req) activeReq = null;
      setConnected(false);
      scheduleReconnect();
    });
    req.write(CONNECT_REQUEST_FRAME);
    req.end();
  };

  return {
    start() {
      if (!stopped || !parseLsEndpoint(env?.ANTIGRAVITY_LS_ADDRESS) || !env?.ANTIGRAVITY_CSRF_TOKEN) return;
      stopped = false;
      connect();
    },
    stop() {
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      safeDestroy(activeRes);
      safeDestroy(activeReq);
      activeRes = null;
      activeReq = null;
      setConnected(false);
    },
    getSnapshotMap() { return snapshotMap; },
    isConnected() { return connected; },
  };
}

export async function fetchGeneratorMetadataDelta(
  cascadeId,
  { offset = 0, env = process.env, modelCatalog = null, timeoutMs = 2500 } = {}
) {
  if (!cascadeId) return [];
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const res = await callLanguageServerRpc(
    'GetCascadeTrajectoryGeneratorMetadata',
    { cascadeId: String(cascadeId), generatorMetadataOffset: safeOffset, includeMessages: false },
    env,
    timeoutMs
  );
  if (!Array.isArray(res?.generatorMetadata)) return [];
  return res.generatorMetadata.map((item, idx) => {
    const normalized = normalizeStepRecord(item, { modelCatalog });
    normalized.metadataIndex = safeOffset + idx;
    return normalized;
  });
}

export async function fetchConversationMetadataAsync(conversationId, env = process.env) {
  if (!conversationId) return null;
  return callLanguageServerRpc('GetConversationMetadata', { conversationId: String(conversationId) }, env, 2000);
}
