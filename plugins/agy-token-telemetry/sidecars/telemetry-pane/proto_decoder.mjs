/**
 * @fileoverview Zero-dependency, allocation-minimal Protobuf wire decoder and
 * canonical normalizer for Antigravity metadata records stored in SQLite or
 * returned by Connect RPCs.
 */

const UTF8_DECODER = new TextDecoder('utf-8');
const EMPTY_BYTES = new Uint8Array(0);
const RETAINED_CUSTOM_KEYS = new Set(['model_enum', 'last_step_index', 'cascade_id', 'root_cascade_id', 'request_id']);

const API_PROVIDER_ENUM_MAP = Object.freeze({
  0: 'API_PROVIDER_UNSPECIFIED',
  1: 'API_PROVIDER_INTERNAL',
  3: 'API_PROVIDER_GOOGLE_VERTEX',
  24: 'API_PROVIDER_GOOGLE_GEMINI',
  26: 'API_PROVIDER_ANTHROPIC_VERTEX',
  30: 'API_PROVIDER_GOOGLE_EVERGREEN',
  31: 'API_PROVIDER_OPENAI_VERTEX',
  32: 'API_PROVIDER_OPENAI_RESPONSES_VERTEX',
});

const emptyHierarchy = () => ({
  parentConversationId: '', rootConversationId: '', nestingDepth: 0,
  agentName: '', agentRole: '', projectId: '', workspaceUris: [],
});

function toBytes(input) {
  if (!input) return EMPTY_BYTES;
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return typeof input === 'string' && input.length > 0 ? Buffer.from(input, 'hex') : EMPTY_BYTES;
}

const decodeUtf8 = (buf, s, e) => (s < e ? UTF8_DECODER.decode(buf.subarray(s, e)) : '');

function readVarint(buf, startPos, end) {
  let val = 0;
  let mult = 1;
  let pos = startPos;
  for (let i = 0; i < 7 && pos < end; i += 1) {
    const b = buf[pos++];
    val += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return { value: val, nextPos: pos };
    mult *= 128;
  }
  if (pos >= end) return { value: 0, nextPos: -1 };
  let result = 0n;
  let shift = 0n;
  pos = startPos;
  while (pos < end) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: Number(result > 0x7fffffffffffffffn ? BigInt.asIntN(64, result) : result), nextPos: pos };
    }
    shift += 7n;
    if (shift > 70n) return { value: 0, nextPos: -1 };
  }
  return { value: 0, nextPos: -1 };
}

function readLenSpan(buf, pos, end) {
  const len = readVarint(buf, pos, end);
  if (len.nextPos < 0 || len.value < 0) return null;
  const valEnd = len.nextPos + len.value;
  return valEnd <= end ? { valStart: len.nextPos, valEnd } : null;
}

function skipWireField(buf, wt, pos, end) {
  if (wt === 0) {
    for (let i = 0; i < 10 && pos < end; i += 1) {
      if ((buf[pos++] & 0x80) === 0) return pos;
    }
    return -1;
  }
  if (wt === 1) return pos + 8 <= end ? pos + 8 : -1;
  if (wt === 2) {
    let len = 0;
    let mult = 1;
    for (let i = 0; i < 7 && pos < end; i += 1) {
      const b = buf[pos++];
      len += (b & 0x7f) * mult;
      if ((b & 0x80) === 0) return pos + len <= end ? pos + len : -1;
      mult *= 128;
    }
    return -1;
  }
  return wt === 5 && pos + 4 <= end ? pos + 4 : -1;
}

function forEachField(buf, start, end, onField) {
  let pos = start;
  while (pos >= 0 && pos < end) {
    const t = readVarint(buf, pos, end);
    if (t.nextPos < 0) break;
    pos = t.nextPos;
    const tag = Math.floor(t.value / 8);
    const wt = t.value & 7;
    if (tag <= 0) break;
    if (wt === 0) {
      const v = readVarint(buf, pos, end);
      if (v.nextPos < 0) break;
      pos = v.nextPos;
      onField(tag, wt, v.value, 0);
    } else if (wt === 2) {
      const span = readLenSpan(buf, pos, end);
      if (!span) break;
      onField(tag, wt, span.valStart, span.valEnd);
      pos = span.valEnd;
    } else {
      pos = skipWireField(buf, wt, pos, end);
    }
  }
}

function lookupCatalog(catalog, { modelEnumInt, modelEnum, modelDisplayName, responseModel }) {
  if (!catalog) return null;
  const concreteEnum = modelEnum && modelEnum !== 'MODEL_UNSPECIFIED' ? modelEnum : '';
  return (
    (modelEnumInt && catalog.byEnumInt?.get(modelEnumInt)) ||
    (concreteEnum && catalog.byEnum?.get(concreteEnum)) ||
    (responseModel && catalog.byModelId?.get(responseModel)) ||
    (modelDisplayName && catalog.byLabel?.get(modelDisplayName)) ||
    null
  );
}

function resolveModelEnumFromInt(modelEnumInt, modelCatalog = null) {
  if (!modelEnumInt) return '';
  const hit = modelCatalog?.byEnumInt?.get(modelEnumInt);
  if (hit?.modelEnum) return hit.modelEnum;
  return modelEnumInt >= 1000 && modelEnumInt < 10000
    ? `MODEL_PLACEHOLDER_M${modelEnumInt - 1000}`
    : `MODEL_ENUM_${modelEnumInt}`;
}

function readSecondsNanos(buf, start, end) {
  let seconds = 0;
  let nanos = 0;
  forEachField(buf, start, end, (tag, wt, a) => {
    if (wt === 0 && tag === 1) seconds = a;
    else if (wt === 0 && tag === 2) nanos = a;
  });
  return { seconds, nanos };
}

const decodeDurationSec = (buf, s, e) => { const { seconds, nanos } = readSecondsNanos(buf, s, e); return Math.max(0, seconds + nanos / 1e9); };
const decodeTimestampIso = (buf, s, e) => { const { seconds, nanos } = readSecondsNanos(buf, s, e); return seconds > 0 ? new Date(seconds * 1000 + Math.round(nanos / 1e6)).toISOString() : ''; };

function decodeModelUsageStats(buf, start, end) {
  const usage = {
    modelEnumInt: 0, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
    apiProviderEnumInt: 0, apiProvider: '', messageId: '', thinkingOutputTokens: 0, responseOutputTokens: 0, responseId: '',
  };
  forEachField(buf, start, end, (tag, wt, a, b) => {
    if (wt === 0) {
      const n = Math.max(0, a);
      if (tag === 1) usage.modelEnumInt = n;
      else if (tag === 2) usage.inputTokens = n;
      else if (tag === 3) usage.outputTokens = n;
      else if (tag === 4) usage.cacheWriteTokens = n;
      else if (tag === 5) usage.cacheReadTokens = n;
      else if (tag === 6) { usage.apiProviderEnumInt = n; usage.apiProvider = API_PROVIDER_ENUM_MAP[n] || `API_PROVIDER_${n}`; }
      else if (tag === 9) usage.thinkingOutputTokens = n;
      else if (tag === 10) usage.responseOutputTokens = n;
    } else if (wt === 2 && tag === 7) usage.messageId = decodeUtf8(buf, a, b);
    else if (wt === 2 && tag === 11) usage.responseId = decodeUtf8(buf, a, b);
  });
  return usage;
}

function decodeContextWindowMetadata(buf, start, end) {
  const ctx = { estimatedTokensUsed: 0, maxContextTokens: 0, totalBreakdownTokens: 0, groups: [] };
  forEachField(buf, start, end, (tag, wt, a, b) => {
    if (wt === 0 && tag === 1) ctx.estimatedTokensUsed = Math.max(0, a);
    else if (wt === 0 && tag === 4) ctx.maxContextTokens = Math.max(0, a);
    else if (wt === 2 && tag === 3) {
      forEachField(buf, a, b, (bTag, bWt, ba, bb) => {
        if (bWt === 0 && bTag === 2) ctx.totalBreakdownTokens = Math.max(0, ba);
        else if (bWt === 2 && bTag === 1) {
          let name = ''; let numTokens = null; let fallbackTag2 = 0;
          forEachField(buf, ba, bb, (gTag, gWt, ga, gb) => {
            if (gWt === 2 && gTag === 1) name = decodeUtf8(buf, ga, gb);
            else if (gWt === 0 && gTag === 4) numTokens = Math.max(0, ga);
            else if (gWt === 0 && gTag === 2) fallbackTag2 = Math.max(0, ga);
          });
          if (name) ctx.groups.push({ name, totalTokens: numTokens !== null ? numTokens : fallbackTag2 });
        }
      });
    }
  });
  return ctx;
}

function decodeChatStartMetadata(buf, start, end) {
  let createdAt = ''; let checkpointIndex = -1; let contextWindowMetadata = null;
  forEachField(buf, start, end, (tag, wt, a, b) => {
    if (wt === 0 && tag === 2) checkpointIndex = a;
    else if (wt === 2 && tag === 4) createdAt = decodeTimestampIso(buf, a, b);
    else if (wt === 2 && tag === 10) contextWindowMetadata = decodeContextWindowMetadata(buf, a, b);
  });
  return { createdAt, checkpointIndex, contextWindowMetadata };
}

function decodeRetainedMapEntry(buf, start, end, out) {
  let key = ''; let value = ''; let rejected = false;
  forEachField(buf, start, end, (tag, wt, a, b) => {
    if (rejected || wt !== 2) return;
    if (tag === 1) { key = decodeUtf8(buf, a, b); if (!RETAINED_CUSTOM_KEYS.has(key)) rejected = true; }
    else if (tag === 2) value = decodeUtf8(buf, a, b);
  });
  if (!rejected && key && RETAINED_CUSTOM_KEYS.has(key)) out[key] = value;
}

function decodeChatModelMetadataHot(buf, start, end, modelCatalog) {
  let modelEnumInt = 0; let usage = null; let chatStartMetadata = null;
  let timeToFirstTokenSec = 0; let streamingDurationSec = 0; let retryCount = 0;
  let responseModel = ''; let responseModelFull = ''; let modelDisplayName = ''; const customMetadata = {};
  let pos = start;
  while (pos >= 0 && pos < end) {
    const t = readVarint(buf, pos, end);
    if (t.nextPos < 0) break;
    pos = t.nextPos;
    const tag = Math.floor(t.value / 8);
    const wt = t.value & 7;
    if (tag <= 0) break;
    if (tag === 1 || tag === 2 || tag === 8 || tag === 10) { pos = skipWireField(buf, wt, pos, end); continue; }
    if (tag === 3 && wt === 0) {
      const v = readVarint(buf, pos, end);
      if (v.nextPos < 0) break;
      modelEnumInt = v.value; pos = v.nextPos;
    } else if (tag === 17 && wt === 2) {
      retryCount += 1; pos = skipWireField(buf, wt, pos, end);
    } else if (wt === 2) {
      const span = readLenSpan(buf, pos, end);
      if (!span) break;
      const { valStart: a, valEnd: b } = span;
      if (tag === 4) usage = decodeModelUsageStats(buf, a, b);
      else if (tag === 9) chatStartMetadata = decodeChatStartMetadata(buf, a, b);
      else if (tag === 11) timeToFirstTokenSec = decodeDurationSec(buf, a, b);
      else if (tag === 12) streamingDurationSec = decodeDurationSec(buf, a, b);
      else if (tag === 19) responseModel = decodeUtf8(buf, a, b);
      else if (tag === 20) decodeRetainedMapEntry(buf, a, b, customMetadata);
      else if (tag === 21) modelDisplayName = decodeUtf8(buf, a, b);
      else if (tag === 22) responseModelFull = decodeUtf8(buf, a, b);
      pos = b;
    } else {
      pos = skipWireField(buf, wt, pos, end);
    }
  }

  const finalResponseModel = responseModel || responseModelFull;
  const resolvedEnum = customMetadata.model_enum || resolveModelEnumFromInt(modelEnumInt, modelCatalog);
  const catalogEntry = lookupCatalog(modelCatalog, { modelEnumInt, modelEnum: resolvedEnum, modelDisplayName, responseModel: finalResponseModel });
  const finalUsage = usage || {
    inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0,
    thinkingOutputTokens: 0, responseOutputTokens: 0, apiProvider: '', messageId: '', responseId: '',
  };
  if ((!finalUsage.apiProvider || /^API_PROVIDER_\d+$/.test(finalUsage.apiProvider)) && catalogEntry?.apiProvider) {
    finalUsage.apiProvider = catalogEntry.apiProvider;
  }
  return {
    model: resolvedEnum, modelEnumInt,
    modelDisplayName: modelDisplayName || catalogEntry?.displayName || catalogEntry?.label || '',
    responseModel: finalResponseModel, usage: finalUsage, chatStartMetadata,
    contextWindowMetadata: chatStartMetadata?.contextWindowMetadata || null,
    timeToFirstTokenSec, streamingDurationSec, retryCount, customMetadata,
  };
}

export function decodeGeneratorMetadataProto(input, { modelCatalog = null } = {}) {
  const buf = toBytes(input);
  const stepIndices = []; let executionId = ''; let chatModel = null; let plannerMaxOutputTokens = 0;
  forEachField(buf, 0, buf.length, (tag, wt, a, b) => {
    if (tag === 1 && wt === 2) chatModel = decodeChatModelMetadataHot(buf, a, b, modelCatalog);
    else if (tag === 2 && wt === 2) {
      let p = a;
      while (p >= 0 && p < b) { const pv = readVarint(buf, p, b); if (pv.nextPos < 0) break; stepIndices.push(pv.value); p = pv.nextPos; }
    } else if (tag === 2 && wt === 0) stepIndices.push(a);
    else if (tag === 3 && wt === 2) forEachField(buf, a, b, (pt, pw, pa) => { if (pt === 6 && pw === 0) plannerMaxOutputTokens = pa; });
    else if (tag === 4 && wt === 2) executionId = decodeUtf8(buf, a, b);
  });
  return normalizeStepRecord({ stepIndices, executionId, chatModel, plannerMaxOutputTokens }, { modelCatalog });
}

function decodeNestedFirstString(buf, start, end, targetTag) {
  let out = '';
  forEachField(buf, start, end, (tag, wt, a, b) => { if (!out && tag === targetTag && wt === 2) out = decodeUtf8(buf, a, b).trim(); });
  return out;
}

function decodeTrajectoryHierarchySlice(buf, start, end) {
  const h = emptyHierarchy();
  const pushUri = (u) => { if (u && !h.workspaceUris.includes(u)) h.workspaceUris.push(u); };
  forEachField(buf, start, end, (tag, wt, a, b) => {
    if (tag === 17 && wt === 0) h.nestingDepth = Math.max(0, a);
    else if (wt !== 2) return;
    else if (tag === 1) pushUri(decodeNestedFirstString(buf, a, b, 1));
    else if (tag === 4 && !h.agentName) h.agentName = decodeNestedFirstString(buf, a, b, 1);
    else if (tag === 5) h.parentConversationId = decodeUtf8(buf, a, b).trim();
    else if (tag === 6) h.rootConversationId = decodeUtf8(buf, a, b).trim();
    else if (tag === 7) pushUri(decodeUtf8(buf, a, b).trim());
    else if (tag === 8) {
      forEachField(buf, a, b, (at, aw, aa, ab) => {
        if (aw !== 2) return;
        const text = decodeUtf8(buf, aa, ab).trim();
        if (at === 1 && text) h.agentName = text;
        else if (at === 2) h.agentRole = text;
      });
    } else if (tag === 18) h.projectId = decodeUtf8(buf, a, b).trim();
  });
  return h;
}

export function decodeTrajectoryHierarchyMetadata(input) {
  const buf = toBytes(input);
  return buf.length > 0 ? decodeTrajectoryHierarchySlice(buf, 0, buf.length) : emptyHierarchy();
}

export function decodeConversationSummaryProto(input) {
  const buf = toBytes(input);
  let hierarchy = emptyHierarchy();
  if (buf.length === 0) {
    return { title: '', statusEnum: 0, notFullyIdle: false, killed: false, hasActivity: false, terminationReason: 0, ...hierarchy };
  }
  let title = ''; let fallbackTitle = ''; let statusEnum = 0;
  let notFullyIdle = false; let killed = false; let hasActivity = false; let terminationReason = 0;
  const topWorkspaceUris = [];
  forEachField(buf, 0, buf.length, (tag, wt, a, b) => {
    if (wt === 0) {
      if (tag === 5) statusEnum = Math.max(0, a);
      else if (tag === 21) notFullyIdle = a !== 0;
      else if (tag === 23) killed = a !== 0;
      else if (tag === 26) hasActivity = a !== 0;
      else if (tag === 28) terminationReason = Math.max(0, a);
    } else if (wt === 2) {
      if (tag === 1) title = decodeUtf8(buf, a, b).trim();
      else if (tag === 9) { const u = decodeNestedFirstString(buf, a, b, 1); if (u && !topWorkspaceUris.includes(u)) topWorkspaceUris.push(u); }
      else if (tag === 15) fallbackTitle = decodeNestedFirstString(buf, a, b, 1);
      else if (tag === 17) hierarchy = decodeTrajectoryHierarchySlice(buf, a, b);
    }
  });
  const workspaceUris = [...(hierarchy.workspaceUris || [])];
  for (const u of topWorkspaceUris) if (u && !workspaceUris.includes(u)) workspaceUris.push(u);
  return { title: title || fallbackTitle, statusEnum, notFullyIdle, killed, hasActivity, terminationReason, ...hierarchy, workspaceUris };
}

export function decodeStepTimestampMetadata(input) {
  const buf = toBytes(input);
  if (buf.length === 0) return { createdAt: '', completedAt: '', timestampIso: '', timestampMs: 0 };
  let createdAt = ''; let completedAt = '';
  forEachField(buf, 0, buf.length, (tag, wt, a, b) => {
    if (wt === 2 && tag === 1) createdAt = decodeTimestampIso(buf, a, b);
    else if (wt === 2 && tag === 8) completedAt = decodeTimestampIso(buf, a, b);
  });
  const timestampIso = completedAt || createdAt;
  const parsedMs = timestampIso ? Date.parse(timestampIso) : 0;
  return { createdAt, completedAt, timestampIso, timestampMs: Number.isFinite(parsedMs) ? parsedMs : 0 };
}

export function decodeCheckpointStepMetadata(input, stepIndex = -1) {
  const buf = toBytes(input);
  if (buf.length === 0) return null;
  let createdAt = ''; let completedAt = ''; let usage = null;
  forEachField(buf, 0, buf.length, (tag, wt, a, b) => {
    if (wt !== 2) return;
    if (tag === 1) createdAt = decodeTimestampIso(buf, a, b);
    else if (tag === 8) completedAt = decodeTimestampIso(buf, a, b);
    else if (tag === 9) usage = decodeModelUsageStats(buf, a, b);
    else if (!usage && tag === 28) forEachField(buf, a, b, (st, sw, sa, sb) => { if (st === 2 && sw === 2) usage = decodeModelUsageStats(buf, sa, sb); });
  });
  const outputTokens = usage?.outputTokens || 0;
  const thinkingOutputTokens = usage?.thinkingOutputTokens || 0;
  return {
    stepIndex: Number(stepIndex), createdAt: completedAt || createdAt,
    inputTokens: usage?.inputTokens || 0, outputTokens, cacheReadTokens: usage?.cacheReadTokens || 0,
    thinkingOutputTokens, responseOutputTokens: usage?.responseOutputTokens > 0 ? usage.responseOutputTokens : Math.max(0, outputTokens - thinkingOutputTokens),
  };
}

export function parseDurationStringSeconds(durationStr) {
  if (typeof durationStr === 'number' && Number.isFinite(durationStr)) return Math.max(0, durationStr);
  if (typeof durationStr !== 'string' || !durationStr.trim()) return 0;
  const trimmed = durationStr.trim();
  const match = trimmed.match(/^(-?\d+(?:\.\d+)?)s$/);
  const parsed = Number.parseFloat(match ? match[1] : trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function toNonNegNum(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  if (typeof val === 'string' && val.trim() !== '') { const n = Number(val); return Number.isFinite(n) ? Math.max(0, n) : 0; }
  return 0;
}

export function normalizeStepRecord(raw, { modelCatalog = null } = {}) {
  const stepIndices = Array.isArray(raw?.stepIndices) ? raw.stepIndices.map(Number).filter(Number.isFinite) : [];
  const executionId = String(raw?.executionId || '');
  const plannerMaxOutputTokens = toNonNegNum(raw?.plannerMaxOutputTokens ?? raw?.plannerConfig?.maxOutputTokens);
  const cm = raw?.chatModel || null;
  if (!cm) {
    return {
      hasChatModel: false, stepIndices, executionId, plannerMaxOutputTokens,
      firstStepIndex: stepIndices.length > 0 ? Math.min(...stepIndices) : -1,
      lastStepIndex: stepIndices.length > 0 ? Math.max(...stepIndices) : -1,
    };
  }
  const u = cm.usage || {};
  const inputTokens = toNonNegNum(u.inputTokens);
  const outputTokens = toNonNegNum(u.outputTokens);
  const cacheWriteTokens = toNonNegNum(u.cacheWriteTokens);
  const cacheReadTokens = toNonNegNum(u.cacheReadTokens);
  const thinkingOutputTokens = toNonNegNum(u.thinkingOutputTokens);
  const responseOutputTokens = toNonNegNum(u.responseOutputTokens);
  const timeToFirstTokenSec = cm.timeToFirstTokenSec !== undefined ? toNonNegNum(cm.timeToFirstTokenSec) : parseDurationStringSeconds(cm.timeToFirstToken);
  const streamingDurationSec = cm.streamingDurationSec !== undefined ? toNonNegNum(cm.streamingDurationSec) : parseDurationStringSeconds(cm.streamingDuration);
  const totalDurationSec = timeToFirstTokenSec + streamingDurationSec;
  const rawRate = outputTokens > 0 && streamingDurationSec > 0 ? outputTokens / streamingDurationSec : 0;
  const isSinglePacketFlush = outputTokens > 0 && (streamingDurationSec < 0.35 || rawRate > 450);
  const isValidThroughputSample = outputTokens > 0 && !isSinglePacketFlush && streamingDurationSec >= 0.35;
  const e2eTokPerSec = outputTokens > 0 && totalDurationSec > 0 ? outputTokens / totalDurationSec : 0;
  const rawCtx = cm.contextWindowMetadata || cm.chatStartMetadata?.contextWindowMetadata || null;
  const rawGroups = rawCtx?.groups || rawCtx?.tokenBreakdown?.groups || [];
  const breakdownGroups = Array.isArray(rawGroups)
    ? rawGroups.map((g) => ({ name: String(g?.name || ''), totalTokens: toNonNegNum(g?.totalTokens ?? g?.numTokens) })) : [];
  const customMetadata = cm.customMetadata && typeof cm.customMetadata === 'object' ? { ...cm.customMetadata } : {};
  const modelEnum = String(cm.model || customMetadata.model_enum || u.model || 'UNKNOWN_MODEL');
  const responseModel = String(cm.responseModel || '');
  const entry = lookupCatalog(modelCatalog, { modelEnumInt: Number(cm.modelEnumInt || 0), modelEnum, modelDisplayName: String(cm.modelDisplayName || ''), responseModel });
  const rawProvider = String(u.apiProvider || '');
  const apiProvider = (!rawProvider || /^API_PROVIDER_\d+$/.test(rawProvider)) && entry?.apiProvider ? String(entry.apiProvider) : rawProvider;
  const rawAttempts = typeof cm.retryCount === 'number' ? cm.retryCount : Array.isArray(cm.retryInfos) ? cm.retryInfos.length : 0;
  return {
    hasChatModel: true, stepIndices, executionId,
    firstStepIndex: stepIndices.length > 0 ? Math.min(...stepIndices) : -1,
    lastStepIndex: stepIndices.length > 0 ? Math.max(...stepIndices) : -1,
    chatStartCreatedAt: String(cm.chatStartMetadata?.createdAt || ''),
    modelDisplayName: String(cm.modelDisplayName || entry?.displayName || entry?.label || responseModel || modelEnum),
    responseModel: responseModel || 'unspecified', modelEnum, apiProvider: apiProvider || 'UNSPECIFIED',
    inputTokens, cacheReadTokens, cacheWriteTokens, totalPromptTokens: inputTokens + cacheReadTokens,
    outputTokens, thinkingOutputTokens, responseOutputTokens,
    timeToFirstTokenSec, streamingDurationSec, totalDurationSec,
    isSinglePacketFlush, isValidThroughputSample,
    isValidE2ESample: outputTokens > 0 && totalDurationSec > 0 && e2eTokPerSec > 0 && e2eTokPerSec <= 1000,
    streamingTokPerSec: isValidThroughputSample ? rawRate : 0,
    responseStreamingTokPerSec: isValidThroughputSample && responseOutputTokens > 0 ? responseOutputTokens / streamingDurationSec : 0,
    e2eTokPerSec, retryCount: Math.max(0, rawAttempts - 1),
    estimatedTokensUsed: toNonNegNum(rawCtx?.estimatedTokensUsed), maxContextTokens: toNonNegNum(rawCtx?.maxContextTokens),
    plannerMaxOutputTokens, breakdownGroups,
    messageId: String(u.messageId || ''), responseId: String(u.responseId || ''),
    requestId: String(customMetadata.request_id || ''), customMetadata,
  };
}

export function isValidChatStepRecord(step) {
  return Boolean(step?.hasChatModel) && !(step.responseModel === 'unspecified' && step.inputTokens === 0 && step.cacheReadTokens === 0 && step.outputTokens === 0);
}
