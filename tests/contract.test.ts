import { describe, expect, it } from 'vitest'
import { validateContract } from '../src/core/ingest.js'
import type { TicketReviewInput } from '../src/types.js'

function input(agent: Record<string, unknown>): TicketReviewInput {
  return { orchestrator: {}, agent } as unknown as TicketReviewInput
}

function validAgent(): Record<string, unknown> {
  return {
    root_cause: { summary: '空指针异常指向 driver 初始化' },
    drafts: { jira: { Priority: 'P2' } },
    evidence_refs: [{ uri: 'http://jenkins.example/log/1' }],
  }
}

function fields(issues: ReturnType<typeof validateContract>): string[] {
  return issues.map((i) => i.field)
}

describe('validateContract basic fields', () => {
  it('passes when root_cause / drafts / evidence_refs are all present', () => {
    expect(validateContract(input(validAgent()))).toEqual([])
  })

  it('rejects missing, non-object, or empty-object root_cause', () => {
    for (const rootCause of [undefined, null, {}, 'summary', []]) {
      const agent = { ...validAgent(), root_cause: rootCause }
      expect(fields(validateContract(input(agent)))).toContain('agent.root_cause')
    }
  })

  it('accepts any non-empty root_cause object, including status-only', () => {
    for (const rootCause of [{ status: 'confirmed' }, { summary: '   ' }]) {
      const agent = { ...validAgent(), root_cause: rootCause }
      expect(validateContract(input(agent))).toEqual([])
    }
  })

  it('rejects missing or unrecognized drafts', () => {
    for (const drafts of [undefined, null, {}, { bitbucket: {} }]) {
      const agent = { ...validAgent(), drafts }
      expect(fields(validateContract(input(agent)))).toContain('agent.drafts')
    }
  })

  it('rejects missing, empty, or uri-less evidence_refs', () => {
    const missing = { ...validAgent(), evidence_refs: undefined }
    const empty = { ...validAgent(), evidence_refs: [] }
    const noUri = { ...validAgent(), evidence_refs: [{ type: 'log' }] }
    const blankUri = { ...validAgent(), evidence_refs: [{ uri: '   ' }] }

    expect(validateContract(input(missing))[0]?.reason).toBe('缺失或不是数组')
    expect(validateContract(input(empty))[0]?.reason).toBe('为空数组')
    expect(validateContract(input(noUri))[0]?.reason).toBe('没有任何条目带非空 uri')
    expect(validateContract(input(blankUri))[0]?.reason).toBe('没有任何条目带非空 uri')
  })

  it('reports every missing field at once', () => {
    expect(fields(validateContract(input({})))).toEqual([
      'agent.root_cause',
      'agent.drafts',
      'agent.evidence_refs',
    ])
  })
})
