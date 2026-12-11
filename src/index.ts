/**
 * DSH (Cordis) 插件入口 — Ticket Review Agent。
 *
 * 插件挂载 → 启动 RabbitMQ 常驻消费循环
 * 插件卸载 → 优雅关闭连接（ctx.effect 的 disposer）
 *
 * agent.consoleLog=true 时额外注册 stdout 日志导出器，便于前台观察。
 */

import { format } from 'node:util'
import type { Context, Exporter } from '@deepseek-ai/cordis'
import { ReviewConsumer, resolveConfig } from './core/consumer.js'
import { registerReviewRoutes } from './web/server.js'

export const name = 'ticket-review'

/**
 * 不声明 inject：ctx.logger 是 Cordis 核心直接挂在 Context 上的能力。
 */
export function apply(ctx: Context, config?: unknown): void {
  const resolved = resolveConfig(config)
  const logger = ctx.logger('ticket-review')

  if (resolved.agent.consoleLog) {
    ctx.logger.exporter(createConsoleExporter())
  }

  const consumer = new ReviewConsumer(resolved, logger)

  // 只有宿主加载了 webServer 服务时才注册面板接口；纯 AMQP 场景自动跳过。
  ctx.inject(['webServer'], (webCtx) => {
    registerReviewRoutes(webCtx, consumer)
  })

  // 宿主提供 agents service 时注入，用于 LLM 评审；纯 AMQP / 无 agents 场景自动跳过，
  // 评审走 fail-closed 降级（needs_info / parse_error）。
  ctx.inject(['agents'], (agentCtx) => {
    const agents = (agentCtx as unknown as { agents: any }).agents
    consumer.setAgents(agents)
  })

  // 程序化创建的 agent 不继承宿主默认模型，从宿主 agentDefaultModel 服务补齐。
  ctx.inject(['agentDefaultModel'], (modelCtx) => {
    const svc = (
      modelCtx as unknown as {
        agentDefaultModel?: { currentSelection(): { provider?: string; model?: string } }
      }
    ).agentDefaultModel
    const selection = svc?.currentSelection()
    if (selection?.provider && selection?.model) {
      consumer.setReviewRoute(selection.provider, selection.model)
    }
  })

  ctx.effect(() => {
    consumer.start()
    return () => consumer.stop()
  }, 'ticket-review-consumer')
}

/** 简易 stdout 导出器。 */
function createConsoleExporter(): Exporter {
  return {
    colors: false,
    export(message) {
      const line = `${new Date(message.ts).toISOString()} ${message.type.toUpperCase()} ${message.name} ${format(...message.args)}`
      process.stdout.write(`${line}\n`)
    },
  }
}
