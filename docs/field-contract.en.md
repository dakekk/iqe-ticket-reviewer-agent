# Gate 3 Reviewer Field Contract Protocol

Version: v1 · aligned with the current code (rubric v2.5 · single-round review architecture)

Authority: [architecture.md](./architecture.md)

Audience: orchestration integrators, upstream ticket_agent, downstream ticket consumers, Reviewer (Group B) maintainers

This document defines the field contract for the Ticket Reviewer (Gate 3 review step). The Reviewer is an independent RabbitMQ service: it consumes a review command from the orchestration layer, performs a **three-dimension × two-platform single-round review** of the ticket drafts produced by ticket_agent, and publishes the review result back to the orchestration layer. It does not call downstream Agents directly — the dispatch of `approve / needs_info / reject` (forward, send back for rework, terminate, keep audit) is handled entirely by the orchestration layer.

---

## 1. MQ Endpoints

| Direction | Routing key | Queue | Publisher | Consumer |
|-|-|-|-|-|
| Reviewer command | `ci.cmd.reviewer.gate3` | `q.agent.reviewer.gate3` | Orchestration layer | Reviewer service |
| Reviewer result | `ci.result.reviewer.gate3` | `q.orch.reviewer.gate3` | Reviewer service | Orchestration layer |

Every message has exactly **two top-level sections**, and this is the only inbound shape the Reviewer accepts:

```json
{
  "orchestrator": {},
  "agent": {}
}
```

- `orchestrator` carries transport, identity, retry, and TTL envelope fields.
- `agent` carries the business body.
- The orchestration layer reads only `agent.verdict` and `agent.reason_code` for routing.
- The Reviewer applies **zero validation** to `orchestrator`: it does not read or validate it (only a few fields are rewritten per §2).
- Body is not a JSON object or lacks an `agent` object → `nack(requeue=false)` into the dead-letter exchange `ci.dlx`, **no result published**.

---

## 2. Envelope Contract (orchestrator)

### 2.1 Command (input.orchestrator)

Filled by the orchestration layer; the Reviewer does not validate it.

| Field | Type | Meaning |
|-|-|-|
| `msg_id` | string | 26-character uppercase ULID; used as message id when `task_id` is absent |
| `msg_type` | enum | Message kind; not validated by the Reviewer |
| `schema` | string | Contract version |
| `produced_at` | string | ISO8601 timestamp |
| `task_id` | string | Pipeline-level identifier; **output `messageId` takes this value** |
| `sub_task_id` | string | Sub-task identifier |
| `data_source` | string | Publishing stage |
| `step_id` | string | Execution-plan step |
| `attempt` | int | Delivery attempt |
| `idempotency_key` | string | `{sub_task_id}:{step_id}:{attempt}` |
| `ttl_ms` | int | Command validity in milliseconds |

### 2.2 Result (output.orchestrator)

**Not echoed verbatim.** Fixed rewrites in `buildSkeleton`:

| Handling | Field |
|-|-|
| Forced to `"result"` | `msg_type` |
| Forced to `"gate3"` | `data_source` |
| Deleted | `ttl_ms` |
| Kept unchanged | All other fields (`msg_id` / `schema` / `task_id` / `sub_task_id` / `produced_at` / `step_id` / `attempt` / `idempotency_key` …) |

Business traceability identifiers `task_id` / `draft_id` in the `agent` body are **echoed unchanged** to the output; `case_id` / `trace_id` are **not echoed** (see §6.3).

---

## 3. Group B: Fields the Upstream Must Provide

### 3.1 Required by transport (message-layer checks)

| Check | Pass condition | Failure result |
|-|-|-|
| Message body | Is a JSON object | `nack(requeue=false)` → `ci.dlx`, no result |
| `agent` | Is an object | `nack(requeue=false)` → `ci.dlx`, no result |

Inside the pipeline, `validateContract` also checks that `input` and `input.agent` are objects and requires three basic fields: a non-empty `agent.root_cause`, `agent.drafts` with a recognizable jira / azure_devops draft, and a non-empty `agent.evidence_refs` array with at least one non-empty `uri`. Failure yields `needs_info + contract_error` without calling the LLM.

### 3.2 Required for review (missing → `needs_info + contract_error`, no LLM call)

| Field | Type | Owner | Validation / review impact |
|-|-|-|-|
| `agent.root_cause` | object | ticket_agent | Missing / null / non-object / empty object `{}` → `contract_error` (any non-empty object passes; sub-fields are not validated) |
| `agent.drafts` | object | ticket_agent | Missing, empty, or without `jira` / `azure_devops` → `contract_error` |
| `agent.evidence_refs` | array of objects | Orchestration layer | Missing / empty / no non-empty `uri` → `contract_error`; only after a `uri` exists does an unresolvable ref degrade root cause to `unverified` |
| `drafts.jira.Priority` | string | ticket_agent | Missing → `priority=unknown` → `needs_info` (policy-configurable) |
| `drafts.azure_devops.fields["Microsoft.VSTS.Common.Priority"]` | string | ticket_agent | Same as above; both platforms must agree |
| `agent.root_cause.ownership` | object | ticket_agent | Wholly missing → `assignee=unknown`; `triage_assignment` in a different domain than `component` → `assignee=mismatch` → `reject` |
| `agent.root_cause.component` | string | ticket_agent | Domain-consistency judged jointly with ownership / issue_domain |

### 3.3 Optional / not consumed by the current implementation

| Field | Type | Meaning |
|-|-|-|
| `agent.task_id` / `agent.draft_id` | string | Not used in verdicts, but **echoed unchanged to output** |
| `agent.case_id` / `agent.trace_id` | string | Read by the Reviewer for **panel records and message identity**, but **not echoed to output** |
| `agent.duplicate_check` | object | Not consumed, not forwarded |
| `agent.recommendation` | string | Not consumed, not forwarded |
| `drafts.*.description.observed_result` | string | Basis for root-cause vs. draft-phenomenon consistency (included in data_bundle) |
| `drafts.*.description.environment` / `Microsoft.VSTS.TCM.SystemInfo` | object | Reproduction version/config snapshot for environment-consistency checks |
| `drafts.*.description.regression_evidence` | — | **Not used in verdicts**: embedded evidence is notes only; evidence comes exclusively from `evidence_refs` |
| `agent.evidence_refs[].type` | string | `original_case_log` preferred; other types are auxiliary |

**Missing definition** (`isMissing`, used for normalization and placeholder detection, **not** for the transport gate): `null` / empty string / whitespace-only / empty array / `mock-*` prefix / `todo` / `xxx` / `....` / `NA` / `N/A` / `null` / `none` / `-` / `—` are all treated as missing.

---

## 4. Reviewer Input Mock

Routing key: `ci.cmd.reviewer.gate3`
Queue: `q.agent.reviewer.gate3`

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

## 5. Reviewer Output Mock

Routing key: `ci.result.reviewer.gate3`
Queue: `q.orch.reviewer.gate3`

The output body is just `{orchestrator, agent}` with no outer envelope. Below is the approve case (fields map one-to-one to the code):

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
    "evidences": 2,
    "verdict": "approve",
    "reason_code": "ok",
    "task_id": 11752202,
    "draft_id": "draft-117522-mode1-reset-approve",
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
    "drafts": { "…input.agent.drafts deep-copied unchanged; declared values must be preserved…" },
    "review": {
      "agent_output": { "text": "first 800 characters of the raw LLM output…" },
      "jira": {
        "findings": {
          "root_cause": { "status": "confirmed", "description": "evidence_refs contains type=original_case_log with a resolvable URI; summary↔issue_domain↔component↔ownership are domain-consistent…" },
          "priority":   { "status": "match",      "description": "guilty_commit(+1) scores into the 1~3 band = P2, same tier as declared…" },
          "assignee":   { "status": "match",      "description": "AMDGPU Display ↔ amdgpu_dm domain match holds; assignee=null is only an unfulfilled field…" }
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

**Fields absent from the output** (differences from the old contract; all reflect current code):

- Echoes `task_id` / `draft_id` (taken from `input.agent`); no `loop_seq`, `case_id` / `trace_id`, `duplicate_check`, or `recommendation`.
- `review` has no `reason_code` and no `evidence_refs`; the source of truth is `agent.verdict` / `agent.reason_code`.
- `scores` appear only when the model returns them and they parse successfully.
- `review.requested_evidence` appears only when non-empty; `verdict_inconsistent` / `conservative` only under their respective conditions.

### 5.1 Verdict rules (L2 baseline table, fail-closed)

After the model returns its verdict, the Reviewer compares it against a baseline table and **only blocks the model when it is more lenient than the baseline**. The baseline is computed only over platforms that have findings; with no findings the baseline is `approve / ok`. Baseline determination (order is priority; first hit wins):

| Priority | Condition | Baseline verdict | reason_code |
|-|-|-|-|
| 1 | Any platform, any dimension `contradicted` / `mismatch` | `reject` | `contradicted` |
| 2 | Any platform `root_cause=unverified` | `needs_info` | `root_cause_unverified` |
| 3 | Any platform `priority=unknown` | `needs_info` | `priority_missing` |
| 4 | Any platform `assignee=unknown` (policy defaults to **not** blocking) | `needs_info` | `assignee_missing` |
| 5 | Nothing hit | `approve` | `ok` |

- Model verdict equals baseline → adopt directly (reason_code uses the baseline cause).
- Model stricter (conservative) → adopt the model verdict, set `review.conservative=true`; not a failure.
- Model more lenient → **downgraded to the baseline**, set `review.verdict_inconsistent=true`; reason_code prefers the baseline's specific cause.
- LLM unavailable / timeout / network or HTTP error → degrade to `needs_info` + `llm_unavailable` (`agent.review_meta.error_class` = `timeout` / `network` / `http` / `no_client`); LLM responded but the output cannot be parsed → `needs_info` + `parse_error`. Both failure kinds **skip the baseline table**, set all **findings** to `unverified` / `unknown` (`root_cause` is still echoed from input per §6.3), and ask for a later retry instead of upstream ticket material.

### 5.2 needs_info degraded mock (llm_unavailable / parse_error)

Routing key unchanged: `ci.result.reviewer.gate3`. Business degradation and normal results **share the same routing**, distinguished by `verdict / reason_code`.

```json
{
  "orchestrator": { "…msg_type=result / data_source=gate3 / no ttl_ms…" },
  "agent": {
    "evidences": 0,
    "verdict": "needs_info",
    "reason_code": "llm_unavailable",
    "task_id": 11752202,
    "draft_id": "draft-117522-mode1-reset-approve",
    "root_cause": { "…input.agent.root_cause echoed unchanged (including upstream status)…" },
    "drafts": { "…input.agent.drafts echoed unchanged…" },
    "review": {
      "agent_output": { "text": "agent call failed: …" },
      "jira": {
        "findings": {
          "root_cause": { "status": "unverified", "description": "agent output unavailable" },
          "priority":   { "status": "unknown",    "description": "agent output unavailable" },
          "assignee":   { "status": "unknown",    "description": "agent output unavailable" }
        }
      },
      "requested_evidence": ["review service temporarily unavailable, please retry later (no ticket material needed)"]
    }
  }
}
```

Two technical paths produce no result at all:

- Body is not a JSON object or lacks `.agent` → `nack(requeue=false)` into the dead-letter exchange `ci.dlx`, **no result published**.
- Unknown exception during processing → `nack(requeue=true)` for in-place redelivery, **no result published**.

---

## 6. Downstream Consumers: Fields Available After Approval

### 6.1 Decision fields (the only routing basis for the orchestration layer)

| Field | Value | Meaning |
|-|-|-|
| `verdict` | `approve` | All three dimensions hold on both platforms, or only backfillable fields are missing |
| `reason_code` | `ok` | Approval reason |

> `loop_seq` is **not in the Agent output**: round control belongs to the orchestration layer and the Agent reviews in a single round. The status panel's internal record always stores `loop_seq=1`.

### 6.2 Review-evidence fields (opaque to the orchestration layer; for audit / downstream reference)

| Field | Type | Meaning |
|-|-|-|
| `review.jira.findings` / `review.azure_devops.findings` | object | Per-dimension verdicts: status + description (40–200 characters, pointing back to specific fields/evidence) |
| `review.agent_output.text` | string | First 800 characters of the raw LLM output |
| `review.requested_evidence` | array | Present when non-empty (always for needs_info; for other verdicts only when the merged list is non-empty) |
| `review.verdict_inconsistent` | bool | Present only when the model was lenient and got blocked |
| `review.conservative` | bool | Present only when the model was stricter and its verdict was adopted |
| `review_meta` | object | Review process metadata: `agent_used` / `degraded` / `error_class` (`parse`/`timeout`/`network`/`http`/`no_client`/`unknown`) / `backend` / `model` / `latency_ms` |

### 6.3 Envelope and business-field handling

| Field | Handling |
|-|-|
| `orchestrator.msg_type` | Forced to `"result"` |
| `orchestrator.data_source` | Forced to `"gate3"` |
| `orchestrator.ttl_ms` | Deleted |
| Other `orchestrator` fields | Kept unchanged |
| `agent.root_cause` | Echoed unchanged from input (including `status`; never rewritten based on verdict) |
| `agent.drafts` | Deep-copied unchanged from input; `Priority` drift is caught by snapshot comparison and auto-corrected |
| `agent.evidences` | = `len(input.agent.evidence_refs)`, conserved |
| `agent.task_id` / `draft_id` | **Echoed unchanged** from input |
| `agent.case_id` / `trace_id` | **Not echoed** (used only for panel records) |
| `agent.duplicate_check` / `recommendation` | **Not echoed** |

### 6.4 needs_info rework convention

On `verdict=needs_info` the Reviewer **must** provide a non-empty `review.requested_evidence` (model list, or findings-driven fallback; the output stage adds a fixed fallback line if still empty). The orchestration layer sends the message back upstream to fill the fields and re-dispatch it to the Reviewer:

| reason_code | Typical requested_evidence | Owner of the fix |
|-|-|-|
| `root_cause_unverified` | Add a resolvable `original_case_log` (currently only local paths or inaccessible links) | Orchestration layer |
| `priority_missing` | Fill Jira `Priority` and Azure `Microsoft.VSTS.Common.Priority` (both platforms consistent) | ticket_agent |
| `assignee_missing` | Fill `assignee` / `System.AssignedTo` and confirm ownership | ticket_agent |
| `contract_error` | Fill fields per the `contract_violation: <field> — <reason>` entries in `requested_evidence` | ticket_agent |
| `llm_unavailable` | Review service temporarily unavailable, retry later (no material needed) | Orchestration layer / ops |
| `parse_error` | Review model output abnormal, retry later (no material needed) | Orchestration layer / ops |

**The rework limit belongs to the orchestration layer**: at most two rounds (first round + one rework); beyond two rounds the orchestration layer marks `human_required` for manual handling — the Reviewer never emits `human_required`.

---

## 7. Result Routing Rules

All business results from the Reviewer (degradations included) are published to `ci.result.reviewer.gate3` → `q.orch.reviewer.gate3`; the orchestration layer routes by `verdict × reason_code`:

| verdict | reason_code | Orchestration action |
|-|-|-|
| `approve` | `ok` | Forward to the next-stage Agent |
| `needs_info` | `root_cause_unverified` / `priority_missing` / `assignee_missing` | Send back upstream to fill fields (≤2 rounds) |
| `needs_info` | `llm_unavailable` / `parse_error` | Review service unavailable / model output abnormal; **do not send back upstream for material** — delayed re-dispatch or manual handling (P1 plan) |
| `needs_info` | `contract_error` | Technical / contract failure; send back upstream to fix and re-dispatch |
| `reject` | `contradicted` / `verdict_inconsistent` | Terminate + keep audit |
| — | — | Beyond two rounds → orchestration layer marks `human_required` for manual handling |

---

## 8. Integration Checklist

- The upstream (ticket_agent) sends a pure `{orchestrator, agent}` object where `agent` is an object; otherwise it goes to the dead-letter queue.
- The upstream puts evidence in `agent.evidence_refs` (`original_case_log` preferred); regression_evidence embedded in drafts is notes only.
- The orchestration layer builds the `orchestrator` envelope; the Reviewer does no validation, but on output it forces `msg_type=result`, `data_source=gate3`, and deletes `ttl_ms`.
- Evidence prefetch is configurable: `agent.evidenceFetch.enabled` (default false; when enabled, URI content is injected into the LLM and `http_error` status codes distinguish 401/403).
- The Reviewer outputs `verdict`, `reason_code`, and `review`, and echoes `root_cause` (including `status`) and `drafts` unchanged; `evidences` is conserved.
- `task_id` / `draft_id` are echoed unchanged; `case_id` / `trace_id` and `duplicate_check` / `recommendation` are **not echoed**.
- Business `needs_info` / `reject` share the routing key with `approve`, distinguished by `verdict / reason_code`.
- The orchestration layer routes on `agent.verdict` + `agent.reason_code` only; `review.*` is audit data to it.
- Round control, the two-round limit, and `human_required` all belong to the orchestration layer; the Agent output has no `loop_seq`.
- JSON parse failures / missing `.agent` go to the `ci.dlx` dead-letter exchange, with no result published.
