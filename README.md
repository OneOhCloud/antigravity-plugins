# OneOh Cloud Antigravity Plugins

**English** | [简体中文](./README.zh-CN.md)

Official multi-plugin monorepo for Google Antigravity (`Antigravity 2.0` IDE and `agy` CLI), maintained by **OneOh Cloud**. Every plugin in this repository is built with zero external runtime dependencies, non-invasive read-only data collection, pure vector SVG iconography, and built-in bilingual (`English` / `简体中文`) localization.

---

## Quick Installation (Prebuilt Release Package, Recommended)

Run the following single-line command in your terminal to download and install the latest prebuilt plugin packages from GitHub Releases into `~/.gemini/config/plugins`:

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash
```

To install a specific plugin by name (for example `agy-token-telemetry`):

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash -s -- agy-token-telemetry
```

### Alternative: Install from Source

You can force source installation via `--from-source` or clone the repository locally to build and install from source:

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash -s -- --from-source
```

Or clone and install locally:

```bash
git clone https://github.com/OneOhCloud/antigravity-plugins.git
./antigravity-plugins/scripts/install.sh
```

---

## Plugin Catalog

| Plugin Name | Category | Version | Languages | Description |
| :--- | :--- | :--- | :--- | :--- |
| [`agy-token-telemetry`](./plugins/agy-token-telemetry/README.md) | Sidecar Aux Pane / Telemetry | `2.43.0` | `en`, `zh-CN` | Millisecond-boot reactive telemetry for Antigravity 2.43.0: native `node:sqlite` streaming reads, Language Server delta/stream APIs, 3-month incremental token KPIs, host metrics (`CPU / Load / Memory / Disk`), Enterprise Gateway model catalog & Gemini Helium compatibility, live `tok/s` velocity, and `contextWindow` wafer matrix. |

---

## Repository Architecture

This repository is structured as a multi-plugin monorepo so additional Antigravity plugins can be added under `plugins/<plugin-name>` without coupling:

```text
antigravity-plugins/
├── .agents/
│   └── plugins.json                         # Workspace plugin discovery manifest
├── plugins/
│   └── agy-token-telemetry/                 # Token & Model Telemetry sidecar plugin
│       ├── plugin.json                      # Plugin manifest
│       ├── README.md                        # Plugin documentation (English)
│       ├── README.zh-CN.md                  # Plugin documentation (Simplified Chinese)
│       ├── assets/
│       │   └── logo.svg                     # Pure vector SVG logo
│       └── sidecars/
│           └── telemetry-pane/
│               ├── sidecar.json             # Sidecar process, toolbar pin & watch_files config
│               ├── main.mjs                 # Sidecar entrypoint & lifecycle wiring
│               ├── sidecar_server.mjs       # Native node:http server with split/ETag/wait APIs
│               ├── telemetry_store.mjs      # Reactive LRU store, ETag & bounded long-poll rev
│               ├── sqlite_engine.mjs        # Read-only native node:sqlite streaming engine
│               ├── sqlite_rpc.mjs           # Legacy re-export compatibility shim
│               ├── proto_decoder.mjs        # Zero-allocation Protobuf wire decoder
│               ├── ls_stream_client.mjs     # LS 2.43.0 summary stream & metadata delta client
│               ├── model_catalog.mjs        # Dynamic AvailableModels & config catalog cache
│               ├── index_store.mjs          # Persistent v2 incremental ledger & warmup store
│               ├── session_tree.mjs         # Multi-surface discovery & conversation_parents tree
│               ├── history_aggregator.mjs   # 3-month (92-day) global token ledger aggregator
│               ├── throughput_aggregator.mjs # Multi-agent total throughput & token aggregator
│               ├── host_metrics.mjs         # Non-blocking async host CPU/Load/Mem/Disk sampler
│               ├── runtime_env.mjs          # Stat-TTL cached host locale & runtime env collector
│               ├── collector.mjs            # Legacy telemetry aggregation facade
│               ├── updater.mjs              # Cached release update checker
│               ├── dist/                    # Compiled production React 18 + Tailwind CSS v4 bundle
│               │   ├── index.html           # Production HTML entry
│               │   └── assets/              # Minified app.css & app.js
│               └── src/                     # Modular React 18 + Tailwind CSS v4 source (.jsx)
├── scripts/
│   ├── build_ui.mjs                         # Production React 18 + Tailwind CSS v4 compiler
│   ├── install.sh                           # One-step installer script
│   └── package_plugins.sh                   # Per-plugin release archive packager
├── LICENSE                                  # MIT License
├── README.md                                # Repository documentation (English)
└── README.zh-CN.md                          # Repository documentation (Simplified Chinese)
```

---

## Internationalization (i18n)

All UI plugins in this repository support **English (`en`)** and **Simplified Chinese (`zh-CN`)**:

1. **Automatic Detection**: Automatically detects the language from Antigravity / VSCode NLS configuration (`ANTIGRAVITY_LOCALE`, `VSCODE_NLS_CONFIG`), OS locale (`LANG`, `LC_ALL`), or browser `navigator.language`.
2. **Manual Switch**: Click the `EN` / `中文` toggle button in the top toolbar at any time to switch languages in-place and persist your preference across sessions.

---

## Contributing a New Plugin

1. Create a new directory under `plugins/<your-plugin-name>/` with a valid `plugin.json` manifest, `README.md`, and `README.zh-CN.md`.
2. Validate the plugin manifest strictly using the Antigravity CLI:
   ```bash
   agy plugin validate plugins/<your-plugin-name> --strict
   ```
3. Run `./scripts/install.sh <your-plugin-name>` to deploy and verify in a live Antigravity session.

---

## License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 OneOh Cloud.
