/**
 * 证据预取（evidence fetcher）。
 *
 * 上真实环境后，evidence_refs 里的 URI（Jenkins 日志等）可以真正访问。
 * 评审前把每条证据拉一遍：
 *   - 拉到   → 内容（截断后）注入 data_bundle.evidence_contents，LLM 依据实际内容判定根因
 *   - 拉不到 → status=inaccessible + reason，LLM 视作该证据不可用（unverified / needs_info）
 *
 * fetch 永远不抛异常——单条失败不影响整条消息的评审流程。
 */

import type { EvidenceRef } from '../types.js'

/** 单条证据拉取超时（ms）——默认值，可被 options 覆盖。 */
export const EVIDENCE_FETCH_TIMEOUT_MS = 5000

/** 注入 prompt 的单条证据内容最大字符数——默认值，可被 options 覆盖。 */
export const EVIDENCE_MAX_CHARS = 4000

/** 拉取参数（由 consumer 从 agent.evidenceFetch 配置传入）。 */
export interface EvidenceFetchOptions {
  timeoutMs?: number
  maxChars?: number
}

/** 单条证据的拉取结果。 */
export interface EvidenceContent {
  uri: string
  type: string | null
  status: 'fetched' | 'inaccessible'
  /** inaccessible 时的失败原因。 */
  reason?:
    | 'unsupported_scheme'
    | 'fetch_unavailable'
    | 'timeout'
    | 'http_error'
    | 'fetch_error'
  /** http_error 时的状态码。 */
  http_status?: number
  /** fetched 时的文本内容（已截断到 EVIDENCE_MAX_CHARS）。 */
  content?: string
  /** 截断前的原始字符数，方便 LLM / 排查时知道内容被截过。 */
  content_chars?: number
}

function refUri(ref: EvidenceRef): string | null {
  if (typeof ref.uri !== 'string') return null
  const uri = ref.uri.trim()
  return uri.length > 0 ? uri : null
}

/** 超长证据保留头部 60% + 尾部 40%：编译失败堆栈通常在日志尾部。 */
const TRUNCATE_HEAD_RATIO = 0.6

function truncate(text: string, maxChars: number): { content: string; content_chars: number } {
  const total = text.length
  if (total <= maxChars) return { content: text, content_chars: total }
  if (maxChars <= 0) return { content: '', content_chars: total }

  const headLen = Math.max(0, Math.floor(maxChars * TRUNCATE_HEAD_RATIO))
  const tailLen = Math.max(0, maxChars - headLen)
  const omitted = Math.max(0, total - headLen - tailLen)
  const marker = `\n…（中间省略 ${omitted} 字符，原文共 ${total} 字符）…\n`
  return {
    content: text.slice(0, headLen) + marker + text.slice(total - tailLen),
    content_chars: total,
  }
}

async function fetchOne(
  ref: EvidenceRef,
  timeoutMs: number,
  maxChars: number,
): Promise<EvidenceContent> {
  const type = typeof ref.type === 'string' ? ref.type : null
  const base = { uri: refUri(ref) ?? '', type }

  const uri = refUri(ref)
  if (!uri) {
    return { ...base, uri: '', status: 'inaccessible', reason: 'unsupported_scheme' }
  }
  if (!/^https?:\/\//i.test(uri)) {
    return { ...base, status: 'inaccessible', reason: 'unsupported_scheme' }
  }
  if (typeof fetch !== 'function') {
    return { ...base, status: 'inaccessible', reason: 'fetch_unavailable' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(uri, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { accept: 'text/*, application/json;q=0.8, */*;q=0.1' },
    })
    if (!res.ok) {
      return { ...base, status: 'inaccessible', reason: 'http_error', http_status: res.status }
    }
    const text = await res.text()
    const { content, content_chars } = truncate(text, maxChars)
    return { ...base, status: 'fetched', content, content_chars }
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError'
    return {
      ...base,
      status: 'inaccessible',
      reason: isAbort ? 'timeout' : 'fetch_error',
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 并发拉取全部证据。永不 reject，单条失败降级为 inaccessible。
 * 返回顺序与传入 refs 一致。不传 options 时用默认超时 / 截断值。
 */
export async function fetchEvidenceContents(
  refs: EvidenceRef[] | undefined,
  options?: EvidenceFetchOptions,
): Promise<EvidenceContent[]> {
  if (!Array.isArray(refs) || refs.length === 0) return []
  const timeoutMs = options?.timeoutMs ?? EVIDENCE_FETCH_TIMEOUT_MS
  const maxChars = options?.maxChars ?? EVIDENCE_MAX_CHARS
  return Promise.all(refs.map((ref) => fetchOne(ref, timeoutMs, maxChars)))
}
