# Kooboo AI Automation Lab v0.9.17 发布说明

发布日期：2026-11-30

## 核心变更

### 1. 双评测后端支持：`agy-cli`（Google Gemini）与 `codex-cli` 并行
- **双路线鉴权与跨平台自动安装**：新增 `agy-cli` 评测后端（`server/automation/agy-client.ts`、`server/automation/agy-runtime.ts`），支持 Google 账号 OAuth 与 `GEMINI_API_KEY`（AI Studio / Ultra 额度）两条独立路线；同时保留 `codex-cli` 后端用于非 Gemini 模型。
- **零门槛部署与设置页闭环**：新增跨平台安装脚本 `scripts/install-agy.mjs`（支持 macOS / Windows 一键安装与路径解析），并在「系统设置 -> 评测引擎与模型」提供运行环境检测、一键安装、Google OAuth 登录拉起、可用模型加载与真图连通性测试入口。
- **Gemini 用量代理与费用计费**：`server/automation/usage-proxy.ts` 与 `shared/billing.ts` 支持 Gemini CLI 请求用量/缓存捕获、API Key `maxOutputTokens` 约束、配额超限拦截与模型计价。

### 2. 欧美销售 Demo 视觉审核标准升级与 opt-in 自动重建
- **一键导入销售 Demo 六维度评测预设**：在「评测规则」内置 `SALES_DEMO_UPGRADE_RULE_PRESET`（首屏视觉冲击力 25%、整体设计质感 20%、客户专属感与行业匹配度 20%、相比原网站的升级幅度 15%、首页内容与布局 10%、移动端视觉体验 10%），同时提供精简可执行改进指令模板与结构化 JSON 结论（`PASS` / `REVISE` / `REGENERATE` / `HUMAN_REVIEW`）。
- **1440×900 桌面端基准与原站同轮对照**：将评测浏览器桌面视口切换为 `1440×900`（移动端保持 `390×844`），评测工具新增 `role=content` 原站截图及文本对照采集。
- **CHECKS 红线扩展与标定反例**：内置 `R-FACT-01`（真实商业信息硬性一票否决）与 `R-AESTHETIC-01`（廉价模板感/AI 堆砌效应封顶）规则及 3 条标定反例，并支持增量种子同步至已有数据库。
- **Opt-in `REGENERATE` 自动重建**：自动优化策略支持开启「建议重建（`REGENERATE`）时自动推翻重建新站点」（`autoRegenerateOnReject` + `maxRegenerates` 上限），按硬性上限干净重建并保留原站与历史报告对比。

### 3. 评测交付体验与规则默认选择优化
- **突出主流程「下一步操作」入口**：在任务详情页顶部操作栏与概览横幅优先展示「一键跨环境交付」或「自动优化到目标 / 补全全站」，并将低频的「手动跟进修改」收归至「更多」下拉菜单。
- **统一展示「综合」加权评分与默认规则透出**：概览与报告头部新增按规则口径计算的 `综合` 评分胶囊；创建任务对话框明确展示 `最近发布的适用规则（当前默认：<规则名>）`，与外部 Admin 接口默认选择「最近发布的适用规则」行为保持一致，并优化 `RulesView` 页面布局层次。

## 验证结果
- 针对性测试全部通过（7 项测试文件、共 35 项用例通过，0 失败）：
  - `tests-node/page-screenshots.test.ts`、`tests-node/task-site-input.test.mjs`、`tests-node/agy-client.test.ts`、`tests-node/agy-runtime.test.ts`、`tests-node/usage-proxy-gemini.test.ts`、`tests-node/sales-demo-eval-and-regenerate.test.ts`、`tests-node/checker-checks.test.ts`。
- 完整 `npm test` 共 1194 项测试：1183 项通过，4 项跳过；其余 7 项失败均与本次改动无关（为基线 `bc38c97` 既有问题或本机 `@openai/codex-darwin-arm64` 二进制状态问题：`tests-node/automation-todos.test.ts`、`tests-node/automation-ui.test.ts`、`tests-node/codex-process.test.ts`、`tests-node/followup.test.ts`、`tests-node/generation-reference-media.test.ts` 及 `tests-node/kooboo-login-component.test.mjs` 2 项）。
- `npm run check`（`tsc --noEmit -p tsconfig.server.json && vue-tsc --noEmit -p tsconfig.web.json`）：通过（退出码 0）。
- `npm run build`（Vite 前端生产构建与服务端编译）：通过（退出码 0）。
- 实机验证：已完成本地 `127.0.0.1:4180` 浏览器视觉验收及真实 Kooboo + `agy-cli` 端到端生成与评测任务验证。
