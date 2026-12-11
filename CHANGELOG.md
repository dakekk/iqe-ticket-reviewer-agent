# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed

- 仓库结构整理：设计文档移至 `docs/`，协议样例移至 `examples/protocol/v1/`，`mq-check.mjs` 移至 `scripts/`。
- `src/` 按领域拆分为 `core/`、`review/`、`evidence/`、`runtime/`、`web/`；入口 `index.ts`、`main.ts` 与 `types.ts` 保留在根目录。
- 同步更新文档、脚本与 e2e 中对旧路径的引用；e2e 的 `loop_seq` 断言改为校验输出体不含该字段（与「轮次控制归编排层」契约一致）。
- 看板展示评审元信息与重试提示，支持中英文切换。
- 看板 `contract_violation` 字段提示支持中英文切换；出站 `requested_evidence` 数据保持中文原文。
- README 更新「大模型不可用」时的行为说明（`llm_unavailable` / `parse_error` 与 `review_meta`）。

### Added

- 入站基础字段硬校验：`agent.root_cause` 为空、`agent.drafts` 缺失或不含 jira / azure_devops、`agent.evidence_refs` 缺失 / 空数组 / 无任何非空 `uri` 时，直接返回 `needs_info + contract_error`，不调用 LLM；`requested_evidence` 逐条给出 `contract_violation: <field> — <reason>`。
- `llm_unavailable` reason_code 与 `agent.review_meta`（`agent_used` / `degraded` / `error_class` / `backend` / `model` / `latency_ms`）：区分 LLM 运维故障与业务性证据不足；失败时跳过基线表，避免被 `root_cause_unverified` 覆盖。
- `AGENTS.md`：工程约定与目录规范。
- `README.en.md`：英文入口。
- `examples/README.md`：示例索引。
- `tests/reliability.test.ts`：重试分类、瞬时错误退避、4xx 快速失败、解析重试、证据头尾截断的回归测试。

### Fixed

- `parseRetry` 记录实际解析重试次数（此前恒为 `0`）；状态记录新增 `parse_retry`，看板可看到「重试过但失败」（不改变出站契约）。
- 解析失败重试的第二次请求追加修复指令（只输出最小 JSON），不再原样重发。
- `ParseError` 携带 `attempts`；解析重试前总预算已耗尽时按 `parse_error` 上报，避免误归为 `timeout`。
- LLM 会话在 `finally` 中统一先 `cancel()` 再 `dispose()`，非超时错误下后台 agent 不再空转。
- LLM 瞬时错误（429 / 5xx / 网络）按 1s、2s 退避重试 2 次；4xx（如上下文超长 400）快速失败、不重试；`timeoutMs` 改为所有尝试共享的总预算。
- 消费端未知异常首次延迟 1s 重投；重投后仍失败进 DLQ，避免坏消息零延迟热循环。
- 证据截断保留头部 60% + 尾部 40%，编译失败堆栈（日志尾部）不再被截掉。
- 移除从未应用到队列的 `agent.ttlMs` / `AGENT_TTL_MS` 死配置。

## [0.1.0] - 2026-12-11

### Added

- DSH / Cordis 插件形态与 standalone 容器形态，共用同一套消费与评审内核。
- 三维度 × 双平台评审：`root_cause` / `priority` / `assignee`，支持 Jira 与 Azure DevOps。
- verdict 一致性校验（fail-closed）与声明值回填守恒。
- 证据预取（可开关）、LLM 原生打分、状态面板与 HTTP 健康探针。
- 双 LLM 后端：DSH `AgentsService` 与 OpenAI 兼容端点。
- 联调脚本、mock LLM 的端到端回归脚本。
