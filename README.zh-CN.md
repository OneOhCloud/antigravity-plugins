# OneOh Cloud Antigravity 插件集

[English](./README.md) | **简体中文**

由 **OneOh Cloud** 维护的 Google Antigravity（`Antigravity 2.0` 客户端与 `agy` CLI）官方多插件开源单仓（Monorepo）。本仓库中的所有插件均采用零外部运行时依赖、非侵入式只读数据采集、纯矢量 SVG 图标体系设计，并原生支持 **英文 (`en`)** 与 **简体中文 (`zh-CN`)** 自动识别与一键手动切换。

---

## 极速安装（默认下载预打包发布包，推荐）

在终端执行以下单行命令，默认从 GitHub Releases 下载最新预打包插件包并安装至 `~/.gemini/config/plugins`：

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash
```

如需按名称仅安装指定插件（例如 `agy-token-telemetry`）：

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash -s -- agy-token-telemetry
```

### 备选方式：从源码安装

可通过 `--from-source` 参数强制从源码安装，或克隆仓库后在本地构建安装：

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash -s -- --from-source
```

或克隆仓库本地构建安装：

```bash
git clone https://github.com/OneOhCloud/antigravity-plugins.git
./antigravity-plugins/scripts/install.sh
```

---

## 插件目录

| 插件名称 | 类型 | 版本 | 支持语言 | 功能简介 |
| :--- | :--- | :--- | :--- | :--- |
| [`agy-token-telemetry`](./plugins/agy-token-telemetry/README.zh-CN.md) | Sidecar 侧边栏面板 / 遥测 | `2.43.0` | `en`, `zh-CN` | 面向 Antigravity 2.43.0 的毫秒级响应式遥测插件：内置 `node:sqlite` 流式只读引擎、Language Server 增量/流式接口、近 3 个月增量历史用量、本机 `CPU / 负载 / 内存 / 磁盘` 指标、兼容 Enterprise Gateway 模型目录与 Gemini Helium、实时 `tok/s` 速率及上下文窗口晶圆矩阵。 |

---

## 多插件仓库目录结构

本仓库采用标准 `plugins/<plugin-name>` 多插件隔离架构，便于未来持续扩展更多独立插件：

```text
antigravity-plugins/
├── .agents/
│   └── plugins.json                         # 工作区插件自动发现清单
├── plugins/
│   └── agy-token-telemetry/                 # Token 与模型端到端遥测侧边栏插件
│       ├── plugin.json                      # 插件清单
│       ├── README.md                        # 插件英文文档（默认）
│       ├── README.zh-CN.md                  # 插件简体中文文档
│       ├── assets/
│       │   └── logo.svg                     # 纯矢量 SVG 图标
│       └── sidecars/
│           └── telemetry-pane/
│               ├── sidecar.json             # Sidecar 进程、工具栏固定与 watch_files 配置
│               ├── main.mjs                 # Sidecar 启动入口与生命周期装配
│               ├── sidecar_server.mjs       # 原生 node:http 服务（拆分接口、ETag 与长轮询）
│               ├── telemetry_store.mjs      # 响应式 LRU 存储、ETag 与有界版本长轮询
│               ├── sqlite_engine.mjs        # 内置 node:sqlite 只读流式解码引擎
│               ├── sqlite_rpc.mjs           # 旧版导入兼容重导出垫片
│               ├── proto_decoder.mjs        # 零分配 Protobuf wire-format 解码器
│               ├── ls_stream_client.mjs     # LS 2.43.0 摘要流与元数据增量客户端
│               ├── model_catalog.mjs        # 动态 AvailableModels 与配置目录缓存
│               ├── index_store.mjs          # 持久化 v2 增量账本与分块预热存储
│               ├── session_tree.mjs         # 双端会话发现与 conversation_parents 树构建
│               ├── history_aggregator.mjs   # 近 3 个月（92 天）全局历史账本聚合器
│               ├── throughput_aggregator.mjs # 多代理总吞吐与容量累加器
│               ├── host_metrics.mjs         # 非阻塞异步本机 CPU/负载/内存/磁盘采样器
│               ├── runtime_env.mjs          # 带 stat-TTL 缓存的宿主语言与运行环境采集
│               ├── collector.mjs            # 遥测聚合兼容门面
│               ├── updater.mjs              # 带内存缓存的发布版本检查器
│               ├── dist/                    # React 18 + Tailwind CSS v4 生产级编译产物
│               │   ├── index.html           # 生产级 HTML 入口
│               │   └── assets/              # 压缩后的 app.css 与 app.js
│               └── src/                     # 模块化 React 18 + Tailwind CSS v4 组件源码 (.jsx)
├── scripts/
│   ├── build_ui.mjs                         # React 18 + Tailwind CSS v4 生产编译脚本
│   ├── install.sh                           # 一键安装脚本
│   └── package_plugins.sh                   # 分插件发布包打包脚本
├── LICENSE                                  # MIT 开源许可协议
├── README.md                                # 仓库英文主文档（默认）
└── README.zh-CN.md                          # 仓库简体中文主文档
```

---

## 多语言支持（中英双语）

本仓库内所有 UI 插件均原生支持 **英文 (`en`)** 与 **简体中文 (`zh-CN`)**：

1. **自动识别**：自动读取 Antigravity / VSCode 语言配置（`ANTIGRAVITY_LOCALE`、`VSCODE_NLS_CONFIG`）、操作系统语言环境（`LANG`、`LC_ALL`）或浏览器 `navigator.language` 自动匹配界面语言。
2. **手动切换**：随时点击面板顶部工具栏右侧的 `EN` / `中文` 按钮，即可原位即时切换语言并持久化保存偏好。

---

## 新增插件开发规范

1. 在 `plugins/<plugin-name>/` 下创建插件目录，包含符合规范的 `plugin.json`、`README.md` 与 `README.zh-CN.md`。
2. 使用 Antigravity CLI 执行严格清单校验：
   ```bash
   agy plugin validate plugins/<plugin-name> --strict
   ```
3. 运行 `./scripts/install.sh <plugin-name>` 部署至本地环境并完成端到端验证。

---

## 开源许可协议

本项目基于 [MIT License](./LICENSE) 开源发布。Copyright (c) 2026 OneOh Cloud。
