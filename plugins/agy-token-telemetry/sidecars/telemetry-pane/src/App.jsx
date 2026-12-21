/**
 * @fileoverview Root React 18 component for the AGY Token Telemetry Auxiliary
 * Pane. Styled exclusively with Tailwind CSS utility classes.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConversationDetailsPane } from './components/ConversationDetailsPane.jsx';
import { ConversationOverviewPane } from './components/ConversationOverviewPane.jsx';
import { GlobalConfigStepsPane } from './components/GlobalConfigStepsPane.jsx';
import { GlobalModelsPane } from './components/GlobalModelsPane.jsx';
import { GlobalSessionsPane } from './components/GlobalSessionsPane.jsx';
import { TopBar } from './components/TopBar.jsx';
import { VersionFooter } from './components/VersionFooter.jsx';
import {
  apiFetch,
  buildTelemetryQueryParams,
  createTranslator,
  getI18nBridge,
  readCachedSessionSnapshot,
  writeCachedSessionSnapshot,
} from './utils.js';

const STORAGE_KEY = 'agy_telemetry_studio_v1';
const DEFAULT_STEPS_LIMIT = 80;
const WAIT_TIMEOUT_MS = 12000;
const GLOBAL_MERGE_FIELDS = [
  'globalTokenHistory',
  'globalConversations',
  'globalModelRegistry',
  'runtimeEnv',
  'contextWindowState',
  'stepRecords',
];

function readSavedPrefs() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeSavedPref(patch) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readSavedPrefs(), ...patch }));
  } catch {
    // Ignore storage errors
  }
}

function normalizeGlobalTab(tab) {
  return tab === 'steps' || tab === 'models' ? tab : 'sessions';
}

function isDocumentVisible() {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function attachWorkspaceUris(params, uris) {
  if (Array.isArray(uris) && uris.length > 0) params.workspaceUris = uris;
  return params;
}

function mergeSessionIntoState(prev, data) {
  if (!prev) return data;
  return {
    ...prev,
    ...data,
    globalTokenHistory:
      data?.globalTokenHistory !== undefined ? data.globalTokenHistory : prev.globalTokenHistory,
    globalConversations:
      data?.globalConversations !== undefined ? data.globalConversations : prev.globalConversations,
    globalModelRegistry:
      data?.globalModelRegistry !== undefined ? data.globalModelRegistry : prev.globalModelRegistry,
  };
}

function mergeGlobalIntoState(prev, data) {
  const next = prev ? { ...prev } : {};
  for (const field of GLOBAL_MERGE_FIELDS) {
    if (data && data[field] !== undefined) next[field] = data[field];
  }
  return next;
}

export function App() {
  const { detectInitialLang, normalizeLangCode } = getI18nBridge();
  const savedPrefs = useMemo(() => readSavedPrefs(), []);
  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);

  const initialTabParam = urlParams.get('tab') || '';
  const initialPanelParam = urlParams.get('panel') || '';
  const openMenuParam = urlParams.get('openMenu') || '';
  const initialIsGlobal =
    initialPanelParam === 'global' ||
    initialTabParam === 'sessions' ||
    initialTabParam === 'models' ||
    initialTabParam === 'steps';

  const initialWorkspaceUris = useMemo(
    () => urlParams.getAll('workspaceUri').filter(Boolean),
    [urlParams]
  );
  const initialConvId = useMemo(
    () => urlParams.get('conversationId') || window.sidecar?.conversationId || '',
    [urlParams]
  );
  const initialScope = urlParams.get('scope') || 'root';
  const initialTreeMode = useMemo(() => {
    const raw = urlParams.get('treeMode') || savedPrefs.treeMode || 'active_full';
    return raw === 'live_1m' ? 'live_1m' : 'active_full';
  }, [urlParams, savedPrefs.treeMode]);

  const initialCachedSnapshot = useMemo(
    () => readCachedSessionSnapshot(initialConvId, initialScope, initialTreeMode),
    [initialConvId, initialScope, initialTreeMode]
  );

  const [activePanel, setActivePanel] = useState(initialIsGlobal ? 'global' : 'conversation');
  const [convTab, setConvTab] = useState(
    initialTabParam === 'details' || initialTabParam === 'tokens' ? 'details' : 'overview'
  );
  const [globalTab, setGlobalTab] = useState(normalizeGlobalTab(initialTabParam));
  const [selectedConversationId, setSelectedConversationId] = useState(initialConvId);
  const [selectedScope, setSelectedScope] = useState(initialScope);
  const [treeMode, setTreeMode] = useState(initialTreeMode);
  const [pollIntervalMs, setPollIntervalMs] = useState(() => {
    if (urlParams.get('poll') !== null) return Number(urlParams.get('poll'));
    return typeof savedPrefs.pollIntervalMs === 'number' ? savedPrefs.pollIntervalMs : 5000;
  });
  const [lang, setLang] = useState(() => detectInitialLang(savedPrefs.lang, urlParams.get('lang')));
  const [userExplicitLang, setUserExplicitLang] = useState(
    Boolean(urlParams.get('lang') || savedPrefs.lang)
  );
  const [telemetry, setTelemetry] = useState(initialCachedSnapshot);
  const [fetchError, setFetchError] = useState(false);
  const [isVisible, setIsVisible] = useState(isDocumentVisible);

  const isMountedRef = useRef(true);
  const sessionInFlightRef = useRef(false);
  const sessionReqGenRef = useRef(0);
  const globalReqGenByTabRef = useRef({ sessions: 0, models: 0, steps: 0 });
  const revRef = useRef(Number(initialCachedSnapshot?.rev || 0));
  const sessionEtagRef = useRef('');
  const globalEtagByTabRef = useRef({ sessions: '', models: '', steps: '' });
  const hasGlobalConversationsRef = useRef(false);
  const skipNextGlobalTabFetchRef = useRef('');
  const lastRefreshAtRef = useRef(0);
  const waitFallbackRef = useRef(false);

  const selectedConvRef = useRef(selectedConversationId);
  const selectedScopeRef = useRef(selectedScope);
  const treeModeRef = useRef(treeMode);
  const workspaceUrisRef = useRef(initialWorkspaceUris);
  const allowCrossWorkspaceRef = useRef(false);
  const hasExplicitInitialConvRef = useRef(Boolean(initialConvId));
  const activePanelRef = useRef(activePanel);
  const globalTabRef = useRef(globalTab);
  const langRef = useRef(lang);
  const userExplicitLangRef = useRef(userExplicitLang);
  const telemetryRef = useRef(telemetry);

  selectedConvRef.current = selectedConversationId;
  selectedScopeRef.current = selectedScope;
  treeModeRef.current = treeMode;
  activePanelRef.current = activePanel;
  globalTabRef.current = globalTab;
  langRef.current = lang;
  userExplicitLangRef.current = userExplicitLang;
  telemetryRef.current = telemetry;

  const t = useMemo(() => createTranslator(lang), [lang]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const applyThemeLocale = useCallback(
    (data) => {
      if (!data?.themePrefs || userExplicitLangRef.current) return;
      const prefLang = normalizeLangCode(data.themePrefs.lang);
      const targetLang = prefLang || normalizeLangCode(data.runtimeEnv?.hostLocale);
      if (targetLang && targetLang !== langRef.current) {
        setLang(targetLang);
        if (prefLang) {
          userExplicitLangRef.current = true;
          setUserExplicitLang(true);
        }
      }
    },
    [normalizeLangCode]
  );

  const refreshSession = useCallback(
    async ({
      conversationId,
      scope,
      workspaceUris,
      treeMode: nextTreeMode,
      skipEtag = false,
      prefetchedPromise = null,
    } = {}) => {
      const targetId = conversationId !== undefined ? conversationId : selectedConvRef.current;
      const targetScope = scope !== undefined ? scope : selectedScopeRef.current;
      const targetWsUris = workspaceUris !== undefined ? workspaceUris : workspaceUrisRef.current;
      const targetTreeMode = nextTreeMode !== undefined ? nextTreeMode : treeModeRef.current;
      const reqGen = ++sessionReqGenRef.current;
      sessionInFlightRef.current = true;
      lastRefreshAtRef.current = Date.now();

      try {
        const queryParams = attachWorkspaceUris(
          {
            conversationId: targetId,
            scope: targetScope,
            treeMode: targetTreeMode,
            recentWindowSize: 5,
            stepsLimit: DEFAULT_STEPS_LIMIT,
          },
          targetWsUris
        );
        if (!skipEtag && !prefetchedPromise && sessionEtagRef.current) {
          queryParams.etag = sessionEtagRef.current;
        }

        let data = prefetchedPromise
          ? await prefetchedPromise
          : await apiFetch('/api/telemetry/session', queryParams);
        if (!isMountedRef.current || reqGen !== sessionReqGenRef.current) return null;

        if (
          targetScope === 'tree' &&
          targetTreeMode !== 'live_1m' &&
          urlParams.get('scope') !== 'tree' &&
          !data?.unchanged &&
          (data?.sessionHierarchy?.subagentCount || 0) > 0 &&
          (data?.sessionHierarchy?.activeTreeTotals?.activeNodeCount || 0) === 0
        ) {
          const fallbackParams = { ...queryParams, scope: 'tree_all' };
          delete fallbackParams.etag;
          data = await apiFetch('/api/telemetry/session', fallbackParams);
          if (!isMountedRef.current || reqGen !== sessionReqGenRef.current) return null;
        }

        setFetchError(false);
        if (data?.unchanged === true) {
          if (typeof data.rev === 'number') revRef.current = data.rev;
          if (data.etag) sessionEtagRef.current = data.etag;
          setTelemetry((prev) =>
            prev
              ? {
                  ...prev,
                  systemMetrics: data.systemMetrics || prev.systemMetrics,
                  collectedAt: data.collectedAt || prev.collectedAt,
                  rev: data.rev ?? prev.rev,
                  etag: data.etag || prev.etag,
                }
              : prev
          );
          return data;
        }

        if (typeof data?.rev === 'number') revRef.current = data.rev;
        sessionEtagRef.current = data?.etag || '';
        writeCachedSessionSnapshot(targetId, targetScope, targetTreeMode, data);
        if (data?.conversationId && data.conversationId !== targetId) {
          writeCachedSessionSnapshot(
            data.conversationId,
            data.activeScope || targetScope,
            data.treeMode || targetTreeMode,
            data
          );
        }

        setTelemetry((prev) => mergeSessionIntoState(prev, data));
        if (data?.conversationId) {
          selectedConvRef.current = data.conversationId;
          setSelectedConversationId(data.conversationId);
        }
        if (data?.activeScope) {
          selectedScopeRef.current = data.activeScope;
          setSelectedScope(data.activeScope);
        }
        applyThemeLocale(data);
        return data;
      } catch {
        if (isMountedRef.current && reqGen === sessionReqGenRef.current) setFetchError(true);
        return null;
      } finally {
        if (reqGen === sessionReqGenRef.current) sessionInFlightRef.current = false;
      }
    },
    [applyThemeLocale, urlParams]
  );

  const refreshGlobal = useCallback(
    async (
      targetTab,
      {
        conversationId,
        scope,
        workspaceUris,
        skipEtag = false,
        force = false,
        prefetchedPromise = null,
      } = {}
    ) => {
      if (!force && activePanelRef.current !== 'global') return null;
      const normalizedTab = normalizeGlobalTab(targetTab);
      const reqGen = ++globalReqGenByTabRef.current[normalizedTab];

      try {
        const queryParams = attachWorkspaceUris(
          {
            tab: normalizedTab,
            conversationId:
              conversationId !== undefined ? conversationId : selectedConvRef.current,
            scope: scope !== undefined ? scope : selectedScopeRef.current,
          },
          workspaceUris !== undefined ? workspaceUris : workspaceUrisRef.current
        );
        const prevEtag = globalEtagByTabRef.current[normalizedTab];
        if (!skipEtag && !prefetchedPromise && prevEtag) queryParams.etag = prevEtag;

        const data = prefetchedPromise
          ? await prefetchedPromise
          : await apiFetch('/api/telemetry/global', queryParams);
        if (!isMountedRef.current || reqGen !== globalReqGenByTabRef.current[normalizedTab]) {
          return null;
        }
        if (data?.etag) globalEtagByTabRef.current[normalizedTab] = data.etag;
        if (data?.unchanged === true) return data;
        if (Array.isArray(data?.globalConversations)) hasGlobalConversationsRef.current = true;
        setTelemetry((prev) => mergeGlobalIntoState(prev, data));
        return data;
      } catch {
        return null;
      }
    },
    []
  );

  const syncActivePanels = useCallback(() => {
    refreshSession();
    if (activePanelRef.current === 'global') refreshGlobal(globalTabRef.current);
  }, [refreshSession, refreshGlobal]);

  useEffect(() => {
    let cancelled = false;
    const expectedSessionKey = buildTelemetryQueryParams(
      attachWorkspaceUris(
        {
          conversationId: initialConvId,
          scope: initialScope,
          treeMode: initialTreeMode,
          recentWindowSize: 5,
          stepsLimit: DEFAULT_STEPS_LIMIT,
        },
        initialWorkspaceUris
      )
    ).toString();
    const initialSessionPrefetch = window.__AGY_INITIAL_SESSION_FETCH__;
    window.__AGY_INITIAL_SESSION_FETCH__ = null;

    refreshSession({
      conversationId: initialConvId,
      scope: initialScope,
      workspaceUris: initialWorkspaceUris,
      treeMode: initialTreeMode,
      skipEtag: true,
      prefetchedPromise:
        initialSessionPrefetch?.key === expectedSessionKey ? initialSessionPrefetch.promise : null,
    });

    const initialGlobalPrefetch = window.__AGY_INITIAL_GLOBAL_FETCH__;
    window.__AGY_INITIAL_GLOBAL_FETCH__ = null;
    if (initialGlobalPrefetch && (initialIsGlobal || openMenuParam === 'globalConversation')) {
      const expectedGlobalKey = buildTelemetryQueryParams(
        attachWorkspaceUris(
          { tab: initialGlobalPrefetch.tab, conversationId: initialConvId, scope: initialScope },
          initialWorkspaceUris
        )
      ).toString();
      const matchingGlobalPromise =
        initialGlobalPrefetch.key === expectedGlobalKey ? initialGlobalPrefetch.promise : null;
      if (matchingGlobalPromise && initialIsGlobal) {
        skipNextGlobalTabFetchRef.current = initialGlobalPrefetch.tab;
      }
      refreshGlobal(initialGlobalPrefetch.tab, {
        conversationId: initialConvId,
        scope: initialScope,
        workspaceUris: initialWorkspaceUris,
        skipEtag: true,
        force: true,
        prefetchedPromise: matchingGlobalPromise,
      });
    }

    if (
      workspaceUrisRef.current.length === 0 &&
      typeof window.sidecar?.getWorkspaceUris === 'function' &&
      window.parent !== window
    ) {
      Promise.resolve()
        .then(() => window.sidecar.getWorkspaceUris())
        .then((resolvedUris) => {
          if (cancelled || !Array.isArray(resolvedUris) || resolvedUris.length === 0) return;
          const prevKey = workspaceUrisRef.current.join('|');
          const nextKey = resolvedUris.join('|');
          if (prevKey !== nextKey || !selectedConvRef.current) {
            workspaceUrisRef.current = resolvedUris;
            const nextConvId =
              !hasExplicitInitialConvRef.current && !allowCrossWorkspaceRef.current
                ? ''
                : selectedConvRef.current;
            refreshSession({
              conversationId: nextConvId,
              scope: nextConvId ? selectedScopeRef.current : 'root',
              workspaceUris: resolvedUris,
              treeMode: treeModeRef.current,
              skipEtag: true,
            });
            if (activePanelRef.current === 'global') {
              refreshGlobal(globalTabRef.current, { workspaceUris: resolvedUris, skipEtag: true });
            }
          }
        })
        .catch(() => {
          // Ignore workspace bridge errors on non-blocking initial lookup
        });
    }

    const unsubscribe =
      typeof window.sidecar?.onWorkspaceChange === 'function'
        ? window.sidecar.onWorkspaceChange((nextUris) => {
            if (!Array.isArray(nextUris) || nextUris.length === 0) return;
            if (workspaceUrisRef.current.join('|') === nextUris.join('|')) return;
            allowCrossWorkspaceRef.current = false;
            hasExplicitInitialConvRef.current = false;
            workspaceUrisRef.current = nextUris;
            selectedConvRef.current = '';
            selectedScopeRef.current = 'root';
            sessionEtagRef.current = '';
            globalEtagByTabRef.current = { sessions: '', models: '', steps: '' };
            setSelectedConversationId('');
            setSelectedScope('root');
            refreshSession({
              conversationId: '',
              scope: 'root',
              workspaceUris: nextUris,
              skipEtag: true,
            });
            if (activePanelRef.current === 'global') {
              refreshGlobal(globalTabRef.current, {
                conversationId: '',
                scope: 'root',
                workspaceUris: nextUris,
                skipEtag: true,
              });
            }
          })
        : () => {};

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [
    initialConvId,
    initialScope,
    initialTreeMode,
    initialWorkspaceUris,
    initialIsGlobal,
    openMenuParam,
    refreshSession,
    refreshGlobal,
  ]);

  useEffect(() => {
    if (activePanel !== 'global') return;
    if (skipNextGlobalTabFetchRef.current === globalTab) {
      skipNextGlobalTabFetchRef.current = '';
    } else {
      refreshGlobal(globalTab);
    }
    if (globalTab !== 'sessions' && !hasGlobalConversationsRef.current) {
      refreshGlobal('sessions');
    }
  }, [activePanel, globalTab, refreshGlobal]);

  useEffect(() => {
    const onVisibility = () => {
      const visible = isDocumentVisible();
      setIsVisible(visible);
      if (visible) syncActivePanels();
    };
    const onFocus = () => {
      if (isDocumentVisible()) syncActivePanels();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [syncActivePanels]);

  useEffect(() => {
    if (!pollIntervalMs || pollIntervalMs <= 0 || !isVisible) return undefined;
    let stopped = false;
    let activeController = null;
    let retryTimer = null;
    let fallbackTimer = null;

    const sleep = (ms) =>
      new Promise((resolve) => {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          resolve();
        }, ms);
      });

    const startFallbackInterval = () => {
      if (fallbackTimer || stopped) return;
      fallbackTimer = setInterval(() => {
        if (!sessionInFlightRef.current) refreshSession();
        if (activePanelRef.current === 'global') refreshGlobal(globalTabRef.current);
      }, pollIntervalMs);
    };

    const periodicTimer = setInterval(() => {
      if (!sessionInFlightRef.current) refreshSession();
    }, pollIntervalMs >= 5000 ? pollIntervalMs : 5000);

    if (waitFallbackRef.current) {
      startFallbackInterval();
    } else {
      (async () => {
        const minGapMs = Math.max(500, Math.min(pollIntervalMs, 1000));
        while (!stopped && !waitFallbackRef.current) {
          const startedAt = Date.now();
          activeController = new AbortController();
          try {
            const waitRes = await apiFetch(
              '/api/telemetry/wait',
              { conversationId: selectedConvRef.current, rev: revRef.current, timeoutMs: WAIT_TIMEOUT_MS },
              { signal: activeController.signal }
            );
            if (stopped || activeController.signal.aborted) break;
            if (waitRes?.changed) {
              const elapsed = Date.now() - lastRefreshAtRef.current;
              if (elapsed < minGapMs) await sleep(minGapMs - elapsed);
              if (stopped) break;
              await refreshSession();
              if (!stopped && activePanelRef.current === 'global') {
                await refreshGlobal(globalTabRef.current);
              }
              if (typeof waitRes.rev === 'number' && waitRes.rev > revRef.current) {
                revRef.current = waitRes.rev;
              }
            } else if (Date.now() - startedAt < 100) {
              await sleep(minGapMs);
            }
          } catch (err) {
            if (stopped || activeController.signal.aborted || err?.name === 'AbortError') break;
            waitFallbackRef.current = true;
            startFallbackInterval();
            break;
          }
        }
      })();
    }

    return () => {
      stopped = true;
      if (activeController) activeController.abort();
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(periodicTimer);
      if (fallbackTimer) clearInterval(fallbackTimer);
    };
  }, [pollIntervalMs, isVisible, refreshSession, refreshGlobal]);

  const handleChangePollInterval = useCallback((nextPollMs) => {
    setPollIntervalMs(nextPollMs);
    writeSavedPref({ pollIntervalMs: nextPollMs });
  }, []);

  const handleToggleLang = useCallback(() => {
    const nextLang = lang === 'zh-CN' ? 'en' : 'zh-CN';
    setLang(nextLang);
    userExplicitLangRef.current = true;
    setUserExplicitLang(true);
    writeSavedPref({ lang: nextLang });
    const themeUrl = `/api/theme?lang=${encodeURIComponent(nextLang)}`;
    const req =
      typeof window.sidecar?.fetch === 'function'
        ? window.sidecar.fetch(themeUrl, { method: 'GET', cache: 'no-store' })
        : fetch(themeUrl, { cache: 'no-store' });
    req.catch(() => {});
  }, [lang]);

  const handleSelectConversation = useCallback(
    (nextConvId) => {
      allowCrossWorkspaceRef.current = activePanelRef.current === 'global';
      hasExplicitInitialConvRef.current = true;
      selectedConvRef.current = nextConvId;
      selectedScopeRef.current = 'root';
      setSelectedConversationId(nextConvId);
      setSelectedScope('root');
      refreshSession({ conversationId: nextConvId, scope: 'root', skipEtag: true });
    },
    [refreshSession]
  );

  const handleSelectScope = useCallback(
    (nextScope) => {
      const normalized = nextScope || 'root';
      selectedScopeRef.current = normalized;
      setSelectedScope(normalized);
      refreshSession({ conversationId: selectedConvRef.current, scope: normalized, skipEtag: true });
    },
    [refreshSession]
  );

  const handleChangeTreeMode = useCallback(
    (nextMode) => {
      const normalized = nextMode === 'live_1m' ? 'live_1m' : 'active_full';
      setTreeMode(normalized);
      treeModeRef.current = normalized;
      writeSavedPref({ treeMode: normalized });
      refreshSession({
        conversationId: selectedConvRef.current,
        scope: selectedScopeRef.current,
        workspaceUris: workspaceUrisRef.current,
        treeMode: normalized,
        skipEtag: true,
      });
    },
    [refreshSession]
  );

  const handleSelectPanel = useCallback(
    (nextPanel) => {
      activePanelRef.current = nextPanel;
      setActivePanel(nextPanel);
      const current = telemetryRef.current;
      if (nextPanel === 'conversation' && current && !allowCrossWorkspaceRef.current) {
        const wsConvs = Array.isArray(current.availableConversations)
          ? current.availableConversations
          : [];
        if (wsConvs.length > 0 && !wsConvs.some((c) => c.conversationId === selectedConvRef.current)) {
          const fallbackId = wsConvs[0].conversationId;
          selectedConvRef.current = fallbackId;
          selectedScopeRef.current = 'root';
          setSelectedConversationId(fallbackId);
          setSelectedScope('root');
          refreshSession({
            conversationId: fallbackId,
            scope: 'root',
            workspaceUris: workspaceUrisRef.current,
            skipEtag: true,
          });
        }
      }
    },
    [refreshSession]
  );

  const handleSelectTab = useCallback((tabId) => {
    if (activePanelRef.current === 'conversation') {
      setConvTab(tabId);
    } else {
      globalTabRef.current = tabId;
      setGlobalTab(tabId);
    }
  }, []);

  const handleManualRefresh = useCallback(() => {
    refreshSession({
      conversationId: selectedConvRef.current,
      scope: selectedScopeRef.current,
      workspaceUris: workspaceUrisRef.current,
      skipEtag: true,
    });
    if (activePanelRef.current === 'global') {
      refreshGlobal(globalTabRef.current, { skipEtag: true });
    }
  }, [refreshSession, refreshGlobal]);

  const statusTimestamp = useMemo(() => {
    if (fetchError) return t('retry');
    if (!telemetry?.collectedAt) return t('refresh');
    return new Date(telemetry.collectedAt).toLocaleTimeString(
      lang === 'zh-CN' ? 'zh-CN' : 'en-US',
      { hour12: false }
    );
  }, [fetchError, telemetry?.collectedAt, lang, t]);

  const activeTab = activePanel === 'conversation' ? convTab : globalTab;

  return (
    <div
      id="appShell"
      className="h-screen max-h-screen w-full max-w-[560px] min-w-0 mx-auto py-3 px-3.5 sm:py-3.5 sm:px-4 flex flex-col gap-3.5 overflow-hidden bg-white text-[#1d1d1f] font-sans text-[13px] leading-[1.45] antialiased"
    >
      <TopBar
        t={t}
        lang={lang}
        activePanel={activePanel}
        onSelectPanel={handleSelectPanel}
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        telemetry={telemetry}
        selectedConversationId={selectedConversationId}
        onSelectConversation={handleSelectConversation}
        selectedScope={selectedScope}
        onSelectScope={handleSelectScope}
        treeMode={treeMode}
        onChangeTreeMode={handleChangeTreeMode}
        pollIntervalMs={pollIntervalMs}
        onChangePollInterval={handleChangePollInterval}
        onToggleLang={handleToggleLang}
        onRefresh={handleManualRefresh}
        statusTimestamp={statusTimestamp}
        openMenu={openMenuParam}
      />

      <main className="flex-1 min-h-0 max-h-full flex flex-col overflow-hidden relative z-[1]">
        {activePanel === 'conversation' ? (
          convTab === 'details' ? (
            <ConversationDetailsPane data={telemetry} t={t} />
          ) : (
            <ConversationOverviewPane data={telemetry} t={t} />
          )
        ) : globalTab === 'steps' ? (
          <GlobalConfigStepsPane data={telemetry} t={t} />
        ) : globalTab === 'models' ? (
          <GlobalModelsPane data={telemetry} t={t} />
        ) : (
          <GlobalSessionsPane
            data={telemetry}
            t={t}
            lang={lang}
            initialGranularity={urlParams.get('granularity') || 'day'}
            selectedConversationId={selectedConversationId}
            onSelectConversation={handleSelectConversation}
          />
        )}
      </main>

      <VersionFooter
        t={t}
        mockCurrentVersion={urlParams.get('mockCurrentVersion') || ''}
        autoCheck={urlParams.get('autoCheck') !== '0'}
      />
    </div>
  );
}
