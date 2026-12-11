# Ticket Review Agent 设计文档

> dsh-plugin-ticket-reviewer · rubric v2.5 · 单轮评审架构（调度权归编排层）
>
> 本文档以当前代码为准（`src/` 下实现），描述两种运行形态：DSH 插件（`src/index.ts`）与 standalone 容器服务（`src/main.ts`）。两者共用同一套消费与评审逻辑（`ReviewConsumer` / `processEnvelope`）。

## 1. 定位与架构契约

Ticket Review Agent 是 DSH（DeepSeek Harness）里的一个 LLM 工单评审插件：消费编排层投递的工单草稿，做**三维度 × 双平台**单轮评审，把 `verdict + reason_code + review` 返回给编排层。

**职责边界（核心契约）**：

| 职责 | 归属 |
| --- | --- |
| 评审一次、产出 verdict / reason_code / review | Agent（本插件） |
| 轮次控制与 `loop_seq` | 编排层。Agent 单轮评审，**输出体不含 `loop_seq`**；状态面板内部记录恒记 `1` |
| `approve` → 传给下一层 Agent | 编排层 |
| `needs_info` → 传回上游补字段，重新投递（最多两轮） | 编排层 |
| 超过两轮 → 标记人工处理（human_required） | 编排层 |
| `reject` → 终止 + 留审计 | 编排层 |
| `orchestrator` 信封字段校验 | 编排层。Agent 不校验 |

Agent 不做 loop、不产 `human_required`。`llm_unavailable / parse_error / contract_error / verdict_inconsistent` 由 Agent 产出，编排层据此决定是否人工介入。`llm_unavailable` 表示 LLM 运维故障（无客户端 / 网络 / HTTP / 超时），与业务性的 `root_cause_unverified` 严格区分。

## 2. 运行形态与入口

### 2.1 DSH 插件（`src/index.ts`）

- `apply(ctx, config)` → `resolveConfig(config)` → `new ReviewConsumer(...)`。
- 挂载时 `ctx.effect(() => { consumer.start(); return () => consumer.stop() })`，卸载即优雅关闭 MQ 连接。
- 条件注入：
  - `webServer` 存在 → 注册面板路由（`/ticket-review/*`，见 `src/web/server.ts`）。
  - `agents` 存在 → `consumer.setAgents(agents)`，LLM 走 DSH AgentsService。
  - `agentDefaultModel` 存在 → 用宿主默认 provider/model 补 `review` 路由（仅在配置为空时）。
- `agent.consoleLog=true` 时额外注册 stdout 日志导出器。

### 2.2 standalone（`src/main.ts`）

- 配置来源优先级：env 覆盖 > `TICKET_REVIEW_CONFIG` 配置文件（`.yaml/.yml` 按 YAML，其余按 JSON）> `DEFAULT_CONFIG`。
- 启动校验：**必须** `LLM_BACKEND=openai`、`LLM_BASE_URL`、`LLM_MODEL` 齐全，否则启动即退出（`validateLlmBackend`）。
- 内嵌 HTTP dashboard（`src/web/http.ts`，默认端口 8787，`AGENT_HTTP_PORT=0` 关闭）。
- 信号处理：`SIGTERM/SIGINT` → 先关 HTTP、再 `consumer.stop()`（flush 状态 + 关 MQ）；`uncaughtException` / `unhandledRejection` 记录后 `exit(1)`。
- 未 ack 消息由 RabbitMQ 自动 requeue（at-least-once）。

## 3. MQ 拓扑与消息形状

```
编排层
  │ publish
  ▼
ci.cmd exchange (topic)  ──rk: ci.cmd.reviewer.gate3──▶  q.agent.reviewer.gate3   （Agent 消费）
                                                              │ 单轮评审
                                                              ▼
编排层 ◀──rk: ci.result.reviewer.gate3──  ci.result exchange (topic) ◀── publish
  │
  ▼
q.orch.reviewer.gate3
```

| 项 | 值（默认） |
| --- | --- |
| 消费 exchange / routing key | `ci.cmd` / `ci.cmd.reviewer.gate3` |
| 消费队列 | `q.agent.reviewer.gate3`（durable，DLX=`ci.dlx`） |
| 结果 exchange / routing key | `ci.result` / `ci.result.reviewer.gate3` |
| 结果队列（编排层收） | `q.orch.reviewer.gate3` |
| AMQP | `amqp://127.0.0.1:5672`，vhost `/ci`，user `gate3`，password 必须通过 `AMQP_PASSWORD`（或 `env:VAR` 引用）注入 |
| 消费模式 | manual ack；`prefetch = maxConcurrency`（默认 3）；断线指数退避重连 1s→30s |
| 拓扑声明 | `assertTopology=false` 默认不声明 exchange/queue；true 时启动即声明 |

### 3.1 入站消息（唯一形状）

消息体必须是一个 JSON 对象，且含 `.agent` 对象——即纯业务体：

```json
{ "orchestrator": {}, "agent": {} }
```

`handleDelivery` 的判定（`src/core/consumer.ts`）：

- JSON 解析失败 / 消息体不是对象 / 缺 `.agent` → `nack(msg, false, false)` 进 `ci.dlx`，**不产 result**。
- 通过后统一塞成内部 `CommandEnvelope`（`payload.input = body`），`msg_id` 取 `orchestrator.task_id`，缺失回退 `orchestrator.msg_id`。
- 处理中未知异常 → 首次延迟 1s 后 `nack(msg, false, true)` 重投一次；重投（`redelivered=true`）仍失败 → `nack(msg, false, false)` 进 `ci.dlx`，**不产 result**。避免坏消息零延迟热循环。

> 当前实现**只接受** `{orchestrator, agent}` 这一种形状，不解析外层 `payload.input` 信封。

### 3.2 出站消息

直接 publish `JSON.stringify(TicketReviewOutput)`（纯 `{orchestrator, agent}`，无外层信封），属性：`persistent`、`contentType=application/json`、`type=result`、`appId=producedBy`、`messageId=task_id|msg_id`。publish 成功后 `ack`。

## 4. 数据契约（纯 `{orchestrator, agent}`）

示例见 `../examples/protocol/v1/input.json` / `../examples/protocol/v1/output.json`。

### 4.1 input

```jsonc
{
  "orchestrator": { /* 编排层信封；Agent 不读不校验 */ },
  "agent": {
    "case_id": "...", "task_id": ..., "trace_id": "...", "draft_id": "...",
    "recommendation": "create",
    "root_cause": { "status", "summary", "issue_domain", "component", "regression", "ownership" },
    "duplicate_check": { "jira": {...}, "azure_devops": {...} },
    "drafts": {
      "jira":         { "Priority": "P2", "assignee": null, "summary", "description": {...}, ... },
      "azure_devops": { "fields": { "Microsoft.VSTS.Common.Priority": "P2", "System.AssignedTo": null, ... } }
    },
    "evidence_refs": [ { "type": "original_case_log", "uri": "http://..." }, ... ]
  }
}
```

### 4.2 output（代码实际产物）

```jsonc
{
  "orchestrator": {
    /* = input.orchestrator，但：msg_type 强制为 "result"；data_source 强制为 "gate3"；
       ttl_ms 被删除；其余字段原样保留 */
  },
  "agent": {
    "evidences": 2,              // = len(input.agent.evidence_refs)，守恒
    "verdict": "approve",        // approve | needs_info | reject
    "reason_code": "ok",
    "task_id": 11752202,         // input.agent.task_id 原样回填
    "draft_id": "draft-...",     // input.agent.draft_id 原样回填
    "root_cause": { /* input.agent.root_cause 原样（含 status） */ },
    "drafts": { /* input.agent.drafts 原样深拷贝 */ },
    "review": {
      "agent_output": { "text": "≤800 字符" },
      "jira":         { "findings": { "root_cause", "priority", "assignee" } },   // 平台存在且有 findings 时
      "azure_devops": { "findings": { ... } },
      "verdict_inconsistent": true,   // 仅模型放宽被拦时
      "conservative": true,           // 仅模型偏严被采纳时
      "requested_evidence": [ /* 非空时带出 */ ]
    },
    "scores": {                  // 仅当模型返回且解析成功时出现
      "root_cause": { "status", "score": 0-100, "detail" },
      "priority":   { "status", "score": 0-100, "detail" },
      "ownership":  { "status", "score": 0-100, "detail" },
      "total": 0-100
    },
    "review_meta": {             // 评审过程元信息（运维排障用）
      "agent_used": true,        // 是否真正拿到 LLM 结构合法输出
      "degraded": false,         // LLM 不可用或输出结构不达标时为 true
      "error_class": "timeout",  // 仅失败时出现：parse|timeout|network|http|no_client|unknown
      "backend": "openai",
      "model": "gate3-8b",
      "latency_ms": 1234
    }
  }
}
```

要点（与旧文档的差异，均按代码）：

- **回填** `task_id` / `draft_id`（取自 `input.agent`）；**不含** `loop_seq`、`case_id` / `trace_id`、`duplicate_check`、`recommendation`——输出 `agent` 只组装上表字段。
- `review` **不含** `reason_code` 与 `evidence_refs`：结论真源是 `agent.verdict` / `agent.reason_code`，证据引用不回填到 `review`。
- `orchestrator` 并非逐字透传：`msg_type`→`result`、`data_source`→`gate3`、删除 `ttl_ms`（见 `buildSkeleton`，`src/core/output.ts`）。
- `root_cause` 原样回填（含 `status`），Agent 不按 verdict 改写上游声明值。
- `drafts` 原样回填；声明值漂移会被快照比对拦截并自动纠正（见 §10）。

### 4.3 入站校验

分两层：

1. **消息层**（`handleDelivery`）：消息体是 JSON 对象且 `.agent` 是对象；否则进 DLQ。
2. **管道内 L1**（`validateContract`，`src/core/ingest.ts`）：除校验 `input` / `input.agent` 为对象外，还要求 `agent.root_cause` 是含至少一个 key 的对象（`{}` 视为缺失）、`agent.drafts` 含可识别的 jira / azure_devops 草稿、`agent.evidence_refs` 为非空数组且至少一条带非空 `uri`。不满足 → 不调 LLM。

`validateContract` 失败（正常 MQ 路径下已被消息层拦掉）→ 不调 LLM，直接产 `needs_info + contract_error`：`review.agent_output.text` 写违规明细，`review.requested_evidence` 逐条写 `contract_violation: <field> — <reason>`，上游可按字段补齐。

"缺失"定义（`isMissing`，用于归一化与占位识别，**不用于 L1 门禁**；L1 对 `root_cause` 只判空对象）：`null / 空串 / 纯空白 / 空数组 / mock-* 前缀 / todo / xxx / .... / NA / N/A / null / none / - / —`。

## 5. 处理流水线

`src/core/consumer.ts` `processEnvelope`：

```
① L1 校验 ──fail──▶ needs_info + contract_error（不进 LLM）
② freezeDeclaredSnapshot（Priority/assignee/evidence_refs 等读入即冻结）
②.5 证据预取（evidenceFetch.enabled 开关；失败降级不阻塞）
③ buildPromptBundle（System + User-D[rubric v2.5 + data_bundle] + User-S[JSON Schema]）
④ runTicketReview（LLM 调用 + 解析 + 结构校验；失败归类为 llm_unavailable / parse_error → needs_info，且**跳过基线表**）
⑤ checkVerdictConsistency（基线表 fail-closed，见 §8）
⑥ buildTicketReviewOutput（回填 + 快照比对 + 自动纠正；组装 review/scores）
⑦ publish {orchestrator, agent} 到 ci.result + ack
```

`record.loop_seq` 在状态记录里恒为 `1`（单轮），不进入输出报文。

## 6. 三维度评审规则（rubric v2.5）

对 jira / azure_devops **每个平台独立**输出三维度，不合并。平台按 `drafts` 存在性动态识别（`detectPlatforms`，`src/core/ingest.ts`）：只识别 `jira` 与 `azure_devops`；**没有 "ticket" fallback**，两者都缺时平台集合为空。

### 6.1 根因 root_cause

| status | 判定 |
| --- | --- |
| `confirmed` | 内部自洽（summary↔issue_domain↔component↔ownership 同域）+ 有可解析的 original_case_log + 与草稿 title/observed_result 一致 |
| `unverified` | 逻辑自洽但 evidence_refs 为空 / 只有非 original_case_log / 全部 URI 不可解析 |
| `contradicted` | 证据与根因现象互斥，或 ownership 与 component 冲突 |

- evidence_refs 是证据**唯一来源**；drafts 内嵌 regression_evidence 一律视作备注。
- `guilty_commit` 为 mock- 占位不扣分，只在 description 注明。

### 6.2 测试环境一致性（rubric 注入）

- `data_bundle.drafts.{jira,azure_devops}.environment` 是复现场景的版本/配置快照（GPU / kernel / driver / branch）。
- environment 存在时：original_case_log 里的版本号应与 environment 大致匹配；不匹配则根因至多 `unverified`。
- environment 缺失或占位时：不作为判定依据，description 注明"无环境信息支撑"。

### 6.3 证据预取注入

- `data_bundle.evidence_contents` 是 refs 的实际拉取结果：`fetched` 的 content 是根因判定**首要根据**，须引用具体行/关键字。
- `inaccessible` 等同该证据不存在；全部 inaccessible 或 refs 为空 → 根因最多 `unverified`。
- 无 `evidence_contents` 字段时（未开预取），按 refs 元数据结构性判定。

### 6.4 优先级 priority

代理评分：影响多 ASIC(+2) / sw_blocker(+2) / release 分支(+2) / 有 guilty_commit(+1) / 稳定复现(+1) / 有 workaround(-1) / 偶发(-1) / 仅单机(-1)。
分档：`≥4 → P1`，`1~3 → P2`，`≤0 → P3`。

| status | 判定 |
| --- | --- |
| `match` | 声明值与建议档位同档；差一档且理由清晰也算 match（description 注明保留意见） |
| `mismatch` | 声明 P1 但影响面仅单机单次，或差两档及以上 |
| `unknown` | 声明值缺失 / 影响面字段大面积缺失 |

### 6.5 责任人 assignee

- `ownership.triage_assignment` 与 `root_cause.component` 是否同域（例：AMDGPU Display ↔ amdgpu_dm 成立）。
- `triage_category / triage_assignment / component` 三字段自洽。
- drafts.assignee / System.AssignedTo 是落地字段，为空不影响 status，只在 description 注明"待落地"。

| status | 判定 |
| --- | --- |
| `match` | 归属成立 |
| `mismatch` | ownership 与 component 冲突 |
| `unknown` | ownership 整体缺失 |

### 6.6 结论与打分

- `approve`：三维度都成立，或仅剩责任人未落地这类可后补缺失。
- `needs_info`：根因证据不足 / 优先级未定义 / 关键字段缺失；**必须给非空 requested_evidence**。
- `reject`：根因与证据/现象矛盾，或归属明显指错。

打分（层 1，LLM 原生打分，输出到 `agent.scores`）：

- 各维度 0-100 整数：根因 confirmed=100 / unverified=50 / contradicted=0；优先级与责任人 match=100 / mismatch=0 / unknown=50。
- `total` = 根因×0.4 + 优先级×0.3 + 责任人×0.3（保留 1 位小数）；模型缺失时由 `parseScores` 兜底计算。
- 打分与 verdict 互为印证，但不强制。

## 7. LLM 调用、解析与结构校验

[`reviewer.ts`](../src/review/reviewer.ts) / [`parse.ts`](../src/review/parse.ts)：

- **LlmClient 抽象**，两种实现：
  - `DshAgentsClient`：`agents.create()` → `followup` + `whenIdle` + `snapshotEvents`，取最后一条 `assistant/message` 文本。
  - `OpenAiCompatClient`：`POST {baseUrl}/chat/completions`，`{model, messages:[user]}`。
- 超时（`review.timeoutMs`，默认 900000ms）是**所有尝试共享的总预算**：每次 `ask` 只拿剩余时间，耗尽抛 `ReviewTimeoutError`。
- **瞬时错误重试 2 次**：仅 429 / 5xx / 网络错误（`isRetryableReviewError`），退避 1s、2s；4xx（如上下文超长 400）、超时、解析错误不重试，直接失败。
- **解析重试 1 次**：仅当模型无输出或抠不出 JSON 对象时重试，第二次请求追加修复指令（要求只输出最小 JSON），不再原样重发；实际重试次数记入结果 `parseRetry` 与状态记录 `parse_retry`（内部观测，不进出站契约）。仍失败 → `ParseError`，其 `attempts` 记录已完成的解析尝试次数。
- 解析重试前若总预算已耗尽，直接抛 `ParseError`（而非等 `ask` 超时），避免被误归为 `timeout`。
- 会话在成功/失败/超时路径都会在 `finally` 中先 `cancel()` 再 `dispose()`，避免后台 agent 空转。
- **失败归类**（`classifyReviewFailure`）：区分运维故障与模型输出问题，并写入 `output.agent.review_meta`：

  | 异常 | reason_code | error_class |
  | --- | --- | --- |
  | `ReviewTimeoutError` | `llm_unavailable` | `timeout` |
  | 无 LLM 客户端 | `llm_unavailable` | `no_client` |
  | OpenAI 兼容 HTTP 非 2xx | `llm_unavailable` | `http` |
  | 网络错误（ECONNREFUSED / fetch failed 等） | `llm_unavailable` | `network` |
  | `ParseError` | `parse_error` | `parse` |
  | 其他 | `llm_unavailable` | `unknown` |

  失败时直接产出 `needs_info` 并**跳过基线表**，否则 reason_code 会被 `root_cause_unverified` 覆盖，运维故障与「证据不足」无法区分。`requested_evidence` 给「评审服务暂不可用，请稍后重试」或「评审模型输出异常，请稍后重试」，不引导上游补工单材料。
- **结构校验**（`validateLlmOutput`）：
  - `verdict` 非合法枚举 → 默认 `needs_info` 并记 issue。
  - 平台 findings：`status` 必须落枚举；`description` 缺失或过短（<40）会记录 issue 并标记 degraded；description 占位（`....` / `略` 等）同样标记。
  - 预期平台块整体缺失 → 该平台不出现在 `review` 中，标记 degraded。
  - `requested_evidence` 归一化为非空字符串数组；`scores` 做基本合法性校验（0-100 整数），不合法则忽略。
- degraded 不阻断流程，仍用校验后的 `llmOutput` 继续一致性校验。

## 8. verdict 一致性校验（fail-closed）

[`consistency.ts`](../src/review/consistency.ts)：模型给结论，基线表比对，**只拦模型比基线更宽松的情况**。基线只在"有 findings 的平台"上计算；无 findings 时基线为 `approve / ok`。

基线判定（顺序即优先级，命中即停）：

1. 任一平台任一维度 `contradicted` / `mismatch` → 应为 `reject`（reason_code=`contradicted`）
2. 任一平台 `root_cause=unverified` → 应为 `needs_info`（`root_cause_unverified`）
3. 任一平台 `priority=unknown` → 应为 `needs_info`（`priority_missing`；策略 `priorityMissingBlocksApprove` 默认 true）
4. 任一平台 `assignee=unknown` → 应为 `needs_info`（`assignee_missing`；策略 `assigneeUnknownBlocksApprove` 默认 false）
5. 都不命中 → 应为 `approve`（`ok`）

比对规则（严重度 reject(2) > needs_info(1) > approve(0)）：

- 模型 = 基线 → 直接采纳（reason_code 用基线原因）。
- 模型更严（保守）→ 采纳模型结论，记 `conservative=true`，不算失败。
- 模型更宽松 → **fail-closed 降档到基线**，记 `verdict_inconsistent=true`；reason_code 优先用基线具体原因，reject 且基线原因非 `contradicted` 时才用 `verdict_inconsistent`。

`requested_evidence` 合并（`mergeRequestedEvidence`）：

- 非 needs_info：带回模型给的清单（可能为空）。
- needs_info：模型给了非空清单 → 采纳；否则按 findings 兜底生成（补 original_case_log / 补 Priority / 补 assignee）。
- 输出阶段再兜底：needs_info 仍为空时填 `["请补充工单所需的证据、声明值或字段"]`。

## 9. reason_code 全表

| reason_code | 含义 | 产出方 |
| --- | --- | --- |
| `ok` | 评审通过 | Agent |
| `contradicted` | 根因/优先级/责任人存在矛盾 | Agent |
| `root_cause_unverified` | 根因证据不足 | Agent |
| `priority_missing` | 优先级缺失/未知 | Agent |
| `assignee_missing` | 责任人未知（且策略要求阻断） | Agent |
| `verdict_inconsistent` | 模型结论与 findings 矛盾且无具体原因 | Agent |
| `llm_unavailable` | LLM 不可用（无客户端 / 网络 / HTTP / 超时），降级 needs_info | Agent |
| `parse_error` | 模型有输出但无法解析为合法 JSON，降级 needs_info | Agent |
| `contract_error` | L1 校验失败 / 回填声明值漂移 | Agent |
| `human_required` | **编排层**在两轮 needs_info 后标记；Agent 不产出 | 编排层 |

## 10. 输出回填与守恒

[`output.ts`](../src/core/output.ts)：

- `agent.evidences` = `snapshot.evidence_count` = `len(input.agent.evidence_refs)`，守恒。
- `agent.task_id` / `agent.draft_id` 从 `input.agent` 原样回填。
- `agent.root_cause` / `agent.drafts` 原样回填（`drafts` 深拷贝）。
- **回填快照比对**（`verifyBackfill`）：目前比对 `drafts.jira.Priority` 与 `drafts.azure_devops.fields["Microsoft.VSTS.Common.Priority"]`。
  - 有漂移 → 以快照值写回纠正；若当前 `reason_code === 'ok'`，则同时把 `verdict` 改为 `needs_info`、`reason_code` 改为 `contract_error`。
  - 其余 verdict（如 reject / 已 inconsistent）不改判，仅纠正值。

## 11. 证据预取（evidenceFetch，可配置开关）

[`evidence.ts`](../src/evidence/evidence.ts)。默认**关闭**；上真实环境后在配置里打开。

```yaml
agent:
  evidenceFetch:
    enabled: false      # true 后评审前真实拉取 evidence_refs
    timeoutMs: 5000     # 单条 URI 超时，下限 500
    maxChars: 4000      # 注入 prompt 的单条内容截断，下限 200
```

行为：

- 对全部 refs 用 `Promise.all` 并发拉取（返回顺序与 refs 一致），仅支持 http/https。
- 永不抛异常——单条失败降级，不影响整条消息评审。
- 拉到：内容超过 maxChars 时保留**头部 60% + 尾部 40%**，中间插入「中间省略 N 字符，原文共 M 字符」标注（编译失败堆栈通常在日志尾部）；`content_chars` 记原始长度。
- 拉不到：`status=inaccessible` + reason，LLM 视作证据不存在。

`EvidenceContent.status / reason`：

| status | reason | 说明 |
| --- | --- | --- |
| `fetched` | — | 拉到内容（已截断） |
| `inaccessible` | `unsupported_scheme` | 非 http/https 或 uri 非法/为空 |
| `inaccessible` | `fetch_unavailable` | 运行时无 fetch |
| `inaccessible` | `timeout` | 超时（AbortController） |
| `inaccessible` | `http_error` | 非 2xx，带 `http_status`（真实环境 401/403 可区分鉴权问题） |
| `inaccessible` | `fetch_error` | DNS/拒连等网络错误 |

> 未实现：拉取条数上限（`maxFetchCount`）。当前为全部并发拉取、无条数上限。

## 12. 配置项

`resolveConfig`（[`consumer.ts`](../src/core/consumer.ts)）与 `DEFAULT_CONFIG`：

```yaml
amqp:    { protocol: amqp, hostname: 127.0.0.1, port: 5672, vhost: /ci, username: gate3,
           password: env:AMQP_PASSWORD, heartbeat: 30 }      # password 支持 env:VARNAME
queue:   { exchange: ci.cmd, resultExchange: ci.result,
           consumer: q.agent.reviewer.gate3, consumerRoutingKey: ci.cmd.reviewer.gate3,
           resultRoutingKey: ci.result.reviewer.gate3, resultQueue: q.orch.reviewer.gate3, dlx: ci.dlx }
agent:
  stage: reviewer / stepId: t1 / producedBy: reviewer
  maxConcurrency: 3        # prefetch，clamp 1-64
  pageSize: 15             # 状态面板分页，clamp 1-100
  assertTopology: false    # true 时启动即声明 exchange/queue
  consoleLog: false
  stateFile: ~/.dsh/ticket-review-state.json   # 受 DSH_PROFILE_DIR 影响；空串则仅内存
  loopLimit: 2             # 仅记录/日志用途，Agent 不做 loop
  review:  { enabled: true, backend: dsh, provider: '', model: '', baseUrl: '', apiKey: '', timeoutMs: 900000 }
  evidenceFetch: { enabled: false, timeoutMs: 5000, maxChars: 4000 }
  policy:  { priorityMissingBlocksApprove: true, assigneeUnknownBlocksApprove: false }
```

- `review.backend`：`dsh`（默认，用 AgentsService）或 `openai`（用 OpenAI 兼容 API）。
- `provider/model` 为空时由 DSH 注入默认 agents 路由；standalone 必须显式给 `baseUrl/model`。
- `password` / `apiKey` 支持 `env:VARNAME` 形式。
- standalone 环境变量覆盖：`AMQP_*`、`QUEUE_*`、`AGENT_*`、`LLM_*`（或 `REVIEW_*` 别名）、`EVIDENCE_FETCH_*`、`POLICY_*`、`TICKET_REVIEW_CONFIG`、`TICKET_REVIEW_DEBUG`、`LOG_FORMAT`、`AGENT_HTTP_PORT`（详见 `src/main.ts` 头部注释）。

## 13. 状态、面板与 HTTP

- `ReviewState`（[`state.ts`](../src/runtime/state.ts)）：最近记录（默认上限 100）+ 计数（received/approved/needs_info/rejected/human_required/errors/llm_ok/llm_error/llm_timeout/degraded）+ 并发/分页；JSON 文件防抖持久化（`persistence.ts`），重启时把残留 `processing` 置 `error`。
- 记录字段：`msg_id`（= task_id）、`case_id`、`draft_id`、`loop_seq`（记 1）、`evidences_count`、`platforms`、`status`、`verdict`、`reason_code`、`scores`、`review_meta`（agent_used / degraded / error_class / backend / model / latency_ms）、`review`（裁剪 `agent_text_preview` 到 300 字，另含 `evidence_refs` 供面板展示）、耗时。
- **DSH 面板**（`src/web/server.ts` + `client.js`）：
  - `GET /ticket-review/state`、`POST /ticket-review/concurrency`、`POST /ticket-review/page-size`。
  - `client.js` 注册侧边栏入口与主页面，2s 轮询，支持并发/每页调整。
- **standalone HTTP**（`src/web/http.ts` + `src/web/ui.ts`）：
  - `GET /`（内嵌单文件 HTML 面板）、`GET /healthz`、`GET /readyz`、`GET /api/status`、`GET /api/records/:id`。

## 14. 部署与运行

### 14.1 DSH 插件

```bash
# 1) RabbitMQ（podman 容器）
podman start gate3-rabbit

# 2) 编译（dsh 加载 dist/*.js，改 TS 后必须重新编译）
cd /mhhCode/test003/dsh-plugin-ticket-reviewer && npx tsc -p tsconfig.json

# 3) 启动 DSH（前台；token 打在 stdout）
export AMQP_PASSWORD=<your-password>
dsh --profile gate3-8b --no-open     # web 端口 3080
```

### 14.2 standalone / 容器

- `Dockerfile`：多阶段（builder 编译 → `npm prune --omit=dev` → runtime 非 root + tini），`CMD node dist/main.js`，暴露 8787。
- 启动需 `LLM_BACKEND=openai`、`LLM_BASE_URL`、`LLM_MODEL`（缺一即退出）；状态文件默认 `/data/ticket-review-state.json`（挂 volume）。

## 15. 测试

| 工具 | 用途 |
| --- | --- |
| `node scripts/send-command.mjs [file.json]` | 向 `q.agent.reviewer.gate3` 发布纯 `{orchestrator, agent}` 并等待回包；`--reason=approve\|reject\|needs_info` 生成对应场景 |
| `node scripts/send-orch-envelope.mjs [file]` | 用编排层账号（`ci_orch`）投递 command |
| `node scripts/mq-check.mjs` | 查消费/结果队列深度并监听结果 |
| `scripts/e2e.mjs` + `e2e-consistency.mjs` | mock LLM 的端到端回归（不依赖真实 MQ） |

覆盖场景：

- approve：P2 + 2 条证据 → `approve / ok`，三维度双平台完整 findings。
- reject：ownership 矛盾 + P1 → `reject / contradicted`。
- needs_info：证据不可解析 / Priority 缺失 / 字段缺失 → `needs_info` + 非空 requested_evidence；`root_cause` / `drafts` / `evidence_refs` 整体缺失则更早被 L1 拦成 `contract_error`。
- 证据预取：本地 HTTP server 拉到真实内容 / DNS 失败→fetch_error / 非 http→unsupported_scheme / 拒连→fetch_error / 空 refs→[]。

## 16. 后续规划

- `maxFetchCount`：证据预取条数上限（未实现，当前全量并发）。
- Jenkins 鉴权：真实环境需要 token/cookie headers，`http_error` 的 `http_status` 已能区分 401/403。
- human_required：由编排层在两轮 needs_info 后落地，Agent 侧无需改动。
