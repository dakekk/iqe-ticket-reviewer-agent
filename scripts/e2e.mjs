#!/usr/bin/env node
/**
 * 端到端测试脚本：用 examples/protocol/v1/input.json + mock LLM 结果
 * 跑通 ingest → prompt → consistency → output 完整链路，
 * 最后打印产出的 output.json 并验证关键契约点。
 */

import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..')

const { validateContract, freezeDeclaredSnapshot, detectPlatforms, verifyBackfill } = await import(
  '../dist/core/ingest.js'
)
const { buildPromptBundle } = await import('../dist/review/prompt.js')
const { checkVerdictConsistency, mergeRequestedEvidence } = await import('../dist/review/consistency.js')
const { buildTicketReviewOutput } = await import('../dist/core/output.js')

const inputPath = resolve(root, 'examples/protocol/v1/input.json')
const rawInput = JSON.parse(readFileSync(inputPath, 'utf-8'))
const input = rawInput

console.log('=== 1. Contract 校验 ===')
const issues = validateContract(input)
if (issues.length > 0) {
  console.log('FAIL:', issues)
  process.exit(1)
}
console.log('PASS: contract OK')

console.log('\n=== 2. 平台识别 ===')
const platforms = detectPlatforms(input.agent?.drafts)
console.log('platforms:', platforms)

console.log('\n=== 3. 声明值快照 ===')
const snapshot = freezeDeclaredSnapshot(input, 1)
console.log(JSON.stringify(snapshot, null, 2))

console.log('\n=== 4. Prompt 构建 ===')
const bundle = buildPromptBundle(input, snapshot)
console.log('platforms:', bundle.platforms)
console.log('rubric:', bundle.rubricVersion, 'prompt:', bundle.promptVersion)
console.log('--- system (head) ---')
console.log(bundle.system.split('\n').slice(0, 5).join('\n'))
console.log('--- userD (head) ---')
console.log(bundle.userD.split('\n').slice(0, 5).join('\n'))
console.log('--- userS (head) ---')
console.log(bundle.userS.split('\n').slice(0, 8).join('\n'))

console.log('\n=== 5. Mock LLM verdict=approve, all match/confirmed ===')
const llmApprove = {
  verdict: 'approve',
  verdict_reason: '根因 confirmed + P2 与声明匹配 + 归属同域',
  jira: {
    root_cause: {
      status: 'confirmed',
      description:
        'evidence_refs 含可解析的 original_case_log（Jenkins #117522 artifact），issue_domain=dkms_kernel_driver 与 component=amdgpu_dm 同域；guilty_commit=mock 占位，回归结论未经 commit 校验。',
    },
    priority: {
      status: 'match',
      description:
        '代理评分落 P3（单节点 + 20 轮第 6 轮偶发各扣 1，回归因 guilty_commit 为占位不计分），与声明 P2 相差一档；考虑日构建失败且无 workaround，接受 P2。',
    },
    assignee: {
      status: 'match',
      description:
        'ownership.triage_assignment=AMDGPU Display 与 component=amdgpu_dm 同域，归属成立；drafts.assignee=null，具体人待落地，不影响归属判定。',
    },
  },
  azure_devops: {
    root_cause: {
      status: 'confirmed',
      description: '同 Jira，两平台共用 root_cause 与 evidence_refs。',
    },
    priority: {
      status: 'match',
      description: 'Microsoft.VSTS.Common.Priority 已声明 P2，与代理评分一致。',
    },
    assignee: {
      status: 'match',
      description:
        '归属沿用 root_cause.ownership（AMDGPU Display）；System.AssignedTo=null，具体人待填。',
    },
  },
  requested_evidence: [],
}
const cons1 = checkVerdictConsistency(llmApprove, {
  priorityMissingBlocksApprove: true,
  assigneeUnknownBlocksApprove: false,
})
console.log('consistency:', cons1)
const allFindings = {
  jira: llmApprove.jira,
  azure_devops: llmApprove.azure_devops,
}
const req1 = mergeRequestedEvidence('approve', llmApprove.requested_evidence, allFindings)
console.log('requested_evidence:', req1)

console.log('\n=== 6. Build output (approve case) ===')
const { output, violations } = buildTicketReviewOutput({
  input,
  snapshot,
  llm: llmApprove,
  finalVerdict: cons1.finalVerdict,
  reasonCode: cons1.reasonCode,
  review: {
    reason_code: cons1.reasonCode,
    agent_output: { text: '(mock LLM output)' },
    jira: { findings: llmApprove.jira },
    azure_devops: { findings: llmApprove.azure_devops },
    evidence_refs: snapshot.evidence_refs_raw,
  },
  requestEvidence: req1,
})
console.log('verdict:', output.agent.verdict)
console.log('reason_code:', output.agent.reason_code)
console.log('evidences:', output.agent.evidences)
console.log('evidence_refs count:', output.agent.review?.evidence_refs?.length)
console.log('violations:', violations)

// 关键契约断言
console.log('\n=== 7. 契约断言 ===')
const assertions = []

// 7.1 verdict 唯一真源
const reviewCopy = JSON.parse(JSON.stringify(output.agent.review))
const hasVerdictInReview = 'verdict' in reviewCopy
assertions.push({
  name: 'review 下无 verdict 字段',
  ok: !hasVerdictInReview,
  detail: hasVerdictInReview ? 'review 里出现了 verdict' : 'OK',
})

// 7.2 声明值守恒
const priorityJira = output.agent.drafts?.jira?.Priority
const priorityAzure = output.agent.drafts?.azure_devops?.fields?.['Microsoft.VSTS.Common.Priority']
assertions.push({ name: 'drafts.jira.Priority 原样保留 P2', ok: priorityJira === 'P2', detail: `got ${JSON.stringify(priorityJira)}` })
assertions.push({
  name: 'drafts.azure_devops.Priority 原样保留 P2',
  ok: priorityAzure === 'P2',
  detail: `got ${JSON.stringify(priorityAzure)}`,
})

// 7.3 evidences == 输入条数
assertions.push({ name: 'evidences = 2', ok: output.agent.evidences === 2, detail: `got ${output.agent.evidences}` })
assertions.push({
  name: 'evidence_refs 守恒',
  ok: (output.agent.review?.evidence_refs?.length ?? 0) === 2,
  detail: `got ${output.agent.review?.evidence_refs?.length}`,
})

// 7.4 loop_seq 不属于输出契约（轮次控制归编排层）
assertions.push({
  name: 'output 不含 loop_seq',
  ok: output.agent.loop_seq === undefined,
  detail: `got ${JSON.stringify(output.agent.loop_seq)}`,
})

// 7.5 没有回填 violation
assertions.push({ name: '无回填 violation', ok: violations.length === 0, detail: violations.length + ' 条' })

// 7.6 platform blocks 齐全
assertions.push({ name: 'review.jira 存在', ok: !!output.agent.review?.jira, detail: !!output.agent.review?.jira ? 'OK' : 'missing' })
assertions.push({
  name: 'review.azure_devops 存在',
  ok: !!output.agent.review?.azure_devops,
  detail: !!output.agent.review?.azure_devops ? 'OK' : 'missing',
})

// 7.7 verdict = approve
assertions.push({ name: 'verdict = approve', ok: output.agent.verdict === 'approve', detail: `got ${output.agent.verdict}` })

let passed = 0
for (const a of assertions) {
  const mark = a.ok ? '✅' : '❌'
  console.log(`${mark} ${a.name} — ${a.detail}`)
  if (a.ok) passed++
}
console.log(`\n${passed}/${assertions.length} 断言通过`)

// 打印完整 output.json 预览
console.log('\n=== 8. Output JSON ===')
console.log(JSON.stringify(output, null, 2))

if (passed !== assertions.length) process.exit(1)
console.log('\n🎉 端到端测试全部通过！')
