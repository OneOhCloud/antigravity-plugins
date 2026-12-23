/**
 * @fileoverview Shared formatting, localization, and API fetch utilities for
 * the React-based AGY Token Telemetry frontend.
 */

import * as i18nModule from './i18n.js';

export function getI18nBridge() {
  return i18nModule;
}

export function createTranslator(lang) {
  const { I18N } = i18nModule;
  const dict = I18N[lang] || I18N.en;
  return function t(key) {
    return dict[key] !== undefined ? dict[key] : I18N.en[key];
  };
}

export function formatStepSpan(step, singleIndexOnly = false) {
  if (!step) return '#-';
  const indices = Array.isArray(step.stepIndices) ? step.stepIndices : [];
  const firstIdx =
    typeof step.firstStepIndex === 'number' && step.firstStepIndex >= 0
      ? step.firstStepIndex
      : indices.length > 0
        ? indices[0]
        : -1;
  if (firstIdx < 0) return '#-';
  if (!singleIndexOnly && indices.length > 1 && step.lastStepIndex >= 0) {
    return `#${firstIdx}..${step.lastStepIndex}`;
  }
  return `#${firstIdx}`;
}

export function formatAutoCompactSource(ac, t) {
  if (!ac) return '-';
  if (ac.sourceType === 'process_env') return t('processEnvSource');
  if (ac.sourceType === 'shell_profile') {
    return t('shellProfileSource')(ac.sourceFile || 'shell');
  }
  return t('unsetDefaultPolicy');
}

const TELEMETRY_QUERY_KEYS = [
  'conversationId',
  'scope',
  'treeMode',
  'recentWindowSize',
  'etag',
  'tab',
  'stepsLimit',
  'rev',
  'timeoutMs',
];

const SESSION_CACHE_PREFIX = 'agy_telemetry_swr_v1:';
const MAX_SESSION_CACHE_BYTES = 256 * 1024;
const textEncoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

export function buildTelemetryQueryParams(payload = {}) {
  const params = new URLSearchParams();
  if (!payload || typeof payload !== 'object') return params;

  for (const key of TELEMETRY_QUERY_KEYS) {
    const val = payload[key];
    if (val !== undefined && val !== null && val !== '') {
      params.set(key, String(val));
    }
  }

  if (payload.workspaceUris !== undefined && payload.workspaceUris !== null) {
    if (Array.isArray(payload.workspaceUris)) {
      if (payload.workspaceUris.length > 0) {
        params.set('workspaceUris', JSON.stringify(payload.workspaceUris));
      }
    } else if (String(payload.workspaceUris) !== '') {
      params.set('workspaceUris', String(payload.workspaceUris));
    }
  }

  return params;
}

function buildSessionCacheKey(convId, scope, treeMode) {
  return `${SESSION_CACHE_PREFIX}${convId || 'default'}:${scope || 'root'}:${treeMode || 'active_full'}`;
}

function measureByteLength(str) {
  if (textEncoder) return textEncoder.encode(str).length;
  return str.length * 2;
}

export function readCachedSessionSnapshot(convId, scope, treeMode) {
  try {
    const raw = window.sessionStorage.getItem(
      buildSessionCacheKey(convId, scope, treeMode)
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.unchanged === true) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeCachedSessionSnapshot(convId, scope, treeMode, data) {
  try {
    if (!data || typeof data !== 'object' || data.unchanged === true) return;
    const slim = { ...data };
    delete slim.globalTokenHistory;
    delete slim.globalConversations;
    delete slim.globalModelRegistry;
    const serialized = JSON.stringify(slim);
    if (measureByteLength(serialized) > MAX_SESSION_CACHE_BYTES) return;
    window.sessionStorage.setItem(
      buildSessionCacheKey(convId, scope, treeMode),
      serialized
    );
  } catch {
    // Ignore storage quota or serialization errors
  }
}

export function getSidecarSearchParams() {
  if (typeof window === 'undefined') return new URLSearchParams();
  const injected = window.__ANTIGRAVITY_SIDECAR_SEARCH__;
  const raw =
    typeof injected === 'string' && injected.length > 0
      ? injected
      : window.location?.search || '';
  if (!raw) return new URLSearchParams();
  return new URLSearchParams(raw.startsWith('?') ? raw : `?${raw}`);
}

export function getSidecarUiToken() {
  if (typeof window === 'undefined') return '';
  const cfgToken = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token;
  if (typeof cfgToken === 'string' && cfgToken.length > 0) return cfgToken;
  return getSidecarSearchParams().get('token') || '';
}

export function getSidecarInitialConversationId() {
  if (typeof window === 'undefined') return '';
  const paramConvId = getSidecarSearchParams().get('conversationId');
  if (paramConvId) return paramConvId;
  const cfgConvId = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.conversationId;
  if (typeof cfgConvId === 'string' && cfgConvId.length > 0) return cfgConvId;
  return window.sidecar?.conversationId || '';
}

export async function apiFetch(url, payload = {}, options = {}) {
  const query = buildTelemetryQueryParams(payload).toString();
  const getUrl = query ? `${url}?${query}` : url;
  const init = {
    method: 'GET',
    cache: 'no-store',
  };
  if (options && options.signal) {
    init.signal = options.signal;
  }

  const res =
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? await window.sidecar.fetch(getUrl, init)
      : await fetch(getUrl, init);

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || `HTTP ${res.status}`);
  }
  return res.json();
}
