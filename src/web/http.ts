/**
 * 内嵌 HTTP server（Node.js 原生 http，无依赖）。
 * 提供健康探针 + 状态面板 + JSON API。
 *
 * 路由：
 *   GET  /               → 单文件面板 HTML（src/web/ui.ts 的 DASHBOARD_HTML）
 *   GET  /healthz        → 活探针
 *   GET  /readyz         → 就绪探针
 *   GET  /api/status     → ReviewSnapshot（完整面板数据）
 *   GET  /api/records/:id → 单条 ReviewRecord 详情
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { URL } from 'node:url'
import { DASHBOARD_HTML } from './ui.js'
import type { ReviewConsumer } from '../core/consumer.js'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
}
const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-cache',
  'access-control-allow-origin': '*',
}

export interface HttpServerOptions {
  port?: number
  consumer: ReviewConsumer
  version?: string
  /** 可选 logger（standalone main.ts 传；DSH 插件不传 → 用 console.error）。 */
  logger?: { info?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
}

export class HttpServer {
  private server: Server | null = null
  private readonly opts: HttpServerOptions

  constructor(opts: HttpServerOptions) {
    this.opts = opts
  }

  get listening(): boolean {
    return this.server?.listening ?? false
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.server) { resolve(); return }
      const port = this.opts.port ?? 8787
      this.server = createServer((req, res) => void this.handle(req, res))
      this.server.on('error', reject)
      this.server.listen(port, '0.0.0.0', () => {
        const log = this.opts.logger?.info ?? console.log
        log('ticket-reviewer HTTP dashboard listening on port %d', port)
        resolve()
      })
    })
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) { resolve(); return }
      this.server.close(() => { resolve() })
      this.server = null
    })
  }

  // ─────────── 路由 ───────────

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (!req.url) { this.send(res, 400, { error: 'no url' }); return }
    if (req.method !== 'GET') { this.send(res, 405, { error: 'method not allowed' }); return }

    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'

    switch (path) {
      case '/':
        this.handleIndex(res)
        break
      case '/healthz':
        this.handleHealthz(res)
        break
      case '/readyz':
        this.handleReadyz(res)
        break
      case '/api/status':
        this.handleStatus(res)
        break
      default:
        if (path.startsWith('/api/records/')) {
          const id = decodeURIComponent(path.slice('/api/records/'.length))
          this.handleRecord(res, id)
        } else {
          this.send(res, 404, { error: 'not found', path })
        }
    }
  }

  // ─────────── 路由实现 ───────────

  private handleIndex(res: ServerResponse): void {
    res.writeHead(200, HTML_HEADERS)
    res.end(DASHBOARD_HTML)
  }

  private handleHealthz(res: ServerResponse): void {
    this.send(res, 200, {
      status: 'ok',
      uptime_s: Math.floor(process.uptime()),
      version: this.opts.version ?? '0.1.0',
    }, JSON_HEADERS)
  }

  private handleReadyz(res: ServerResponse): void {
    const { consumer } = this.opts
    const consumerListening = consumer.isReady
    const amqpConnected = consumerListening  // ready = channel open + consumer listening
    const queue = consumer.info?.queue ?? ''
    const ready = amqpConnected && consumerListening
    this.send(res, ready ? 200 : 503, {
      status: ready ? 'ready' : 'not_ready',
      amqp_connected: amqpConnected,
      consumer_listening: consumerListening,
      queue,
    }, JSON_HEADERS)
  }

  private handleStatus(res: ServerResponse): void {
    const { consumer } = this.opts
    const snap = consumer.state.snapshot()
    const consumerListening = consumer.isReady
    const amqpConnected = consumerListening

    // 同步 healthz 字段到 status，面板 HTML 直接从这里读
    const out = {
      started_at: snap.started_at,
      uptime_s: Math.floor((Date.now() - snap.started_at) / 1000),
      amqp_connected: amqpConnected,
      consumer_listening: consumerListening,
      queue: (consumer.info as Record<string, unknown> | undefined)?.queue ?? '',
      inflight: snap.inflight,
      max_concurrency: snap.max_concurrency,
      page_size: snap.page_size,
      counters: snap.counters,
      records: snap.records,
    }
    this.send(res, 200, out, JSON_HEADERS)
  }

  private handleRecord(res: ServerResponse, id: string): void {
    if (!id) { this.send(res, 400, { error: 'msg_id required' }); return }
    const rec = this.opts.consumer.state.getRecord(id)
    if (!rec) { this.send(res, 404, { error: 'record not found', msg_id: id }); return }
    this.send(res, 200, rec, JSON_HEADERS)
  }

  // ─────────── utils ───────────

  private send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
    const text = JSON.stringify(body)
    res.writeHead(status, headers ?? JSON_HEADERS)
    res.end(text)
  }
}
