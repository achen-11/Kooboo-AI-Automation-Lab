# Kooboo AI Automation Lab v0.9.19 发布说明

发布日期：2026-12-02

## 核心修复与加固（在 v0.9.18 基础上）

### 1. 用量代理排队与 `:countTokens` 边界加固（`server/automation/usage-proxy.ts`）
- **断连排队项即时摘除**：在 `acquireSlot` 的 `cleanup()` 中从 `slotWaiters` 移除已取消/断开的排队项，避免首请求长时间在途期间累计 32 次以上断连排队项占满 `maxQueue` 并误杀正常执行中的请求。
- **严格路径匹配与转发统一**：基于解析后的 `parsedUrl.pathname` 校验路由（`/responses`、`/responses/compact` 与 `/v1beta/models/<model>:countTokens`），并以 `parsedUrl.pathname + parsedUrl.search` 转发上游，消除 query 参数或 `#fragment` 携带 `:countTokens` 时绕过预算与用量记录的可能。

### 2. 未完成评测恢复推进独立请求窗口（`shared/automation.ts`、`server/automation/api.ts`、`server/automation/evaluator.ts`）
- 新增持久化字段 `task.evaluationAttempt`，在 `POST /api/automation/tasks/:id/resume` 直排恢复未完成评测任务时自动递增并纳入 `RequestBudget` 的 `runKey`（保留同一 `evaluation:<taskId>` 累计 token 账本不变）。
- 解决此前评测在耗尽 16/24 次请求上限中断后直接恢复仍命中同一 `runKey`、立即再次报错「本次 Agent 已达到模型请求次数上限」的问题。

## 升级与恢复指引（供同事操作）
1. 在平台内更新至 **`v0.9.19`**。
2. 前往「系统设置 → 评测模型」确认当前认证路线（`Google 账号 OAuth` 或 `Gemini API Key`）及模型 Slug，点击「测试当前配置（识图与工具）」确认通过（建议同时终端运行 `agy update`）。
3. 直接点击中断评测任务上的「恢复任务」，系统会自动刷新配置、推进请求窗口并保留原生成站继续评测。

## 验证结果
- 针对性测试全部通过（9 个测试文件、共 73 项用例通过，0 失败）：
  - 新增并验证 `usageCapture` query/fragment `:countTokens` 防绕过、35 次断连排队项即时摘除不撞 `maxQueue`，以及评测耗尽 `maxRequests` 后 `/resume` 推进 `evaluationAttempt` 恢复窗口（同时保留累计已耗 token）。
- `npm run check`（`tsc --noEmit -p tsconfig.server.json && vue-tsc --noEmit -p tsconfig.web.json`）：通过（退出码 0）。
- `npm run build`（Vite 前端与服务端编译）：通过（退出码 0）。
