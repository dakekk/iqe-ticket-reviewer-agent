# Gate 3 Reviewer 字段契约协议（Ticket Reviewer Field Contract Protocol）

版本：v1 · 与当前代码一致（rubric v2.5 · 单轮评审架构）

依据：[architecture.md](./architecture.md)

受众：编排层集成方、上游 ticket_agent、下游工单消费方、Reviewer（Group B）维护者

本文档定义 Ticket Reviewer（Gate 3 评审步）的字段契约。Reviewer 是一个独立的 RabbitMQ 服务：它消费编排层投递的评审命令，对 ticket_agent 产出的工单草稿做**三维度 × 双平台单轮评审**，并把评审结果发布回编排层。它不直接调用下游 Agent——`approve / needs_info / reject` 的调度（下传、回补、终止、留审计）全部由编排层完成。

---

## 1. MQ 端点

| 方向 | Routing key | Queue | Publisher | Consumer |
|-|-|-|-|-|
| Reviewer 命令 | `ci.cmd.reviewer.gate3` | `q.agent.reviewer.gate3` | 编排层 | Reviewer 服务 |
| Reviewer 结果 | `ci.result.reviewer.gate3` | `q.orch.reviewer.gate3` | Reviewer 服务 | 编排层 |

每条消息**只有两个顶层段**，且这是 Reviewer 唯一接受的入站形状：

```json
{
  "orchestrator": {},
  "agent": {}
}
```

- `orchestrator` 携带传输、标识、重试、TTL 等信封字段。
- `agent` 携带业务体。
- 编排层只读取 `agent.verdict` 和 `agent.reason_code` 做路由。
- Reviewer 对 `orchestrator` **零校验**：不读、不验（只按 §2 的固定规则改写少量字段）。
- 消息体不是 JSON 对象或缺 `.agent` 对象 → `nack(requeue=false)` 进死信 `ci.dlx`，**不产结果**。

---

## 2. 信封契约（orchestrator）

### 2.1 命令（input.orchestrator）

编排层填写，Reviewer 不校验。

| 字段 | 类型 | 说明 |
|-|-|-|
| `msg_id` | string | 26 位大写 ULID；`task_id` 缺失时用作消息标识 |
| `msg_type` | enum | 消息类型；Reviewer 不校验 |
| `schema` | string | 契约版本 |
| `produced_at` | string | ISO8601 时间戳 |
| `task_id` | string | 流水线级标识；**输出 `messageId` 取此值** |
| `sub_task_id` | string | 子任务标识 |
| `data_source` | string | 上游阶段 |
| `step_id` | string | 执行计划步骤 |
| `attempt` | int | 投递尝试次数 |
| `idempotency_key` | string | `{sub_task_id}:{step_id}:{attempt}` |
| `ttl_ms` | int | 命令有效期（ms） |

### 2.2 结果（output.orchestrator）

**不是逐字透传**。`buildSkeleton` 的固定改写：

| 处理 | 字段 |
|-|-|
| 强制改写为 `"result"` | `msg_type` |
| 强制改写为 `"gate3"` | `data_source` |
| 删除 | `ttl_ms` |
| 原样保留 | 其余字段（`msg_id` / `schema` / `task_id` / `sub_task_id` / `produced_at` / `step_id` / `attempt` / `idempotency_key` 等） |

`agent` 业务体中的 `task_id` / `draft_id` **原样回填到 output**；`case_id` / `trace_id` 不回填（见 §6.3）。

---

## 3. Group B：上游必须提供的字段

### 3.1 传输层必需（消息层校验）

| 检查 | 通过条件 | 失败结果 |
|-|-|-|
| 消息体 | 是 JSON 对象 | `nack(requeue=false)` → `ci.dlx`，不产结果 |
| `agent` | 是对象 | `nack(requeue=false)` → `ci.dlx`，不产结果 |

管道内 `validateContract` 还会校验 `input` 与 `input.agent` 为对象，并要求三项基础字段齐全：`agent.root_cause` 非空、`agent.drafts` 含可识别的 jira / azure_devops 草稿、`agent.evidence_refs` 为非空数组且至少一条带非空 `uri`。失败产 `needs_info + contract_error`，不调用 LLM。

### 3.2 评审必需（缺失 → `needs_info + contract_error`，不进 LLM）

| 字段 | 类型 | Owner | 校验 / 评审影响 |
|-|-|-|-|
| `agent.root_cause` | object | ticket_agent | 缺失 / null / 非对象 / 空对象 `{}` → `contract_error`（非空对象即通过，不校验具体子字段） |
| `agent.drafts` | object | ticket_agent | 缺失、为空或不含 `jira` / `azure_devops` → `contract_error` |
| `agent.evidence_refs` | array of objects | 编排层 | 缺失 / 空数组 / 无任何非空 `uri` → `contract_error`；有 `uri` 后不可解析才降为根因 `unverified` |
| `drafts.jira.Priority` | string | ticket_agent | 缺失 → `priority=unknown` → `needs_info`（策略可配） |
| `drafts.azure_devops.fields["Microsoft.VSTS.Common.Priority"]` | string | ticket_agent | 同上，两平台需一致 |
| `agent.root_cause.ownership` | object | ticket_agent | 整体缺失 → `assignee=unknown`；`triage_assignment` 与 `component` 不同域 → `assignee=mismatch` → `reject` |
| `agent.root_cause.component` | string | ticket_agent | 与 ownership / issue_domain 联合判定同域自洽 |

### 3.3 可选 / 当前实现不消费的字段

| 字段 | 类型 | 说明 |
|-|-|-|
| `agent.task_id` / `agent.draft_id` | string | **输出原样回填**（task_id 同时用作消息标识） |
| `agent.case_id` | string | 仅用于**面板记录**，**不回填到 output** |
| `agent.trace_id` | string | 不参与判定、不回填 |
| `agent.duplicate_check` | object | 当前实现不消费、不透传 |
| `agent.recommendation` | string | 当前实现不消费、不透传 |
| `drafts.*.description.observed_result` | string | 根因与草稿现象一致性判定依据（进入 data_bundle） |
| `drafts.*.description.environment` / `Microsoft.VSTS.TCM.SystemInfo` | object | 复现场景版本/配置快照，用于环境一致性校验 |
| `drafts.*.description.regression_evidence` | — | **不参与判定**：内嵌证据一律视作备注，证据只看 `evidence_refs` |
| `agent.evidence_refs[].type` | string | `original_case_log` 优先；其他类型只作辅助 |

**缺失判定**（`isMissing`，用于归一化与占位识别，不用于传输层门禁）：`null` / 空串 / 纯空白 / 空数组 / `mock-*` 前缀 / `todo` / `xxx` / `....` / `NA` / `N/A` / `null` / `none` / `-` / `—` 均视为缺失。

---

## 4. Reviewer 输入 Mock

Routing key：`ci.cmd.reviewer.gate3`
Queue：`q.agent.reviewer.gate3`

```json
{
  "orchestrator": {
    "msg_id": "msg-1796361578009-45ek5o",
    "msg_type": "result",
    "schema": "v1",
    "produced_at": "2026-12-04T05:19:38Z",
    "task_id": "task-approve",
    "sub_task_id": "sub-01",
    "data_source": "ticket_agent",
    "step_id": "t1",
    "attempt": 1,
    "idempotency_key": "id-approve-5h6h",
    "ttl_ms": 900000
  },
  "agent": {
    "case_id": "demo-117522-mode1-reset-approve",
    "task_id": 11752202,
    "trace_id": "trace-0kyz242ln1",
    "draft_id": "draft-117522-mode1-reset-approve",
    "recommendation": "create",
    "root_cause": {
      "status": "confirmed",
      "source": "mock_regression_agent",
      "summary": "The issue is caused by a regression in the AMDGPU DKMS kernel driver GPU recovery path.",
      "issue_domain": "dkms_kernel_driver",
      "component": "amdgpu_dm",
      "regression": { "is_regression": true, "guilty_commit": "a1b2c3d" },
      "ownership": {
        "triage_category": "Kernel Driver",
        "triage_assignment": "AMDGPU Display",
        "developer": "mock-developer"
      }
    },
    "duplicate_check": {
      "jira": { "search_status": "not_run", "candidates": [] },
      "azure_devops": { "search_status": "not_run", "candidates": [] }
    },
    "drafts": {
      "jira": {
        "issue_type": "Defect",
        "summary": "[Navi31][RAS] dc_dmub_srv_log_diagnostic_data: DMCUB error - collecting diagnostic data during mode1_reset",
        "description": {
          "observed_result": "dc_dmub_srv_log_diagnostic_data: DMCUB error - collecting diagnostic data. Round 6 of 20 planned cycles.",
          "environment": "Ubuntu 24.04.5 LTS, kernel 7.0.0-44-generic, DKMS dev/dkms-7.2 build 11017."
        },
        "program": "Navi31",
        "assignee": null,
        "Priority": "P2"
      },
      "azure_devops": {
        "fields": {
          "System.Title": "[RAS][Navi31][DKMS 11017] mode1_reset",
          "System.AssignedTo": null,
          "System.AreaPath": null,
          "Microsoft.VSTS.Common.Priority": "P2",
          "Microsoft.VSTS.TCM.SystemInfo": {
            "asic": "Navi31",
            "kernel": "7.0.0-44-generic",
            "driver_branch": "dev/dkms-7.2"
          }
        }
      }
    },
    "evidence_refs": [
      { "type": "original_case_log", "uri": "http://jenkins/117522/logs/test_mode1_reset.log" },
      { "type": "rerun_log", "uri": "http://jenkins/117522/logs/rerun.log" }
    ]
  }
}
```

---

## 5. Reviewer 输出 Mock

Routing key：`ci.result.reviewer.gate3`
Queue：`q.orch.reviewer.gate3`

输出体就是 `{orchestrator, agent}`，无外层信封。以下为 approve 场景（字段与代码一一对应）：

```json
{
  "orchestrator": {
    "msg_id": "msg-1796361578009-45ek5o",
    "msg_type": "result",
    "schema": "v1",
    "produced_at": "2026-12-04T05:19:38Z",
    "task_id": "task-approve",
    "sub_task_id": "sub-01",
    "data_source": "gate3",
    "step_id": "t1",
    "attempt": 1,
    "idempotency_key": "id-approve-5h6h"
  },
  "agent": {
    "task_id": 11752202,
    "draft_id": "draft-117522-mode1-reset-approve",
    "evidences": 2,
    "verdict": "approve",
    "reason_code": "ok",
    "root_cause": {
      "status": "confirmed",
      "source": "mock_regression_agent",
      "summary": "The issue is caused by a regression in the AMDGPU DKMS kernel driver GPU recovery path.",
      "issue_domain": "dkms_kernel_driver",
      "component": "amdgpu_dm",
      "regression": { "is_regression": true, "guilty_commit": "a1b2c3d" },
      "ownership": {
        "triage_category": "Kernel Driver",
        "triage_assignment": "AMDGPU Display",
        "developer": "mock-developer"
      }
    },
    "drafts": { "…input.agent.drafts 原样深拷贝，声明值必须保留…" },
    "review": {
      "agent_output": { "text": "LLM 原文前 800 字符预览…" },
      "jira": {
        "findings": {
          "root_cause": { "status": "confirmed", "description": "evidence_refs 含 type=original_case_log 且 URI 可解析；summary↔issue_domain↔component↔ownership 同域自洽…" },
          "priority":   { "status": "match",      "description": "guilty_commit(+1) 落 1~3 档即 P2，与声明同档…" },
          "assignee":   { "status": "match",      "description": "AMDGPU Display ↔ amdgpu_dm 同域成立；assignee=null 仅待落地…" }
        }
      },
      "azure_devops": {
        "findings": {
          "root_cause": { "status": "confirmed", "description": "…" },
          "priority":   { "status": "match",      "description": "…" },
          "assignee":   { "status": "match",      "description": "…" }
        }
      }
    },
    "scores": {
      "root_cause": { "status": "confirmed", "score": 100, "detail": "…" },
      "priority":   { "status": "match",     "score": 100, "detail": "…" },
      "ownership":  { "status": "match",     "score": 100, "detail": "…" },
      "total": 100
    }
  }
}
```

**输出不含的字段**（与旧契约不同，均为当前实现事实）：

- 回填 `task_id` / `draft_id`；不含 `loop_seq`、`case_id` / `trace_id`、`duplicate_check`、`recommendation`。
- `review` 无 `reason_code`、无 `evidence_refs`；结论真源是 `agent.verdict` / `agent.reason_code`。
- `scores` 仅在模型返回且解析成功时出现。
- `review.requested_evidence` 仅在非空时出现；`verdict_inconsistent` / `conservative` 仅在对应条件出现。

### 5.1 判定规则（L2 基线表，fail-closed）

模型给出结论后，Reviewer 用基线表比对，**只拦模型比基线更宽松的情况**。基线只在"有 findings 的平台"上计算；无 findings 时基线为 `approve / ok`。基线判定（顺序即优先级，命中即停）：

| 优先级 | 条件 | 基线结论 | reason_code |
|-|-|-|-|
| 1 | 任一平台任一维度 `contradicted` / `mismatch` | `reject` | `contradicted` |
| 2 | 任一平台 `root_cause=unverified` | `needs_info` | `root_cause_unverified` |
| 3 | 任一平台 `priority=unknown` | `needs_info` | `priority_missing` |
| 4 | 任一平台 `assignee=unknown`（策略默认**不**阻断） | `needs_info` | `assignee_missing` |
| 5 | 都不命中 | `approve` | `ok` |

- 模型结论与基线一致 → 直接采纳（reason_code 用基线原因）。
- 模型更严（保守）→ 采纳模型结论，`review.conservative=true`，不算失败。
- 模型更宽松 → **降档到基线**，`review.verdict_inconsistent=true`；reason_code 优先用基线具体原因。
- LLM 不可用 / 超时 / 网络或 HTTP 错误 → 降级 `needs_info` + `llm_unavailable`（`agent.review_meta.error_class` 标明 `timeout` / `network` / `http` / `no_client`）；模型有输出但无法解析 → `needs_info` + `parse_error`。两类失败均**跳过基线表**，`findings` 全部置 `unverified` / `unknown`（`root_cause` 仍按 §6.3 原样回填 input，不改成 unverified），`requested_evidence` 提示稍后重试而非补工单材料。

### 5.2 needs_info 降级 Mock（llm_unavailable / parse_error）

Routing key 不变：`ci.result.reviewer.gate3`。业务降级与正常结果**走同一路由**，靠 `verdict / reason_code` 区分。

```json
{
  "orchestrator": { "…msg_type=result / data_source=gate3 / 无 ttl_ms…" },
  "agent": {
    "task_id": 11752202,
    "draft_id": "draft-117522-mode1-reset-approve",
    "evidences": 0,
    "verdict": "needs_info",
    "reason_code": "llm_unavailable",
    "root_cause": { "…input.agent.root_cause 原样回填（含上游 status）…" },
    "drafts": { "…input.agent.drafts 原样回填…" },
    "review": {
      "agent_output": { "text": "agent call failed: …" },
      "jira": {
        "findings": {
          "root_cause": { "status": "unverified", "description": "agent output unavailable" },
          "priority":   { "status": "unknown",    "description": "agent output unavailable" },
          "assignee":   { "status": "unknown",    "description": "agent output unavailable" }
        }
      },
      "requested_evidence": ["评审服务暂不可用，请稍后重试（无需补充工单材料）"]
    }
  }
}
```

另有两种不产 result 的技术路径：

- 消息体不是 JSON 对象或缺 `.agent` → `nack(requeue=false)`，进死信交换机 `ci.dlx`，**不回 result**。
- 处理中未知异常 → `nack(requeue=true)` 原地重投，**不回 result**。

---

## 6. 下游消费方：approve 后可用的字段

### 6.1 决策字段（编排层路由唯一依据）

| 字段 | 取值 | 说明 |
|-|-|-|
| `verdict` | `approve` | 三维度双平台全部成立，或仅剩可后补缺失 |
| `reason_code` | `ok` | 批准原因 |

> `loop_seq` **不在 Agent 输出体里**：轮次控制归编排层，Agent 单轮评审。状态面板内部记录恒记 `loop_seq=1`。

### 6.2 评审依据字段（对编排层不透明，供审计 / 下游参考）

| 字段 | 类型 | 说明 |
|-|-|-|
| `review.jira.findings` / `review.azure_devops.findings` | object | 三维度逐条判定：status + description（40~200 字，指回具体字段/证据） |
| `review.agent_output.text` | string | LLM 原文前 800 字符预览 |
| `review.requested_evidence` | array | 非空时出现（needs_info 必有；其他 verdict 仅当合并后非空） |
| `review.verdict_inconsistent` | bool | 仅模型放宽被拦时出现 |
| `review.conservative` | bool | 仅模型偏严被采纳时出现 |
| `review_meta` | object | 评审过程元信息：`agent_used` / `degraded` / `error_class`（`parse`/`timeout`/`network`/`http`/`no_client`/`unknown`）/ `backend` / `model` / `latency_ms` |

### 6.3 信封与业务字段保留

| 字段 | 处理 |
|-|-|
| `orchestrator.msg_type` | 强制 `"result"` |
| `orchestrator.data_source` | 强制 `"gate3"` |
| `orchestrator.ttl_ms` | 删除 |
| `orchestrator` 其余字段 | 原样保留 |
| `agent.root_cause` | input 原样回填（含 `status`；Agent 不按 verdict 改写） |
| `agent.drafts` | input 原样深拷贝回填；`Priority` 漂移会被快照比对拦截并自动纠正 |
| `agent.evidences` | = `len(input.agent.evidence_refs)`，守恒 |
| `agent.task_id` / `draft_id` | **原样回填**（取自 input.agent） |
| `agent.case_id` / `trace_id` | **不回填**（case_id 仅面板记录使用） |
| `agent.duplicate_check` / `recommendation` | **不回填** |

### 6.4 needs_info 回补约定

Reviewer 在 `verdict=needs_info` 时**必须**给出非空 `review.requested_evidence`（模型清单，或按 findings 兜底生成；输出阶段再兜底填一条固定文案）。编排层据此把消息传回上游补字段，再重新投递 Reviewer：

| reason_code | 典型 requested_evidence | 补齐责任方 |
|-|-|-|
| `root_cause_unverified` | 补可解析的 `original_case_log`（当前仅本地路径或不可访问链接） | 编排层 |
| `priority_missing` | 补 Jira `Priority` 与 Azure `Microsoft.VSTS.Common.Priority`（两平台一致） | ticket_agent |
| `assignee_missing` | 补 `assignee` / `System.AssignedTo` 并确认归属 | ticket_agent |
| `contract_error` | 按 `requested_evidence` 逐条 `contract_violation: <field> — <reason>` 补齐 | ticket_agent |
| `llm_unavailable` | 评审服务暂不可用，请稍后重试（无需补材料） | 编排层 / 运维 |
| `parse_error` | 评审模型输出异常，请稍后重试（无需补材料） | 编排层 / 运维 |

**回补上限归编排层**：最多两轮（首轮 + 一次回补）；超过两轮由编排层标记 `human_required` 转人工——Reviewer 不产出 `human_required`。

---

## 7. 结果路由规则

Reviewer 的所有业务结果（含降级）都发布到 `ci.result.reviewer.gate3` → `q.orch.reviewer.gate3`，编排层按 `verdict × reason_code` 路由：

| verdict | reason_code | 编排层动作 |
|-|-|-|
| `approve` | `ok` | 传给下一层 Agent |
| `needs_info` | `root_cause_unverified` / `priority_missing` / `assignee_missing` | 传回上游补字段（≤2 轮） |
| `needs_info` | `llm_unavailable` / `parse_error` | 评审服务不可用 / 模型输出异常，**不要回上游补材料**；延迟重投或转人工（P1 规划） |
| `needs_info` | `contract_error` | 技术性 / 契约性失败，传回上游修复重投 |
| `reject` | `contradicted` / `verdict_inconsistent` | 终止 + 留审计 |
| — | — | 超过两轮 → 编排层标记 `human_required` 转人工 |

---

## 8. 集成清单

- 上游（ticket_agent）提供的入站消息为纯 `{orchestrator, agent}` 对象，`agent` 必须是对象；否则进死信。
- 上游把证据放进 `agent.evidence_refs`（`original_case_log` 优先）；drafts 内嵌的 regression_evidence 只是备注。
- 编排层封装 `orchestrator`；Reviewer 零校验，但输出固定改写 `msg_type=result`、`data_source=gate3`、删除 `ttl_ms`。
- 证据预取可配：`agent.evidenceFetch.enabled`（默认 false；开启后 URI 内容注入 LLM，`http_error` 的状态码可区分 401/403）。
- Reviewer 输出 `verdict`、`reason_code`、`review`，并原样回填 `root_cause`（含 `status`）、`drafts`；`evidences` 守恒。
- `task_id` / `draft_id` 原样回填；`case_id` / `trace_id` 与 `duplicate_check` / `recommendation` **不回填**。
- 业务 `needs_info` / `reject` 与 `approve` 走同一路由 key，靠 `verdict / reason_code` 区分。
- 编排层只依赖 `agent.verdict` + `agent.reason_code` 做路由；`review.*` 是审计数据。
- 轮次控制、两轮上限、`human_required` 全部归编排层；Agent 输出体不含 `loop_seq`。
- JSON 解析失败 / 缺 `.agent` 进 `ci.dlx` 死信，不回 result。
