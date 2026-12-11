# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed

- 仓库结构整理：设计文档移至 `docs/`，协议样例移至 `examples/protocol/v1/`，`mq-check.mjs` 移至 `scripts/`。
- `src/` 按领域拆分为 `core/`、`review/`、`evidence/`、`runtime/`、`web/`；入口 `index.ts`、`main.ts` 与 `types.ts` 保留在根目录。
- 同步更新文档、脚本与 e2e 中对旧路径的引用；e2e 的 `loop_seq` 断言改为校验输出体不含该字段（与「轮次控制归编排层」契约一致）。
- 看板展示评审元信息与重试提示，支持中英文切换。
- README 更新「大模型不可用」时的行为说明（`llm_unavailable` / `parse_error` 与 `review_meta`）。

### Added

- `llm_unavailable` reason_code 与 `agent.review_meta`（`agent_used` / `degraded` / `error_class` / `backend` / `model` / `latency_ms`）：区分 LLM 运维故障与业务性证据不足；失败时跳过基线表，避免被 `root_cause_unverified` 覆盖。
- `AGENTS.md`：工程约定与目录规范。
- `README.en.md`：英文入口。
- `examples/README.md`：示例索引。

## [0.1.0] - 2026-12-11

### Added

- DSH / Cordis 插件形态与 standalone 容器形态，共用同一套消费与评审内核。
- 三维度 × 双平台评审：`root_cause` / `priority` / `assignee`，支持 Jira 与 Azure DevOps。
- verdict 一致性校验（fail-closed）与声明值回填守恒。
- 证据预取（可开关）、LLM 原生打分、状态面板与 HTTP 健康探针。
- 双 LLM 后端：DSH `AgentsService` 与 OpenAI 兼容端点。
- 联调脚本、mock LLM 的端到端回归脚本。
