/**
 * JSON 提取 + 校验（从 agent text 里抠出 JSON 并验 verdict）。
 *
 * 复用 gate3 reviewer.ts 里 extractJsonObject / parseReview 的思路，
 * 但适配 LlmReviewOutput 的形状（verdict 在顶层，不是 review.verdict）。
 */

import type { LlmReviewOutput, PlatformFindings, RootCauseStatus, SimpleStatus } from '../types.js'

const ALLOWED_VERDICTS = ['approve', 'needs_info', 'reject'] as const
const ALLOWED_ROOT_CAUSE: readonly string[] = ['confirmed', 'unverified', 'contradicted'] as const
const ALLOWED_SIMPLE: readonly string[] = ['match', 'mismatch', 'unknown'] as const

/**
 * 从回复文本里提取 JSON 对象：优先 ```json 代码块，其次首个配平的 {...}。
 * 与 gate3 reviewer.ts 同款配平算法。
 */
export function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const candidates: string[] = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fence.exec(text)) !== null) candidates.push(match[1])

  const start = text.indexOf('{')
  if (start >= 0) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
      } else if (ch === '"') inString = true
      else if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1))
          break
        }
      }
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // 换下一个候选块
    }
  }
  return undefined
}

/** 校验单个 Finding 是否结构合法。 */
function isValidFinding<T>(
  obj: unknown,
  allowedStatuses: readonly string[],
): obj is { status: T; description: string } {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const o = obj as Record<string, unknown>
  if (typeof o.status !== 'string' || !allowedStatuses.includes(o.status)) return false
  if (typeof o.description !== 'string') return false
  return true
}

/** 校验单个平台块是否完整。 */
function isValidPlatformFindings(obj: unknown): obj is PlatformFindings {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const o = obj as Record<string, unknown>
  return (
    isValidFinding<RootCauseStatus>(o.root_cause, ALLOWED_ROOT_CAUSE) &&
    isValidFinding<SimpleStatus>(o.priority, ALLOWED_SIMPLE) &&
    isValidFinding<SimpleStatus>(o.assignee, ALLOWED_SIMPLE)
  )
}

/** 校验顶层 verdict + 基本形状，返回解析结果（字段缺失不抛，顶层 verdict 必须合法）。 */
export function parseReview(text: string): LlmReviewOutput | undefined {
  const obj = extractJsonObject(text)
  if (!obj) return undefined

  const verdict = obj.verdict
  if (typeof verdict !== 'string' || !ALLOWED_VERDICTS.includes(verdict as any)) return undefined

  const result: LlmReviewOutput = { verdict: verdict as 'approve' | 'needs_info' | 'reject' }
  if (typeof obj.verdict_reason === 'string') result.verdict_reason = obj.verdict_reason
  if (typeof obj.cross_platform_notes === 'string') result.cross_platform_notes = obj.cross_platform_notes
  if (typeof obj.jira === 'object' && obj.jira !== null && isValidPlatformFindings(obj.jira)) {
    result.jira = obj.jira
  }
  if (
    typeof obj.azure_devops === 'object' &&
    obj.azure_devops !== null &&
    isValidPlatformFindings(obj.azure_devops)
  ) {
    result.azure_devops = obj.azure_devops
  }
  if (Array.isArray(obj.requested_evidence)) {
    result.requested_evidence = obj.requested_evidence.filter(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )
  }

  return result
}
