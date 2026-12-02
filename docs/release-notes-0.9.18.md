# Kooboo AI Automation Lab v0.9.18 发布说明

发布日期：2026-12-02

## 核心修复与改进

### 1. 用量代理并发请求改为排队而非锁死误杀（`server/automation/usage-proxy.ts`）
- **本地 FIFO 并发信号量排队**：当同预算在途请求数达到 `maxConcurrent` 上限（如 Followup 阶段为 `1`、有界多模态评测为 `2`）时，同一中继会话内新到达的请求会进入有序 FIFO 队列等待前序请求完成并结算 `budget.complete()` 后再占用预算槽位，不再直接抛出「同一预算仍有模型请求执行中」并调用 `limitController.abort()` 连带中止正常在途请求。
- **排队列断连安全清理**：请求在排队等待期间若客户端主动断开连接，直接释放排队条目，不泄漏并发名额也不会中断同组正常执行中的请求；同时保留 `RequestBudget` 对异常重启遗留孤立 `active` 数据库记录的硬拦截。
- **Gemini `:countTokens` 只读透传**：`agy-cli` 在 `gemini-api-key` 模式下发起的 `:countTokens` 辅助探测请求直接透传转发，不占用并发槽位、不改写 `generationConfig`、不写入可计费占位记录。

### 2. 未完成评测任务手动恢复支持刷新模型并直排执行（`server/automation/api.ts`）
- 针对停在评测阶段、尚未产出报告的已停止评测任务（包含 `upgrade` / `migration` 等所有场景），点击「恢复任务」时直接重置为 `queued` 重新入队评测，无需再经过 Followup AI 决策。
- 若系统设置中的评测引擎、认证模式（如从 `gemini-api-key` 切换为 `oauth` 或 `codex`）或模型名称已更新，恢复时自动刷新任务的冻结 `task.model` 并清理失效的 `threadId`，避免沿用旧配置继续失败。

### 3. 离线排障包可观测性补全（`server/diagnostics/snapshot.ts`、`server/diagnostics/service.ts`）
- `budgetAccounts.json` 与 `budgetRequests.json` 导出范围补充 `evaluation:<taskId>` 账户与请求记录。
- `platform/environment.json` 的 `software` 字段新增本机实际解析到的 `agy` CLI 版本号（`software.agy`，未检测到记为 `unavailable`）。

## 升级与恢复指引（供同事操作）
1. 在平台内检查并更新至 **`v0.9.18`**。
2. 前往「系统设置 → 评测模型」确认当前认证路线（`Google 账号 OAuth` 或 `Gemini API Key`）及模型 Slug，并点击「测试当前配置（识图与工具）」确认通过（如使用 `agy` 旧版 CLI，亦建议终端执行 `agy update`）。
3. 此前停在评测阶段的站点**无需重新生成**，直接在任务页点击「恢复任务」即可自动按最新配置重新排队完成评测。

## 验证结果
- 针对性测试全部通过（9 个测试文件、共 70 项用例通过，0 失败）：
  - `tests-node/usage-proxy-gemini.test.ts`（含 `maxConcurrent=1/2` 并发排队、`:countTokens` 透传、排队期断连不泄槽、孤立 `active` 行拦截）
  - `tests-node/usage-proxy-terminal.test.ts`（`maxConcurrent=2` 第 3 路排队执行与孤立行防御）
  - `tests-node/request-budget-output.test.ts`
  - `tests-node/budget-recovery.test.ts`（含中断 `upgrade` 评测恢复刷新 `task.model` 并直排 `queued`）
  - `tests-node/autonomous-recovery.test.ts`
  - `tests-node/diagnostics.test.ts`（含 `evaluation:` 预算导出与 `software.agy` 字段校验）
  - `tests-node/agy-client.test.ts`、`tests-node/agy-runtime.test.ts`、`tests-node/sales-demo-eval-and-regenerate.test.ts`
- `npm run check`（`tsc --noEmit -p tsconfig.server.json && vue-tsc --noEmit -p tsconfig.web.json`）：通过（退出码 0）。
- `npm run build`（Vite 前端与服务端编译）：通过（退出码 0）。
