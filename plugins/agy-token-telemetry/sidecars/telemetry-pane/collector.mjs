/**
 * @fileoverview Thin compatibility facade re-exporting telemetry collection,
 * aggregation, discovery, and storage helpers for callers and tests.
 */

import { homedir } from 'node:os';
import { collectGlobalTokenHistory } from './history_aggregator.mjs';
import { collectHostSystemMetrics } from './host_metrics.mjs';
import {
  getGlobalModelRegistrySnapshot,
  syncIndexForHome,
} from './index_store.mjs';
import {
  collectRuntimeEnvironment,
  detectHostLocale,
} from './runtime_env.mjs';
import {
  listAvailableConversations,
  resolveConversationLifecycleStatus,
  resolveWorkspaceScopedConversations,
} from './session_tree.mjs';
import {
  callLanguageServerRpc,
  readGeneratorMetadataFromSqlite,
} from './sqlite_engine.mjs';
import { getFullLegacySnapshot } from './telemetry_store.mjs';
import {
  computeThroughputWindowSummary,
  sumThroughputWindowSummaries,
} from './throughput_aggregator.mjs';

const DEFAULT_GLOBAL_CONVERSATION_LIMIT = 500;

export {
  callLanguageServerRpc,
  collectGlobalTokenHistory,
  collectHostSystemMetrics,
  collectRuntimeEnvironment,
  computeThroughputWindowSummary,
  detectHostLocale,
  listAvailableConversations,
  readGeneratorMetadataFromSqlite,
  resolveConversationLifecycleStatus,
  resolveWorkspaceScopedConversations,
  sumThroughputWindowSummaries,
};

export function collectGlobalModelRegistry({
  homeDirPath = homedir(),
  maxConversations = DEFAULT_GLOBAL_CONVERSATION_LIMIT,
  modelCatalog = null,
} = {}) {
  syncIndexForHome({ homeDirPath, maxNewScans: maxConversations });
  return getGlobalModelRegistrySnapshot({
    homeDirPath,
    maxConversations,
    modelCatalog,
  });
}

export async function collectConversationTelemetry(conversationId, options = {}) {
  return getFullLegacySnapshot(conversationId, options);
}
