/**
 * 接入层：契约校验 + 平台识别 + 声明值快照冻结。
 *
 * 设计方案 3.2 / 3.3 / 3.4：
 *   1) 进模型前对 input 做硬校验，失败直接 contract_error
 *   2) 识别有哪些平台（drafts 下 jira / azure_devops 存在即评）
 *   3) 声明值只从 input drafts 读取，读入即冻结 declared_snapshot
 *   4) 回填阶段再用快照比对，任何漂移 / 丢失都拦
 */

import type {
  AgentDrafts,
  DeclaredSnapshot,
  EvidenceRef,
  PlatformKey,
  TicketReviewInput,
} from '../types.js'

export const PLATFORM_JIRA: PlatformKey = 'jira'
export const PLATFORM_AZURE_DEVOPS: PlatformKey = 'azure_devops'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRefWithUri(ref: unknown): boolean {
  return isPlainObject(ref) && typeof ref.uri === 'string' && ref.uri.trim().length > 0
}

/** null / 空串 / 纯空白 / 空数组 / 占位 mock-* / NA 类占位 都视为缺失。 */
export function isMissing(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') {
    const t = value.trim()
    if (t === '') return true
    // 占位值识别清单：上游 LLM 没产出时会填的假值。
    // 完整单词匹配避免误伤真实值（summary="NA 驱动崩溃" 不会被误判）。
    const lower = t.toLowerCase()
    if (lower === 'mock' || lower.startsWith('mock-')) return true
    if (lower === 'todo' || lower === 'xxx') return true
    if (lower === '....' || lower === '.....') return true
    // NA 类占位：上游不确定根因时填 "NA" / "N/A" / "null" / "none" / "-" / "—"
    // 这些都是"值存在但表示无信息"，与空串等价处理
    if (lower === 'na' || lower === 'n/a' || lower === 'n\\a') return true
    if (lower === 'null' || lower === 'none') return true
    if (t === '-' || t === '—') return true
    return false
  }
  if (Array.isArray(value)) return value.length === 0
  return false
}

/** 非缺失字符串，优先把字符串吐出来。 */
export function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const t = value.trim()
    return t.length > 0 ? t : null
  }
  return null
}

/** 归一化小工具：把 input 里各种 draft 字段平铺成我们能用的结构。 */
export interface NormalizedDrafts {
  jira?: {
    Priority?: string | null
    assignee?: string | null
    /** 测试环境（description.env / description.environment）。 */
    environment?: string | null
  }
  azure_devops?: {
    priority?: string | null
    assigned_to?: string | null
    area_path?: string | null
    /** 测试环境（Microsoft.VSTS.TCM.SystemInfo）。 */
    environment?: string | null
  }
}

/** 归一化 drafts（为后续 prompt 与回填准备干净数据）。 */
export function normalizeDrafts(drafts: AgentDrafts | undefined): NormalizedDrafts {
  const out: NormalizedDrafts = {}
  if (drafts?.jira) {
    const j = drafts.jira
    // description 可能是纯文本 string 或带 env/environment 子字段的对象（上游 ticketing agent 两种都有）
    let envVal: unknown
    if (isPlainObject(j.description)) {
      envVal =
        (j.description as Record<string, unknown>).environment ??
        (j.description as Record<string, unknown>).env ??
        (j.description as Record<string, unknown>).test_environment
    } else {
      envVal = null
    }
    out.jira = {
      Priority: isMissing(j.Priority) ? null : String(j.Priority),
      assignee: isMissing(j.assignee) ? null : String(j.assignee),
      environment:
        envVal == null || isMissing(envVal) ? null : String(envVal),
    }
  }
  if (drafts?.azure_devops?.fields && isPlainObject(drafts.azure_devops.fields)) {
    const f = drafts.azure_devops.fields
    out.azure_devops = {
      priority: isMissing(f['Microsoft.VSTS.Common.Priority'])
        ? null
        : String(f['Microsoft.VSTS.Common.Priority']),
      assigned_to: isMissing(f['System.AssignedTo']) ? null : String(f['System.AssignedTo']),
      area_path: isMissing(f['System.AreaPath']) ? null : String(f['System.AreaPath']),
      environment: isMissing(f['Microsoft.VSTS.TCM.SystemInfo'])
        ? null
        : String(f['Microsoft.VSTS.TCM.SystemInfo']),
    }
  }
  return out
}

/** 识别本次要评哪些平台（按存在性识别）。 */
export function detectPlatforms(drafts: AgentDrafts | undefined): PlatformKey[] {
  const platforms: PlatformKey[] = []
  if (isPlainObject(drafts?.jira)) platforms.push(PLATFORM_JIRA)
  if (isPlainObject(drafts?.azure_devops)) platforms.push(PLATFORM_AZURE_DEVOPS)
  return platforms
}

/**
 * 契约校验（设计方案 3.3）。失败时返回问题描述数组。
 * 空数组 = 通过。
 */
export interface ContractIssue {
  field: string
  reason: string
}

export function validateContract(input: TicketReviewInput | undefined): ContractIssue[] {
  const issues: ContractIssue[] = []
  if (!isPlainObject(input)) {
    return [{ field: 'input', reason: 'missing or not an object' }]
  }
  // orchestrator 是编排层信封数据，Agent 不做校验，原样透传
  // 只校验 agent 业务字段

  const agent = input.agent
  if (!isPlainObject(agent)) {
    issues.push({ field: 'agent', reason: 'missing' })
    return issues
  }

  // 基础字段硬校验：缺了就没有可评审内容，直接 needs_info(contract_error)，
  // 不消耗 LLM。提示逐字段返回给上游补齐。
  // root_cause 只要求是含至少一个 key 的对象；空字典 {} 视为缺失。
  const rootCause = agent.root_cause
  if (!isPlainObject(rootCause) || Object.keys(rootCause).length === 0) {
    issues.push({ field: 'agent.root_cause', reason: '缺失或为空对象' })
  }

  const drafts = agent.drafts
  if (!isPlainObject(drafts) || Object.keys(drafts).length === 0) {
    issues.push({ field: 'agent.drafts', reason: '缺失或为空' })
  } else if (detectPlatforms(drafts as AgentDrafts).length === 0) {
    issues.push({ field: 'agent.drafts', reason: '没有可识别的 jira / azure_devops 草稿' })
  }

  const refs = agent.evidence_refs
  if (!Array.isArray(refs)) {
    issues.push({ field: 'agent.evidence_refs', reason: '缺失或不是数组' })
  } else if (refs.length === 0) {
    issues.push({ field: 'agent.evidence_refs', reason: '为空数组' })
  } else if (!refs.some(isRefWithUri)) {
    issues.push({ field: 'agent.evidence_refs', reason: '没有任何条目带非空 uri' })
  }

  return issues
}

/**
 * 冻结声明值快照（设计方案 3.2 硬规则 4）。
 * 把 input 里 Priority / assignee / AreaPath / evidence_refs / loop_seq / 标识字段
 * 全部抽出来，后续回填时逐字段比对。
 */
export function freezeDeclaredSnapshot(input: TicketReviewInput, loopSeqInput = 1): DeclaredSnapshot {
  const agent = input.agent ?? {}
  const drafts = agent.drafts ?? {}
  const snap: DeclaredSnapshot = {
    case_id: asString(agent.case_id) ?? null,
    draft_id: asString(agent.draft_id) ?? null,
    trace_id: asString(agent.trace_id) ?? null,
    task_id: asString(agent.task_id) ?? null,
    loop_seq_input: loopSeqInput,
    evidence_count: Array.isArray(agent.evidence_refs) ? agent.evidence_refs.length : 0,
    evidence_refs_raw: Array.isArray(agent.evidence_refs)
      ? (agent.evidence_refs as EvidenceRef[]).map((r) => ({ ...r }))
      : [],
  }
  if (isPlainObject(drafts.jira)) {
    snap.jira = {
      Priority: asString((drafts.jira as Record<string, unknown>).Priority) ?? null,
      assignee: asString((drafts.jira as Record<string, unknown>).assignee) ?? null,
    }
  }
  if (isPlainObject(drafts.azure_devops) && isPlainObject(drafts.azure_devops.fields)) {
    const f = drafts.azure_devops.fields as Record<string, unknown>
    snap.azure_devops = {
      priority: asString(f['Microsoft.VSTS.Common.Priority']) ?? null,
      assigned_to: asString(f['System.AssignedTo']) ?? null,
      area_path: asString(f['System.AreaPath']) ?? null,
    }
  }
  return snap
}

/** 回填后用快照逐字段比对（设计方案 7.2）。 */
export interface Violation {
  field: string
  reason: string
  expected: unknown
  actual: unknown
}

/** 给定 output agent 里的 drafts 块，与声明快照比对，找出任何漂移 / 丢失。 */
export function verifyBackfill(
  snapshot: DeclaredSnapshot,
  outputDrafts: AgentDrafts | undefined,
): Violation[] {
  const violations: Violation[] = []
  if (!outputDrafts) return violations

  if (snapshot.jira && isPlainObject(outputDrafts.jira)) {
    const j = outputDrafts.jira as Record<string, unknown>
    if (snapshot.jira.Priority !== null) {
      const got = j.Priority
      if (got === undefined || got === null || String(got) !== snapshot.jira.Priority) {
        violations.push({
          field: 'drafts.jira.Priority',
          reason: 'declared value must be preserved',
          expected: snapshot.jira.Priority,
          actual: got,
        })
      }
    }
  }

  if (snapshot.azure_devops && isPlainObject(outputDrafts.azure_devops)) {
    const fields = (outputDrafts.azure_devops as Record<string, unknown>).fields as
      | Record<string, unknown>
      | undefined
    if (fields) {
      if (snapshot.azure_devops.priority !== null) {
        const got = fields['Microsoft.VSTS.Common.Priority']
        if (got === undefined || got === null || String(got) !== snapshot.azure_devops.priority) {
          violations.push({
            field: 'drafts.azure_devops.fields["Microsoft.VSTS.Common.Priority"]',
            reason: 'declared value must be preserved',
            expected: snapshot.azure_devops.priority,
            actual: got,
          })
        }
      }
    }
  }

  return violations
}
