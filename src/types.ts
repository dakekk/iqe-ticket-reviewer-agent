/**
 * Ticket Review Agent — 全部类型定义。
 *
 * 适配设计方案 v2.3 的 I/O 形状：
 *   input 顶层 = orchestrator + agent（root_cause / drafts / evidence_refs / duplicate_check / recommendation）
 *   output 顶层 = 同 input 加 agent.evidences / loop_seq / verdict / reason_code / review
 *   review 下不含 verdict，结论唯一真源是 agent.verdict
 */

// ──────────────────── 枚举 ────────────────────

/** LLM 给出的结论，唯一真源。 */
export type Verdict = 'approve' | 'needs_info' | 'reject'

/** review.reason_code 取值（设计方案 5.3）。 */
export type ReasonCode =
  | 'ok'
  | 'root_cause_unverified'
  | 'priority_missing'
  | 'assignee_missing'
  | 'contradicted'
  | 'verdict_inconsistent'
  | 'parse_error'
  /** LLM 调用失败：无客户端 / 网络 / HTTP / 超时。与「证据不足」区分开。 */
  | 'llm_unavailable'
  | 'contract_error'
  | 'human_required'

/** 评审失败类目（review_meta.error_class）。 */
export type ReviewErrorClass =
  | 'parse'
  | 'timeout'
  | 'network'
  | 'http'
  | 'no_client'
  | 'unknown'

/** 评审过程元信息（出站 output.agent.review_meta，运维排障用）。 */
export interface ReviewMeta {
  /** 是否真正调用了 LLM 并拿到结构合法的输出。 */
  agent_used: boolean
  /** 是否发生降级（LLM 不可用，或模型输出结构不达标）。 */
  degraded: boolean
  /** 失败类目；成功时缺省。 */
  error_class?: ReviewErrorClass
  /** LLM 后端。 */
  backend?: 'dsh' | 'openai'
  /** 使用的模型名（空表示走后端默认路由）。 */
  model?: string
  /** LLM 评审耗时（毫秒）。 */
  latency_ms?: number
}

/** root_cause.status 三档。 */
export type RootCauseStatus = 'confirmed' | 'unverified' | 'contradicted'

/** priority.status 与 assignee.status 三档。 */
export type SimpleStatus = 'match' | 'mismatch' | 'unknown'

/** 平台 key。 */
export type PlatformKey = 'jira' | 'azure_devops'

/** 评审循环结果（状态机返回）。 */
export type LoopOutcome =
  | { kind: 'done'; reason: 'approve' | 'human_required' }
  | { kind: 'retry'; reason: 'needs_info' | 'reject' | 'verdict_inconsistent' }

// ──────────────────── Review 模型输出形状 ────────────────────

// ──────────────────── 打分系统（层 1：LLM 原生打分） ────────────────────

/** 单个维度的打分条目。 */
export interface ScoreItem<Status> {
  status: Status
  /** 0-100 整数。 */
  score: number
  /** 一句话打分理由（中文，主语言）。 */
  detail?: string
}

/** LLM 评审分数（0-100，按权重 40/30/30 计算）。 */
export interface ReviewScores {
  root_cause?: ScoreItem<RootCauseStatus>
  priority?: ScoreItem<SimpleStatus>
  ownership?: ScoreItem<SimpleStatus>
  /** 加权总分：根因 × 0.4 + 优先级 × 0.3 + 责任人 × 0.3。 */
  total?: number
}

// ──────────────────── Review 模型输出形状 ────────────────────

/** 单个维度的 findings 条目。 */
export interface Finding<Status> {
  status: Status
  /** 判断依据（中文，主语言）。 */
  description: string
}

/** 单平台 review findings：root_cause 用三档，priority / assignee 用另三档。 */
export interface PlatformFindings {
  root_cause: Finding<RootCauseStatus>
  priority: Finding<SimpleStatus>
  assignee: Finding<SimpleStatus>
}

/** 模型一次返回的原始 JSON（section 6.3）。 */
export interface LlmReviewOutput {
  verdict: Verdict
  verdict_reason?: string
  jira?: PlatformFindings
  azure_devops?: PlatformFindings
  cross_platform_notes?: string
  requested_evidence?: string[]
  scores?: ReviewScores
}

// ──────────────────── input.json 形状 ────────────────────

export interface OrchestratorEnvelope {
  msg_id?: string
  msg_type?: string
  schema?: string
  produced_at?: string
  task_id?: string
  sub_task_id?: string
  data_source?: string
  step_id?: string
  attempt?: number
  idempotency_key?: string
  ttl_ms?: number
  correlation_id?: string
  [key: string]: unknown
}

export interface EvidenceRef {
  type?: string
  uri?: string
  [key: string]: unknown
}

export interface Ownership {
  triage_category?: unknown
  triage_assignment?: unknown
  developer?: unknown
  [key: string]: unknown
}

export interface RootCause {
  status?: unknown
  source?: unknown
  summary?: unknown
  issue_domain?: unknown
  component?: unknown
  regression?: {
    is_regression?: unknown
    guilty_commit?: unknown
    [key: string]: unknown
  }
  ownership?: Ownership
  [key: string]: unknown
}

export interface DuplicateCheckPlatform {
  search_status?: unknown
  candidates?: unknown[]
  [key: string]: unknown
}

export interface DuplicateCheck {
  jira?: DuplicateCheckPlatform
  azure_devops?: DuplicateCheckPlatform
  [key: string]: unknown
}

export interface JiraDraft {
  Priority?: unknown
  project?: unknown
  issue_type?: unknown
  summary?: unknown
  description?: unknown
  labels?: unknown[]
  program?: unknown
  targeted_asic?: unknown
  severity?: unknown
  regression?: unknown
  sw_blocker?: unknown
  triage_category?: unknown
  triage_assignment?: unknown
  reporter?: unknown
  assignee?: unknown
  [key: string]: unknown
}

export interface AzureDevOpsDraft {
  template_ref?: unknown
  fields?: Record<string, unknown>
  [key: string]: unknown
}

export interface AgentDrafts {
  jira?: JiraDraft
  azure_devops?: AzureDevOpsDraft
  [key: string]: unknown
}

export interface AgentPayload {
  case_id?: string
  task_id?: unknown
  trace_id?: unknown
  draft_id?: string
  recommendation?: unknown
  root_cause?: RootCause
  duplicate_check?: DuplicateCheck
  drafts?: AgentDrafts
  evidence_refs?: EvidenceRef[]
  [key: string]: unknown
}

/** 输入消息体（去掉了 RabbitMQ 信封，纯粹业务层）。 */
export interface TicketReviewInput {
  orchestrator?: OrchestratorEnvelope
  agent?: AgentPayload
  [key: string]: unknown
}

// ──────────────────── 声明值快照（ingest 冻结） ────────────────────

/** 从 input 声明值里抽出、用于回填比对的字段集合。 */
export interface DeclaredSnapshot {
  case_id: string | null
  draft_id: string | null
  trace_id: string | null
  task_id: string | null
  loop_seq_input: number
  jira?: {
    Priority: string | null
    assignee: string | null
  }
  azure_devops?: {
    priority: string | null
    assigned_to: string | null
    area_path: string | null
  }
  evidence_count: number
  evidence_refs_raw: EvidenceRef[]
}

// ──────────────────── review 块（output 里最终产出） ────────────────────

export interface PlatformReviewBlock {
  findings: PlatformFindings
}

export interface ReviewBlock {
  jira?: PlatformReviewBlock
  azure_devops?: PlatformReviewBlock
  agent_output?: { text: string }
  requested_evidence?: string[]
  /** 来自一致性校验：verdict 被模型给得比基线宽松时降级。 */
  verdict_inconsistent?: boolean
  /** 模型比基线更保守时的标记。 */
  conservative?: boolean
}

// ──────────────────── output.json 形状 ────────────────────

/** 最终输出结构。 */
export interface TicketReviewOutput {
  orchestrator: OrchestratorEnvelope
  agent: {
    evidences: number
    verdict: Verdict
    reason_code: ReasonCode
    task_id?: unknown
    draft_id?: string
    recommendation?: unknown
    root_cause?: RootCause
    drafts?: AgentDrafts
    review: ReviewBlock
    /** 评审过程元信息（agent_used / degraded / error_class 等）。 */
    review_meta?: ReviewMeta
    [key: string]: unknown
  }
}

// ──────────────────── 消息信封（RabbitMQ 层） ────────────────────

/** 上游下发的 command 信封。 */
export interface CommandEnvelope {
  schema?: string
  msg_id?: string
  msg_type?: string
  produced_by?: string
  produced_at?: string
  timestamp?: string
  from?: string
  to?: string
  correlation_id?: string
  run_id?: string
  case_id?: string
  stage?: string
  step_id?: string
  attempt?: number
  idempotency_key?: string
  ttl_ms?: number
  payload?: {
    input?: TicketReviewInput
    [key: string]: unknown
  }
  [key: string]: unknown
}

/** 我们发布回上游的 result 信封。 */
export interface ResultEnvelope {
  schema?: string
  msg_id: string
  msg_type: 'result'
  produced_by: string
  produced_at: string
  timestamp: string
  from: string
  to: string
  correlation_id?: string
  run_id?: string
  case_id?: string
  stage?: string
  step_id?: string
  attempt?: number
  idempotency_key?: string
  payload: {
    stage?: string
    attempt: number
    status: 'ok' | 'retryable' | 'blocked' | 'expired'
    duration_ms: number
    output: TicketReviewOutput
    evidence_refs: unknown[]
    error?: { code: string; message: string }
  }
  [key: string]: unknown
}

// ──────────────────── 历史轮次（第二轮调用时注入 previous_round） ────────────────────

export interface PreviousRound {
  loop_seq: number
  verdict: Verdict
  findings: {
    jira?: PlatformFindings
    azure_devops?: PlatformFindings
  }
  requested_evidence: string[]
  verdict_inconsistent?: boolean
  inconsistency_reason?: string
}
