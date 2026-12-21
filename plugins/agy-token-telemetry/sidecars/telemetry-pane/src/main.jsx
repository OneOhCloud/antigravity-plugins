/**
 * @fileoverview React 18 mounting entrypoint for AGY Token Telemetry UI.
 */

import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { apiFetch, buildTelemetryQueryParams } from './utils.js';

function startInitialPrefetch() {
  try {
    const urlParams = new URLSearchParams(window.location.search);
    let savedPrefs = {};
    try {
      savedPrefs = JSON.parse(
        localStorage.getItem('agy_telemetry_studio_v1') || '{}'
      );
    } catch {
      savedPrefs = {};
    }

    const conversationId =
      urlParams.get('conversationId') ||
      (window.sidecar && window.sidecar.conversationId) ||
      '';
    const scope = urlParams.get('scope') || 'root';
    const rawTreeMode =
      urlParams.get('treeMode') || savedPrefs.treeMode || 'active_full';
    const treeMode = rawTreeMode === 'live_1m' ? 'live_1m' : 'active_full';
    const workspaceUris = urlParams.getAll('workspaceUri').filter(Boolean);

    const sessionParams = {
      conversationId,
      scope,
      treeMode,
      recentWindowSize: 5,
      stepsLimit: 80,
    };
    if (workspaceUris.length > 0) {
      sessionParams.workspaceUris = workspaceUris;
    }
    const sessionKey = buildTelemetryQueryParams(sessionParams).toString();
    const sessionPromise = apiFetch('/api/telemetry/session', sessionParams);
    sessionPromise.catch(() => {});
    window.__AGY_INITIAL_SESSION_FETCH__ = {
      key: sessionKey,
      params: sessionParams,
      promise: sessionPromise,
    };

    const initialTabParam = urlParams.get('tab') || '';
    const initialPanelParam = urlParams.get('panel') || '';
    const openMenuParam = urlParams.get('openMenu') || '';
    const initialIsGlobal =
      initialPanelParam === 'global' ||
      initialTabParam === 'sessions' ||
      initialTabParam === 'models' ||
      initialTabParam === 'steps';

    if (initialIsGlobal || openMenuParam === 'globalConversation') {
      const globalTab = initialIsGlobal
        ? initialTabParam === 'steps'
          ? 'steps'
          : initialTabParam === 'models'
            ? 'models'
            : 'sessions'
        : 'sessions';
      const globalParams = {
        tab: globalTab,
        conversationId,
        scope,
      };
      if (workspaceUris.length > 0) {
        globalParams.workspaceUris = workspaceUris;
      }
      const globalKey = buildTelemetryQueryParams(globalParams).toString();
      const globalPromise = apiFetch('/api/telemetry/global', globalParams);
      globalPromise.catch(() => {});
      window.__AGY_INITIAL_GLOBAL_FETCH__ = {
        key: globalKey,
        tab: globalTab,
        promise: globalPromise,
      };
    }
  } catch {
    // Allow App mount to issue regular requests if prefetch setup fails
  }
}

startInitialPrefetch();

const rootEl = document.getElementById('root');
if (rootEl) {
  const root = createRoot(rootEl);
  root.render(<App />);
}
