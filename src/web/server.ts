/**
 * Web 面板路由（同 gate3 server.ts 风格）。
 *   GET  /ticket-review/state
 *   POST /ticket-review/concurrency
 *   POST /ticket-review/page-size
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ReviewConsumer } from '../core/consumer.js'

export const STATE_PATH = '/ticket-review/state'
export const CONCURRENCY_PATH = '/ticket-review/concurrency'
export const PAGE_SIZE_PATH = '/ticket-review/page-size'

interface IncomingRequest {
  method?: string
  on(event: string, listener: (...args: unknown[]) => void): void
  [key: string]: unknown
}

interface ServerResponse {
  statusCode: number
  setHeader(name: string, value: string): void
  end(body?: string | undefined): void
}

interface WebServerService {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingRequest, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface ConnectionService {
  requestRejection?(req: IncomingRequest): number | undefined
}

function respondJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function readJson(req: IncomingRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    let data = ''
    req.on('data', (chunk: unknown) => {
      data += String(chunk)
      size += String(chunk).length
      if (size > 4096) reject(new Error('body too large'))
    })
    req.on('end', () => {
      if (data.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', () => reject(new Error('read error')))
  })
}

export function registerReviewRoutes(ctx: Context, consumer: ReviewConsumer): void {
  const webServer = (ctx.get as (name: string) => unknown)('webServer') as
    | WebServerService
    | undefined
  if (!webServer) return
  const connection = (ctx.get as (name: string) => unknown)('connection') as
    | ConnectionService
    | undefined

  const reject = (req: IncomingRequest): number | undefined => {
    try {
      return connection?.requestRejection?.(req)
    } catch {
      return undefined
    }
  }

  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: STATE_PATH,
        handler: (req, res) => {
          if (reject(req) !== undefined) {
            res.statusCode = reject(req) as number
            res.end()
            return
          }
          const method = String(req.method ?? '').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            res.statusCode = 405
            res.setHeader('allow', 'GET, HEAD')
            res.end()
            return
          }
          const body = JSON.stringify({
            ok: true,
            ...consumer.state.snapshot(),
            connection: consumer.info,
          })
          if (method === 'HEAD') {
            res.statusCode = 200
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end()
            return
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(body)
        },
      }),
    `ticket-review: GET ${STATE_PATH}`,
  )

  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: CONCURRENCY_PATH,
        handler: async (req, res) => {
          if (reject(req) !== undefined) {
            res.statusCode = reject(req) as number
            res.end()
            return
          }
          const method = String(req.method ?? '').toUpperCase()
          if (method !== 'POST') {
            res.statusCode = 405
            res.setHeader('allow', 'POST')
            res.end()
            return
          }
          try {
            const body = (await readJson(req)) as Record<string, unknown>
            const raw = body.maxConcurrency ?? body.max_concurrency
            if (typeof raw !== 'number' && typeof raw !== 'string') {
              respondJson(res, 400, { ok: false, error: 'maxConcurrency is required' })
              return
            }
            const maxConcurrency = await consumer.setMaxConcurrency(Number(raw))
            respondJson(res, 200, { ok: true, max_concurrency: maxConcurrency })
          } catch (err) {
            respondJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        },
      }),
    `ticket-review: POST ${CONCURRENCY_PATH}`,
  )

  ctx.effect(
    () =>
      webServer.register({
        kind: 'exact',
        path: PAGE_SIZE_PATH,
        handler: async (req, res) => {
          if (reject(req) !== undefined) {
            res.statusCode = reject(req) as number
            res.end()
            return
          }
          const method = String(req.method ?? '').toUpperCase()
          if (method !== 'POST') {
            res.statusCode = 405
            res.setHeader('allow', 'POST')
            res.end()
            return
          }
          try {
            const body = (await readJson(req)) as Record<string, unknown>
            const raw = body.pageSize ?? body.page_size
            if (typeof raw !== 'number' && typeof raw !== 'string') {
              respondJson(res, 400, { ok: false, error: 'pageSize is required' })
              return
            }
            const pageSize = consumer.setPageSize(Number(raw))
            respondJson(res, 200, { ok: true, page_size: pageSize })
          } catch (err) {
            respondJson(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        },
      }),
    `ticket-review: POST ${PAGE_SIZE_PATH}`,
  )
}
