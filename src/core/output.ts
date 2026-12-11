/**
 * 输出封装 + 回填快照校验（设计方案第 7 章）。
 *
 * 职责：
 *   1) 把 input.orchestrator / agent.root_cause / agent.duplicate_check 原样透传
 *   2) agent.drafts 原样回填（声明值必须保留）
 *   3) 新增 agent.evidences / loop_seq / verdict / reason_code / review
 *   4) 回填后跑 verifyBackfill（snapshot 比对），任何漂移 / 丢失都记 contract_violation
 */

import { randomBytes } from 'node:crypto'
import { clampPageSize } from '../runtime/state.js'
import { verifyBackfill } from './ingest.js'
import type {
  AgentPayload,
  CommandEnvelope,
  DeclaredSnapshot,
  EvidenceRef,
  LlmReviewOutput,
  OrchestratorEnvelope,
  PlatformFindings,
  ReviewBlock,
  ReviewMeta,
  ReasonCode,
  ResultEnvelope,
  SimpleStatus,
  TicketReviewInput,
  TicketReviewOutput,
  Verdict,
} from '../types.js'
import { buildPromptBundle } from '../review/prompt.js'

const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** ULID（同 gate3，避免引入依赖）。 */
export function newUlid(now: number = Date.now()): string {
  let time = ''
  let rest = now
  for (let i = 0; i < 10; i += 1) {
    time = ENCODING[rest % 32] + time
    rest = Math.floor(rest / 32)
  }
  const bytes = randomBytes(16)
  let random = ''
  for (let i = 0; i < 16; i += 1) random += ENCODING[bytes[i] % 32]
  return time + random
}

export function isoTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * 从 input 里抽出 output 要透传的骨架部分。
 * 只透传，不做任何字段改写。
 */
export function buildSkeleton(input: TicketReviewInput): {
  orchestrator: OrchestratorEnvelope
  agentSkeleton: AgentPayload
} {
  const orch = (input.orchestrator ?? {}) as OrchestratorEnvelope
  const agent = (input.agent ?? {}) as AgentPayload
  // 骨架：保留 root_cause / drafts / recommendation
  // msg_type 强制改写为 result（入站是 command，出站是 Agent 处理后的结果，语义不能原样透传）
  // data_source 固定为 gate3（返回来源是 reviewer.gate3，不是入站 data_source）
  // ttl_ms 仅在请求信封里携带超时约束，返回信封不需要
  const orchCopy = { ...orch, msg_type: 'result', data_source: 'gate3' }
  delete orchCopy.ttl_ms
  return {
    orchestrator: orchCopy,
    agentSkeleton: {
      recommendation: agent.recommendation,
      task_id: agent.task_id,
      draft_id: agent.draft_id,
      root_cause: agent.root_cause,
      drafts: agent.drafts ? JSON.parse(JSON.stringify(agent.drafts)) : undefined,
      // evidence_refs 不在 output.agent 顶层重复，放在 review.evidence_refs
      evidence_refs: undefined,
    },
  }
}

/** 组装 ReviewBlock（不含 verdict，review 只承载依据）。 */
export function buildReviewBlock(
  llm: LlmReviewOutput,
  reasonCode: ReasonCode,
  agentText: string,
  requestEvidence: string[] | undefined,
  llmReviewOnly?: {
    verdictInconsistent: boolean
    conservative: boolean
  },
): ReviewBlock {
  const block: ReviewBlock = {
    agent_output: { text: agentText.slice(0, 800) },
  }
  if (llm.jira) block.jira = { findings: llm.jira }
  if (llm.azure_devops) block.azure_devops = { findings: llm.azure_devops }
  if (llmReviewOnly?.verdictInconsistent) block.verdict_inconsistent = true
  if (llmReviewOnly?.conservative) block.conservative = true
  if (requestEvidence && requestEvidence.length > 0) {
    block.requested_evidence = requestEvidence
  }
  // reasonCode 放在 output.agent.reason_code，review 只承载依据，不重复
  void reasonCode
  return block
}

/**
 * 组装最终 output（TicketReviewOutput）。
 * 回填动作：agent.drafts 原样保留 input 里的声明值，不重建。
 * verdict / reason_code / review 由评审产物填充。
 */
export function buildTicketReviewOutput(params: {
  input: TicketReviewInput
  snapshot: DeclaredSnapshot
  llm: LlmReviewOutput
  finalVerdict: Verdict
  reasonCode: ReasonCode
  review: ReviewBlock
  requestEvidence: string[] | undefined
  /** 评审过程元信息（agent_used / degraded / error_class / model / latency_ms）。 */
  reviewMeta?: ReviewMeta
}): {
  output: TicketReviewOutput
  violations: ReturnType<typeof verifyBackfill>
} {
  const { input, snapshot, llm: _llm, finalVerdict, reasonCode, review, requestEvidence, reviewMeta } = params
  const { orchestrator, agentSkeleton } = buildSkeleton(input)

  // output.agent.evidences 必须等于 len(input.evidence_refs) — 设计方案 7.2
  const evidences = snapshot.evidence_count

  // 组装 review 块（在 output 里）
  const reviewForOutput: ReviewBlock = { ...review }
  if (requestEvidence && requestEvidence.length > 0) {
    reviewForOutput.requested_evidence = requestEvidence
  } else if (finalVerdict !== 'needs_info') {
    // approve/reject 时把 requested_evidence 置空或省略，这里省略
  }

  // root_cause 原样回填：上游声明值（含 status）不修改，Agent 不做 verdict 重映射
  const rootCauseEcho = agentSkeleton.root_cause

  const output: TicketReviewOutput = {
    orchestrator,
    agent: {
      evidences,
      verdict: finalVerdict,
      reason_code: reasonCode,
      task_id: agentSkeleton.task_id,
      draft_id: agentSkeleton.draft_id,
      root_cause: rootCauseEcho,
      drafts: agentSkeleton.drafts,
      review: reviewForOutput,
      ...(_llm.scores ? { scores: _llm.scores } : {}),
      ...(reviewMeta ? { review_meta: reviewMeta } : {}),
    },
  }

  // 回填一致性校验
  const violations = verifyBackfill(snapshot, output.agent.drafts)

  // 有 violation 时：自动纠正（以 input 为准写回），并把 reason_code 调整为 contract_error
  if (violations.length > 0 && agentSkeleton.drafts) {
    // 纠正 jira
    if (snapshot.jira && typeof snapshot.jira.Priority === 'string') {
      const j = agentSkeleton.drafts.jira as Record<string, unknown> | undefined
      if (j) j.Priority = snapshot.jira.Priority
    }
    // 纠正 azure
    if (snapshot.azure_devops?.priority && agentSkeleton.drafts.azure_devops) {
      const fields = (
        agentSkeleton.drafts.azure_devops as Record<string, unknown>
      ).fields as Record<string, unknown> | undefined
      if (fields) fields['Microsoft.VSTS.Common.Priority'] = snapshot.azure_devops.priority
    }
    // reason_code 只在非 reject 非 inconsistent 时覆盖
    if (reasonCode === 'ok') {
      output.agent.reason_code = 'contract_error'
      output.agent.verdict = 'needs_info'
    }
    // 重新跑一次校验（应该通过）
    void verifyBackfill(snapshot, output.agent.drafts)
  }

  // 检查 requested_evidence 配对：needs_info 必须非空
  if (finalVerdict === 'needs_info') {
    const re = output.agent.review.requested_evidence
    if (!re || re.length === 0) {
      // 兜底（调用方应该已经 merge 过了，这里再兜一次）
      output.agent.review.requested_evidence = [
        '请补充工单所需的证据、声明值或字段',
      ]
    }
  }

  void clampPageSize // 防止未使用导入警告

  return { output, violations }
}

// ──────────────────── 外层 ResultEnvelope 组装 ────────────────────

export interface BuildResultOptions {
  producedBy: string
  resultQueue?: string
  stage?: string
}

/** 组装外层 RabbitMQ result 信封（同 gate3 producer.ts 的信封风格）。 */
export function buildResultEnvelope(
  input: CommandEnvelope,
  output: TicketReviewOutput,
  durationMs: number,
  options: BuildResultOptions,
): ResultEnvelope {
  const now = new Date()
  const stage = typeof input.stage === 'string' ? input.stage : (options.stage ?? 'ticket-reviewer')
  const attempt = typeof input.attempt === 'number' ? input.attempt : 1
  const caseId =
    typeof input.case_id === 'string'
      ? input.case_id
      : undefined

  // evidence_refs 已从 output.agent.review 移除；外层 envelope 的 payload.evidence_refs
  // 后续接入 orchestrator 时可从上游原始 input 透传
  const payloadOutput: EvidenceRef[] = []

  return {
    schema: typeof input.schema === 'string' ? input.schema : 'v1',
    msg_id: newUlid(now.getTime()),
    msg_type: 'result',
    produced_by: options.producedBy,
    produced_at: isoTimestamp(now),
    timestamp: now.toISOString(),
    from: `q.agent.${stage}`,
    to: options.resultQueue ?? 'q.orch.ticket-reviewer',
    correlation_id: input.correlation_id,
    run_id: input.run_id,
    case_id: caseId,
    stage,
    step_id: input.step_id,
    attempt,
    idempotency_key: input.idempotency_key,
    payload: {
      stage,
      attempt,
      status: 'ok',
      duration_ms: durationMs,
      output,
      evidence_refs: payloadOutput,
    },
  }
}

// 保证类型引用被使用（某些严格 tsconfig 会警告）
void buildPromptBundle
export type _UsedPlatformFindings = PlatformFindings
export type _UsedSimpleStatus = SimpleStatus
