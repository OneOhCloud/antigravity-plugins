# AGY Token 与模型遥测面板 (`agy-token-telemetry`)

[English](./README.md) | **简体中文**

专为 **Antigravity 2.43.0** 与 `agy` CLI 打造的零外部依赖、非侵入式只读 Sidecar 侧边栏遥测插件（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`，版本号 `MAJOR.MINOR` 与目标 IDE 对齐，`PATCH` 随插件发布递增）。采用 Apple HIG 纯白一体（`#FFFFFF`）无框视觉体系，基于内置 `node:sqlite` 流式只读引擎、零分配 Protobuf 解码器、Antigravity 2.43.0 只读公共接口与非阻塞宿主机采样，实现毫秒级冷启动与实时响应。

---

## 极速安装（仅需 1 步）

```bash
curl -fsSL https://raw.githubusercontent.com/OneOhCloud/antigravity-plugins/main/scripts/install.sh | bash -s -- agy-token-telemetry
```

---

## 核心特性

1. **Antigravity 2.43.0 公共接口与毫秒级响应式架构**：
   - 只读接入 `JetboxSubscribeToSummaries` 流、`GetCascadeTrajectoryGeneratorMetadata`（`generatorMetadataOffset` + `includeMessages: false` 增量）、`GetAvailableModels`、`GetCascadeModelConfigData` 与异步 `GetConversationMetadata`（不注入或修改原生客户端）。
   - 采用内置 `node:sqlite` `stmt.iterate()` 流式读取、零分配 Protobuf wire-skip 解码、持久化 v2 增量账本（`agy-token-telemetry-index.v2.json`，兼容 v1 自动迁移）、拆分接口（`/api/telemetry/session`、`/api/telemetry/global` 与有界长轮询 `/api/telemetry/wait`）、16 位 SHA-256 ETag 短路与内存预加载 `dist/`。
   - 前端结合首屏预取、`sessionStorage` SWR 秒开、`React.memo` 与渐进渲染；`sidecar.json` 已开启 `show_in_toolbar: true` 与官方 `watch_files` 自动重载。
2. **全局近三个月历史 Token 用量 KPI 与会话级逐条精准对账**：
   - 自动扫描 App 与 CLI 全量本地会话数据库并维护按文件与 WAL 签名增量更新的 v2 日桶持久化账本（支持最长滚动 `92` 天与近 3 个自然月，旧 `.db` 清理后仍完整保留历史记录），冷启动通过分块后台预热避免阻塞。
   - 在 `全局 -> 会话` 顶部以 **左主右副** 结构展示 **本月 / 本周 / 今日** 用量与同口径环比趋势，下方内嵌可翻页的 **日 / 周 / 月** 序列柱图，并在会话记录表中直接联动展示选定切片（默认今日）内各会话树的真实 Token 与调用次数（含跨日总计对照）。
3. **`对话` 全量会话树汇总 (`tree_all`) 与活跃实时过滤 (`tree`)**：
   - 兼容 2.43.0 `conversation_parents` 父子关系表；默认展示 **主会话（`root`）**，提供 **全部（`主 + 子代理`，`tree_all`）** 完整汇总（涵盖活跃、已完成与已终止节点）以实现与全局今日的 1:1 精确对账，同时保留 **全部活跃 / 全部实时（`tree`）** 专注监控运行中代理与近 1 分钟实时速率。
   - 简体中文模式下累计 Token 用量采用 `万 / 亿 / 万亿` 中文计数单位与千分位格式，上下文窗口及单步上限统一保留 `k / M` 技术单位。
4. **对话概览右上侧本机系统指标簇**：
   - 在 `对话 -> 概览` 首行右侧嵌入 `2x2` 本机系统微尺簇，异步实时采样 **处理器** 占用率、**负载**（`1m` / `5m`）、**内存**（macOS 活动监视器 `vm_stat` 同口径物理内存 / Linux `MemAvailable`）与 **磁盘** 剩余空间，每项指标配备 `1:1` 唯一语义细进度条。
5. **API 真实水位校准的整行上下文窗口晶圆矩阵与手动 `/compact` 即时刷新**：
   - 以 API 真实发送上下文水位（`inputTokens + cacheReadTokens`）校准晶圆格子矩阵占用并识别 `CORTEX_STEP_TYPE_CHECKPOINT`（`step_type = 23`）压缩检查点，手动 `/compact` 后无需等待下一轮提问即可立即刷新窗口水位。
6. **模型字典映射与 Apple HIG 纯白一体中英双语界面（`en` / `zh-CN`）**：
   - 结合 2.43.0 动态模型目录（兼容 Enterprise Gateway 模型目录与 Gemini Helium）与最多 500 个本地会话提取 `modelDisplayName`、`responseModel`、`MODEL_PLACEHOLDER_*`（兼容 `2.31+` `M1000+` 整数枚举）、`plannerConfig.maxOutputTokens` 与 `apiProvider`。
   - 基于 React 18 + Tailwind CSS v4 生产级编译产物（`dist/`）托管，全局融合单一纯白底色、`4pt / 8pt` 倍律间距、440px 窄栏表格排版与底部柔和渐变遮罩，支持 `1s`、`5s`（默认）、`10s`、`30s` 与 `手动` 刷新周期。

---

## 开源许可协议

[MIT License](../../LICENSE) · Copyright (c) 2026 OneOh Cloud
