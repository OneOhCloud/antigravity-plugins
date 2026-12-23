# AGY Token & Model Telemetry (`agy-token-telemetry`)

**English** | [简体中文](./README.zh-CN.md)

A non-invasive, zero-dependency Sidecar Auxiliary Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) plugin aligned with **Antigravity 2.43.0** (`MAJOR.MINOR` tracks the IDE version; `PATCH` iterates per plugin release). Styled in an Apple HIG single-color pure-white (`#FFFFFF`) cardless layout, it delivers millisecond-boot reactive telemetry via native `node:sqlite` streaming reads, zero-allocation Protobuf decoding, Antigravity 2.43.0 read-only public Language Server APIs, and non-blocking host OS counters.

---

## Installation (1 Step)

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash -s -- agy-token-telemetry
```

---

## Core Capabilities

1. **Antigravity 2.43.0 Public APIs & Millisecond-Boot Reactive Architecture**:
   - Consumes read-only Language Server APIs (`JetboxSubscribeToSummaries` stream, `GetCascadeTrajectoryGeneratorMetadata` with `generatorMetadataOffset` and `includeMessages: false`, `GetAvailableModels`, `GetCascadeModelConfigData`, and async `GetConversationMetadata`) without injecting into or modifying the native app.
   - Uses built-in `node:sqlite` read-only streaming (`stmt.iterate()`) with a zero-allocation Protobuf wire-skip decoder, persistent v2 incremental ledger (`agy-token-telemetry-index.v2.json` with automatic v1 migration), split endpoints (`/api/telemetry/session`, `/api/telemetry/global`, bounded long-poll `/api/telemetry/wait`), 16-char SHA-256 ETag short-circuits, and RAM-preloaded `dist/` assets.
   - Frontend pairs eager zero-wait prefetch, `sessionStorage` SWR hydration, `React.memo` panes, and progressive rendering; `sidecar.json` enables `show_in_toolbar: true` and official `watch_files` auto-reload.
2. **Global 3-Month Historical Token Usage KPIs & Per-Session Slice Reconciliation**:
   - Maintains an incremental mtime/WAL-keyed v2 daily ledger across all App and CLI conversations (`92` rolling days + 3 calendar months, surviving old `.db` cleanup) with non-blocking chunked background warmup.
   - Displays **MTD** (primary left hero) alongside **WTD** and **Today** (right secondary columns) with fair period-over-period trend comparisons, an interactive **Day / Week / Month** sequence bar chart, and per-session token/call attribution in the Sessions table that reconciles 1:1 with the selected slice.
3. **Full Session Tree (`tree_all`) Reconciliation & Real-Time Active Filtering (`tree`)**:
   - Supports Antigravity 2.43.0 `conversation_parents` hierarchy tables and provides **Main (`root`)**, **All (`Main + Sub`, `tree_all`)** for full cumulative session reconciliation (active + completed + inactive sub-agents), and **All Active / Live (`tree`)** for active agents and 1-minute live filtering.
4. **Host System Metrics Cluster in Session Overview**:
   - Samples real-time **CPU** utilization (`os.cpus()` tick delta), **Load Average** (`1m` / `5m`), **Physical Memory** (async macOS Activity Monitor `vm_stat` formula / Linux `MemAvailable`), and **Disk** free capacity (`fs.statfsSync`) in a compact `2x2` top-right cluster with 1:1 progress bars.
5. **API-Calibrated Context Window Wafer Matrix & Immediate Manual `/compact` Refresh**:
   - Calibrates context window occupancy (`contextTokensUsed / maxContextTokens`) to actual API prompt tokens (`inputTokens + cacheReadTokens`) and immediately recalculates usage from `CORTEX_STEP_TYPE_CHECKPOINT` (`step_type = 23`) steps upon manual `/compact`, keeping technical `k / M` units for context/step limits across both `en` and `zh-CN`.
6. **Readable Model Name & Endpoint Registry + Apple HIG Single-Color Bilingual UI (`en` / `zh-CN`)**:
   - Extracts `modelDisplayName`, `responseModel`, `MODEL_PLACEHOLDER_*` (`M1000+` compatible), `plannerConfig.maxOutputTokens`, and `apiProvider` from the dynamic 2.43.0 catalog (with Enterprise Gateway model catalog and Gemini Helium compatibility) and up to 500 local conversations.
   - Pure React 18 + Tailwind CSS v4 production bundle (`dist/`) on a unified `#FFFFFF` canvas with 4pt/8pt spacing rhythm, narrow 440px table layouts with soft bottom scroll fades, tri-state vector SVG status indicators, and `1s`, `5s` (default), `10s`, `30s`, or `Manual` refresh intervals.

---

## License

[MIT License](../../LICENSE) · Copyright (c) 2026 OneOh Cloud
