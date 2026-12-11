/**
 * 基于 JSON 文件的持久化（同 gate3 persistence.ts 结构）。
 * 200ms 防抖 + 临时文件 rename。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { PersistedState, StatePersistence } from './state.js'

export interface PersistenceLogger {
  error?(message: string, ...args: unknown[]): void
}

export interface FilePersistenceOptions {
  debounceMs?: number
}

export function createFilePersistence(
  file: string,
  logger: PersistenceLogger,
  options: FilePersistenceOptions = {},
): StatePersistence {
  const debounceMs = options.debounceMs ?? 200
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: PersistedState | undefined

  const writeNow = (): void => {
    if (!pending) return
    const data = pending
    pending = undefined
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(data), 'utf8')
      renameSync(tmp, file)
    } catch (err) {
      logger.error?.('ticket-review failed to persist state to %s: %s', file, err)
    }
  }

  return {
    load(): PersistedState | undefined {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as PersistedState
        if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) return undefined
        return parsed
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') {
          logger.error?.('ticket-review failed to load state from %s: %s', file, err)
        }
        return undefined
      }
    },
    save(state: PersistedState): void {
      pending = state
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        writeNow()
      }, debounceMs)
      timer.unref?.()
    },
    flush(): void {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      writeNow()
    },
  }
}
