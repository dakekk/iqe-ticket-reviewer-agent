#!/usr/bin/env node
/** 额外测试：一致性校验两个关键口径 + human_required 场景。 */

import { checkVerdictConsistency, mergeRequestedEvidence } from '../dist/review/consistency.js'
import { buildTicketReviewOutput } from '../dist/core/output.js'

// ─── 场景 A：模型给 approve，但 root_cause=unverified（放宽 → fail-closed 降档 needs_info） ───
console.log('=== 场景 A：verdict_inconsistent（模型放宽被拦） ===')
const lenient = {
  verdict: 'approve',
  jira: {
    root_cause: { status: 'unverified', description: 'evidence_refs 为空' },
    priority: { status: 'match', description: '声明 P2' },
    assignee: { status: 'match', description: '归属成立' },
  },
  azure_devops: {
    root_cause: { status: 'unverified', description: 'evidence_refs 为空' },
    priority: { status: 'match', description: '声明 P2' },
    assignee: { status: 'match', description: '归属成立' },
  },
}
const rA = checkVerdictConsistency(lenient)
console.log('模型 approve + root_cause unverified →')
console.log('  finalVerdict:', rA.finalVerdict, '(预期 needs_info)')
console.log('  inconsistent:', rA.inconsistent, '(预期 true)')
console.log('  reasonCode:', rA.reasonCode)
const okA = rA.finalVerdict === 'needs_info' && rA.inconsistent === true
console.log(okA ? '✅ PASS' : '❌ FAIL')

// ─── 场景 B：基线应 approve，但模型保守给 needs_info（采纳，记 conservative） ───
console.log('\n=== 场景 B：保守 verdict 被采纳 ===')
const conservative = {
  verdict: 'needs_info',
  jira: {
    root_cause: { status: 'confirmed', description: '完整证据链' },
    priority: { status: 'match', description: 'P2 合理' },
    assignee: { status: 'match', description: '归属正确' },
  },
  azure_devops: {
    root_cause: { status: 'confirmed', description: '完整证据链' },
    priority: { status: 'match', description: 'P2 合理' },
    assignee: { status: 'match', description: '归属正确' },
  },
}
const rB = checkVerdictConsistency(conservative)
console.log('基线应 approve + 模型给 needs_info（保守）→')
console.log('  finalVerdict:', rB.finalVerdict, '(预期 needs_info — 采纳模型)')
console.log('  conservative:', rB.conservative, '(预期 true)')
console.log('  inconsistent:', rB.inconsistent, '(预期 false — 不计为失败)')
const okB = rB.finalVerdict === 'needs_info' && rB.conservative === true && rB.inconsistent === false
console.log(okB ? '✅ PASS' : '❌ FAIL')

// ─── 场景 C：contradicted → reject（模型给 approve 也必须拉回 reject） ───
console.log('\n=== 场景 C：contradicted 必须 reject ===')
const contradicted = {
  verdict: 'approve',
  jira: {
    root_cause: { status: 'contradicted', description: '证据与根因互斥' },
    priority: { status: 'match', description: '' },
    assignee: { status: 'match', description: '' },
  },
}
const rC = checkVerdictConsistency(contradicted)
console.log('模型 approve + contradicted →')
console.log('  finalVerdict:', rC.finalVerdict, '(预期 reject)')
console.log('  inconsistent:', rC.inconsistent, '(预期 true)')
const okC = rC.finalVerdict === 'reject' && rC.inconsistent === true
console.log(okC ? '✅ PASS' : '❌ FAIL')

// ─── 场景 D：priority unknown → needs_info（policy 默认拦截） ───
console.log('\n=== 场景 D：priority unknown 阻断 approve ===')
const missingPrio = {
  verdict: 'approve',
  jira: {
    root_cause: { status: 'confirmed', description: '' },
    priority: { status: 'unknown', description: '声明缺失' },
    assignee: { status: 'match', description: '' },
  },
}
const rD = checkVerdictConsistency(missingPrio)
console.log('模型 approve + priority unknown →')
console.log('  finalVerdict:', rD.finalVerdict, '(预期 needs_info)')
console.log('  reasonCode:', rD.reasonCode, '(预期 priority_missing)')
const okD = rD.finalVerdict === 'needs_info' && rD.reasonCode === 'priority_missing'
console.log(okD ? '✅ PASS' : '❌ FAIL')

// ─── 场景 E：assignee unknown 默认不阻断 approve ───
console.log('\n=== 场景 E：assignee unknown 默认不阻断 ===')
const assigneeUnknown = {
  verdict: 'approve',
  jira: {
    root_cause: { status: 'confirmed', description: '' },
    priority: { status: 'match', description: '' },
    assignee: { status: 'unknown', description: '未落人，但归属明确' },
  },
}
const rE = checkVerdictConsistency(assigneeUnknown)
console.log('模型 approve + assignee unknown（默认策略）→')
console.log('  finalVerdict:', rE.finalVerdict, '(预期 approve — 不阻断)')
const okE = rE.finalVerdict === 'approve'
console.log(okE ? '✅ PASS' : '❌ FAIL')

// ─── 场景 F：requested_evidence 兜底清单 ───
console.log('\n=== 场景 F：requested_evidence 兜底清单 ===')
const findings = {
  jira: { root_cause: { status: 'unverified' }, priority: { status: 'unknown' }, assignee: { status: 'match' } },
}
const re = mergeRequestedEvidence('needs_info', [], findings)
console.log('needs_info + 模型没给清单 →')
console.log('  兜底清单:', JSON.stringify(re, null, 2))
const okF = re.length > 0 && re.some((s) => s.includes('original_case_log'))
console.log(okF ? '✅ PASS' : '❌ FAIL')

const allOk = okA && okB && okC && okD && okE && okF
console.log(`\n${allOk ? '🎉 全部' : '⚠️ 部分'}通过`)
process.exit(allOk ? 0 : 1)
