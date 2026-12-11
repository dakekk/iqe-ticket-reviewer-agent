/**
 * Agent 评审核心：调用 LLM → 解析 JSON → 结构校验 → 修复重试 1 次。
 *
 * 设计方案 4 章（解析与校验）+ 8.1（可靠性）。
 * LLM 调用通过 LlmClient 抽象，两个实现：
 *   - DshAgentsClient：复用 gate3 的 AgentsService 驱动面（DSH 插件内，默认）。
 *   - OpenAiCompatClient：fetch 直连 OpenAI 兼容 API（standalone / 镜像部署）。
 */

import { randomUUID } from 'node:crypto'
import type { Logger } from '@deepseek-ai/cordis'
import type {
  LlmReviewOutput,
  PlatformFindings,
  PlatformKey,
  ReasonCode,
  ReviewBlock,
  ReviewErrorClass,
  ReviewScores,
  RootCauseStatus,
  SimpleStatus,
  Verdict,
} from '../types.js'
import { extractJsonObject, parseReview } from './parse.js'
import { detectPlatforms } from '../core/ingest.js'

/** PromptBundle 形状（本地声明，prompt.ts 里的同形）。 */
export interface PromptBundle {
  system: string
  userD: string
  userS: string
  promptVersion: string
  rubricVersion: string
  platforms: PlatformKey[]
}

// ──────────────────── AgentsService（沿用 gate3 的驱动面） ────────────────────

interface SessionEventLike {
  type: string
  data?: {
    message?: { content?: ReadonlyArray<{ type: string; text?: string }> }
    reason?: unknown
    [key: string]: unknown
  }
}

interface AgentSessionLike {
  readonly seq: number
  snapshotEvents(fromSeq?: number): readonly SessionEventLike[]
}

interface RuntimeAgentLike {
  readonly id: string
  readonly session: AgentSessionLike
  followup(message: unknown): void
  whenIdle(): Promise<void>
  cancel(cause: { kind: 'user' }): void
}

interface AgentHandle {
  agent: RuntimeAgentLike
  dispose(): Promise<void>
}

export interface AgentsService {
  create(options: {
    sessionId: string
    meta?: { cwd?: string; origin?: 'subagent'; delegationDepth?: number }
    agentOptions?: { provider?: string; model?: string }
  }): Promise<AgentHandle>
}

// ──────────────────── LlmClient 抽象（DSH / OpenAI 兼容双后端） ────────────────────

/** 一次评审会话：可多次 ask（解析失败重试复用），用完 dispose。 */
export interface LlmSession {
  /** 发送完整 prompt，返回 assistant 文本；超时抛 ReviewTimeoutError，空输出返回 ''。 */
  ask(prompt: string, timeoutMs: number): Promise<string>
  /** 取消当前进行中的调用（DSH 会 cancel agent，OpenAI 为 no-op）。 */
  cancel(): void
  dispose(): Promise<void>
}

/** LLM 客户端抽象：评审流水线只依赖此接口，不感知具体后端。 */
export interface LlmClient {
  readonly kind: 'dsh' | 'openai'
  createSession(options: {
    sessionId: string
    provider?: string
    model?: string
    logger: Logger
  }): Promise<LlmSession>
}

/** DSH AgentsService → LlmClient 适配器（插件内默认后端）。 */
export class DshAgentsClient implements LlmClient {
  readonly kind = 'dsh' as const

  constructor(private readonly agents: AgentsService) {}

  async createSession(options: {
    sessionId: string
    provider?: string
    model?: string
    logger: Logger
  }): Promise<LlmSession> {
    const handle = await this.agents.create({
      sessionId: options.sessionId,
      meta: { cwd: process.cwd(), origin: 'subagent' },
      ...(options.provider && options.model
        ? { agentOptions: { provider: options.provider, model: options.model } }
        : {}),
    })
    return {
      ask: async (prompt: string, timeoutMs: number) => {
        handle.agent.followup(buildUserMessage(prompt))
        await withTimeout(handle.agent.whenIdle(), timeoutMs)
        const events = handle.agent.session.snapshotEvents(0)
        return finalAssistantText(events)
      },
      cancel: () => handle.agent.cancel({ kind: 'user' }),
      dispose: async () => handle.dispose(),
    }
  }
}

export interface OpenAiCompatOptions {
  /** 形如 http://127.0.0.1:8000/v1（vLLM / Ollama / 各云厂商均可）。 */
  baseUrl: string
  /** Bearer key；内网无鉴权时留空。 */
  apiKey: string
  /** 模型名，如 gate3-8b。 */
  model: string
}

/**
 * OpenAI 兼容 API → LlmClient（standalone / 镜像部署用）。
 * 每次 ask 是独立的 chat completion 请求（无会话上下文，重试即重新请求）。
 */
export class OpenAiCompatClient implements LlmClient {
  readonly kind = 'openai' as const

  constructor(private readonly options: OpenAiCompatOptions) {}

  async createSession(_options: {
    sessionId: string
    provider?: string
    model?: string
    logger: Logger
  }): Promise<LlmSession> {
    const { baseUrl, apiKey, model } = this.options
    const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
    return {
      ask: async (prompt: string, timeoutMs: number) => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        timer.unref?.()
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({
              model,
              messages: [{ role: 'user', content: prompt }],
            }),
            signal: controller.signal,
          })
          if (!res.ok) {
            const body = await res.text().catch(() => '')
            throw new Error(
              `openai-compat http ${res.status}: ${body.slice(0, 300)}`,
            )
          }
          const data = (await res.json()) as {
            choices?: Array<{ message?: { content?: unknown } }>
          }
          const content = data.choices?.[0]?.message?.content
          if (typeof content !== 'string' || content.length === 0) return ''
          return content
        } catch (err) {
          if (controller.signal.aborted) throw new ReviewTimeoutError()
          throw err
        } finally {
          clearTimeout(timer)
        }
      },
      cancel: () => {},
      dispose: async () => {},
    }
  }
}

export interface ReviewConfig {
  enabled: boolean
  /** LLM 后端：dsh = DSH AgentsService（默认）；openai = OpenAI 兼容 API。 */
  backend: 'dsh' | 'openai'
  /** dsh 后端的 provider/model（空走 DSH 默认路由）；openai 后端只用 model。 */
  provider: string
  model: string
  /** openai 后端 base URL，如 http://127.0.0.1:8000/v1。 */
  baseUrl: string
  /** openai 后端 Bearer key，支持 env:VAR 形式（resolveConfig 解析）。 */
  apiKey: string
  timeoutMs: number
}

interface RunReviewOptions {
  llm?: LlmClient
  prompt: PromptBundle
  config: ReviewConfig
  logger: Logger
}

// ──────────────────── 错误 ────────────────────

export class ReviewTimeoutError extends Error {
  constructor() {
    super('ticket-review timed out')
    this.name = 'ReviewTimeoutError'
  }
}

export class ParseError extends Error {
  constructor(
    message: string,
    /** 已完成的解析尝试次数（含首次）。 */
    readonly attempts: number,
  ) {
    super(message)
    this.name = 'ParseError'
  }
}

/** 评审失败归类：把运维故障与模型输出问题分开，避免都压成「证据不足」。 */
export interface ReviewFailure {
  reasonCode: Extract<ReasonCode, 'llm_unavailable' | 'parse_error'>
  errorClass: ReviewErrorClass
  message: string
  /** parse_error 时的解析尝试次数，供看板/排障展示。 */
  attempts?: number
}

const NETWORK_ERROR_HINTS =
  /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|socket hang up/i

/** 额外重试次数（首次调用 + 2 次重试）。只对瞬时错误生效。 */
const LLM_RETRY_MAX_ATTEMPTS = 2
/** 退避基数：1s、2s。 */
const LLM_RETRY_BASE_DELAY_MS = 1000
/** 解析失败后第二次请求追加的修复指令：避免原样重发同一 prompt。 */
const REPAIR_INSTRUCTION =
  '\n\n---\n上一次输出无法解析为 JSON。请只输出一个最小 JSON 对象：不要解释，不要代码块以外的文字；必须包含 verdict，以及每个平台的 root_cause / priority / assignee findings。'

/** 429 / 5xx 与网络错误可重试；4xx、超时、解析错误不重试。 */
export function isRetryableReviewError(err: unknown): boolean {
  if (err instanceof ReviewTimeoutError || err instanceof ParseError) return false
  const message = err instanceof Error ? err.message : String(err)
  if (/^openai-compat http/i.test(message)) {
    return /^openai-compat http (429|5\d\d)\b/i.test(message)
  }
  return NETWORK_ERROR_HINTS.test(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 在总预算 deadline 内调用 ask；瞬时错误按 1s/2s 退避重试。
 * 预算耗尽抛 ReviewTimeoutError，保证总耗时不超过 config.timeoutMs。
 */
async function askWithRetry(
  session: LlmSession,
  prompt: string,
  deadline: number,
  logger: Logger,
): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new ReviewTimeoutError()
    try {
      return await session.ask(prompt, remaining)
    } catch (err) {
      if (!isRetryableReviewError(err) || attempt >= LLM_RETRY_MAX_ATTEMPTS) throw err
      const delay = LLM_RETRY_BASE_DELAY_MS * 2 ** attempt
      if (deadline - Date.now() <= delay) throw err
      logger.warn(
        'ticket-review: llm transient error (retry %d/%d in %dms): %s',
        attempt + 1,
        LLM_RETRY_MAX_ATTEMPTS,
        delay,
        err instanceof Error ? err.message : String(err),
      )
      await sleep(delay)
    }
  }
}

export function classifyReviewFailure(err: unknown): ReviewFailure {
  const message = err instanceof Error ? (err.message || err.name) : String(err)
  if (err instanceof ReviewTimeoutError) {
    return { reasonCode: 'llm_unavailable', errorClass: 'timeout', message }
  }
  if (err instanceof ParseError) {
    return { reasonCode: 'parse_error', errorClass: 'parse', message, attempts: err.attempts }
  }
  if (/llm client unavailable/i.test(message)) {
    return { reasonCode: 'llm_unavailable', errorClass: 'no_client', message }
  }
  if (/^openai-compat http/i.test(message)) {
    return { reasonCode: 'llm_unavailable', errorClass: 'http', message }
  }
  if (NETWORK_ERROR_HINTS.test(message)) {
    return { reasonCode: 'llm_unavailable', errorClass: 'network', message }
  }
  return { reasonCode: 'llm_unavailable', errorClass: 'unknown', message }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ReviewTimeoutError()), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err)
}

// ──────────────────── 枚举常量 ────────────────────

const VERDICTS: readonly string[] = ['approve', 'needs_info', 'reject'] as const
const ROOT_CAUSE_STATUSES: readonly string[] = ['confirmed', 'unverified', 'contradicted'] as const
const SIMPLE_STATUSES: readonly string[] = ['match', 'mismatch', 'unknown'] as const

// ──────────────────── 结构校验 ────────────────────

/** 校验单个 Finding 条目。description 长度 < 40 → 标记需要降级 unknown。 */
export interface FindingIssue {
  reason: 'invalid_enum' | 'description_too_short' | 'description_placeholder' | 'missing'
  detail: string
}

function checkFinding<T>(
  label: string,
  obj: unknown,
  allowed: readonly string[],
): { status?: T; description?: string; issue?: FindingIssue } {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { issue: { reason: 'missing', detail: `${label} not an object` } }
  }
  const rec = obj as Record<string, unknown>
  const status = rec.status
  if (typeof status !== 'string' || !allowed.includes(status)) {
    return { issue: { reason: 'invalid_enum', detail: `${label}.status = ${JSON.stringify(status)}` } }
  }
  const description = rec.description
  if (typeof description !== 'string') {
    return { status: status as T, issue: { reason: 'missing', detail: `${label}.description missing` } }
  }
  const trimmed = description.trim()
  if (trimmed.length < 40) {
    return {
      status: status as T,
      description: trimmed,
      issue: { reason: 'description_too_short', detail: `${label}.description length=${trimmed.length}` },
    }
  }
  // 占位值识别（同 ingest）
  const lower = trimmed.toLowerCase()
  if (
    lower.startsWith('....') ||
    lower.startsWith('.....') ||
    lower === 'description' ||
    lower === '略'
  ) {
    return {
      status: status as T,
      description: trimmed,
      issue: { reason: 'description_placeholder', detail: `${label}.description is placeholder` },
    }
  }
  return { status: status as T, description: trimmed }
}

/** 校验单个平台的 findings；问题会把对应维度降 unknown 或 unverified。 */
export function validatePlatformFindings(
  platform: PlatformKey,
  raw: unknown,
): { findings?: PlatformFindings; degraded: boolean; issues: FindingIssue[] } {
  const issues: FindingIssue[] = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { degraded: true, issues: [{ reason: 'missing', detail: `${platform} block missing or invalid` }] }
  }
  const rec = raw as Record<string, unknown>

  const root = checkFinding<RootCauseStatus>(
    `${platform}.root_cause`,
    rec.root_cause,
    ROOT_CAUSE_STATUSES,
  )
  const prio = checkFinding<SimpleStatus>(
    `${platform}.priority`,
    rec.priority,
    SIMPLE_STATUSES,
  )
  const assignee = checkFinding<SimpleStatus>(
    `${platform}.assignee`,
    rec.assignee,
    SIMPLE_STATUSES,
  )

  // 把问题映射到 degraded findings
  const degraded = root.issue || prio.issue || assignee.issue
  if (root.issue) issues.push(root.issue)
  if (prio.issue) issues.push(prio.issue)
  if (assignee.issue) issues.push(assignee.issue)

  const findings: PlatformFindings = {
    root_cause: {
      status: root.status ?? 'unverified',
      description: root.description ?? `（${root.issue?.detail ?? 'root_cause missing'}）`,
    },
    priority: {
      status: prio.status ?? 'unknown',
      description: prio.description ?? `（${prio.issue?.detail ?? 'priority missing'}）`,
    },
    assignee: {
      status: assignee.status ?? 'unknown',
      description: assignee.description ?? `（${assignee.issue?.detail ?? 'assignee missing'}）`,
    },
  }

  return { findings, degraded: Boolean(degraded), issues }
}

/** 顶层完整校验 + 归一化为 LlmReviewOutput。 */
export interface ValidatedReview {
  review: LlmReviewOutput
  degraded: boolean
  allIssues: string[]
}

export function validateLlmOutput(
  raw: Record<string, unknown>,
  expectedPlatforms: PlatformKey[],
): ValidatedReview {
  const allIssues: string[] = []

  // verdict
  let verdict: Verdict = 'needs_info'
  if (typeof raw.verdict === 'string' && VERDICTS.includes(raw.verdict)) {
    verdict = raw.verdict as Verdict
  } else {
    allIssues.push('verdict missing or invalid')
  }

  const verdictReason =
    typeof raw.verdict_reason === 'string' ? raw.verdict_reason : undefined
  const crossPlatformNotes =
    typeof raw.cross_platform_notes === 'string' ? raw.cross_platform_notes : undefined

  // requested_evidence
  let requestedEvidence: string[] = []
  if (Array.isArray(raw.requested_evidence)) {
    requestedEvidence = raw.requested_evidence
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((s) => s.trim())
  } else if (typeof raw.requested_evidence === 'string') {
    requestedEvidence = [raw.requested_evidence]
  }

  // 平台块
  const review: LlmReviewOutput = { verdict }
  let anyDegraded = false
  const reviewRec = review as unknown as Record<string, unknown>
  for (const platform of expectedPlatforms) {
    const block = (raw as Record<string, unknown>)[platform]
    const { findings, degraded, issues } = validatePlatformFindings(platform, block)
    if (findings) reviewRec[platform] = findings
    if (degraded) {
      anyDegraded = true
      allIssues.push(...issues.map((i) => `${platform}: ${i.detail}`))
    }
  }

  // 没有出现预期的平台 key → 降级 needs_info
  if (expectedPlatforms.some((p) => !(p in reviewRec))) {
    anyDegraded = true
    verdict = 'needs_info'
  }

  review.verdict_reason = verdictReason
  review.cross_platform_notes = crossPlatformNotes
  review.requested_evidence = requestedEvidence

  // scores（层 1：LLM 原生打分，可选字段；缺了不报错，有则做基本合法性校验）
  const rawScores = (raw as Record<string, unknown>).scores
  if (rawScores && typeof rawScores === 'object' && !Array.isArray(rawScores)) {
    const scores = parseScores(rawScores as Record<string, unknown>)
    if (scores) {
      review.scores = scores
    } else {
      allIssues.push('scores present but invalid, ignored')
    }
  }

  return { review, degraded: anyDegraded, allIssues }
}

/** 解析 LLM 输出里的 scores 块；返回 undefined 表示格式不对。 */
function parseScores(raw: Record<string, unknown>): ReviewScores | undefined {
  const out: ReviewScores = {}

  const rc = raw.root_cause as Record<string, unknown> | undefined
  if (rc && typeof rc === 'object') {
    const status = rc.status
    const score = Number(rc.score)
    if (
      typeof status === 'string' &&
      ROOT_CAUSE_STATUSES.includes(status) &&
      Number.isInteger(score) &&
      score >= 0 &&
      score <= 100
    ) {
      out.root_cause = {
        status: status as RootCauseStatus,
        score,
        detail: typeof rc.detail === 'string' ? rc.detail : undefined,
      }
    }
  }

  const prio = raw.priority as Record<string, unknown> | undefined
  if (prio && typeof prio === 'object') {
    const status = prio.status
    const score = Number(prio.score)
    if (
      typeof status === 'string' &&
      SIMPLE_STATUSES.includes(status) &&
      Number.isInteger(score) &&
      score >= 0 &&
      score <= 100
    ) {
      out.priority = {
        status: status as SimpleStatus,
        score,
        detail: typeof prio.detail === 'string' ? prio.detail : undefined,
      }
    }
  }

  const own = raw.ownership as Record<string, unknown> | undefined
  if (own && typeof own === 'object') {
    const status = own.status
    const score = Number(own.score)
    if (
      typeof status === 'string' &&
      SIMPLE_STATUSES.includes(status) &&
      Number.isInteger(score) &&
      score >= 0 &&
      score <= 100
    ) {
      out.ownership = {
        status: status as SimpleStatus,
        score,
        detail: typeof own.detail === 'string' ? own.detail : undefined,
      }
    }
  }

  // total：优先用 LLM 给的值；缺了但三维度全在 → 代码侧算一下兜底
  const llmTotal = Number(raw.total)
  if (Number.isFinite(llmTotal)) {
    out.total = Math.round(llmTotal * 10) / 10
  } else if (out.root_cause && out.priority && out.ownership) {
    out.total =
      Math.round(
        (out.root_cause.score * 0.4 + out.priority.score * 0.3 + out.ownership.score * 0.3) * 10,
      ) / 10
  }

  // 所有维度都解析失败 → 返回 undefined
  if (!out.root_cause && !out.priority && !out.ownership) return undefined
  return out
}

// ──────────────────── Agent 驱动 ────────────────────

function buildUserMessage(text: string): unknown {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function finalAssistantText(events: readonly SessionEventLike[]): string {
  let text = ''
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!content || content.length === 0) continue
    const joined = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('')
    if (joined.length > 0) text = joined
  }
  return text
}

function extractPromptText(bundle: PromptBundle): string {
  return [bundle.system, '\n---\n', bundle.userD, '\n---\n', bundle.userS].join('')
}

/** 从 LlmReviewOutput 组装 ReviewBlock（不含 verdict，review 只承载依据）。 */
export function assembleReviewBlock(
  validated: ValidatedReview,
  agentText: string,
): ReviewBlock {
  const { review } = validated
  const block: ReviewBlock = {
    agent_output: { text: agentText.slice(0, 800) },
  }
  if (review.jira) block.jira = { findings: review.jira }
  if (review.azure_devops) block.azure_devops = { findings: review.azure_devops }
  if (review.requested_evidence && review.requested_evidence.length > 0) {
    block.requested_evidence = review.requested_evidence
  }
  return block
}

export interface RunReviewResult {
  llmOutput: LlmReviewOutput
  agentText: string
  agentUsed: boolean
  /** 模型输出存在结构性问题（维度缺失 / 枚举非法 / description 过短等）。 */
  degraded: boolean
  parseRetry: number
  latencyMs: number
}

/**
 * LLM 调用（经 LlmClient 抽象）+ 解析 + 校验流程。
 * 瞬时错误（429/5xx/网络）按退避重试；解析失败修复重试 1 次。
 * 仍失败 → 抛 ParseError / 原始错误（上层降级 parse_error / llm_unavailable）。
 * 所有尝试共享 config.timeoutMs 总预算。
 */
export async function runTicketReview(options: RunReviewOptions): Promise<RunReviewResult> {
  const { llm, prompt, config, logger } = options

  // 没有 llm client 也可以不抛——走 fallback（直接触发 parse_error 让上层处理）
  if (!llm) {
    throw new Error('llm client unavailable')
  }

  const fullPrompt = extractPromptText(prompt)
  const start = Date.now()
  const deadline = start + config.timeoutMs

  const sessionId = `ticket-review-${randomUUID()}`
  let session: LlmSession | undefined
  try {
    session = await llm.createSession({
      sessionId,
      ...(config.provider && config.model
        ? { provider: config.provider, model: config.model }
        : {}),
      logger,
    })
    logger.info(
      'ticket-review: llm session created kind=%s provider=%s model=%s platforms=%s',
      llm.kind,
      config.provider || '(default)',
      config.model || '(default)',
      prompt.platforms.join('+'),
    )

    const maxParseRetries = 1
    let parseRetries = 0
    let lastParseError: string | undefined
    let lastText: string = ''
    let lastObj: Record<string, unknown> | undefined

    for (let attempt = 0; attempt <= maxParseRetries; attempt += 1) {
      // 预算已耗尽时重试只会被归类成 timeout，直接按解析失败上报，避免排障方向错误。
      if (attempt > 0 && Date.now() >= deadline) {
        throw new ParseError(
          `${lastParseError ?? 'parse failure'}; parse retry skipped: time budget exhausted after ${attempt} attempt(s)`,
          attempt,
        )
      }
      const attemptPrompt =
        attempt === 0
          ? fullPrompt
          : `${fullPrompt}${REPAIR_INSTRUCTION}（上次解析错误：${lastParseError ?? 'unknown'}）`
      const text = await askWithRetry(session, attemptPrompt, deadline, logger)
      lastText = text
      const canRetry = attempt < maxParseRetries
      if (!text) {
        // 模型没有输出 → 修复重试
        lastParseError = 'llm produced no assistant output'
        logger.error('ticket-review: llm produced no output (attempt %d)', attempt + 1)
        if (canRetry) parseRetries += 1
        continue
      }

      const obj = extractJsonObject(text)
      if (!obj) {
        lastParseError = 'failed to extract JSON object from llm output'
        logger.warn('ticket-review: %s (attempt %d)', lastParseError, attempt + 1)
        if (canRetry) parseRetries += 1
        continue
      }

      lastObj = obj
      break
    }

    if (!lastObj) {
      throw new ParseError(
        `${lastParseError ?? 'unknown parse failure'} after ${maxParseRetries + 1} attempt(s)`,
        maxParseRetries + 1,
      )
    }

    // 用完整校验器
    const validated = validateLlmOutput(lastObj, prompt.platforms)
    if (validated.allIssues.length > 0) {
      logger.warn(
        'ticket-review: structural issues found: %s',
        validated.allIssues.join('; '),
      )
    }

    // 复用 parseReview（parse.ts 里的），确保双路径都解析 OK
    parseReview(lastText)

    const latencyMs = Date.now() - start
    logger.info(
      'ticket-review: verdict=%s platforms=%s latencyMs=%d degraded=%d parseRetry=%d',
      validated.review.verdict,
      prompt.platforms.join('+'),
      latencyMs,
      validated.degraded ? 1 : 0,
      parseRetries,
    )

    return {
      llmOutput: validated.review,
      agentText: lastText,
      agentUsed: true,
      degraded: validated.degraded,
      parseRetry: parseRetries,
      latencyMs,
    }
  } catch (err) {
    if (err instanceof ReviewTimeoutError) {
      logger.error('ticket-review timed out after %dms', config.timeoutMs)
    }
    throw err
  } finally {
    if (session) {
      try {
        session.cancel()
      } catch (err) {
        logger.warn('ticket-review: llm session cancel failed: %s', errorText(err))
      }
      await session.dispose().catch((err: unknown) => {
        logger.warn('ticket-review: llm session dispose failed: %s', errorText(err))
      })
    }
  }
}

// ──────────────────── 检测平台（给调用方） ────────────────────

export function expectedPlatforms(input: { agent?: { drafts?: Record<string, unknown> } }): PlatformKey[] {
  return detectPlatforms(input.agent?.drafts as any)
}
