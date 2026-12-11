# iqe-ticket-reviewer-agent

工单质量评审 Agent：消费 RabbitMQ 中的工单消息，调用大模型完成 **根因 / 优先级 / 责任人** 三维度评审，并将结论回投给编排层（orchestrator）。

支持两种运行形态，共用同一套评审内核：

- **DSH / Cordis 插件形态**：注册 JSON 路由，由宿主的 DSH Web 页面消费
- **独立容器形态（standalone）**：自带 HTTP 状态面板（默认 `8787`），可独立部署

---

## 功能特性

| 能力 | 说明 |
| --- | --- |
| 三维度评审 | `root_cause` / `priority` / `assignee`，Jira 与 Azure DevOps 双平台 |
| verdict 一致性校验 | fail-closed：只拦截模型「放宽基线」的情况，保守采纳模型更严格的判定 |
| 声明值守恒 | 回填后自动校验并纠正 Priority 等声明值漂移 |
| 证据预取 | `evidenceFetch` 可开关，单条拉取失败降级为 `inaccessible`，不阻塞整体评审 |
| 打分 | 三个维度各自 0~100，总分按 根因 40% / 优先级 30% / 责任人 30% 兜底计算 |
| 消息兼容 | 支持编排层 v2 envelope 与旧版纯 `{ orchestrator, agent }` 两种入站格式 |
| 幂等 | 按 `idempotency_key` 去重，避免 broker 重发导致重复处理 |
| 状态面板 | 内嵌单文件 HTML：实时计数、分页、详情展开、中英文切换、北京时间 |
| 双后端 LLM | DSH `AgentsService` 或任意 OpenAI 兼容端点（`/v1/chat/completions`） |

---

## 目录结构

```
src/
  core/
    consumer.ts      # RabbitMQ 消费循环 + processEnvelope 核心流水线
    ingest.ts        # 契约校验、平台识别、声明值快照冻结、回填校验
    output.ts        # 输出封装与回填守恒
  review/
    reviewer.ts      # LLM 调用抽象（LlmClient）、解析、结构校验与失败归类
    prompt.ts        # 三段式 Prompt（System + rubric + JSON Schema）
    parse.ts         # JSON 提取与校验
    consistency.ts   # verdict 一致性校验（fail-closed）
  evidence/
    evidence.ts      # 证据预取
  runtime/
    state.ts         # 运行状态（记录、计数、并发、分页）
    persistence.ts   # JSON 文件持久化（防抖 + 原子写）
    logger.ts        # 日志（text / json）
  web/
    http.ts / ui.ts  # standalone HTTP 服务与内嵌面板
    server.ts        # DSH 插件路由
  index.ts           # DSH 插件入口
  main.ts            # standalone 入口
  types.ts           # 全量类型定义
docs/                # 设计文档、字段契约、评审流程图
examples/            # 协议样例（input / output）
scripts/             # 联调与 e2e 脚本
```

---

## 处理流水线

```
① 契约校验（L1）            → 失败即 needs_info / contract_error
② 归一化 + 冻结声明值快照
②.5 证据预取（可开关）
③ 构建 Prompt
④ LLM 评审 → 解析 → 结构校验 → 解析失败重试一次
⑤ verdict 一致性校验（fail-closed）
⑥ 组装输出 + 回填守恒校验
⑦ 发布结果 + ack
```

Agent 只做 **单轮评审**：`needs_info` 之后的复核轮次、`human_required` 状态均由编排层负责。

---

## MQ 拓扑

| 项 | 默认值 |
| --- | --- |
| 消费 exchange / routing key | `ci.cmd` / `ci.cmd.reviewer.gate3` |
| 消费队列 | `q.agent.reviewer.gate3` |
| 结果 exchange / routing key | `ci.result` / `ci.result.reviewer.gate3` |
| 结果队列（编排层消费） | `q.orch.reviewer.gate3` |
| 拓扑声明 | 默认 `assertTopology=false`，仅由编排层创建 |

队列与路由键均可通过 `QUEUE_*` 环境变量覆盖。

---

## 快速开始

### 1. 安装与编译

```bash
npm ci          # 严格按 package-lock.json 安装
npm run build   # tsc → dist/
```

> `node_modules/` 与 `dist/` 不入库，新 clone 后必须先 `npm ci`，否则会报 `tsc: not found`。

### 2. 独立运行（standalone）

```bash
export AMQP_HOST=127.0.0.1
export AMQP_VHOST=/ci
export AMQP_USER=gate3
export AMQP_PASSWORD=<your-password>

export LLM_BACKEND=openai
export LLM_BASE_URL=https://your-endpoint/v1
export LLM_MODEL=your-model
export LLM_API_KEY=<your-key>

node dist/main.js
```

启动后访问 `http://127.0.0.1:8787/` 查看状态面板。

### 3. Docker

```bash
docker build -t ticket-reviewer:latest .

docker run -d --name ticket-reviewer \
  -p 8787:8787 \
  -v ticket-review-data:/data \
  -e AMQP_HOST=host.docker.internal \
  -e AMQP_VHOST=/ci \
  -e AMQP_USER=gate3 \
  -e AMQP_PASSWORD=<your-password> \
  -e LLM_BACKEND=openai \
  -e LLM_BASE_URL=https://your-endpoint/v1 \
  -e LLM_MODEL=your-model \
  -e LLM_API_KEY=<your-key> \
  ticket-reviewer:latest
```

- 状态文件位于容器内 `/data/ticket-review-state.json`，**必须挂载 volume**，否则重建容器后历史记录丢失。
- 日志输出到 stdout/stderr，`docker logs -f ticket-reviewer` 查看；已配置 json-file 日志轮转。

### 4. DSH 插件形态

```bash
export AMQP_PASSWORD=<your-password>
dsh --profile <profile> --no-open
```

插件通过 `src/web/server.ts` 暴露：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/ticket-review/state` | 计数 + 最近记录 |
| POST | `/ticket-review/concurrency` | 调整消费者并发 |
| POST | `/ticket-review/page-size` | 调整面板分页 |

---

## 状态面板

`GET /` 内嵌单文件面板，无前端依赖，每 3 秒轮询：

| 路由 | 说明 |
| --- | --- |
| `GET /` | 看板页面 |
| `GET /healthz` | 健康探针 |
| `GET /readyz` | 就绪探针（AMQP 连接 + 消费监听） |
| `GET /api/status` | 计数、并发、分页、记录列表 |
| `GET /api/records/:id` | 单条记录详情 |

面板能力：verdict/scores 徽章、点击行展开详情（同时只展开一条）、分页（默认每页 15 条，可通过 `AGENT_PAGE_SIZE` 或页内下拉调整）、自动刷新、中英文切换（默认英文）、时间按北京时间（UTC+8）显示。

---

## 配置项

支持三种来源，优先级：**环境变量 > YAML（`TICKET_REVIEW_CONFIG`）> 代码默认值**。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AMQP_HOST` / `AMQP_PORT` / `AMQP_VHOST` | `127.0.0.1` / `5672` / `/ci` | MQ 连接（vhost 不要写成 `/ci` 以外的形式需与 broker 一致） |
| `AMQP_USER` / `AMQP_PASSWORD` | `gate3` / 空 | 用户名与口令，**口令必须注入，代码不内置默认值** |
| `QUEUE_*` | 见 MQ 拓扑 | exchange / routing key / queue 覆盖 |
| `LLM_BACKEND` | `dsh` | `dsh` 或 `openai`；standalone 必须为 `openai` |
| `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY` | 空 | OpenAI 兼容端点配置 |
| `LLM_TIMEOUT_MS` | `900000` | LLM 调用总预算（含瞬时错误重试），应小于 envelope 的 `ttl_ms` |
| `AGENT_MAX_CONCURRENCY` | `3` | 消费者并发（prefetch），clamp 1~64 |
| `AGENT_PAGE_SIZE` | `15` | 状态面板分页大小，clamp 1~100 |
| `AGENT_HTTP_PORT` | `8787` | standalone HTTP 端口 |
| `AGENT_STATE_FILE` | 见下 | 状态文件路径，空串表示仅内存 |
| `EVIDENCE_FETCH_ENABLED` / `_TIMEOUT_MS` | `false` / `5000` | 证据预取开关与超时 |
| `POLICY_PRIORITY_MISSING_BLOCKS_APPROVE` | `true` | Priority 缺失时禁止 approve |
| `POLICY_ASSIGNEE_UNKNOWN_BLOCKS_APPROVE` | `false` | Assignee unknown 时是否禁止 approve |
| `LOG_FORMAT` | `text` | `text` 人类可读日志；`json` 为 pino 结构化日志（容器采集） |

---

## 输出契约

结果形如：

```json
{
  "orchestrator": { "task_id": "...", "stage": "reviewer", "step_id": "t1", "attempt": 1, "idempotency_key": "...", "ttl_ms": 600000, "produced_by": "reviewer" },
  "agent": {
    "verdict": "approve",
    "reason_code": "ok",
    "scores": { "total": 90, "root_cause": { "status": "confirmed", "score": 100 } },
    "review": { "jira": { "findings": { "...": "..." } }, "requested_evidence": [] }
  }
}
```

- `verdict` 唯一合法值：`approve` / `needs_info` / `reject`，**唯一真源是模型输出**，`review` 下不重复携带。
- `agent.review` 不包含 `verdict`、`evidence_refs`、`reason_code`；`reason_code` 仅在 `agent.reason_code`。
- `reason_code` 取值：`ok`、`contradicted`、`root_cause_unverified`、`priority_missing`、`assignee_missing`、`verdict_inconsistent`、`llm_unavailable`、`contract_error`、`parse_error`。

---

## 已知行为：大模型不可用时

当前评审**完全依赖大模型**，没有规则兜底的裁决能力。当 LLM 不可访问（无客户端 / 网络不通 / HTTP 错误 / 超时）或输出无法解析时：

- 结果仍为 `needs_info`，但 `reason_code` 区分故障类型：运维故障为 `llm_unavailable`，模型有输出但解析失败为 `parse_error`，不再被 `root_cause_unverified` 覆盖
- `agent.review_meta` 记录 `agent_used=false`、`degraded=true`、`error_class`（parse / timeout / network / http / no_client / unknown）以及 backend / model / latency_ms
- 三维度 findings 为 `unverified` / `unknown`，描述为 `agent output unavailable`；`requested_evidence` 提示「评审服务暂不可用，请稍后重试」，不引导上游补工单材料
- 面板状态不是 `error`，错误信息保留在详情的「原始 LLM 输出」中
- 编排层仍会把 `needs_info` 视为可补信息并重投，最多两轮后转 `human_required`

因此模型故障期间，消息仍会消耗重试次数。后续可考虑：连续失败熔断、缩短 `LLM_TIMEOUT_MS`、降级 `nack(requeue)`、规则兜底等优化。

---

## 联调与测试

| 命令 | 用途 |
| --- | --- |
| `node scripts/send-command.mjs [file.json]` | 向消费队列投递纯 `{orchestrator, agent}` 并等待回包 |
| `node scripts/send-orch-envelope.mjs [file]` | 以编排层账号投递 command |
| `node scripts/mq-check.mjs` | 查看队列深度并监听结果 |
| `npm run e2e` | mock LLM 的端到端回归（不依赖真实 MQ） |

连接信息通过 `AMQP_URL` 注入，脚本内不内置任何口令。

---

## 文档

- [docs/architecture.md](docs/architecture.md)：完整设计文档（流水线、rubric、reason_code 全表、配置详解）
- [docs/field-contract.md](docs/field-contract.md)：字段契约协议（中文）
- [docs/field-contract.en.md](docs/field-contract.en.md)：字段契约协议（英文）
- [docs/pipeline.md](docs/pipeline.md)：gate3 评审流程图
- [examples/protocol/v1/](examples/protocol/v1/)：协议样例（input / output）
- [README.en.md](README.en.md)：English README
