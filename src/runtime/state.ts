/**
 * 运行时状态：最近评审记录 + 计数 + 并发上限。
 * 供 Web 面板轮询展示。
 * 复用 gate3 state.ts 的结构（改成 ticket-review 的术语）。
 */

import type { ReviewMeta } from '../types.js'

export type RecordStatus = 'processing' | 'approved' | 'needs_info' | 'rejected' | 'error' | 'human_required'

/** 面板只关心的 review 摘要（与 ReviewBlock 同形但裁剪掉巨大的 agent_output.text）。 */
export interface ReviewRecordBlock {
  jira?: { findings: { root_cause: any; priority: any; assignee: any } }
  azure_devops?: { findings: { root_cause: any; priority: any; assignee: any } }
  evidence_refs?: unknown[]
  requested_evidence?: string[]
  verdict_inconsistent?: boolean
  conservative?: boolean
  agent_text_preview?: string
}

export interface ReviewRecord {
  msg_id: string
  case_id: string | null
  draft_id: string | null
  loop_seq: number
  evidences_count: number
  platforms: string[]
  status: RecordStatus
  verdict?: 'approve' | 'needs_info' | 'reject'
  reason_code?: string
  review?: ReviewRecordBlock
  /** 层 1 打分系统（LLM 原生打分）。 */
  scores?: import('../types.js').ReviewScores
  /** 评审过程元信息（agent_used / degraded / error_class 等）。 */
  review_meta?: ReviewMeta
  /** 解析修复重试次数（仅 parse_error 或真实重试时存在；内部观测，不进出站契约）。 */
  parse_retry?: number
  error?: string
  received_at: number
  finished_at?: number
  duration_ms?: number
}

export interface ReviewSnapshot {
  started_at: number
  max_concurrency: number
  page_size: number
  inflight: number
  counters: {
    received: number
    approved: number
    needs_info: number
    rejected: number
    human_required: number
    errors: number
    /** LLM 调用成功次数。 */
    llm_ok: number
    /** LLM 调用失败次数（超时也计入）。 */
    llm_error: number
    /** 其中因超时失败次数。 */
    llm_timeout: number
    /** 发生降级的结果数（LLM 不可用或输出结构不达标）。 */
    degraded: number
  }
  records: ReviewRecord[]
}

export interface RecordMeta {
  msg_id?: string
  case_id?: string | null
  draft_id?: string | null
  evidences_count?: number
  platforms?: string[]
}

export const MIN_CONCURRENCY = 1
export const MAX_CONCURRENCY = 64
export const MIN_PAGE_SIZE = 1
export const MAX_PAGE_SIZE = 100
export const DEFAULT_PAGE_SIZE = 15
export const DEFAULT_RECORD_LIMIT = 100

export interface PersistedState {
  version: 1
  max_concurrency: number
  page_size: number
  counters: ReviewSnapshot['counters']
  records: ReviewRecord[]
}

export interface StatePersistence {
  load(): PersistedState | undefined
  save(state: PersistedState): void
  flush(): void
}

export class ReviewState {
  readonly startedAt = Date.now()
  private maxConcurrencyValue: number
  private pageSizeValue: number
  private readonly recordLimit: number
  private records: ReviewRecord[] = []
  private inflightCount = 0
  private counters = {
    received: 0,
    approved: 0,
    needs_info: 0,
    rejected: 0,
    human_required: 0,
    errors: 0,
    llm_ok: 0,
    llm_error: 0,
    llm_timeout: 0,
    degraded: 0,
  }
  private readonly persistence?: StatePersistence

  constructor(
    maxConcurrency = 1,
    recordLimit = DEFAULT_RECORD_LIMIT,
    persistence?: StatePersistence,
    pageSize = DEFAULT_PAGE_SIZE,
  ) {
    this.maxConcurrencyValue = clampConcurrency(maxConcurrency)
    this.pageSizeValue = clampPageSize(pageSize)
    this.recordLimit = recordLimit
    this.persistence = persistence
    this.hydrate()
  }

  get maxConcurrency(): number {
    return this.maxConcurrencyValue
  }

  setMaxConcurrency(value: number): number {
    this.maxConcurrencyValue = clampConcurrency(value)
    this.persist()
    return this.maxConcurrencyValue
  }

  get pageSize(): number {
    return this.pageSizeValue
  }

  setPageSize(value: number): number {
    this.pageSizeValue = clampPageSize(value)
    this.persist()
    return this.pageSizeValue
  }

  begin(meta: RecordMeta): ReviewRecord {
    const record: ReviewRecord = {
      msg_id: meta.msg_id ?? '',
      case_id: meta.case_id ?? null,
      draft_id: meta.draft_id ?? null,
      loop_seq: 1,
      evidences_count: meta.evidences_count ?? 0,
      platforms: meta.platforms ?? [],
      status: 'processing',
      received_at: Date.now(),
    }
    this.records.unshift(record)
    if (this.records.length > this.recordLimit) this.records.length = this.recordLimit
    this.counters.received += 1
    this.inflightCount += 1
    this.persist()
    return record
  }

  approve(record: ReviewRecord): void {
    record.status = 'approved'
    record.verdict = 'approve'
    this.counters.approved += 1
    this.finish(record)
  }

  needsInfo(record: ReviewRecord, reasonCode?: string): void {
    record.status = 'needs_info'
    record.verdict = 'needs_info'
    if (reasonCode) record.reason_code = reasonCode
    this.counters.needs_info += 1
    this.finish(record)
  }

  reject(record: ReviewRecord, reasonCode?: string): void {
    record.status = 'rejected'
    record.verdict = 'reject'
    if (reasonCode) record.reason_code = reasonCode
    this.counters.rejected += 1
    this.finish(record)
  }

  humanRequired(record: ReviewRecord, reasonCode?: string): void {
    record.status = 'human_required'
    record.verdict = 'needs_info'
    if (reasonCode) record.reason_code = reasonCode
    this.counters.human_required += 1
    this.finish(record)
  }

  fail(record: ReviewRecord, error: string): void {
    record.status = 'error'
    record.error = error
    this.counters.errors += 1
    this.finish(record)
  }

  /** 记录一次评审的 LLM 过程元信息并累加对应计数。 */
  noteReview(record: ReviewRecord, meta: ReviewMeta): void {
    record.review_meta = meta
    if (meta.agent_used) this.counters.llm_ok += 1
    else this.counters.llm_error += 1
    if (meta.error_class === 'timeout') this.counters.llm_timeout += 1
    if (meta.degraded) this.counters.degraded += 1
    this.persist()
  }

  snapshot(): ReviewSnapshot {
    return {
      started_at: this.startedAt,
      max_concurrency: this.maxConcurrencyValue,
      page_size: this.pageSizeValue,
      inflight: this.inflightCount,
      counters: { ...this.counters },
      records: this.records.map((r) => ({ ...r })),
    }
  }

  /** 按 msg_id 查单条，返回 undefined 表示找不到。 */
  getRecord(msgId: string): ReviewRecord | undefined {
    return this.records.find((r) => r.msg_id === msgId)
  }

  flush(): void {
    this.persist()
    this.persistence?.flush()
  }

  private finish(record: ReviewRecord): void {
    this.inflightCount = Math.max(0, this.inflightCount - 1)
    record.finished_at = Date.now()
    record.duration_ms = record.finished_at - record.received_at
    this.persist()
  }

  private hydrate(): void {
    const saved = this.persistence?.load()
    if (!saved) return
    this.maxConcurrencyValue = clampConcurrency(saved.max_concurrency)
    this.pageSizeValue = clampPageSize(saved.page_size)
    this.counters = { ...this.counters, ...saved.counters }
    this.records = saved.records
      .slice(0, this.recordLimit)
      .map((r) => ({ ...r }))
    for (const record of this.records) {
      if (record.status === 'processing') {
        record.status = 'error'
        record.error = '进程重启时该消息仍在处理中'
        record.finished_at = record.finished_at ?? Date.now()
        this.counters.errors += 1
      }
    }
  }

  private persist(): void {
    if (!this.persistence) return
    this.persistence.save({
      version: 1,
      max_concurrency: this.maxConcurrencyValue,
      page_size: this.pageSizeValue,
      counters: { ...this.counters },
      records: this.records.map((r) => ({ ...r })),
    })
  }
}

export function clampConcurrency(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return MIN_CONCURRENCY
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.floor(parsed)))
}

export function clampPageSize(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.floor(parsed)))
}
