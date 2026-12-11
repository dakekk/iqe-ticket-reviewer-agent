# Gate3 Reviewer 工单评审流程图（单轮评审架构 · rubric v2.5）

```mermaid
flowchart TD
    A[入站 — 唯一形状<br/>纯 JSON body<br/>{ orchestrator, agent }] --> B{消息层校验<br/>JSON 对象 且 .agent 是对象?}
    B -- 否 --> R0[nack requeue=false<br/>进 ci.dlx · 不产 result]
    B -- 是 --> C{管道内 L1 validateContract<br/>agent 基础字段齐全?}
    C -- 否 --> R1[needs_info + contract_error<br/>不进 LLM]
    C -- 通过 --> S[freezeDeclaredSnapshot<br/>Priority/assignee/evidence_refs 读入即冻结]
    S --> E{证据预取开关<br/>evidenceFetch.enabled?}
    E -- "否（默认）" --> F0[LLM 按 refs 元数据<br/>结构性判定]
    E -- 是 --> E2[并发拉取 URI 内容<br/>注入 data_bundle.evidence_contents<br/>单条失败降级不阻塞]
    E2 --> F0
    F0 --> G{LLM 三维度 × 平台评审<br/>rubric v2.5 · 总预算 900 秒<br/>瞬时错误重试 2 次 · 解析重试 1 次}
    G -- approve --> I[approve<br/>三维度全部成立]
    G -- needs_info --> J[needs_info<br/>证据不足 / 字段缺失 / 质量不达标]
    G -- reject --> K[reject<br/>矛盾 / 不同域]
    G -- 失败/超时/解析失败 --> L[fail-closed<br/>needs_info + llm_unavailable/parse_error<br/>findings 置 unverified/unknown<br/>跳过基线表]
    I --> V{L2 基线表一致性<br/>fail-closed}
    J --> V
    K --> V
    L --> M
    V -- 模型更宽松 --> W[降档到基线<br/>verdict_inconsistent=true]
    V -- 一致 / 模型更严 --> X[采纳模型结论<br/>更严时 conservative=true]
    W --> M[组装结果报文<br/>evidences 守恒 · root_cause/drafts 原样回填<br/>orchestrator: msg_type=result / data_source=gate3 / 删 ttl_ms]
    X --> M
    M --> N[发布 ci.result.reviewer.gate3<br/>body = { orchestrator, agent }]
    M --> O[写入状态文件<br/>面板记录 loop_seq=1]
    N --> P{编排层按 verdict 路由}
    P -- approve --> Q[传给下一层 Agent]
    P -- needs_info --> Q2[回上游补字段<br/>编排层控制 ≤2 轮]
    P -- reject --> Q3[终止 + 留审计]
    Q2 -- 超过 2 轮 --> Q4[human_required<br/>编排层标记转人工]
```

## 纯文本版

```
编排层 ──命令──► MQ ──► 入站唯一形状：纯 JSON body { orchestrator, agent }
                              │
                      消息层校验（JSON 对象 + .agent 是对象）
                        /                      \
                   否（进 ci.dlx）           是
                   nack requeue=false      L1 validateContract（agent 基础字段齐全）
                   （不产 result）           /                    \
                                       否（contract_error）      通过
                                       needs_info+contract_error  冻结声明值快照
                                       （不进 LLM）
                                                                   │
                                                          证据预取开关开着?
                                                            /          \
                                                           否           是
                                                           │            │
                                                   按 refs 元数据    并发拉取 URI 内容
                                                   结构性判定        注入 prompt（失败降级）
                                                         \          /
                                                    LLM 三维度×平台评审 (rubric v2.5, 总预算≤900s, 瞬时错误重试2次, 解析重试1次)
                                                     /      |       \        \
                                                 approve  needs_info reject  失败/超时/解析失败
                                                   |        |        |         |
                                                全部成立  不足/缺失  矛盾/不同域  fail-closed
                                                   |        |        |    needs_info+llm_unavailable/parse_error
                                                   |        |        |    （跳过基线表，保留运维故障原因）
                                                    \       |       /        /
                                                     L2 基线表一致性校验 (fail-closed)
                                                     放宽→降档 / 一致→采纳 / 偏严→采纳
                                                      \        |       /       /
                                                       组装结果报文
                                    evidences 守恒 · root_cause/drafts/task_id/draft_id 原样回填
                                    orchestrator: msg_type=result / data_source=gate3 / 删 ttl_ms
                                    （输出体不含 loop_seq / case_id / trace_id / duplicate_check）
                                                         /            \
                                          MQ(ci.result.reviewer.gate3)   状态文件
                                           编排层按 verdict 路由         面板记录 loop_seq=1
                                       approve下传 / needs_info回补≤2轮 / reject终止
                                       (超过 2 轮 → 编排层标记 human_required 转人工)
```

## 关键点

### 入站形状（唯一）

Reviewer 只接受纯 `{orchestrator, agent}` 对象（无外层信封）。`handleDelivery` 先做消息层校验：JSON 解析失败 / 不是对象 / 缺 `.agent` → `nack(requeue=false)` 进 `ci.dlx`，不产 result。**不解析 `payload.input` 之类的编排层 v2 信封**。

### L1 契约门

`validateContract` 要求 `input` / `input.agent` 是对象，并硬校验三项基础字段：

- `agent.root_cause` 是含至少一个 key 的对象（`{}` 视为缺失）；
- `agent.drafts` 至少含一个可识别的 `jira` / `azure_devops` 草稿；
- `agent.evidence_refs` 为非空数组，且至少一条带非空 `uri`。

不满足 → 不调 LLM，直接 `needs_info + contract_error`，`requested_evidence` 逐条列出 `contract_violation: <field> — <reason>`。`contract_error` 还来自回填声明值漂移的自动纠正。

### LLM 超时与重试

默认 `review.timeoutMs = 900000ms`（15 分钟），与 orchestrator envelope `ttl_ms: 900000` 对齐；`LLM_TIMEOUT_MS` / `REVIEW_TIMEOUT_MS` 或 YAML 可覆盖。该值是**所有尝试共享的总预算**：429 / 5xx / 网络错误最多重试 2 次（退避 1s、2s），4xx、超时与解析错误不重试；解析失败额外修复重试 1 次。

### 评审核心（rubric v2.5）

- **三维度 × 平台**：root_cause（confirmed/unverified/contradicted）× priority（match/mismatch/unknown）× assignee（同域判定）。平台按 `drafts` 存在性识别，只认 `jira` / `azure_devops`；**无 "ticket" fallback**，两者都缺时平台集合为空（基线视为 approve）。
- **证据唯一来源是 `evidence_refs`**：drafts 内嵌 evidence 视作备注。预取开关 `evidenceFetch.enabled` 默认关；开启后 fetched 内容为首要根据，单条拉取失败降级 `inaccessible`，不阻塞整体评审。
- **环境一致性**：`drafts.*.environment` / `SystemInfo` 参与根因的环境一致性校验（版本不匹配 → 根因至多 unverified）。
- **L2 基线表 fail-closed**：只拦模型比基线更宽松的结论（降档 + `verdict_inconsistent=true`）；模型更严则采纳（`conservative=true`）。LLM 不可用/超时/网络错误 → `needs_info + llm_unavailable`（`review_meta.error_class` 标明 `timeout`/`network`/`http`/`no_client`）；模型输出无法解析 → `needs_info + parse_error`。两类失败都**跳过基线表**，避免 reason_code 被 `root_cause_unverified` 覆盖，`requested_evidence` 提示稍后重试而非补工单材料。
- **打分（可选）**：LLM 返回 `scores`（三维度 0-100 + 按 40/30/30 加权的 total）时透出到 `agent.scores`。

### 单轮评审与轮次

Agent 只评一次；输出体**不含 `loop_seq`**。轮次控制（approve 下传 / needs_info 回补 ≤2 轮 / reject 终止留审计 / 超两轮 `human_required`）全部归编排层。状态面板/状态文件内部记录恒记 `loop_seq=1`。

### 结果守恒与输出形状

- `orchestrator`：`msg_type` 强制 `result`、`data_source` 强制 `gate3`、删除 `ttl_ms`，其余原样。
- `agent.evidences` = input `evidence_refs` 条数；`root_cause` / `drafts` / `task_id` / `draft_id` 原样回填；声明值（Priority）漂移被快照比对拦截并自动纠正。
- **不回填**：`case_id` / `trace_id` / `duplicate_check` / `recommendation`。
- `review` 只含 `agent_output`、各平台 `findings`、`verdict_inconsistent` / `conservative`、`requested_evidence`；**不含** `reason_code` / `evidence_refs`。
- `agent.review_meta` 承载评审过程元信息：`agent_used`、`degraded`、`error_class`、`backend`、`model`、`latency_ms`，用于区分「运维故障」与「业务判定」。

### verdict 枚举（与 orchestrator 天然对齐）

| Agent verdict | orchestrator reviewer.gate3 verdict | 说明 |
|---|---|---|
| approve | approve | 一致 |
| needs_info | needs_info | 一致 |
| reject | reject | 一致 |
| — | rework | orchestrator gate2 专用，Agent 不产出 |

### 出站 publish

- exchange：`ci.result`
- routing key：`ci.result.reviewer.gate3`
- body：纯 `TicketReviewOutput`（`{orchestrator, agent}`，无外层信封），`persistent` + `contentType=application/json` + `type=result`
- 编排层路由只看 `agent.verdict` 与 `agent.reason_code`
