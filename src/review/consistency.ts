/**
 * Verdict 一致性校验（设计方案 2.3 / 5.2）。
 *
 * 模型给结论，这里用基线表比对——只拦「模型比基线更宽松」的情况。
 *   基线比模型严 → fail-closed 降档 + verdict_inconsistent
 *   基线比模型松（保守） → 采纳模型结论，记 conservative（不计为失败）
 *
 * 顺序即优先级（命中第一条就停）：
 *   1. 任一平台任一维度 contradicted / mismatch → 应为 reject
 *   2. 任一平台 root_cause = unverified → 不得 approve
 *   3. 任一平台 priority = unknown → 不得 approve（默认 priority_missing_blocks_approve=true）
 *   4. assignee = unknown 且策略要求必填 → 不得 approve（默认 false）
 *   5. 以上都不命中 → 应为 approve
 */

import type {
  LlmReviewOutput,
  PlatformFindings,
  PlatformKey,
  ReasonCode,
  Verdict,
} from '../types.js'

export interface ConsistencyResult {
  /** 最终采纳的 verdict（可能与模型输出不同）。 */
  finalVerdict: Verdict
  /** 是否发生 verdict_inconsistent（模型放宽）。 */
  inconsistent: boolean
  /** 是否发生 conservative（模型偏保守，采纳）。 */
  conservative: boolean
  /** 命中的 reason_code。 */
  reasonCode: ReasonCode
  /** 简要说明（给日志 / requested_evidence 反馈用）。 */
  note?: string
}

export interface PolicyOverrides {
  /** 默认 true：优先级缺失阻断 approve。 */
  priorityMissingBlocksApprove?: boolean
  /** 默认 false：assignee unknown 不阻断 approve。 */
  assigneeUnknownBlocksApprove?: boolean
}

const DEFAULT_POLICY: Required<PolicyOverrides> = {
  priorityMissingBlocksApprove: true,
  assigneeUnknownBlocksApprove: false,
}

type ShouldVerdict = Verdict | null

/** 计算基线认为的「应然档位」。 */
export function computeBaselineVerdict(
  findingsByPlatform: Record<PlatformKey, PlatformFindings>,
  policy: Required<PolicyOverrides> = DEFAULT_POLICY,
): { shouldBe: ShouldVerdict; reasonCode: ReasonCode; note?: string } {
  const platforms = Object.keys(findingsByPlatform) as PlatformKey[]

  // 1. contradicted / mismatch → reject
  for (const platform of platforms) {
    const f = findingsByPlatform[platform]
    if (f.root_cause.status === 'contradicted') {
      return { shouldBe: 'reject', reasonCode: 'contradicted', note: `${platform}.root_cause=contradicted` }
    }
    if (f.priority.status === 'mismatch') {
      return { shouldBe: 'reject', reasonCode: 'contradicted', note: `${platform}.priority=mismatch` }
    }
    if (f.assignee.status === 'mismatch') {
      return { shouldBe: 'reject', reasonCode: 'contradicted', note: `${platform}.assignee=mismatch` }
    }
  }

  // 2. root_cause unverified → 不得 approve
  for (const platform of platforms) {
    if (findingsByPlatform[platform].root_cause.status === 'unverified') {
      return {
        shouldBe: 'needs_info',
        reasonCode: 'root_cause_unverified',
        note: `${platform}.root_cause=unverified`,
      }
    }
  }

  // 3. priority unknown → 不得 approve（策略控制）
  if (policy.priorityMissingBlocksApprove) {
    for (const platform of platforms) {
      if (findingsByPlatform[platform].priority.status === 'unknown') {
        return {
          shouldBe: 'needs_info',
          reasonCode: 'priority_missing',
          note: `${platform}.priority=unknown`,
        }
      }
    }
  }

  // 4. assignee unknown 阻断（策略控制，默认 false）
  if (policy.assigneeUnknownBlocksApprove) {
    for (const platform of platforms) {
      if (findingsByPlatform[platform].assignee.status === 'unknown') {
        return {
          shouldBe: 'needs_info',
          reasonCode: 'assignee_missing',
          note: `${platform}.assignee=unknown`,
        }
      }
    }
  }

  // 5. 都不命中 → approve
  return { shouldBe: 'approve', reasonCode: 'ok' }
}

/**
 * 执行全量一致性校验。
 * @param llm LLM 一次返回的结构
 * @param policy 策略覆盖
 */
export function checkVerdictConsistency(
  llm: LlmReviewOutput,
  policy: PolicyOverrides = {},
): ConsistencyResult {
  const effectivePolicy = { ...DEFAULT_POLICY, ...policy }
  const allFindings: Partial<Record<PlatformKey, PlatformFindings>> = {}
  if (llm.jira) allFindings.jira = llm.jira
  if (llm.azure_devops) allFindings.azure_devops = llm.azure_devops

  // 只有有 findings 的平台才进基线
  const baseline = computeBaselineVerdict(
    allFindings as Record<PlatformKey, PlatformFindings>,
    effectivePolicy,
  )
  const modelVerdict = llm.verdict
  const shouldBe = baseline.shouldBe

  // 模型没给合理 verdict（解析失败兜底 needs_info 时）
  if (!shouldBe) {
    return {
      finalVerdict: modelVerdict,
      inconsistent: false,
      conservative: false,
      reasonCode: 'ok',
    }
  }

  // verdict 严重度排序：越高越严（reject 最严 → approve 最松）
  const severity: Record<Verdict, number> = { reject: 2, needs_info: 1, approve: 0 }
  const modelSeverity = severity[modelVerdict]
  const baselineSeverity = severity[shouldBe]

  if (modelVerdict === shouldBe) {
    // 完全一致
    return {
      finalVerdict: modelVerdict,
      inconsistent: false,
      conservative: false,
      reasonCode: baseline.reasonCode,
      note: baseline.note,
    }
  }

  if (modelSeverity > baselineSeverity) {
    // 模型比基线更严（保守）。采纳模型结论，不计 inconsistent。
    // 例：应 approve(0) 却给 needs_info(1) 或 reject(2)。
    return {
      finalVerdict: modelVerdict,
      inconsistent: false,
      conservative: true,
      reasonCode: baseline.reasonCode,
      note: baseline.note ?? `model conservative (gave ${modelVerdict} vs baseline ${shouldBe})`,
    }
  }

  // 模型比基线宽松。fail-closed 降到基线档位。
  // 例：应 needs_info(1) 却给 approve(0)；应 reject(2) 却给 approve(0) / needs_info(1)。
  // reason_code：优先用基线的具体原因（contradicted / root_cause_unverified / priority_missing 等），
  // 不明确时才降级 verdict_inconsistent。
  let reasonCode: ReasonCode = baseline.reasonCode
  if (shouldBe === 'reject' && baseline.reasonCode !== 'contradicted') {
    reasonCode = 'verdict_inconsistent'
  }

  return {
    finalVerdict: shouldBe,
    inconsistent: true,
    conservative: false,
    reasonCode,
    note: `model too lenient (gave ${modelVerdict} vs baseline ${shouldBe}); ${baseline.note ?? ''}`.trim(),
  }
}

/** 把 SimpleStatus 的 unknown 兜底清单按维度拼一下（设计方案 7.1）。 */
export function buildFallbackRequestedEvidence(
  findingsByPlatform: Record<PlatformKey, PlatformFindings>,
): string[] {
  const list: string[] = []
  const platforms = Object.keys(findingsByPlatform) as PlatformKey[]
  const hasUnverified = platforms.some((p) => findingsByPlatform[p].root_cause.status === 'unverified')
  const allPrioUnknown = platforms.every((p) => findingsByPlatform[p].priority.status === 'unknown')
  const anyAssigneeUnknown = platforms.some((p) => findingsByPlatform[p].assignee.status === 'unknown')

  if (hasUnverified) {
    list.push(
      '向 evidence_refs 补充可解析的 original_case_log（当前仅本地路径或不可访问链接）',
    )
  }
  if (allPrioUnknown) {
    list.push('补填 Jira Priority 与 Azure Microsoft.VSTS.Common.Priority（两平台需一致）')
  }
  if (anyAssigneeUnknown) {
    list.push('补填 assignee / System.AssignedTo，并确认归属')
  }
  return list
}

/** 合并模型给的 requested_evidence 与兜底清单（模型为空时才用兜底）。 */
export function mergeRequestedEvidence(
  verdict: Verdict,
  modelList: string[] | undefined,
  findingsByPlatform: Record<PlatformKey, PlatformFindings>,
): string[] {
  if (verdict !== 'needs_info') {
    return modelList ?? []
  }
  // needs_info 时模型给了非空清单 → 采纳
  if (modelList && modelList.length > 0) return modelList
  // 模型没给或全空 → 兜底
  return buildFallbackRequestedEvidence(findingsByPlatform)
}
