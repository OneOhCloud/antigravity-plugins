/**
 * @fileoverview Dynamic Antigravity 2.43.0 model catalog fetched from
 * `GetAvailableModels` and `GetCascadeModelConfigData` with 60s TTL and
 * single-flight deduplication keyed per Language Server endpoint.
 */

import { callLanguageServerRpc } from './sqlite_engine.mjs';

const CATALOG_TTL_MS = 60_000;
const CATALOG_RPC_TIMEOUT_MS = 3000;
const catalogCacheByKey = new Map();
const inFlightByKey = new Map();

function buildEnvKey(env) {
  const lsAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env?.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  return lsAddress && csrfToken ? `${lsAddress}:${csrfToken}` : '';
}

function createEmptyCatalog(fetchedAtMs = 0) {
  return {
    fetchedAtMs,
    byEnum: new Map(),
    byEnumInt: new Map(),
    byModelId: new Map(),
    byLabel: new Map(),
    clientModelConfigs: [],
    availableModels: {},
  };
}

function derivePlaceholderEnumInt(modelEnum) {
  const match = typeof modelEnum === 'string' ? modelEnum.match(/^MODEL_PLACEHOLDER_M(\d+)$/) : null;
  return match ? 1000 + Number(match[1]) : 0;
}

function isConcreteModelEnum(val) {
  return Boolean(val && val !== 'MODEL_UNSPECIFIED');
}

function normalizeClientModelConfig(raw) {
  return {
    label: String(raw?.label || ''),
    modelId: String(raw?.modelId || ''),
    modelEnum: String(raw?.modelOrAlias?.model || ''),
    modelAlias: String(raw?.modelOrAlias?.alias || ''),
    modelProvider: String(raw?.provider || ''),
    remainingFraction: typeof raw?.quotaInfo?.remainingFraction === 'number' ? raw.quotaInfo.remainingFraction : null,
    resetTime: String(raw?.quotaInfo?.resetTime || ''),
    tagTitle: String(raw?.tagTitle || ''),
    contextWindowOptions: Array.isArray(raw?.contextWindowOptions) ? raw.contextWindowOptions : [],
  };
}

function registerEntry(catalog, entry) {
  const existing =
    (isConcreteModelEnum(entry.modelEnum) ? catalog.byEnum.get(entry.modelEnum) : null) ||
    (entry.modelId ? catalog.byModelId.get(entry.modelId) : null);
  const remainingFraction = typeof existing?.quotaInfo?.remainingFraction === 'number'
    ? existing.quotaInfo.remainingFraction
    : typeof entry.quotaInfo?.remainingFraction === 'number'
      ? entry.quotaInfo.remainingFraction
      : typeof existing?.remainingFraction === 'number'
        ? existing.remainingFraction
        : typeof entry.remainingFraction === 'number'
          ? entry.remainingFraction
          : null;
  const resetTime = String(
    existing?.quotaInfo?.resetTime ||
    entry.quotaInfo?.resetTime ||
    existing?.resetTime ||
    entry.resetTime ||
    ''
  );
  const quotaInfo = remainingFraction !== null || resetTime
    ? { ...(existing?.quotaInfo || entry.quotaInfo || {}), remainingFraction, resetTime }
    : (existing?.quotaInfo || entry.quotaInfo || null);
  const merged = existing
    ? {
        ...existing,
        modelEnum: isConcreteModelEnum(existing.modelEnum) ? existing.modelEnum : entry.modelEnum,
        modelEnumInt: existing.modelEnumInt || entry.modelEnumInt,
        modelId: existing.modelId || entry.modelId,
        modelAlias: existing.modelAlias || entry.modelAlias || '',
        displayName: existing.displayName || entry.displayName,
        label: existing.label || entry.label,
        apiProvider: existing.apiProvider || entry.apiProvider,
        modelProvider: existing.modelProvider || entry.modelProvider,
        maxTokens: existing.maxTokens || entry.maxTokens,
        maxOutputTokens: existing.maxOutputTokens || entry.maxOutputTokens,
        quotaInfo,
        remainingFraction,
        resetTime,
        tagTitle: existing.tagTitle || entry.tagTitle,
        contextWindowOptions: existing.contextWindowOptions?.length > 0
          ? existing.contextWindowOptions : entry.contextWindowOptions,
      }
    : {
        ...entry,
        modelAlias: entry.modelAlias || '',
        quotaInfo,
        remainingFraction,
        resetTime,
      };
  if (isConcreteModelEnum(merged.modelEnum)) catalog.byEnum.set(merged.modelEnum, merged);
  if (merged.modelEnumInt > 0) catalog.byEnumInt.set(merged.modelEnumInt, merged);
  if (merged.modelId) catalog.byModelId.set(merged.modelId, merged);
  if (merged.displayName) catalog.byLabel.set(merged.displayName, merged);
  if (merged.label) catalog.byLabel.set(merged.label, merged);
}

function buildCatalog(availableResp, configResp, fetchedAtMs) {
  const catalog = createEmptyCatalog(fetchedAtMs);
  const rawModels = availableResp?.response?.models || availableResp?.models || {};
  if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
    catalog.availableModels = rawModels;
    for (const [modelId, raw] of Object.entries(rawModels)) {
      if (!raw || typeof raw !== 'object') continue;
      const modelEnum = String(raw.model || '');
      registerEntry(catalog, {
        modelEnum, modelEnumInt: derivePlaceholderEnumInt(modelEnum), modelId: String(modelId),
        modelAlias: String(raw.alias || ''),
        displayName: String(raw.displayName || ''), label: String(raw.displayName || ''),
        apiProvider: String(raw.apiProvider || ''), modelProvider: String(raw.modelProvider || ''),
        maxTokens: Number(raw.maxTokens || 0), maxOutputTokens: Number(raw.maxOutputTokens || 0),
        quotaInfo: raw.quotaInfo || null,
        remainingFraction: typeof raw.quotaInfo?.remainingFraction === 'number' ? raw.quotaInfo.remainingFraction : null,
        resetTime: String(raw.quotaInfo?.resetTime || ''),
        tagTitle: '', contextWindowOptions: [],
      });
    }
  }
  const rawConfigs = Array.isArray(configResp?.clientModelConfigs) ? configResp.clientModelConfigs : [];
  catalog.clientModelConfigs = rawConfigs.map(normalizeClientModelConfig);
  for (const cfg of catalog.clientModelConfigs) {
    registerEntry(catalog, {
      modelEnum: cfg.modelEnum, modelEnumInt: derivePlaceholderEnumInt(cfg.modelEnum),
      modelId: cfg.modelId, modelAlias: cfg.modelAlias, displayName: cfg.label, label: cfg.label,
      apiProvider: '', modelProvider: cfg.modelProvider, maxTokens: 0, maxOutputTokens: 0,
      quotaInfo: cfg.remainingFraction !== null || cfg.resetTime
        ? { remainingFraction: cfg.remainingFraction, resetTime: cfg.resetTime } : null,
      remainingFraction: cfg.remainingFraction, resetTime: cfg.resetTime,
      tagTitle: cfg.tagTitle, contextWindowOptions: cfg.contextWindowOptions,
    });
  }
  return catalog;
}

export function getCachedModelCatalog(env = process.env) {
  const key = buildEnvKey(env);
  return key ? catalogCacheByKey.get(key) || null : null;
}

export async function getModelCatalog({ env = process.env, forceRefresh = false } = {}) {
  const key = buildEnvKey(env);
  if (!key) return createEmptyCatalog(0);
  const cached = catalogCacheByKey.get(key);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < CATALOG_TTL_MS) return cached;
  if (inFlightByKey.has(key)) return inFlightByKey.get(key);

  const task = (async () => {
    try {
      const [availableResp, configResp] = await Promise.all([
        callLanguageServerRpc('GetAvailableModels', {}, env, CATALOG_RPC_TIMEOUT_MS),
        callLanguageServerRpc('GetCascadeModelConfigData', {}, env, CATALOG_RPC_TIMEOUT_MS),
      ]);
      if (!availableResp && !configResp) return cached || createEmptyCatalog(0);
      const next = buildCatalog(availableResp, configResp, Date.now());
      catalogCacheByKey.set(key, next);
      return next;
    } finally {
      inFlightByKey.delete(key);
    }
  })();
  inFlightByKey.set(key, task);
  return task;
}

export function startModelCatalogRefresher({ env = process.env, intervalMs = CATALOG_TTL_MS } = {}) {
  const safeInterval = Math.max(10_000, Number(intervalMs) || CATALOG_TTL_MS);
  let stopped = false;
  const trigger = () => {
    if (!stopped && buildEnvKey(env)) getModelCatalog({ env, forceRefresh: true }).catch(() => {});
  };
  trigger();
  const timer = setInterval(trigger, safeInterval);
  if (typeof timer.unref === 'function') timer.unref();
  return { stop() { stopped = true; clearInterval(timer); } };
}

export function resolveModelInfo(
  catalog,
  { modelEnumInt = 0, modelEnum = '', modelDisplayName = '', responseModel = '', modelId = '' } = {}
) {
  if (!catalog) return null;
  if (modelEnumInt && catalog.byEnumInt?.has(modelEnumInt)) return catalog.byEnumInt.get(modelEnumInt);
  if (isConcreteModelEnum(modelEnum) && catalog.byEnum?.has(modelEnum)) return catalog.byEnum.get(modelEnum);
  if (modelId && catalog.byModelId?.has(modelId)) return catalog.byModelId.get(modelId);
  if (responseModel && catalog.byModelId?.has(responseModel)) return catalog.byModelId.get(responseModel);
  if (modelDisplayName && catalog.byLabel?.has(modelDisplayName)) return catalog.byLabel.get(modelDisplayName);
  return null;
}
