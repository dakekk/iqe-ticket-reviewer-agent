/**
 * Ticket Review Agent — standalone 入口（不依赖 cordis / DSH）。
 *
 * 用途：容器化部署（docker run）或接入任何 RabbitMQ 平台。
 * 与 DSH 插件入口（index.ts）共享同一套消费与评审代码（ReviewConsumer / processEnvelope）。
 *
 * 配置来源（优先级：env 覆盖 > TICKET_REVIEW_CONFIG 配置文件 > DEFAULT_CONFIG）：
 *   - 配置基底：TICKET_REVIEW_CONFIG=/path/config.yaml（.yaml/.yml 按 YAML 解析，其余按 JSON；
 *     结构与 cordis.patch.yml 相同，挂载进容器即可叠加）
 *   - 环境变量覆盖：见 ENV_KEYS 各节
 *
 * 必需（LLM 直连）：
 *   LLM_BACKEND=openai              # standalone 没有 DSH agents 服务，必须 openai
 *   LLM_BASE_URL=.../v1             # OpenAI 兼容端点（vLLM / Ollama / 云厂商）
 *   LLM_MODEL=gate3-8b
 *   LLM_API_KEY=...                 # 可选；支持 env:VAR 间接引用
 *   （REVIEW_BACKEND / REVIEW_BASE_URL / REVIEW_MODEL / REVIEW_API_KEY 为等价别名）
 * 可选 MQ（默认同 gate3 本地值）：
 *   AMQP_PROTOCOL / AMQP_HOST / AMQP_PORT / AMQP_VHOST / AMQP_USER / AMQP_PASSWORD
 * 可选队列命名（默认 gate3 命名，接入新平台换一组即可）：
 *   QUEUE_EXCHANGE / QUEUE_CONSUMER / QUEUE_CONSUMER_ROUTING_KEY /
 *   QUEUE_RESULT_EXCHANGE / QUEUE_RESULT_ROUTING_KEY / QUEUE_RESULT_QUEUE / QUEUE_DLX
 * 可选行为：
 *   AGENT_ASSERT_TOPOLOGY / AGENT_MAX_CONCURRENCY / AGENT_PAGE_SIZE /
 *   AGENT_STATE_FILE / AGENT_TTL_MS / AGENT_LOOP_LIMIT / AGENT_CONSOLE_LOG
 *   EVIDENCE_FETCH_ENABLED / EVIDENCE_FETCH_TIMEOUT_MS / EVIDENCE_FETCH_MAX_CHARS
 *   POLICY_PRIORITY_MISSING_BLOCKS_APPROVE / POLICY_ASSIGNEE_UNKNOWN_BLOCKS_APPROVE
 *   TICKET_REVIEW_CONFIG（配置基底路径，YAML/JSON）/ TICKET_REVIEW_DEBUG=1（debug 日志）
 *   LOG_FORMAT=json（pino 结构化日志，容器采集；默认 text）
 *
 * 停机语义：SIGTERM/SIGINT → stop()（flush 状态 + 关闭 MQ 连接）。
 * 未 ack 的消息由 RabbitMQ 自动 requeue（at-least-once），正在跑的 LLM 调用
 * 因连接断开而 publish 失败的消息同样 requeue，容器重启后重新评审（幂等 key 兜底）。
 */

import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import type { Logger } from '@deepseek-ai/cordis'
import { resolveConfig, ReviewConsumer } from './core/consumer.js'
import { createLogger } from './runtime/logger.js'
import { HttpServer } from './web/http.js'

// ──────────────────── Logger ────────────────────

/** LOG_FORMAT=text（默认，console 可读）| json（pino 结构化，容器采集友好）。 */
function resolveLogger(): Logger {
  return createLogger({
    name: 'ticket-reviewer',
    debugEnabled: process.env.TICKET_REVIEW_DEBUG === '1',
    logFormat: process.env.LOG_FORMAT === 'json' ? 'json' : 'text',
  })
}

// ──────────────────── env → raw config（结构与 cordis.patch.yml 对齐） ────────────────────

type RawObject = Record<string, unknown>

function applyEnvOverrides(raw: RawObject): RawObject {
  const env = process.env
  const pick = (key: string): string | undefined => {
    const v = env[key]
    return v === undefined || v === '' ? undefined : v
  }
  const num = (key: string): number | undefined => {
    const v = pick(key)
    if (v === undefined) return undefined
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  const bool = (key: string): boolean | undefined => {
    const v = pick(key)
    if (v === undefined) return undefined
    return v === '1' || v.toLowerCase() === 'true'
  }
  const set = (target: RawObject, key: string, value: unknown): void => {
    if (value !== undefined) target[key] = value
  }
  const ensure = (parent: RawObject, key: string): RawObject => {
    const existing = parent[key]
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      return existing as RawObject
    }
    const created: RawObject = {}
    parent[key] = created
    return created
  }

  const amqp = ensure(raw, 'amqp')
  const queue = ensure(raw, 'queue')
  const agent = ensure(raw, 'agent')
  const review = ensure(agent, 'review')
  const evidenceFetch = ensure(agent, 'evidenceFetch')
  const policy = ensure(agent, 'policy')

  // MQ 连接
  set(amqp, 'protocol', pick('AMQP_PROTOCOL'))
  set(amqp, 'host', pick('AMQP_HOST'))
  set(amqp, 'port', num('AMQP_PORT'))
  set(amqp, 'vhost', pick('AMQP_VHOST'))
  set(amqp, 'user', pick('AMQP_USER'))
  set(amqp, 'password', pick('AMQP_PASSWORD'))

  // 队列命名
  set(queue, 'exchange', pick('QUEUE_EXCHANGE'))
  set(queue, 'consumer', pick('QUEUE_CONSUMER'))
  set(queue, 'consumerRoutingKey', pick('QUEUE_CONSUMER_ROUTING_KEY'))
  set(queue, 'resultExchange', pick('QUEUE_RESULT_EXCHANGE'))
  set(queue, 'resultRoutingKey', pick('QUEUE_RESULT_ROUTING_KEY'))
  set(queue, 'resultQueue', pick('QUEUE_RESULT_QUEUE'))
  set(queue, 'dlx', pick('QUEUE_DLX'))

  // Agent 行为
  set(agent, 'assertTopology', bool('AGENT_ASSERT_TOPOLOGY'))
  set(agent, 'maxConcurrency', num('AGENT_MAX_CONCURRENCY'))
  set(agent, 'pageSize', num('AGENT_PAGE_SIZE'))
  set(agent, 'stateFile', pick('AGENT_STATE_FILE'))
  set(agent, 'ttlMs', num('AGENT_TTL_MS'))
  set(agent, 'loopLimit', num('AGENT_LOOP_LIMIT'))
  set(agent, 'consoleLog', bool('AGENT_CONSOLE_LOG'))

  // LLM 后端（REVIEW_* 与 LLM_* 两个命名都支持，LLM_* 优先——与部署方案文档一致）
  set(review, 'backend', pick('LLM_BACKEND') ?? pick('REVIEW_BACKEND'))
  set(review, 'provider', pick('LLM_PROVIDER') ?? pick('REVIEW_PROVIDER'))
  set(review, 'model', pick('LLM_MODEL') ?? pick('REVIEW_MODEL'))
  set(review, 'baseUrl', pick('LLM_BASE_URL') ?? pick('REVIEW_BASE_URL'))
  set(review, 'apiKey', pick('LLM_API_KEY') ?? pick('REVIEW_API_KEY'))
  set(review, 'timeoutMs', num('LLM_TIMEOUT_MS') ?? num('REVIEW_TIMEOUT_MS'))

  // 证据预取
  set(evidenceFetch, 'enabled', bool('EVIDENCE_FETCH_ENABLED'))
  set(evidenceFetch, 'timeoutMs', num('EVIDENCE_FETCH_TIMEOUT_MS'))
  set(evidenceFetch, 'maxChars', num('EVIDENCE_FETCH_MAX_CHARS'))

  // 策略
  set(policy, 'priorityMissingBlocksApprove', bool('POLICY_PRIORITY_MISSING_BLOCKS_APPROVE'))
  set(policy, 'assigneeUnknownBlocksApprove', bool('POLICY_ASSIGNEE_UNKNOWN_BLOCKS_APPROVE'))

  return raw
}

// ──────────────────── 启动校验 ────────────────────

/** standalone 没有 DSH agents 服务，LLM 必须 openai 后端且参数完整，否则启动即退出。 */
function validateLlmBackend(review: { backend: string; baseUrl: string; model: string }, logger: Logger): number {
  if (review.backend !== 'openai') {
    logger.error(
      'ticket-reviewer standalone requires LLM_BACKEND=openai (got %s). DSH plugin mode is served by index.ts.',
      review.backend || '(empty)',
    )
    return 1
  }
  if (!review.baseUrl) {
    logger.error('ticket-reviewer standalone requires LLM_BASE_URL, e.g. http://127.0.0.1:8000/v1')
    return 1
  }
  if (!review.model) {
    logger.error('ticket-reviewer standalone requires LLM_MODEL, e.g. gate3-8b')
    return 1
  }
  return 0
}

// ──────────────────── 配置文件加载（YAML / JSON） ────────────────────

/** 按扩展名解析配置基底：.yaml / .yml → YAML，其余按 JSON。 */
function loadConfigFile(path: string): RawObject {
  const text = readFileSync(path, 'utf8')
  if (/\.ya?ml$/i.test(path)) {
    return (parseYaml(text) ?? {}) as RawObject
  }
  return JSON.parse(text) as RawObject
}

// ──────────────────── main ────────────────────

async function main(): Promise<number> {
  const logger = resolveLogger()

  // ① 配置基底（可选，YAML / JSON 按扩展名识别）
  let raw: RawObject = {}
  const configFile = process.env.TICKET_REVIEW_CONFIG
  if (configFile) {
    raw = loadConfigFile(configFile)
    logger.info('loaded config base from %s', configFile)
  }

  // ② env 覆盖 + resolveConfig
  applyEnvOverrides(raw)
  const config = resolveConfig(raw)

  // ③ 启动校验（LLM 后端必须完整，缺失即退出，避免跑到运行时才发现）
  const exitCode = validateLlmBackend(config.agent.review, logger)
  if (exitCode !== 0) return exitCode

  logger.info(
    'ticket-reviewer starting standalone: amqp=%s:%d%s queue=%s resultQueue=%s llm=%s model=%s stateFile=%s',
    config.amqp.hostname,
    config.amqp.port,
    config.amqp.vhost,
    config.queue.consumer,
    config.queue.resultQueue,
    config.agent.review.baseUrl,
    config.agent.review.model,
    config.agent.stateFile || '(memory only)',
  )

  // ④ 消费者（与 DSH 插件共用同一实现）
  const consumer = new ReviewConsumer(config, logger)
  consumer.start()

  // ⑤ HTTP dashboard（可选，AGENT_HTTP_PORT 配置，默认 8787；设 0 则禁用）
  const httpPortRaw = process.env.AGENT_HTTP_PORT
  const httpPort = httpPortRaw === undefined ? 8787 : httpPortRaw === '' ? 8787 : Number(httpPortRaw)
  let httpServer: HttpServer | undefined
  if (Number.isFinite(httpPort) && httpPort > 0) {
    httpServer = new HttpServer({ port: httpPort, consumer, logger })
    try {
      await httpServer.start()
    } catch (err) {
      logger.error('ticket-reviewer HTTP dashboard failed to start on port %d: %s', httpPort, err instanceof Error ? err.message : String(err))
      httpServer = undefined
    }
  } else {
    logger.info('ticket-reviewer HTTP dashboard disabled (AGENT_HTTP_PORT=0)')
  }

  // ⑥ 优雅停机
  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    logger.info('received %s, shutting down...', signal)
    try {
      // 先关 HTTP（不再接受新请求），再关 consumer（flush 状态 + 关 MQ）
      if (httpServer) await httpServer.stop().catch(() => {})
      await consumer.stop()
      logger.info('ticket-reviewer stopped cleanly')
    } catch (err) {
      logger.error('ticket-reviewer shutdown error: %s', err instanceof Error ? err.stack ?? err.message : String(err))
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  // ⑥ 未捕获异常 / 管道断裂（如日志采集器退出）：记录后立即退出，交给容器编排器重启。
  // 不能吞掉继续跑——进程状态已不可信，且 EPIPE 类错误不退出会挂死。
  const bail = (label: string, detail: string) => {
    logger.error('ticket-reviewer %s: %s', label, detail)
    process.exit(1)
  }
  process.on('uncaughtException', (err) => bail('uncaught exception', err.stack ?? err.message))
  process.on('unhandledRejection', (reason) =>
    bail('unhandled rejection', reason instanceof Error ? reason.stack ?? reason.message : String(reason)))

  return 0
}

main()
  .then((code) => {
    if (code !== 0) process.exit(code)
    // code === 0：保持进程运行（消费循环 + 信号监听），由信号驱动退出
  })
  .catch((err: unknown) => {
    process.stderr.write(`[ticket-reviewer] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
    process.exit(1)
  })
