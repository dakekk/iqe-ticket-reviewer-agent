/**
 * standalone 运行模式的 Logger 适配器。
 *
 * 提供 cordis Logger 接口（name + error/warn/info/debug 四个 printf 风格方法）的
 * 两种实现，业务代码零改动：
 *   - LOG_FORMAT=text（默认）：console 人类可读，适合本地调试
 *   - LOG_FORMAT=json：pino 结构化 JSON，适合容器日志采集（ELK / Loki / fluentd）
 *
 * DSH 插件模式不经过这里（logger 由 cordis ctx.logger 注入，见 index.ts）。
 */

import { format } from 'node:util'
import pino from 'pino'
import type { Logger } from '@deepseek-ai/cordis'

export interface CreateLoggerOptions {
  /** logger 名，显示在每条日志里。 */
  name: string
  /** text 模式是否输出 debug；json 模式下映射为 pino level=debug。 */
  debugEnabled?: boolean
  /** 输出格式：text（默认 console 可读）| json（pino 结构化）。 */
  logFormat?: 'text' | 'json'
}

/** cordis Logger 接口的 printf 归一化：把 (fmt, ...param) 折叠成单条字符串。 */
function printf(fmt: unknown, params: unknown[]): string {
  if (params.length > 0) return format(fmt as string, ...params)
  if (fmt instanceof Error) return String(fmt.stack ?? fmt)
  if (typeof fmt === 'string') return fmt
  return String(fmt)
}

/** text 模式：console 直接写，人类可读。 */
function createTextLogger(name: string, debugEnabled: boolean): Logger {
  const write = (stream: NodeJS.WriteStream, level: string, text: string) => {
    stream.write(`[${new Date().toISOString()}] [${level}] [${name}] ${text}\n`)
  }
  const logger = {
    name,
    error: (fmt: any, ...param: any[]) => write(process.stderr, 'error', printf(fmt, param)),
    warn: (fmt: any, ...param: any[]) => write(process.stderr, 'warn', printf(fmt, param)),
    info: (fmt: any, ...param: any[]) => write(process.stdout, 'info', printf(fmt, param)),
    debug: (fmt: any, ...param: any[]) => {
      if (debugEnabled) write(process.stdout, 'debug', printf(fmt, param))
    },
  }
  return logger as unknown as Logger
}

/** json 模式：pino 结构化输出（msg 为归一化后的完整文本）。 */
function createJsonLogger(name: string, debugEnabled: boolean): Logger {
  const instance = pino({
    name,
    level: debugEnabled ? 'debug' : 'info',
  })
  const logger = {
    name,
    error: (fmt: any, ...param: any[]) => instance.error(printf(fmt, param)),
    warn: (fmt: any, ...param: any[]) => instance.warn(printf(fmt, param)),
    info: (fmt: any, ...param: any[]) => instance.info(printf(fmt, param)),
    debug: (fmt: any, ...param: any[]) => instance.debug(printf(fmt, param)),
  }
  return logger as unknown as Logger
}

/** 按配置创建 standalone logger（cordis Logger 接口兼容）。 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const { name, debugEnabled = false, logFormat = 'text' } = options
  return logFormat === 'json' ? createJsonLogger(name, debugEnabled) : createTextLogger(name, debugEnabled)
}
