/**
 * @fileoverview Multi-surface conversation discovery, cached summary loading
 * with `conversation_parents` linkage, live LS stream overlay (scoped strictly
 * to live `~/.gemini`), and DFS multi-level subagent tree assembly.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { decodeConversationSummaryProto } from './proto_decoder.mjs';
import {
  APP_SURFACES,
  findConversationDbOnDisk,
  getGeminiRootDir,
  readConversationSummariesFromSqlite,
  readTrajectoryHierarchyFromSqlite,
} from './sqlite_engine.mjs';

const FALLBACK_DIR_CACHE_TTL_MS = 2000;
const summaryDbCache = new Map();
const fallbackDirCache = new Map();
const assembledTreeCache = new Map();
let liveSummaryOverlayProvider = null;
let liveOverlayRev = 0;

export function bumpLiveSummaryOverlayRevision() {
  liveOverlayRev += 1;
}

export function setLiveSummaryOverlayProvider(providerFn) {
  liveSummaryOverlayProvider = typeof providerFn === 'function' ? providerFn : null;
  liveOverlayRev += 1;
}

export function buildSubagentDisplayTitle(node, parentNode = null) {
  const shortId = node.conversationId.slice(0, 8);
  const role = String(node.agentRole || '').trim();
  const agent = String(node.agentName || '').trim();
  const parentRole =
    parentNode && parentNode.isSubagent
      ? String(parentNode.agentRole || parentNode.displayTitle || '').trim()
      : '';
  if (role) {
    if (parentRole && parentRole.toLowerCase() !== role.toLowerCase()) {
      if (parentRole.split(/\s+/)[0].toLowerCase() !== role.split(/\s+/)[0].toLowerCase()) {
        return `${parentRole} · ${role}`;
      }
    }
    return role;
  }
  if (agent) return parentRole ? `${parentRole} · ${agent}` : agent;
  return node.title || `Subagent ${shortId}`;
}

export function resolveConversationLifecycleStatus(node) {
  if (!node) return 'inactive';
  const status = String(node.status || '').trim();
  const statusEnum = Number(node.statusEnum || 0);
  const terminationReason = Number(node.terminationReason || 0);
  const stepCount = Number(node.stepCount || node.requestCount || 0);

  if (
    status === 'CASCADE_RUN_STATUS_RUNNING' ||
    status === 'CASCADE_RUN_STATUS_BUSY' ||
    status === 'CASCADE_RUN_STATUS_CANCELING' ||
    statusEnum === 2 ||
    Boolean(node.notFullyIdle)
  ) return 'active';
  if (Boolean(node.killed) || terminationReason === 1 || terminationReason === 2) return 'inactive';
  if (status === 'CASCADE_RUN_STATUS_COMPLETED') return 'completed';
  if (node.isSubagent && (stepCount > 0 || terminationReason === 4 || terminationReason === 5)) return 'completed';
  return 'inactive';
}

const toTruthySqliteBool = (v) => v === 1 || v === true || v === '1' || v === 'true';
export const parseTimestampMs = (rawTs) => {
  if (typeof rawTs === 'number') return Number.isFinite(rawTs) ? rawTs : 0;
  const parsed = Date.parse(String(rawTs || '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
};
export const compareTimestampAsc = (a, b) => {
  const diff = parseTimestampMs(a) - parseTimestampMs(b);
  return diff !== 0 ? diff : String(a || '').localeCompare(String(b || ''));
};

export function normalizeWorkspaceUri(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') return '';
  let trimmed = rawUri.trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('file://') && trimmed.startsWith('/')) trimmed = `file://${trimmed}`;
  return trimmed.replace(/\/+$/, '');
}

export function parseWorkspaceUriList(rawWorkspaceUris, fallbackUris = []) {
  const candidates = [];
  if (Array.isArray(rawWorkspaceUris)) candidates.push(...rawWorkspaceUris);
  else if (typeof rawWorkspaceUris === 'string' && rawWorkspaceUris.trim()) {
    const str = rawWorkspaceUris.trim();
    if (str.startsWith('[')) {
      try { const p = JSON.parse(str); if (Array.isArray(p)) candidates.push(...p); } catch { candidates.push(str); }
    } else candidates.push(...str.split(','));
  }
  if (Array.isArray(fallbackUris)) candidates.push(...fallbackUris);
  const out = [];
  for (const item of candidates) {
    const uri = normalizeWorkspaceUri(item);
    if (uri && !out.includes(uri)) out.push(uri);
  }
  return out;
}

export function deriveWorkspaceIdentity(workspaceUriList, surfaceId = '', projectId = '') {
  const primaryUri = Array.isArray(workspaceUriList) ? workspaceUriList[0] || '' : '';
  if (!primaryUri) {
    const isCli = surfaceId === 'antigravity-cli' || projectId === 'default-cli-project';
    return { workspaceName: isCli ? 'CLI' : 'Global', workspaceProjectKey: isCli ? 'cli' : '', worktreeBranch: '' };
  }
  const cleanPath = primaryUri.replace(/^file:\/\//, '');
  const wt = cleanPath.match(/\/\.gemini\/antigravity\/worktrees\/([^/]+)\/([^/]+)$/) || cleanPath.match(/\/([^/]+)\/\.claude\/worktrees\/([^/]+)$/);
  if (wt) return { workspaceName: wt[1], workspaceProjectKey: wt[1].toLowerCase(), worktreeBranch: wt[2] };
  const folderName = basename(cleanPath) || cleanPath;
  return { workspaceName: folderName, workspaceProjectKey: folderName.toLowerCase(), worktreeBranch: '' };
}

function cleanPreviewTitle(previewText) {
  const first = String(previewText || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  return first.length > 52 ? `${first.slice(0, 52)}...` : first;
}

function buildNodeObject(fields) {
  const parentConversationId = String(fields.parentConversationId || '').trim();
  const agentName = String(fields.agentName || '').trim();
  const agentRole = String(fields.agentRole || '').trim();
  const nestingDepth = Math.max(Number(fields.nestingDepth || 0), parentConversationId ? 1 : 0);
  const isSubagent = Boolean(parentConversationId || nestingDepth > 0 || agentName || agentRole);
  const projectId = String(fields.projectId || '').trim();
  const workspaceUriList = fields.workspaceUriList || [];
  const ws = deriveWorkspaceIdentity(workspaceUriList, fields.surfaceId, projectId);
  const node = {
    conversationId: fields.conversationId,
    title: fields.title || `会话 ${fields.conversationId.slice(0, 8)}`,
    preview: String(fields.preview || ''),
    stepCount: Number(fields.stepCount || 0),
    lastModifiedTime: String(fields.lastModifiedTime || ''),
    workspaceUris: fields.workspaceUris ?? (workspaceUriList.length ? JSON.stringify(workspaceUriList) : ''),
    workspaceUriList,
    workspaceName: ws.workspaceName,
    workspaceProjectKey: ws.workspaceProjectKey,
    worktreeBranch: ws.worktreeBranch,
    projectId,
    status: String(fields.status || ''),
    statusEnum: Number(fields.statusEnum || 0),
    notFullyIdle: Boolean(fields.notFullyIdle),
    killed: Boolean(fields.killed),
    terminationReason: Number(fields.terminationReason || 0),
    surfaceId: fields.surfaceId,
    surfaceLabel: fields.surfaceLabel,
    dbPath: fields.dbPath,
    isSubagent,
    nestingDepth,
    parentConversationId,
    rootConversationId: String(fields.rootConversationId || '').trim() || (isSubagent ? parentConversationId : fields.conversationId),
    agentName,
    agentRole,
  };
  node.displayTitle = isSubagent ? buildSubagentDisplayTitle(node) : node.title;
  node.lifecycleStatus = resolveConversationLifecycleStatus(node);
  return node;
}

const isNonEmptyDb = (p) => { try { return statSync(p).size > 0; } catch { return false; } };

function getSummaryDbSig(summaryDbPath) {
  if (!existsSync(summaryDbPath)) return 'missing';
  try {
    const st = statSync(summaryDbPath);
    if (st.size === 0) return 'empty';
    let walMtime = 0, walSize = 0;
    const wp = `${summaryDbPath}-wal`;
    if (existsSync(wp)) { const wst = statSync(wp); walMtime = wst.mtimeMs; walSize = wst.size; }
    return `${Math.round(st.mtimeMs)}:${st.size}:${Math.round(walMtime)}:${walSize}`;
  } catch { return 'err'; }
}

function getFallbackDirSig(convDir) {
  try { return String(Math.round(statSync(convDir).mtimeMs)); } catch { return 'missing'; }
}

function readCachedSummaryDb(summaryDbPath) {
  const cacheKey = getSummaryDbSig(summaryDbPath);
  if (cacheKey === 'missing' || cacheKey === 'empty' || cacheKey === 'err') return { rows: [], parentsMap: new Map() };
  const cached = summaryDbCache.get(summaryDbPath);
  if (cached && cached.cacheKey === cacheKey) return cached.data;
  const res = readConversationSummariesFromSqlite(summaryDbPath);
  const data = { rows: Array.isArray(res?.rows) ? res.rows : [], parentsMap: res?.parentsMap instanceof Map ? res.parentsMap : new Map() };
  summaryDbCache.set(summaryDbPath, { cacheKey, data });
  return data;
}

function loadSurfaceSummaryNodes(surface, geminiRoot, byId) {
  const surfaceDir = join(geminiRoot, surface.id);
  const convDir = join(surfaceDir, 'conversations');
  const { rows, parentsMap } = readCachedSummaryDb(join(surfaceDir, 'conversation_summaries.db'));
  for (const row of rows) {
    const id = String(row.conversation_id || '').trim();
    if (!id) continue;
    const dbPath = join(convDir, `${id}.db`);
    if (!isNonEmptyDb(dbPath)) continue;
    const dec = decodeConversationSummaryProto(row.raw_summary ?? row.hex_raw_summary ?? null);
    const preview = String(row.preview || '').trim();
    byId.set(id, buildNodeObject({
      conversationId: id,
      title: String(row.title || '').trim() || dec.title || cleanPreviewTitle(preview),
      preview, stepCount: row.step_count, lastModifiedTime: row.last_modified_time,
      workspaceUris: String(row.workspace_uris || ''),
      workspaceUriList: parseWorkspaceUriList(row.workspace_uris, dec.workspaceUris),
      projectId: String(row.project_id || '').trim() || dec.projectId,
      status: row.status, statusEnum: dec.statusEnum,
      notFullyIdle: toTruthySqliteBool(row.not_fully_idle) || dec.notFullyIdle,
      killed: toTruthySqliteBool(row.killed) || dec.killed,
      terminationReason: dec.terminationReason,
      surfaceId: surface.id, surfaceLabel: surface.label, dbPath,
      parentConversationId: String(row.parent_conversation_id || '').trim() || String(parentsMap.get(id) || '').trim() || dec.parentConversationId,
      rootConversationId: dec.rootConversationId,
      nestingDepth: Math.max(Number(row.nesting_depth || 0), Number(dec.nestingDepth || 0)),
      agentName: String(row.agent_name || '').trim() || dec.agentName,
      agentRole: dec.agentRole,
    }));
  }
}

function readCachedFallbackDirEntries(convDir) {
  let dirMtimeMs = 0;
  try { dirMtimeMs = statSync(convDir).mtimeMs; } catch { return []; }
  const now = Date.now();
  const cached = fallbackDirCache.get(convDir);
  if (cached && cached.dirMtimeMs === dirMtimeMs && now - cached.checkedAtMs < FALLBACK_DIR_CACHE_TTL_MS) return cached.entries;
  let files = [];
  try { files = readdirSync(convDir).filter((f) => f.endsWith('.db')); } catch { return []; }
  const entries = [];
  for (const file of files) {
    const dbPath = join(convDir, file);
    try {
      const st = statSync(dbPath);
      if (st.size > 0) entries.push({ id: basename(file, '.db'), dbPath, mtimeIso: st.mtime.toISOString() });
    } catch { continue; }
  }
  fallbackDirCache.set(convDir, { dirMtimeMs, checkedAtMs: now, entries });
  return entries;
}

function loadSurfaceFallbackDbNodes(surface, geminiRoot, byId) {
  const convDir = join(geminiRoot, surface.id, 'conversations');
  if (!existsSync(convDir)) return;
  for (const item of readCachedFallbackDirEntries(convDir)) {
    if (byId.has(item.id) || !isNonEmptyDb(item.dbPath)) continue;
    const h = readTrajectoryHierarchyFromSqlite(item.dbPath) || {};
    byId.set(item.id, buildNodeObject({
      conversationId: item.id, lastModifiedTime: item.mtimeIso,
      workspaceUriList: parseWorkspaceUriList(h.workspaceUris),
      projectId: h.projectId, surfaceId: surface.id, surfaceLabel: surface.label, dbPath: item.dbPath,
      parentConversationId: h.parentConversationId, rootConversationId: h.rootConversationId,
      nestingDepth: h.nestingDepth, agentName: h.agentName, agentRole: h.agentRole,
    }));
  }
}

function applyLiveSummaryOverlay(byId, geminiRoot, liveMap) {
  if (!(liveMap instanceof Map) || liveMap.size === 0) return;
  for (const [convId, live] of liveMap.entries()) {
    if (!convId || !live) continue;
    const ex = byId.get(convId);
    const mergedUris = parseWorkspaceUriList(live.workspaceUris, ex?.workspaceUriList || []);
    if (ex) {
      const nextMod = live.lastModifiedTime && compareTimestampAsc(live.lastModifiedTime, ex.lastModifiedTime) > 0
        ? String(live.lastModifiedTime) : ex.lastModifiedTime;
      byId.set(convId, buildNodeObject({
        ...ex,
        title: String(live.title || live.summary || '').trim() || ex.title,
        stepCount: Math.max(Number(ex.stepCount || 0), Number(live.stepCount || 0)),
        lastModifiedTime: nextMod,
        workspaceUriList: mergedUris,
        workspaceUris: mergedUris.length ? JSON.stringify(mergedUris) : ex.workspaceUris,
        projectId: String(live.projectId || '').trim() || ex.projectId,
        status: live.status ? String(live.status) : ex.status,
        notFullyIdle: live.notFullyIdle !== undefined ? Boolean(live.notFullyIdle) : ex.notFullyIdle,
        killed: live.killed !== undefined ? Boolean(live.killed) : ex.killed,
        terminationReason: Number(live.terminationReason || 0) > 0 ? Number(live.terminationReason) : ex.terminationReason,
        parentConversationId: String(live.parentConversationId || '').trim() || ex.parentConversationId,
        rootConversationId: String(live.rootConversationId || '').trim() || ex.rootConversationId,
        nestingDepth: Math.max(Number(ex.nestingDepth || 0), Number(live.nestingDepth || 0)),
        agentName: String(live.agentName || '').trim() || ex.agentName,
        agentRole: String(live.agentRole || '').trim() || ex.agentRole,
      }));
      continue;
    }
    const disk = findConversationDbOnDisk(geminiRoot, convId);
    if (!disk) continue;
    byId.set(convId, buildNodeObject({
      conversationId: convId, title: String(live.title || live.summary || '').trim(),
      stepCount: live.stepCount, lastModifiedTime: live.lastModifiedTime,
      workspaceUriList: mergedUris, projectId: live.projectId, status: live.status,
      notFullyIdle: live.notFullyIdle, killed: live.killed, terminationReason: live.terminationReason,
      surfaceId: disk.surfaceId, surfaceLabel: disk.surfaceLabel, dbPath: disk.dbPath,
      parentConversationId: live.parentConversationId, rootConversationId: live.rootConversationId,
      nestingDepth: live.nestingDepth, agentName: live.agentName, agentRole: live.agentRole,
    }));
  }
}

function normalizeParentChains(byId) {
  for (const node of byId.values()) {
    if (!node.isSubagent) { node.rootConversationId = node.conversationId; node.nestingDepth = 0; continue; }
    const visited = new Set([node.conversationId]);
    let cursor = node, depth = 0;
    while (cursor.parentConversationId && byId.has(cursor.parentConversationId) && !visited.has(cursor.parentConversationId)) {
      visited.add(cursor.parentConversationId);
      cursor = byId.get(cursor.parentConversationId);
      depth += 1;
    }
    if (!cursor.isSubagent) node.rootConversationId = cursor.conversationId;
    else if (!(node.rootConversationId && byId.has(node.rootConversationId) && !byId.get(node.rootConversationId).isSubagent)) {
      node.rootConversationId = cursor.conversationId;
    }
    if (depth > node.nestingDepth) node.nestingDepth = depth;
  }
}

function assembleRootSessionTrees(byId) {
  const childrenByParent = new Map();
  const rootNodes = [];
  for (const node of byId.values()) {
    if (!node.isSubagent) { rootNodes.push(node); continue; }
    const parentId = node.parentConversationId && byId.has(node.parentConversationId)
      ? node.parentConversationId
      : node.rootConversationId && byId.has(node.rootConversationId) ? node.rootConversationId : '';
    if (!parentId || parentId === node.conversationId) {
      rootNodes.push({ ...node, isSubagent: false, nestingDepth: 0 });
      continue;
    }
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(node);
  }
  for (const siblings of childrenByParent.values()) siblings.sort((a, b) => compareTimestampAsc(a.lastModifiedTime, b.lastModifiedTime));

  return rootNodes.map((rootNode) => {
    const subagents = [], visited = new Set([rootNode.conversationId]);
    let treeLastMod = String(rootNode.lastModifiedTime || ''), maxDepth = 0;
    const dfs = (parent, parentDepth) => {
      for (const child of childrenByParent.get(parent.conversationId) || []) {
        if (visited.has(child.conversationId)) continue;
        visited.add(child.conversationId);
        const effDepth = Math.max(child.nestingDepth || 1, parentDepth + 1);
        const norm = {
          ...child, nestingDepth: effDepth, rootConversationId: rootNode.conversationId,
          parentRole: parent.isSubagent ? String(parent.agentRole || parent.displayTitle || '').trim() : '',
        };
        norm.displayTitle = buildSubagentDisplayTitle(norm, parent);
        norm.lifecycleStatus = resolveConversationLifecycleStatus(norm);
        if (effDepth > maxDepth) maxDepth = effDepth;
        if (compareTimestampAsc(norm.lastModifiedTime, treeLastMod) > 0) treeLastMod = String(norm.lastModifiedTime);
        subagents.push(norm);
        dfs(norm, effDepth);
      }
    };
    dfs(rootNode, 0);

    const rootStatus = resolveConversationLifecycleStatus(rootNode);
    const hasActive = subagents.some((s) => s.lifecycleStatus === 'active');
    const allCompleted = subagents.length > 0 && subagents.every((s) => s.lifecycleStatus === 'completed');
    const lifecycleStatus = rootStatus === 'active' || hasActive ? 'active' : rootStatus;
    return {
      ...rootNode, lifecycleStatus, rootOwnLifecycleStatus: rootStatus,
      treeLifecycleStatus: lifecycleStatus === 'active' ? 'active' : allCompleted ? 'completed' : rootStatus,
      treeLastModifiedTime: treeLastMod, subagentCount: subagents.length, maxNestingDepth: maxDepth, subagents,
    };
  });
}

export function listAvailableConversations({ homeDirPath = homedir(), limit = 50, summaryStreamSnapshot = null } = {}) {
  const geminiRoot = getGeminiRootDir(homeDirPath);
  const isLiveHome = resolve(homeDirPath) === resolve(homedir());
  const useTreeCache = !(summaryStreamSnapshot instanceof Map);
  const summariesSig = APP_SURFACES.map((s) => `${s.id}:${getSummaryDbSig(join(geminiRoot, s.id, 'conversation_summaries.db'))}`).join('|');
  const fallbackDirSig = APP_SURFACES.map((s) => `${s.id}:${getFallbackDirSig(join(geminiRoot, s.id, 'conversations'))}`).join('|');
  const overlayRev = isLiveHome ? liveOverlayRev : -1;
  const now = Date.now();
  if (useTreeCache) {
    const cached = assembledTreeCache.get(geminiRoot);
    if (
      cached &&
      cached.summariesSig === summariesSig &&
      cached.fallbackDirSig === fallbackDirSig &&
      cached.overlayRev === overlayRev &&
      now - cached.checkedAtMs < FALLBACK_DIR_CACHE_TTL_MS
    ) return cached.roots.slice(0, limit);
  }
  const byId = new Map();
  for (const surface of APP_SURFACES) {
    loadSurfaceSummaryNodes(surface, geminiRoot, byId);
    loadSurfaceFallbackDbNodes(surface, geminiRoot, byId);
  }
  if (isLiveHome) {
    const overlay = summaryStreamSnapshot instanceof Map ? summaryStreamSnapshot : (liveSummaryOverlayProvider?.() || null);
    if (overlay) applyLiveSummaryOverlay(byId, geminiRoot, overlay);
  }
  normalizeParentChains(byId);
  const roots = assembleRootSessionTrees(byId)
    .sort((a, b) => compareTimestampAsc(b.treeLastModifiedTime, a.treeLastModifiedTime));
  if (useTreeCache) assembledTreeCache.set(geminiRoot, { summariesSig, fallbackDirSig, overlayRev, checkedAtMs: now, roots });
  return roots.slice(0, limit);
}

export function resolveWorkspaceScopedConversations(allConversations, { workspaceUris = [], requestedConversationId = '' } = {}) {
  const list = Array.isArray(allConversations) ? allConversations : [];
  if (list.length === 0) {
    return { currentWorkspace: { name: 'Global', projectKey: '', uris: [], conversationCount: 0 }, workspaceConversations: [], defaultConversationId: requestedConversationId || '' };
  }
  const explicitUris = parseWorkspaceUriList(workspaceUris);
  const matchedRoot = requestedConversationId
    ? list.find((c) => c.conversationId === requestedConversationId) || list.find((c) => (c.subagents || []).some((s) => s.conversationId === requestedConversationId)) || null
    : null;

  let effectiveUris = explicitUris, targetProjectId = '', targetProjectKey = '', workspaceName = '';
  if (effectiveUris.length > 0) {
    const wsId = deriveWorkspaceIdentity(effectiveUris);
    workspaceName = wsId.workspaceName;
    targetProjectKey = wsId.workspaceProjectKey;
    const hit = list.find((c) => (c.workspaceUriList || []).some((u) => effectiveUris.includes(u)));
    if (hit?.projectId && hit.projectId !== 'default-cli-project') targetProjectId = hit.projectId;
  } else {
    const anchor = matchedRoot || list.find((c) => c.lifecycleStatus === 'active') || list[0];
    effectiveUris = anchor?.workspaceUriList || [];
    targetProjectId = anchor?.projectId && anchor.projectId !== 'default-cli-project' ? anchor.projectId : '';
    targetProjectKey = anchor?.workspaceProjectKey || '';
    workspaceName = anchor?.workspaceName || 'Global';
  }

  let wsConvs = list.filter((c) =>
    (effectiveUris.length > 0 && (c.workspaceUriList || []).some((u) => effectiveUris.includes(u))) ||
    (targetProjectId && c.projectId === targetProjectId) ||
    (targetProjectKey && targetProjectKey !== 'cli' && c.workspaceProjectKey === targetProjectKey)
  );
  if (wsConvs.length === 0) {
    const fallback = matchedRoot || list[0];
    wsConvs = fallback ? [fallback] : [];
  } else {
    wsConvs.sort((a, b) => {
      const diff = (b.lifecycleStatus === 'active' ? 1 : 0) - (a.lifecycleStatus === 'active' ? 1 : 0);
      return diff !== 0 ? diff : compareTimestampAsc(b.treeLastModifiedTime || b.lastModifiedTime, a.treeLastModifiedTime || a.lastModifiedTime);
    });
  }
  return {
    currentWorkspace: { name: workspaceName || wsConvs[0]?.workspaceName || 'Workspace', projectKey: targetProjectKey, uris: effectiveUris, conversationCount: wsConvs.length },
    workspaceConversations: wsConvs,
    defaultConversationId: requestedConversationId || wsConvs.find((c) => c.lifecycleStatus === 'active')?.conversationId || wsConvs[0]?.conversationId || list[0]?.conversationId || '',
  };
}
