/**
 * @fileoverview Global Panel -> Config & Steps tab (`#pane-steps`), styled
 * exclusively with Tailwind CSS utility classes on a single-color white canvas.
 */

import React, { memo } from 'react';
import {
  formatAutoCompactSource,
  formatStepSpan,
  getI18nBridge,
} from '../utils.js';

function areGlobalConfigStepsPropsEqual(prev, next) {
  return (
    prev.t === next.t &&
    prev.data?.runtimeEnv === next.data?.runtimeEnv &&
    prev.data?.contextWindowState === next.data?.contextWindowState &&
    prev.data?.stepRecords === next.data?.stepRecords
  );
}

export const GlobalConfigStepsPane = memo(function GlobalConfigStepsPane({
  data,
  t,
}) {
  const { fmtInt, fmtRate, fmtSec, fmtContextTokens } = getI18nBridge();
  const fmtCompact = t('fmtCompact');

  const env = data?.runtimeEnv || {};
  const ac = env.autoCompactOverride || {};
  const cwCfg = env.contextWindowConfig || {};
  const cwState = data?.contextWindowState || {};
  const maxCtx =
    cwState.singleAgentMaxContextTokens || cwState.maxContextTokens || 0;
  const maxOut =
    cwState.singleAgentPlannerMaxOutputTokens ||
    cwState.plannerMaxOutputTokens ||
    0;
  const acVal = ac.value ?? ac.envValue ?? null;

  const steps = (Array.isArray(data?.stepRecords) ? data.stepRecords : [])
    .slice()
    .reverse();

  return (
    <section
      className="flex-1 min-h-0 max-h-full flex flex-col gap-5 overflow-y-auto overflow-x-hidden pr-0.5"
      id="pane-steps"
    >
      <div className="shrink-0 grid grid-cols-2 gap-6 items-start">
        <div className="flex flex-col gap-2 min-w-0">
          <div className="flex items-baseline justify-between gap-2 shrink-0">
            <span className="text-[12px] font-semibold text-[#515154] tracking-[-0.01em] truncate">
              {t('stAutoCompactTitle')}
            </span>
            <span
              className="font-mono text-[10.5px] text-[#86868b] tabular-nums truncate"
              id="stDataSource"
            >
              AUTO_COMPACT
            </span>
          </div>
          <div
            className="font-mono text-[22px] font-bold text-[#1d1d1f] tracking-[-0.03em] leading-none tabular-nums"
            id="stAutoCompactVal"
          >
            {acVal !== null && acVal !== undefined
              ? String(acVal)
              : t('defaultOn')}
          </div>
          <div
            className="font-mono text-[11px] text-[#515154] tabular-nums truncate"
            id="stAutoCompactSrc"
          >
            {formatAutoCompactSource(ac, t)}
          </div>
        </div>

        <div className="flex flex-col gap-2 min-w-0">
          <div className="flex items-baseline justify-between gap-2 shrink-0">
            <span className="text-[12px] font-semibold text-[#515154] tracking-[-0.01em] truncate">
              {t('stContextWinTitle')}
            </span>
            <span className="font-mono text-[10.5px] text-[#86868b] tabular-nums truncate">
              contextWindow
            </span>
          </div>
          <div
            className="font-mono text-[26px] font-bold text-[#1d1d1f] tracking-[-0.03em] leading-none tabular-nums"
            id="stContextWinVal"
          >
            {maxCtx > 0
              ? fmtContextTokens(maxCtx)
              : cwCfg.configuredValue || t('defaultVal')}
          </div>
          <div
            className="font-mono text-[11px] text-[#515154] tabular-nums truncate"
            id="stPlannerMaxOut"
          >
            {t('fmtMaxStepOut')(
              maxOut > 0 ? fmtContextTokens(maxOut) : '-',
              cwCfg.configuredValue ? t('overridden') : t('notOverridden')
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-3 flex-1 min-h-[120px] max-h-full min-w-0">
        <div className="flex items-baseline justify-between gap-2 shrink-0">
          <span className="text-[12px] font-semibold text-[#515154] tracking-[-0.01em] truncate">
            {t('stStepsLogTitle')}
          </span>
          <span
            className="font-mono text-[10.5px] text-[#86868b] tabular-nums truncate"
            id="stStepsCount"
          >
            {t('fmtStepsCount')(fmtInt(steps.length))}
          </span>
        </div>
        <div className="relative flex-1 min-h-0 max-h-full">
          <div className="h-full overflow-y-auto overflow-x-hidden pb-5">
            <table className="w-full table-fixed border-collapse text-left tabular-nums">
              <thead>
                <tr>
                  <th className="w-[20%] sticky top-0 bg-white text-[10.5px] font-semibold text-[#86868b] pt-0.5 pr-1 pb-2 pl-0 whitespace-nowrap z-[1]">
                    {t('thStep')}
                  </th>
                  <th className="w-[36%] sticky top-0 bg-white text-[10.5px] font-semibold text-[#86868b] pt-0.5 pr-1 pb-2 pl-0 whitespace-nowrap z-[1]">
                    {t('thModelEndpoint')}
                  </th>
                  <th className="w-[19%] sticky top-0 bg-white text-[10.5px] font-semibold text-[#86868b] pt-0.5 pr-1.5 pb-2 pl-0.5 text-right whitespace-nowrap z-[1]">
                    {t('thOutputTtft')}
                  </th>
                  <th className="w-[25%] sticky top-0 bg-white text-[10.5px] font-semibold text-[#86868b] pt-0.5 pr-0 pb-2 pl-1.5 text-right whitespace-nowrap z-[1]">
                    {t('thE2EVelocity')}
                  </th>
                </tr>
              </thead>
              <tbody id="stStepsTableBody">
                {steps.slice(0, 40).map((s, idx) => {
                  const stepSpan = formatStepSpan(s);
                  const subShortId = String(s.trajectoryId || '').slice(0, 8);
                  const subBadge = s.isSubagent
                    ? `L${s.nestingDepth || 1} · ${subShortId}`
                    : '';
                  const retryLabel =
                    s.retryCount > 0 ? t('fmtRetryBadge')(s.retryCount) : '';
                  const stepSubText = [subBadge, retryLabel]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <tr
                      key={`${s.trajectoryId || 'root'}-${s.firstStepIndex}-${idx}`}
                    >
                      <td className="text-[10.5px] text-[#1d1d1f] py-2 pr-1 pl-0 align-top font-mono tabular-nums whitespace-nowrap">
                        <div className="truncate" title={stepSpan}>{stepSpan}</div>
                        <div
                          className="text-[#86868b] text-[10px] mt-0.5 truncate"
                          title={s.trajectoryDisplayTitle || s.agentRole || ''}
                        >
                          {stepSubText}
                        </div>
                      </td>
                      <td className="text-[10.5px] text-[#1d1d1f] py-2 pr-1 pl-0 align-top truncate">
                        <div className="truncate" title={s.modelDisplayName}>
                          <strong>{s.modelDisplayName}</strong>
                        </div>
                        <div
                          className="font-mono tabular-nums text-[#86868b] text-[9.5px] mt-0.5 truncate"
                          title={s.responseModel}
                        >
                          {s.responseModel}
                        </div>
                      </td>
                      <td className="text-[10.5px] text-[#1d1d1f] py-2 pr-1.5 pl-0.5 align-top text-right whitespace-nowrap font-mono tabular-nums">
                        <div>
                          <strong>{`${fmtCompact(s.outputTokens)} tok`}</strong>
                        </div>
                        <div className="text-[#86868b] text-[9.5px] mt-0.5">
                          {t('fmtTtftShort')(fmtSec(s.timeToFirstTokenSec))}
                        </div>
                      </td>
                      <td className="text-[10.5px] text-[#1d1d1f] py-2 pr-0 pl-1.5 align-top text-right whitespace-nowrap font-mono tabular-nums">
                        <div>
                          <strong>{`${fmtRate(s.e2eTokPerSec)} tok/s`}</strong>
                        </div>
                        <div className="text-[#86868b] text-[9.5px] mt-0.5">
                          {t('fmtThinkRespShort')(
                            fmtCompact(s.thinkingOutputTokens),
                            fmtCompact(s.responseOutputTokens)
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-white to-transparent" />
        </div>
      </div>
    </section>
  );
}, areGlobalConfigStepsPropsEqual);
