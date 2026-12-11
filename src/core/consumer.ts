/**
 * RabbitMQ 消费循环 + 单条消息处理主流程。
 *
 * 主链路（设计方案 2.1）：
 *   ① contract 校验 → fail → needs_info(contract_error)
 *   ② normalize + 冻结 declared_snapshot
 *   ②.5 证据预取（evidence_refs URI → evidence_contents，失败降级不阻塞）
 *   ③ build prompt
 *   ④ runTicketReview（LLM 调用 + 解析 + 结构校验）
 *   ⑤ checkVerdictConsistency（fail-closed）
 *   ⑥ loop control（loop_seq=1 未通过 → 带反馈再审一轮；loop_seq=2 → human_required）
 *   ⑦ buildTicketReviewOutput + 回填校验
 *   ⑧ publish + ack
 *
 * 队列契约：reviewer.gate3 的命名不够语义化，这里用 reviewer.ticket_review。
 * 生产环境可在 cordis.patch.yml 里改。
 */

import amqp from 'amqplib'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib'
import type { Logger } from '@deepseek-ai/cordis'
import {
  validateContract,
  freezeDeclaredSnapshot,
  ContractIssue,
  detectPlatforms,
} from './ingest.js'
import { buildPromptBundle } from '../review/prompt.js'
import type { ReviewConfig } from '../review/reviewer.js'
import {
  runTicketReview,
  classifyReviewFailure,
  AgentsService,
  LlmClient,
  DshAgentsClient,
  OpenAiCompatClient,
} from '../review/reviewer.js'
import { fetchEvidenceContents, type EvidenceContent } from '../evidence/evidence.js'
import {
  checkVerdictConsistency,
  mergeRequestedEvidence,
} from '../review/consistency.js'
import { buildTicketReviewOutput } from './output.js'
import { ReviewState, clampConcurrency, clampPageSize } from '../runtime/state.js'
import { createFilePersistence } from '../runtime/persistence.js'
import type {
  CommandEnvelope,
  LlmReviewOutput,
  ReviewBlock,
  ReviewMeta,
  TicketReviewInput,
  TicketReviewOutput,
} from '../types.js'

export const DEFAULT_STATE_FILE = join(
  process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh'),
  'ticket-review-state.json',
)

export const MAX_LOOP_SEQ = 2

/** LLM 不可用时给上游的提示：这是运维故障，不要让上游去补工单材料。 */
const REVIEW_UNAVAILABLE_EVIDENCE = '评审服务暂不可用，请稍后重试（无需补充工单材料）'
/** 模型输出了但无法解析：同样是可重试的模型侧问题。 */
const REVIEW_PARSE_ERROR_EVIDENCE = '评审模型输出异常，请稍后重试（无需补充工单材料）'

// ──────────────────── 配置类型 ────────────────────

/** 证据预取配置（真实环境 Jenkins 等可访问时开启）。 */
export interface EvidenceFetchConfig {
  /** 默认 false——mock / 内网不可达环境保持关，LLM 按 refs 元数据结构性判定。 */
  enabled: boolean
  /** 单条 URI 拉取超时（ms）。 */
  timeoutMs: number
  /** 注入 prompt 的单条内容最大字符数。 */
  maxChars: number
}

export interface AmqpConfig {
  protocol: 'amqp' | 'amqps'
  hostname: string
  port: number
  vhost: string
  username: string
  password: string
  heartbeat: number
}

export interface QueueConfig {
  exchange: string
  resultExchange: string
  consumer: string
  consumerRoutingKey: string
  resultRoutingKey: string
  resultQueue: string
  dlx: string
}

export interface AgentConfig {
  stage: string
  stepId: string
  producedBy: string
  maxConcurrency: number
  pageSize: number
  assertTopology: boolean
  consoleLog: boolean
  stateFile: string
  loopLimit: number
  review: ReviewConfig
  /** 证据预取开关（真实环境 Jenkins 等可访问时开启）。 */
  evidenceFetch: EvidenceFetchConfig
  policy: {
    priorityMissingBlocksApprove: boolean
    assigneeUnknownBlocksApprove: boolean
  }
}

export interface ReviewerConfig {
  amqp: AmqpConfig
  queue: QueueConfig
  agent: AgentConfig
}

export const DEFAULT_CONFIG: ReviewerConfig = {
  amqp: {
    protocol: 'amqp',
    hostname: '127.0.0.1',
    port: 5672,
    vhost: '/ci',
    username: 'gate3',
    password: '',
    heartbeat: 30,
  },
  queue: {
    exchange: 'ci.cmd',
    resultExchange: 'ci.result',
    consumer: 'q.agent.reviewer.gate3',
    consumerRoutingKey: 'ci.cmd.reviewer.gate3',
    resultRoutingKey: 'ci.result.reviewer.gate3',
    resultQueue: 'q.orch.reviewer.gate3',
    dlx: 'ci.dlx',
  },
  agent: {
    stage: 'reviewer',
    stepId: 't1',
    producedBy: 'reviewer',
    maxConcurrency: 3,
    pageSize: 15,
    assertTopology: false,
    consoleLog: false,
    stateFile: DEFAULT_STATE_FILE,
    loopLimit: MAX_LOOP_SEQ,
    review: {
      enabled: true,
      backend: 'dsh',
      provider: '',
      model: '',
      baseUrl: '',
      apiKey: '',
      timeoutMs: 900000,
    },
    evidenceFetch: {
      enabled: false,
      timeoutMs: 5000,
      maxChars: 4000,
    },
    policy: {
      priorityMissingBlocksApprove: true,
      assigneeUnknownBlocksApprove: false,
    },
  },
}

const INITIAL_RETRY_MS = 1000
const MAX_RETRY_MS = 30000
/** 未预期异常首次重投前的延迟，避免坏消息零延迟热循环。 */
const REQUEUE_DELAY_MS = 1000

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}
function pickNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return fallback
}
function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function resolveSecret(value: unknown): string {
  if (typeof value !== 'string') return ''
  if (!value.startsWith('env:')) return value
  return process.env[value.slice(4)] ?? ''
}

function resolveReviewConfig(raw: unknown): ReviewConfig {
  const cfg = isPlainObject(raw) ? raw : {}
  const d = DEFAULT_CONFIG.agent.review
  return {
    enabled: pickBoolean(cfg.enabled, d.enabled),
    backend: cfg.backend === 'openai' ? 'openai' : 'dsh',
    provider: pickString(cfg.provider, d.provider),
    model: pickString(cfg.model, d.model),
    baseUrl: pickString(cfg.baseUrl, d.baseUrl),
    apiKey: resolveSecret(cfg.apiKey) || d.apiKey,
    timeoutMs: pickNumber(cfg.timeoutMs, d.timeoutMs),
  }
}

function resolveEvidenceFetchConfig(raw: unknown): EvidenceFetchConfig {
  const cfg = isPlainObject(raw) ? raw : {}
  const d = DEFAULT_CONFIG.agent.evidenceFetch
  return {
    enabled: pickBoolean(cfg.enabled, d.enabled),
    timeoutMs: Math.max(500, pickNumber(cfg.timeoutMs, d.timeoutMs)),
    maxChars: Math.max(200, pickNumber(cfg.maxChars, d.maxChars)),
  }
}

export function resolveConfig(raw: unknown): ReviewerConfig {
  const cfg = isPlainObject(raw) ? raw : {}
  const amqpRaw = isPlainObject(cfg.amqp) ? cfg.amqp : {}
  const queueRaw = isPlainObject(cfg.queue) ? cfg.queue : {}
  const agentRaw = isPlainObject(cfg.agent) ? cfg.agent : {}

  return {
    amqp: {
      protocol: amqpRaw.protocol === 'amqps' ? 'amqps' : 'amqp',
      hostname: pickString(amqpRaw.host ?? amqpRaw.hostname, DEFAULT_CONFIG.amqp.hostname),
      port: pickNumber(amqpRaw.port, DEFAULT_CONFIG.amqp.port),
      vhost: pickString(amqpRaw.vhost, DEFAULT_CONFIG.amqp.vhost),
      username: pickString(amqpRaw.user ?? amqpRaw.username, DEFAULT_CONFIG.amqp.username),
      password: resolveSecret(amqpRaw.password) || DEFAULT_CONFIG.amqp.password,
      heartbeat: pickNumber(amqpRaw.heartbeat, DEFAULT_CONFIG.amqp.heartbeat),
    },
    queue: {
      exchange: pickString(queueRaw.exchange, DEFAULT_CONFIG.queue.exchange),
      resultExchange: pickString(queueRaw.resultExchange, DEFAULT_CONFIG.queue.resultExchange),
      consumer: pickString(queueRaw.consumer, DEFAULT_CONFIG.queue.consumer),
      consumerRoutingKey: pickString(queueRaw.consumerRoutingKey, DEFAULT_CONFIG.queue.consumerRoutingKey),
      resultRoutingKey: pickString(queueRaw.resultRoutingKey, DEFAULT_CONFIG.queue.resultRoutingKey),
      resultQueue: pickString(queueRaw.resultQueue, DEFAULT_CONFIG.queue.resultQueue),
      dlx: pickString(queueRaw.dlx, DEFAULT_CONFIG.queue.dlx),
    },
    agent: {
      stage: pickString(agentRaw.stage, DEFAULT_CONFIG.agent.stage),
      stepId: pickString(agentRaw.stepId, DEFAULT_CONFIG.agent.stepId),
      producedBy: pickString(agentRaw.producedBy, DEFAULT_CONFIG.agent.producedBy),
      maxConcurrency: clampConcurrency(
        pickNumber(agentRaw.maxConcurrency ?? agentRaw.prefetchCount, DEFAULT_CONFIG.agent.maxConcurrency),
      ),
      pageSize: clampPageSize(pickNumber(agentRaw.pageSize, DEFAULT_CONFIG.agent.pageSize)),
      assertTopology: pickBoolean(agentRaw.assertTopology, DEFAULT_CONFIG.agent.assertTopology),
      consoleLog: pickBoolean(agentRaw.consoleLog, DEFAULT_CONFIG.agent.consoleLog),
      stateFile:
        agentRaw.stateFile === ''
          ? ''
          : pickString(agentRaw.stateFile, DEFAULT_CONFIG.agent.stateFile),
      loopLimit: Math.max(1, Math.floor(pickNumber(agentRaw.loopLimit, MAX_LOOP_SEQ))),
      review: resolveReviewConfig(agentRaw.review),
      evidenceFetch: resolveEvidenceFetchConfig(agentRaw.evidenceFetch),
      policy: {
        priorityMissingBlocksApprove: pickBoolean(
          (agentRaw.policy as any)?.priorityMissingBlocksApprove,
          DEFAULT_CONFIG.agent.policy.priorityMissingBlocksApprove,
        ),
        assigneeUnknownBlocksApprove: pickBoolean(
          (agentRaw.policy as any)?.assigneeUnknownBlocksApprove,
          DEFAULT_CONFIG.agent.policy.assigneeUnknownBlocksApprove,
        ),
      },
    },
  }
}

// ──────────────────── LLM 后端选择 ────────────────────

/** 按 review.backend 选 LLM 实现：openai 优先（standalone），否则 DSH AgentsService。 */
function buildLlmClient(agents: AgentsService | undefined, review: ReviewConfig): LlmClient | undefined {
  if (review.backend === 'openai') {
    if (!review.baseUrl) return undefined
    return new OpenAiCompatClient({ baseUrl: review.baseUrl, apiKey: review.apiKey, model: review.model })
  }
  return agents ? new DshAgentsClient(agents) : undefined
}

// ──────────────────── 完整处理流水线 ────────────────────

export interface ProcessResult {
  output: TicketReviewOutput
  durationMs: number
  reviewedByAgent: boolean
  /** 解析修复重试次数（0 表示未重试）；仅进状态记录，不进出站契约。 */
  parseRetry: number
}

/**
 * 核心处理函数：从 command 信封到最终 TicketReviewOutput。
 * 调用方负责 publish / ack。
 */
export async function processEnvelope(
  envelope: CommandEnvelope,
  config: ReviewerConfig,
  logger: Logger,
  agents?: AgentsService,
): Promise<ProcessResult> {
  const start = Date.now()
  const input: TicketReviewInput = envelope.payload?.input ?? {}

  // ─── ① contract 校验 ───
  const contractIssues: ContractIssue[] = validateContract(input)
  if (contractIssues.length > 0) {
    logger.warn(
      'ticket-review: contract error, not entering LLM. issues: %s',
      contractIssues.map((i) => `${i.field}: ${i.reason}`).join('; '),
    )
    const snapshot = freezeDeclaredSnapshot(input, 1)
    const reviewBlock: ReviewBlock = {
      agent_output: { text: `contract validation failed: ${JSON.stringify(contractIssues)}` },
    }
    const { output } = buildTicketReviewOutput({
      input,
      snapshot,
      llm: { verdict: 'needs_info', verdict_reason: 'contract_error' },
      finalVerdict: 'needs_info',
      reasonCode: 'contract_error',
      review: reviewBlock,
      requestEvidence: [
        '补齐 agent.draft_id / agent.case_id / root_cause.summary / 至少一个 drafts 平台',
      ],
    })
    output.agent.review.requested_evidence = [
      ...(output.agent.review.requested_evidence ?? []),
      ...(contractIssues.length > 0 ? ['contract_violation: ' + contractIssues.map((i) => `${i.field}: ${i.reason}`).join('; ')] : []),
    ]
    return { output, durationMs: Date.now() - start, reviewedByAgent: false, parseRetry: 0 }
  }

  // ─── ② normalize + 冻结声明值 ───
  const snapshot = freezeDeclaredSnapshot(input, 1)

  // ─── ②.5 证据预取（agent.evidenceFetch.enabled 开关；拉不到不阻塞评审） ───
  let evidenceContents: EvidenceContent[] = []
  if (config.agent.evidenceFetch.enabled) {
    evidenceContents = await fetchEvidenceContents(snapshot.evidence_refs_raw, {
      timeoutMs: config.agent.evidenceFetch.timeoutMs,
      maxChars: config.agent.evidenceFetch.maxChars,
    })
    if (evidenceContents.length > 0) {
      const fetched = evidenceContents.filter((e) => e.status === 'fetched').length
      logger.info('ticket-review: evidence fetch fetched=%d/%d', fetched, evidenceContents.length)
    }
  }

  // ─── ③ 单轮评审（loop 控制是编排层的事，Agent 只负责评一次返回 verdict） ───
  //   approve   → 编排层传给下一层 Agent
  //   reject    → 编排层终止 + 审计
  //   needs_info → 编排层传回上游补字段，重新投递 reviewer（最多两轮，超 human_required）

  const promptBundle = buildPromptBundle(input, snapshot, undefined, evidenceContents)
  logger.info('ticket-review: reviewing platforms=%s', promptBundle.platforms.join('+'))

  const reviewConfig = config.agent.review
  const reviewMetaBase: Pick<ReviewMeta, 'backend' | 'model'> = {
    backend: reviewConfig.backend,
    ...(reviewConfig.model ? { model: reviewConfig.model } : {}),
  }
  const reviewStartedAt = Date.now()

  try {
    const result = await runTicketReview({
      llm: buildLlmClient(agents, reviewConfig),
      prompt: promptBundle,
      config: reviewConfig,
      logger,
    })
    const llmResult = result.llmOutput
    const agentText = result.agentText

    // ─── ④ verdict 一致性校验 ───
    const consistency = checkVerdictConsistency(llmResult, config.agent.policy)
    const allFindings: Record<string, unknown> = {}
    for (const p of promptBundle.platforms) {
      if ((llmResult as any)[p]) allFindings[p] = (llmResult as any)[p]
    }

    const finalVerdict = consistency.finalVerdict
    const reasonCode = consistency.reasonCode
    const requestEvidence = mergeRequestedEvidence(
      finalVerdict,
      llmResult.requested_evidence,
      allFindings as any,
    )

    logger.info(
      'ticket-review: verdict=%s reason=%s inconsistent=%s conservative=%s degraded=%s',
      finalVerdict, reasonCode, consistency.inconsistent, consistency.conservative, result.degraded,
    )

    // ─── ⑤ 组装 ReviewBlock ───
    const reviewBlockPayload: ReviewBlock = {
      agent_output: { text: agentText.slice(0, 800) },
    }
    if (consistency.inconsistent) reviewBlockPayload.verdict_inconsistent = true
    if (consistency.conservative) reviewBlockPayload.conservative = true
    if (llmResult.jira) reviewBlockPayload.jira = { findings: llmResult.jira }
    if (llmResult.azure_devops) reviewBlockPayload.azure_devops = { findings: llmResult.azure_devops }

    // ─── ⑥ 最终 output ───
    const reviewMeta: ReviewMeta = {
      agent_used: true,
      degraded: result.degraded,
      ...reviewMetaBase,
      latency_ms: result.latencyMs,
    }
    const { output } = buildTicketReviewOutput({
      input,
      snapshot,
      llm: llmResult,
      finalVerdict,
      reasonCode,
      review: reviewBlockPayload,
      requestEvidence,
      reviewMeta,
    })

    return {
      output,
      durationMs: Date.now() - start,
      reviewedByAgent: true,
      parseRetry: result.parseRetry,
    }
  } catch (err) {
    // 运维故障（LLM 不可用 / 输出无法解析）：直接 fail-closed 为 needs_info。
    // 不进入基线表——否则 reason_code 会被 root_cause_unverified 覆盖，
    // 运维故障与「证据不足」在编排层无法区分。
    const failure = classifyReviewFailure(err)
    const msg = errorText(err)
    logger.error(
      'ticket-review: agent call failed reason=%s errorClass=%s: %s',
      failure.reasonCode, failure.errorClass, msg,
    )

    const emptyFindings = Object.fromEntries(
      promptBundle.platforms.map((p) => [
        p,
        {
          root_cause: { status: 'unverified' as const, description: 'agent output unavailable' },
          priority: { status: 'unknown' as const, description: 'agent output unavailable' },
          assignee: { status: 'unknown' as const, description: 'agent output unavailable' },
        },
      ]),
    )
    const llmResult: LlmReviewOutput = {
      verdict: 'needs_info',
      verdict_reason: failure.reasonCode,
      jira: emptyFindings.jira,
      azure_devops: emptyFindings.azure_devops,
    }

    const reviewBlock: ReviewBlock = { agent_output: { text: msg.slice(0, 800) } }
    for (const p of promptBundle.platforms) {
      const findings = (llmResult as any)[p]
      if (findings) reviewBlock[p] = { findings }
    }

    const requestEvidence = [
      failure.reasonCode === 'parse_error'
        ? REVIEW_PARSE_ERROR_EVIDENCE
        : REVIEW_UNAVAILABLE_EVIDENCE,
    ]

    const { output } = buildTicketReviewOutput({
      input,
      snapshot,
      llm: llmResult,
      finalVerdict: 'needs_info',
      reasonCode: failure.reasonCode,
      review: reviewBlock,
      requestEvidence,
      reviewMeta: {
        agent_used: false,
        degraded: true,
        error_class: failure.errorClass,
        ...reviewMetaBase,
        latency_ms: Date.now() - reviewStartedAt,
      },
    })

    return {
      output,
      durationMs: Date.now() - start,
      reviewedByAgent: false,
      parseRetry:
        failure.reasonCode === 'parse_error' ? Math.max(0, (failure.attempts ?? 1) - 1) : 0,
    }
  }
}

// ──────────────────── RabbitMQ 消费者类 ────────────────────

export class ReviewConsumer {
  private readonly config: ReviewerConfig
  private readonly logger: Logger
  readonly state: ReviewState
  private connection?: ChannelModel
  private channel?: Channel
  private agents?: AgentsService
  private running = false
  private ready = false
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private retryDelayMs = INITIAL_RETRY_MS

  constructor(config: ReviewerConfig, logger: Logger) {
    this.config = config
    this.logger = logger
    const persistence = config.agent.stateFile
      ? createFilePersistence(config.agent.stateFile, logger)
      : undefined
    this.state = new ReviewState(
      config.agent.maxConcurrency,
      undefined,
      persistence,
      config.agent.pageSize,
    )
  }

  get isReady(): boolean {
    return this.ready
  }

  setAgents(agents: AgentsService): void {
    this.agents = agents
    this.logger.info('ticket-review: agents service injected')
  }

  setReviewRoute(provider: string, model: string): void {
    const r = this.config.agent.review
    if (!r.provider) r.provider = provider
    if (!r.model) r.model = model
  }

  get info(): Record<string, unknown> {
    return {
      connected: this.ready,
      exchange: this.config.queue.exchange,
      result_exchange: this.config.queue.resultExchange,
      consumer_queue: this.config.queue.consumer,
      consumer_routing_key: this.config.queue.consumerRoutingKey,
      result_routing_key: this.config.queue.resultRoutingKey,
    }
  }

  async setMaxConcurrency(value: number): Promise<number> {
    const next = this.state.setMaxConcurrency(value)
    this.config.agent.maxConcurrency = next
    if (this.channel) {
      await this.channel.prefetch(next).catch((err) => {
        this.logger.error('ticket-review: failed to update prefetch: %s', errorText(err))
      })
    }
    return next
  }

  setPageSize(value: number): number {
    const next = this.state.setPageSize(value)
    this.config.agent.pageSize = next
    return next
  }

  start(): void {
    if (this.running) return
    this.running = true
    void this.connect()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.state.flush()
    await this.teardown()
  }

  // ─────────── connect / reconnect ───────────

  private async connect(): Promise<void> {
    if (!this.running) return
    const { amqp: amqpCfg, queue, agent } = this.config
    try {
      const connection = await amqp.connect({
        protocol: amqpCfg.protocol,
        hostname: amqpCfg.hostname,
        port: amqpCfg.port,
        vhost: amqpCfg.vhost,
        username: amqpCfg.username,
        password: amqpCfg.password,
        heartbeat: amqpCfg.heartbeat,
      })
      if (!this.running) {
        await connection.close().catch(() => undefined)
        return
      }
      this.connection = connection
      connection.on('error', (err: unknown) =>
        this.logger.error('ticket-review AMQP connection error: %s', errorText(err)),
      )
      connection.on('close', () => this.onClosed('connection closed'))

      const channel = await connection.createChannel()
      if (!this.running) {
        await channel.close().catch(() => undefined)
        return
      }
      this.channel = channel
      channel.on('error', (err: unknown) =>
        this.logger.error('ticket-review AMQP channel error: %s', errorText(err)),
      )
      channel.on('close', () => this.onClosed('channel closed'))

      await channel.prefetch(this.state.maxConcurrency)
      if (agent.assertTopology) await this.assertTopology(channel)

      await channel.consume(
        queue.consumer,
        (msg: ConsumeMessage | null) => {
          if (!msg) return
          void this.handleDelivery(channel, msg)
        },
        { noAck: false },
      )

      this.retryDelayMs = INITIAL_RETRY_MS
      this.ready = true
      this.logger.info(
        'ticket-review consumer listening queue=%s routingKey=%s maxConcurrency=%d loopLimit=%d',
        queue.consumer,
        queue.consumerRoutingKey,
        this.state.maxConcurrency,
        agent.loopLimit,
      )
    } catch (err) {
      this.logger.warn(
        'ticket-review AMQP connect failed, retry in %dms: %s',
        this.retryDelayMs,
        errorText(err),
      )
      await this.teardown()
      this.scheduleReconnect()
    }
  }

  private async assertTopology(channel: Channel): Promise<void> {
    const { exchange, resultExchange, consumer, consumerRoutingKey, dlx, resultQueue } =
      this.config.queue
    await channel.assertExchange(exchange, 'topic', { durable: true })
    await channel.assertExchange(resultExchange, 'topic', { durable: true })
    await channel.assertQueue(consumer, {
      durable: true,
      arguments: { 'x-dead-letter-exchange': dlx },
    })
    await channel.bindQueue(consumer, exchange, consumerRoutingKey)
    await channel.assertQueue(resultQueue, { durable: true })
  }

  private onClosed(reason: string): void {
    if (!this.running) return
    this.logger.warn('ticket-review AMQP %s', reason)
    void this.teardown().finally(() => this.scheduleReconnect())
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return
    const delay = this.retryDelayMs
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, MAX_RETRY_MS)
    const timer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connect()
    }, delay)
    timer.unref?.()
    this.reconnectTimer = timer
  }

  private async teardown(): Promise<void> {
    this.ready = false
    const channel = this.channel
    this.channel = undefined
    const connection = this.connection
    this.connection = undefined
    if (channel) await channel.close().catch(() => undefined)
    if (connection) await connection.close().catch(() => undefined)
  }

  // ─────────── handle delivery ───────────

  private async handleDelivery(channel: Channel, msg: ConsumeMessage): Promise<void> {
    // 收到 MQ 消息先打原始 JSON（truncate 到 4KB 防止日志刷屏）
    const raw = msg.content.toString('utf8')
    const preview = raw.length > 4096 ? raw.slice(0, 4096) + '…(truncated)' : raw
    this.logger.info(
      '[MQ←] rk=%s deliveryTag=%s headers=%j body=%s',
      msg.fields.routingKey, msg.fields.deliveryTag, msg.properties.headers ?? {}, preview,
    )

    // 直接解析纯 input.json 形状：{ orchestrator, agent }，没有外层 envelope
    let body: unknown
    try {
      body = JSON.parse(msg.content.toString('utf8'))
      if (!isPlainObject(body)) throw new Error('message body is not a JSON object')
      if (!isPlainObject((body as Record<string, unknown>).agent))
        throw new Error('message body missing .agent object')
    } catch (err) {
      this.logger.error('ticket-review: invalid JSON, rejecting to DLQ: %s', errorText(err))
      channel.nack(msg, false, false)
      return
    }

    // 统一塞成 CommandEnvelope（内部流程不变），payload.input = body 本身
    const bodyRec = body as Record<string, unknown>
    const orch = (bodyRec.orchestrator ?? {}) as Record<string, unknown>
    const agent = (bodyRec.agent ?? {}) as Record<string, unknown>

    // task_id 作为消息唯一标识（编排层 v2 envelope 和旧格式都在 orchestrator 下）
    const taskId =
      typeof orch.task_id === 'string' && orch.task_id.length > 0
        ? orch.task_id
        : typeof orch.msg_id === 'string' && orch.msg_id.length > 0
          ? orch.msg_id
          : ''

    const envelope: CommandEnvelope = {
      schema: 'v1',
      msg_id: taskId,
      task_id: taskId || undefined,
      case_id: typeof agent.case_id === 'string' ? agent.case_id : undefined,
      payload: { input: body },
    }

    const caseId = typeof agent.case_id === 'string' ? agent.case_id : null
    const draftId = typeof agent.draft_id === 'string' ? agent.draft_id : null

    const evidenceRefs = Array.isArray(agent.evidence_refs) ? agent.evidence_refs : []
    const inputDrafts = agent.drafts as Record<string, unknown> | undefined

    const record = this.state.begin({
      msg_id: taskId,
      case_id: caseId,
      draft_id: draftId,
      evidences_count: evidenceRefs.length,
      platforms: detectPlatforms(inputDrafts),
    })

    let durationMs = 0
    try {
      const result = await processEnvelope(envelope, this.config, this.logger, this.agents)
      durationMs = result.durationMs
      if (result.parseRetry > 0 || result.output.agent.reason_code === 'parse_error') {
        record.parse_retry = result.parseRetry
      }

      // 直接 publish { orchestrator, agent } —— output.json 格式，没有外层
      const outputJson = JSON.stringify(result.output)

      channel.publish(
        this.config.queue.resultExchange,
        this.config.queue.resultRoutingKey,
        Buffer.from(outputJson),
        {
          persistent: true,
          contentType: 'application/json',
          type: 'result',
          appId: this.config.agent.producedBy,
          messageId: taskId || undefined,
        },
      )
      this.logger.info(
        '[MQ→] PUBLISHED → %s / %s  verdict=%s reason=%s degraded=%s scores=%s',
        this.config.queue.resultExchange, this.config.queue.resultRoutingKey,
        result.output.agent.verdict, result.output.agent.reason_code,
        result.output.agent.review_meta?.degraded ? 'yes' : 'no',
        result.output.agent.scores ? String((result.output.agent.scores as Record<string, unknown>).total ?? 'none') : 'none',
      )
      const outPreview = outputJson.length > 4096 ? outputJson.slice(0, 4096) + '…(truncated)' : outputJson
      this.logger.info('[MQ→] body=%s', outPreview)
      channel.ack(msg)

      const verdict = result.output.agent.verdict
      const reasonCode = result.output.agent.reason_code
      record.loop_seq = 1  // Agent 单轮评审，loop_seq 恒为 1（已从 output.agent 移除）

      // scores（层 1 打分系统：LLM 原生打分）
      const llmScores = result.output.agent.scores
      if (llmScores) record.scores = llmScores

      // 把 review 块写回 record（面板用）。裁剪掉巨大的 agent_output.text 仅留 preview。
      const fullReview = result.output.agent.review
      if (fullReview) {
        const reviewText = fullReview.agent_output?.text
        record.review = {
          jira: fullReview.jira,
          azure_devops: fullReview.azure_devops,
          evidence_refs: evidenceRefs,
          requested_evidence: fullReview.requested_evidence,
          verdict_inconsistent: fullReview.verdict_inconsistent,
          conservative: fullReview.conservative,
          agent_text_preview:
            typeof reviewText === 'string' && reviewText.length > 0
              ? reviewText.length > 300
                ? `${reviewText.slice(0, 300)}…(${reviewText.length}字)`
                : reviewText
              : undefined,
        }
      }

      // 评审过程元信息（LLM 成功/失败、降级原因）同时落状态记录与计数。
      const reviewMeta = result.output.agent.review_meta
      if (reviewMeta) this.state.noteReview(record, reviewMeta)

      // Agent 只做一轮评审，返回 verdict + reason_code。
      // human_required 是编排层的事（两轮 needs_info 后标记人工），Agent 不产出。
      if (verdict === 'approve') this.state.approve(record)
      else if (verdict === 'reject') this.state.reject(record, reasonCode)
      else this.state.needsInfo(record, reasonCode)

      this.logger.info(
        'ticket-review verdict=%s reason=%s loop=%d case=%s draft=%s durationMs=%d agentUsed=%s',
        verdict,
        reasonCode,
        result.output.agent.loop_seq,
        caseId,
        draftId,
        durationMs,
        result.reviewedByAgent,
      )
    } catch (err) {
      this.state.fail(record, errorText(err))
      // 首次失败延迟重投一次；重投后仍失败 → 进 DLQ，避免坏消息零延迟热循环。
      if (msg.fields.redelivered) {
        this.logger.error('ticket-review: error on redelivery, reject to DLQ: %s', errorText(err))
        try {
          channel.nack(msg, false, false)
        } catch (nackErr) {
          this.logger.error('ticket-review: nack(DLQ) failed: %s', errorText(nackErr))
        }
      } else {
        this.logger.error(
          'ticket-review: unexpected error, requeue after %dms: %s',
          REQUEUE_DELAY_MS,
          errorText(err),
        )
        await sleep(REQUEUE_DELAY_MS)
        try {
          channel.nack(msg, false, true)
        } catch (nackErr) {
          this.logger.error('ticket-review: nack(requeue) failed: %s', errorText(nackErr))
        }
      }
    }
  }
}
