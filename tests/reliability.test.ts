import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isRetryableReviewError,
  ParseError,
  runTicketReview,
  type LlmClient,
  type LlmSession,
  type PromptBundle,
  type ReviewConfig,
} from '../src/review/reviewer.js'
import { fetchEvidenceContents } from '../src/evidence/evidence.js'

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Parameters<typeof runTicketReview>[0]['logger']

const prompt: PromptBundle = {
  system: 'system',
  userD: 'draft',
  userS: 'summary',
  promptVersion: 'v1',
  rubricVersion: 'r1',
  platforms: ['jira'],
}

const config: ReviewConfig = {
  enabled: true,
  backend: 'openai',
  provider: '',
  model: 'test-model',
  baseUrl: '',
  apiKey: '',
  timeoutMs: 10000,
}

const VALID_REPLY = JSON.stringify({
  verdict: 'approve',
  verdict_reason: '根因、优先级、责任人均与证据一致。',
  jira: {
    root_cause: { status: 'confirmed', description: '构建日志中的空指针异常与声明的根因位置完全一致。' },
    priority: { status: 'match', description: '优先级 P2 与影响范围和客户等级匹配，无需调整。' },
    assignee: { status: 'match', description: '责任人属于对应模块的维护者，与历史处理人一致。' },
  },
  requested_evidence: [],
})

type AskImpl = (attempt: number, promptText: string, timeoutMs: number) => Promise<string>

function fakeClient(askImpl: AskImpl): {
  client: LlmClient
  calls: () => number
  prompts: string[]
  cancelCalls: () => number
} {
  let calls = 0
  let cancelCalls = 0
  const prompts: string[] = []
  const session: LlmSession = {
    ask: async (promptText, timeoutMs) => {
      calls += 1
      prompts.push(promptText)
      return askImpl(calls, promptText, timeoutMs)
    },
    cancel: () => {
      cancelCalls += 1
    },
    dispose: async () => {},
  }
  const client: LlmClient = {
    kind: 'openai',
    createSession: async () => session,
  }
  return { client, calls: () => calls, prompts, cancelCalls: () => cancelCalls }
}

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  )
})

function serve(body: string): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(body)
  })
  servers.push(server)
  return new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${port}/log.txt`)
    })
  })
}

describe('isRetryableReviewError', () => {
  it('retries 429 and 5xx', () => {
    expect(isRetryableReviewError(new Error('openai-compat http 429: too many'))).toBe(true)
    expect(isRetryableReviewError(new Error('openai-compat http 503: model loading'))).toBe(true)
  })

  it('does not retry 4xx or network-independent failures', () => {
    expect(isRetryableReviewError(new Error('openai-compat http 400: context length'))).toBe(false)
    expect(isRetryableReviewError(new Error('unexpected'))).toBe(false)
  })

  it('retries network errors', () => {
    expect(isRetryableReviewError(new Error('fetch failed'))).toBe(true)
    expect(isRetryableReviewError(new Error('ECONNRESET'))).toBe(true)
  })
})

describe('runTicketReview retry behavior', () => {
  it(
    'retries transient 503 with backoff and then succeeds',
    async () => {
      const { client, calls } = fakeClient(async (attempt) => {
        if (attempt <= 2) throw new Error('openai-compat http 503: model loading')
        return VALID_REPLY
      })
      const started = Date.now()
      const result = await runTicketReview({ llm: client, prompt, config, logger })
      expect(calls()).toBe(3)
      expect(result.llmOutput.verdict).toBe('approve')
      expect(result.parseRetry).toBe(0)
      // 1s + 2s 退避
      expect(Date.now() - started).toBeGreaterThanOrEqual(2800)
    },
    15000,
  )

  it('fails fast on 400 without retrying, and cancels the session', async () => {
    const { client, calls, cancelCalls } = fakeClient(async () => {
      throw new Error('openai-compat http 400: context length exceeded')
    })
    const started = Date.now()
    await expect(runTicketReview({ llm: client, prompt, config, logger })).rejects.toThrow(
      /http 400/,
    )
    expect(calls()).toBe(1)
    expect(cancelCalls()).toBe(1)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('retries once with a repair instruction when output is not parseable JSON', async () => {
    const { client, calls, prompts } = fakeClient(async (attempt) =>
      attempt === 1 ? '抱歉，我无法给出结论。' : VALID_REPLY,
    )
    const result = await runTicketReview({ llm: client, prompt, config, logger })
    expect(calls()).toBe(2)
    expect(result.parseRetry).toBe(1)
    expect(result.llmOutput.verdict).toBe('approve')
    expect(prompts[0]).not.toContain('上一次输出无法解析')
    expect(prompts[1]).toContain('上一次输出无法解析')
    expect(prompts[1]).toContain('failed to extract JSON object')
  })

  it('throws ParseError with attempt count when both attempts are unparseable', async () => {
    const { client, calls } = fakeClient(async () => 'still not json')
    const err = await runTicketReview({ llm: client, prompt, config, logger }).catch((e) => e)
    expect(err).toBeInstanceOf(ParseError)
    expect((err as ParseError).attempts).toBe(2)
    expect((err as ParseError).message).toContain('after 2 attempt(s)')
    expect(calls()).toBe(2)
  })
})

describe('evidence truncation', () => {
  it('keeps head and tail with a middle-omission marker', async () => {
    const head = 'H'.repeat(250)
    const tail = 'T'.repeat(250)
    const url = await serve(head + tail)

    const [result] = await fetchEvidenceContents([{ uri: url, type: 'log' }], {
      maxChars: 100,
      timeoutMs: 2000,
    })

    expect(result.status).toBe('fetched')
    expect(result.content_chars).toBe(500)
    const content = result.content ?? ''
    // maxChars=100 → 头 60 + 尾 40
    expect(content.startsWith('H'.repeat(60))).toBe(true)
    expect(content.endsWith('T'.repeat(40))).toBe(true)
    expect(content).toContain('中间省略 400 字符')
    // 尾部堆栈必须保留（旧实现只留头部会丢掉这里）
    expect(content).toContain('T'.repeat(40))
    expect(content).not.toContain('H'.repeat(61))
  })
})
