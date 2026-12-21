/**
 * @fileoverview Native `node:http` sidecar server matching the `sidecar_sdk`
 * contract without modifying platform SDK files. Preloads static assets into
 * RAM with throttled mtime reload, enforces UI token auth on mutating requests,
 * proxies `_sidecar/*` asynchronously, and serves split reactive telemetry APIs.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startHostMetricsSampler } from './host_metrics.mjs';
import { flushIndexPersistSync, startBackgroundWarmup, stopIndexTimers } from './index_store.mjs';
import { createSummaryStreamClient, fetchConversationMetadataAsync } from './ls_stream_client.mjs';
import { startModelCatalogRefresher } from './model_catalog.mjs';
import { listAvailableConversations, setLiveSummaryOverlayProvider } from './session_tree.mjs';
import {
  getFullLegacySnapshot,
  getGlobalSnapshot,
  getSessionSnapshot,
  notifyRevision,
  notifySummaryBatch,
  shutdownTelemetryStore,
  waitForRevision,
} from './telemetry_store.mjs';
import { checkForPluginUpdate, installPluginPackage, readLocalPluginManifest } from './updater.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const BIND_HOST = '127.0.0.1';
const ASSET_STAT_THROTTLE_MS = 2000;
const MAX_BODY_BYTES = 1024 * 1024;
const AGENTAPI_TIMEOUT_MS = 15_000;
const THEME_PREFS_PATH = join(homedir(), '.gemini', 'config', 'agy-token-telemetry-theme.json');
const NO_CACHE_HEADERS = Object.freeze({ 'Cache-Control': 'no-store, no-cache, must-revalidate', Pragma: 'no-cache' });

function resolvePreloadJsPath() {
  const candidates = [
    join(__dirname, 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ];
  return candidates.find((p) => existsSync(p)) || '';
}

function createStaticAssetCache(entries) {
  const cache = new Map();
  const load = (route, spec) => {
    if (!spec.path || !existsSync(spec.path)) return null;
    try {
      const st = statSync(spec.path);
      const entry = { path: spec.path, contentType: spec.contentType, buf: readFileSync(spec.path), mtimeMs: st.mtimeMs, size: st.size, lastCheckedMs: Date.now() };
      cache.set(route, entry);
      return entry;
    } catch { return null; }
  };
  for (const [route, spec] of Object.entries(entries)) load(route, spec);
  return (route) => {
    const spec = entries[route];
    if (!spec) return null;
    const cached = cache.get(route);
    if (!cached) return load(route, spec);
    const now = Date.now();
    if (now - cached.lastCheckedMs >= ASSET_STAT_THROTTLE_MS) {
      cached.lastCheckedMs = now;
      try {
        const st = statSync(cached.path);
        if (st.mtimeMs !== cached.mtimeMs || st.size !== cached.size) return load(route, spec) || cached;
      } catch { /* retain valid cached buffer during atomic rebuild */ }
    }
    return cached;
  };
}

function readThemePrefs() {
  try {
    if (existsSync(THEME_PREFS_PATH)) {
      const parsed = JSON.parse(readFileSync(THEME_PREFS_PATH, 'utf-8'));
      return { lang: typeof parsed.lang === 'string' ? parsed.lang : '', updatedAt: parsed.updatedAt || 0 };
    }
  } catch { /* fallback to defaults */ }
  return { lang: '', updatedAt: 0 };
}

function writeThemePrefs(nextPrefs) {
  const merged = { ...readThemePrefs(), ...nextPrefs, updatedAt: Date.now() };
  try { mkdirSync(dirname(THEME_PREFS_PATH), { recursive: true }); writeFileSync(THEME_PREFS_PATH, JSON.stringify(merged, null, 2), 'utf-8'); } catch { /* ignore */ }
  return merged;
}

function parseWorkspaceUrisParam(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const t = raw.trim();
  if (t.startsWith('[')) { try { const p = JSON.parse(t); return Array.isArray(p) ? p : []; } catch { return [t]; } }
  return [t];
}

async function execAgentApiAsync(args, env = process.env, { projectId } = {}) {
  const childEnv = projectId ? { ...env, ANTIGRAVITY_PROJECT_ID: projectId } : { ...env };
  const exe = childEnv.ANTIGRAVITY_AGENTAPI_EXE;
  const { stdout } = await execFileAsync(exe || 'agentapi', exe ? ['agentapi', ...args] : args, { encoding: 'utf-8', env: childEnv, timeout: AGENTAPI_TIMEOUT_MS });
  return stdout.trim() ? JSON.parse(stdout) : {};
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf-8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.byteLength, ...NO_CACHE_HEADERS, ...extraHeaders });
  res.end(body);
}

function readRequestData(req, url) {
  return new Promise((resolve, reject) => {
    const data = {};
    if (req.method === 'GET' || url.searchParams.size > 0) {
      for (const [k, v] of url.searchParams.entries()) if (k.toLowerCase() !== 'token') data[k] = v;
    }
    if (req.method === 'GET' || req.method === 'HEAD') { resolve(data); return; }
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) { reject(new Error('Request body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) { resolve(data); return; }
      try { const txt = Buffer.concat(chunks).toString('utf-8').trim(); if (txt) Object.assign(data, JSON.parse(txt)); resolve(data); } catch { reject(new Error('Invalid JSON request body')); }
    });
    req.on('error', reject);
  });
}

const extractTelemetryArgs = (data, defaultConvId) => ({
  conversationId: typeof data.conversationId === 'string' && data.conversationId.trim() ? data.conversationId.trim() : (defaultConvId || ''),
  scope: typeof data.scope === 'string' ? data.scope.trim() : '',
  treeMode: typeof data.treeMode === 'string' ? data.treeMode.trim() : '',
  workspaceUris: parseWorkspaceUrisParam(data.workspaceUris ?? data.workspaceUri ?? []),
  recentWindowSize: Number(data.recentWindowSize) > 0 ? Number(data.recentWindowSize) : 5,
  etag: typeof data.etag === 'string' ? data.etag.trim() : '',
  stepsLimit: Number(data.stepsLimit) > 0 ? Number(data.stepsLimit) : undefined,
});

function createApiRouter({ config, envSnapshot, activeWaitControllers }) {
  const getSet = new Set(['GET', 'POST']);
  return async (pathname, method, data, res) => {
    if (pathname === '/api/telemetry/wait' && getSet.has(method)) {
      const controller = new AbortController();
      activeWaitControllers.add(controller);
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', onClose);
      try {
        sendJson(res, 200, await waitForRevision({
          conversationId: typeof data.conversationId === 'string' ? data.conversationId.trim() : config.conversationId,
          sinceRev: Number(data.rev ?? data.sinceRev ?? 0),
          timeoutMs: Number(data.timeoutMs || 12_000),
          signal: controller.signal,
        }));
      } finally { res.off('close', onClose); activeWaitControllers.delete(controller); }
      return true;
    }
    if (pathname === '/api/telemetry/session' && getSet.has(method)) {
      const args = extractTelemetryArgs(data, config.conversationId);
      const payload = await getSessionSnapshot(args.conversationId, { ...args, env: envSnapshot });
      if (!payload.unchanged) payload.themePrefs = readThemePrefs();
      sendJson(res, 200, payload);
      return true;
    }
    if (pathname === '/api/telemetry/global' && getSet.has(method)) {
      const args = extractTelemetryArgs(data, config.conversationId);
      const tab = typeof data.tab === 'string' && data.tab.trim() ? data.tab.trim() : 'all';
      sendJson(res, 200, await getGlobalSnapshot({ ...args, tab, env: envSnapshot }));
      return true;
    }
    if (pathname === '/api/telemetry' && getSet.has(method)) {
      const args = extractTelemetryArgs(data, config.conversationId);
      const payload = await getFullLegacySnapshot(args.conversationId, { ...args, env: envSnapshot });
      payload.themePrefs = readThemePrefs();
      sendJson(res, 200, payload);
      return true;
    }
    if (pathname === '/api/conversations' && getSet.has(method)) {
      sendJson(res, 200, { activeConversationId: config.conversationId, conversations: listAvailableConversations({ limit: 500 }) });
      return true;
    }
    if (pathname === '/api/theme' && getSet.has(method)) {
      const prefs = data.lang !== undefined ? writeThemePrefs({ lang: String(data.lang) }) : readThemePrefs();
      sendJson(res, 200, prefs, { 'Access-Control-Allow-Origin': '*' });
      return true;
    }
    if (pathname === '/api/version' && getSet.has(method)) { sendJson(res, 200, readLocalPluginManifest()); return true; }
    if (pathname === '/api/update/check' && getSet.has(method)) {
      try {
        sendJson(res, 200, await checkForPluginUpdate({
          currentVersionOverride: typeof data.mockCurrentVersion === 'string' && data.mockCurrentVersion.trim() ? data.mockCurrentVersion.trim() : undefined,
          force: data.force === true || data.force === '1' || data.force === 'true',
        }));
      } catch (err) { sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }); }
      return true;
    }
    if (pathname === '/api/update/install' && method === 'POST') {
      try { sendJson(res, 200, await installPluginPackage({ downloadUrl: typeof data.downloadUrl === 'string' ? data.downloadUrl : '' })); }
      catch (err) { sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) }); }
      return true;
    }
    if (pathname === '/_sidecar/get-conversation-metadata' && method === 'POST') {
      const rpcData = await fetchConversationMetadataAsync(data.conversationId, envSnapshot);
      sendJson(res, 200, rpcData !== null && rpcData !== undefined
        ? { response: { conversationMetadata: rpcData } }
        : await execAgentApiAsync(['get-conversation-metadata', String(data.conversationId || '')], envSnapshot));
      return true;
    }
    if (pathname === '/_sidecar/send-message' && method === 'POST') {
      const args = ['send-message', ...(data.title ? ['--title', String(data.title)] : []), String(data.conversationId || ''), String(data.message || '')];
      sendJson(res, 200, await execAgentApiAsync(args, envSnapshot, { projectId: data.projectId }));
      return true;
    }
    if (pathname === '/_sidecar/new-conversation' && method === 'POST') {
      sendJson(res, 200, await execAgentApiAsync(['new-conversation', '--model', String(data.model || 'flash'), String(data.message || '')], envSnapshot, { projectId: data.projectId }));
      return true;
    }
    return false;
  };
}

export async function startTelemetrySidecar() {
  const envSnapshot = { ...process.env };
  const lsAddr = String(envSnapshot.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const uiToken = String(envSnapshot.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
  const port = Number.parseInt(envSnapshot.ANTIGRAVITY_SIDECAR_WEB_PORT || '0', 10) || 0;
  const config = { projectId: envSnapshot.ANTIGRAVITY_PROJECT_ID, conversationId: envSnapshot.ANTIGRAVITY_CONVERSATION_ID || '' };
  const isRealLs = Boolean(lsAddr && String(envSnapshot.ANTIGRAVITY_CSRF_TOKEN || '').trim() && lsAddr !== '127.0.0.1:1');

  const htmlSpec = { path: join(__dirname, 'dist', 'index.html'), contentType: 'text/html; charset=utf-8' };
  const getAsset = createStaticAssetCache({
    '/': htmlSpec, '/index.html': htmlSpec, '/host.html': htmlSpec,
    '/assets/app.css': { path: join(__dirname, 'dist', 'assets', 'app.css'), contentType: 'text/css; charset=utf-8' },
    '/assets/app.js': { path: join(__dirname, 'dist', 'assets', 'app.js'), contentType: 'application/javascript; charset=utf-8' },
    '/preload.js': { path: resolvePreloadJsPath(), contentType: 'application/javascript; charset=utf-8' },
  });

  const activeWaitControllers = new Set();
  const hostSampler = startHostMetricsSampler({ homeDirPath: homedir(), intervalMs: 2000 });
  let streamClient = null, catalogRefresher = null, warmupHandle = null;
  if (isRealLs) {
    streamClient = createSummaryStreamClient({
      env: envSnapshot,
      onBatchUpdate: (updates) => notifySummaryBatch(updates, []),
      onDelete: (deletes) => notifySummaryBatch([], deletes),
    });
    setLiveSummaryOverlayProvider(() => streamClient.getSnapshotMap());
    streamClient.start();
    catalogRefresher = startModelCatalogRefresher({ env: envSnapshot, intervalMs: 60_000 });
    warmupHandle = startBackgroundWarmup({
      homeDirPath: homedir(), batchSize: 5, env: envSnapshot,
      onProgress: ({ updatedCount }) => { if (updatedCount > 0) notifyRevision('', 'index_warmup'); },
    });
  }

  const routeApi = createApiRouter({ config, envSnapshot, activeWaitControllers });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${port || 80}`);
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && url.pathname !== '/preload.js' && uiToken) {
      if ((req.headers['x-sidecar-token'] || url.searchParams.get('token')) !== uiToken) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
    }
    if (method === 'GET') {
      const asset = getAsset(url.pathname);
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset.contentType, 'Content-Length': asset.buf.byteLength, ...NO_CACHE_HEADERS });
        res.end(asset.buf);
        return;
      }
    }
    let data;
    try { data = await readRequestData(req, url); } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return;
    }
    try {
      if (!(await routeApi(url.pathname, method, data, res))) sendJson(res, 404, { error: 'Not found' });
    } catch (err) { sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) }); }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, () => {
      server.off('error', reject);
      console.log(`[sidecar] listening on ${BIND_HOST}:${server.address()?.port ?? port}`);
      resolve();
    });
  });

  let closed = false;
  return {
    server,
    app: {
      config,
      async close() {
        if (closed) return;
        closed = true;
        for (const c of Array.from(activeWaitControllers)) c.abort();
        activeWaitControllers.clear();
        shutdownTelemetryStore();
        setLiveSummaryOverlayProvider(null);
        streamClient?.stop(); catalogRefresher?.stop(); hostSampler?.stop(); warmupHandle?.stop();
        stopIndexTimers();
        flushIndexPersistSync(homedir());
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
      },
    },
  };
}
