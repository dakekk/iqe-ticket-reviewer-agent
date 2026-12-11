#!/usr/bin/env node
/**
 * 往 ticket-reviewer 的 RabbitMQ exchange 投递一条 examples/protocol/v1/input.json。
 *
 * Usage:
 *   node send-command.mjs                      # 直接发 input.json
 *   node send-command.mjs --reason=approve     # 用脚本化生成的 mock input.json 形状（更全）
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import amqp from 'amqplib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const REASON = args.has('--reason=approve') ? 'approve' : args.has('--reason=reject') ? 'reject' : args.has('--reason=needs_info') ? 'needs_info' : null;

const AMQP_URL = process.env.AMQP_URL || 'amqp://localhost:5672/%2Fci';
const EXCHANGE = process.env.EXCHANGE || 'ci.cmd';
const ROUTING_KEY = process.env.ROUTING_KEY || 'ci.cmd.reviewer.gate3';
const RESULT_ROUTING_KEY = 'ci.result.reviewer.gate3';

// examples/protocol/v1/input.json 可能还没复制，兜底用 generator
const inputPath = resolve(ROOT, 'examples/protocol/v1/input.json');
const inputFileExists = readFileSync(inputPath, 'utf8').length > 10;

function buildInput() {
  if (inputFileExists && REASON === null) {
    console.log('📄 使用 examples/protocol/v1/input.json');
    return JSON.parse(readFileSync(inputPath, 'utf8'));
  }

  console.log(`🧪 生成 mock input.json（reason=${REASON ?? '默认 approve'}）`);

  // 根据 REASON 填不同数据，让 agent 给出不同 verdict
  const missingEvidence = REASON === 'needs_info';
  const contradict = REASON === 'reject';

  return {
    orchestrator: {
      schema: 'v1',
      msg_type: 'result',
      msg_id: `cmd-${Date.now()}`,
      produced_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      task_id: `task-${REASON ?? 'default'}`,
      sub_task_id: `sub-1`,
      step_id: 't1',
      attempt: 1,
      idempotency_key: `idem-${Math.random().toString(36).slice(2, 10)}`,
    },
    agent: {
      case_id: `demo-117522-mode1-reset-${REASON ?? 'approve'}`,
      task_id: `task-${REASON ?? 'approve'}`,
      draft_id: `draft-117522-mode1-reset-${REASON ?? 'approve'}`,
      trace_id: `trace-${Math.random().toString(36).slice(2, 16)}`,
      recommendation: 'create_ticket',
      root_cause: {
        source: 'ticket_agent',
        summary: contradict
          ? // contradicted 场景：summary 与 observed_result 互斥
            'driver crash is caused by GPU hang (GPU 没有 hang，日志显示的是 DMCUB 初始化错误)'
          : 'dc_dmub_srv_log_diagnostic_data: DMCUB error - collecting diagnostic data on mode1_reset RAS test, reproduced at low frequency on 20th cycle',
        issue_domain: 'dkms_kernel_driver',
        component: 'amdgpu_dm',
        regression: {
          is_regression: true,
          guilty_commit: REASON === 'approve' ? 'a1b2c3d' : 'mock-guilty-commit',
        },
        ownership: {
          triage_category: 'kernel_driver',
          triage_assignment: contradict
            ? 'AMDGPU Display + PCIe Core' // contradicted 场景：归属与 component 互斥
            : 'AMDGPU Display',
          developer: 'zhangsan',
        },
      },
      duplicate_check: {
        jira: { search_status: 'done', candidates: [] },
        azure_devops: { search_status: 'done', candidates: [] },
      },
      drafts: {
        jira: {
          Priority: REASON === 'reject' ? 'P1' : 'P2', // reject 场景声明 P1 但影响面很小，会判 mismatch
          project: 'RAS',
          issue_type: 'Bug',
          summary: '[RAS][Navi31][DKMS 11017] mode1_reset: dc_dmub_srv_log_diagnostic_data: DMCUB error - collecting diagnostic data',
          description: contradict
            ? { observed_result: 'GPU hang', regression_evidence: 'logs show DMCUB error but no GPU hang' }
            : { observed_result: 'Round 6: dc_dmub_srv_log_diagnostic_data: DMCUB error - collecting diagnostic data', regression_evidence: null },
          assignee: REASON === 'approve' ? null : '',
        },
        azure_devops: {
          template_ref: 'BugTemplate',
          fields: {
            'Microsoft.VSTS.Common.Priority': REASON === 'reject' ? 'P1' : 'P2',
            'Microsoft.VSTS.WorkItemFields.Title': '[RAS][Navi31][DKMS 11017] mode1_reset',
            'System.AssignedTo': REASON === 'approve' ? null : '',
            'System.AreaPath': 'RAS\\Navi31',
          },
        },
      },
      evidence_refs: missingEvidence
        ? []
        : [
            { type: 'original_case_log', uri: 'http://10.0.0.1:8080/job/amd-staging/117522/artifact/logs/test_mode1_reset.log' },
            { type: 'rerun_log', uri: 'http://10.0.0.1:8080/job/amd-staging/117522/artifact/logs/rerun.log' },
          ],
    },
  };
}

async function main() {
  // 支持直接传文件路径：node send-command.mjs /path/to/input.json
  //   文件可以是纯 { orchestrator, agent } 或旧 envelope（自动降级）
  const positional = process.argv.slice(2).find((a) => !a.startsWith('--'));
  let body;
  if (positional) {
    body = JSON.parse(readFileSync(positional, 'utf8'));
    // 如果文件是旧 envelope 格式，提取 payload.input
    if (!body.agent && body.payload?.input?.agent) body = body.payload.input;
    console.log('📂 从文件读取:', positional);
  } else {
    body = buildInput();  // 直接产出 { orchestrator, agent }
  }

  // 生成新的 msg_id 填进 orchestrator（如果没有）
  if (body.orchestrator && !body.orchestrator.msg_id) {
    body.orchestrator.msg_id = `cmd-reviewer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  } else if (!body.orchestrator) {
    body.orchestrator = { msg_id: `cmd-reviewer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, msg_type: 'command', schema: 'v1' };
  }

  const bodyBuf = Buffer.from(JSON.stringify(body));

  console.log('AMQP_URL :', AMQP_URL.replace(/:[^@]+@/, ':****@'));
  console.log('EXCHANGE :', EXCHANGE);
  console.log('ROUTING  :', ROUTING_KEY);
  console.log('case_id  :', body.agent?.case_id);
  console.log('msg_id   :', body.orchestrator?.msg_id);
  console.log('payload  :', `${bodyBuf.length} bytes`);

  const conn = await amqp.connect(AMQP_URL);
  const ch = await conn.createChannel();

  // ensure exchange + queue (幂等)
  await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
  await ch.assertQueue('q.agent.reviewer.gate3', { durable: true, arguments: { 'x-dead-letter-exchange': 'ci.dlx' } });
  await ch.bindQueue('q.agent.reviewer.gate3', EXCHANGE, ROUTING_KEY);

  // 声明 result exchange 等回包
  await ch.assertExchange('ci.result', 'topic', { durable: true });
  const myMsgId = body.orchestrator?.msg_id || 'anon';
  const resultQueue = await ch.assertQueue(`q.orch.reviewer.gate3.${myMsgId}`, { autoDelete: true });
  await ch.bindQueue(resultQueue.queue, 'ci.result', RESULT_ROUTING_KEY);

  ch.publish(EXCHANGE, ROUTING_KEY, bodyBuf, {
    persistent: true,
    contentType: 'application/json',
    messageId: body.orchestrator?.msg_id,
    appId: 'ticket-reviewer-test',
  });
  console.log('\n📨 PUBLISHED ✓');

  // 等回包 300s（LLM 调用可能较慢）
  const WAIT_MS = 300000;
  console.log(`⏳ 等待结果回包（最多 ${WAIT_MS / 1000}s）...`);
  let got = false;
  const consumerTag = `res-${Math.random().toString(36).slice(2, 10)}`;
  const consumer = await ch.consume(resultQueue.queue, (msg) => {
    if (!msg) return;
    try {
      const out = JSON.parse(msg.content.toString('utf8'));
      // 回包是纯 { orchestrator, agent } —— output.json 格式
      const a = out.agent || out.payload?.output?.agent || {};
      console.log('\n📥 GOT RESULT:');
      console.log('   verdict         :', a.verdict);
      console.log('   reason_code     :', a.reason_code);
      console.log('   loop_seq        :', a.loop_seq);
      console.log('   evidences       :', a.evidences);
      const r = a.review;
      if (r) {
        console.log('   review.reason_code:', r.reason_code);
        console.log('   review.verdict_inconsistent:', r.verdict_inconsistent);
        console.log('   review.conservative:', r.conservative);
        if (r.requested_evidence?.length) console.log('   review.requested_evidence:', r.requested_evidence);
      }
      // 完整 output JSON（output.json 格式）
      console.log('\n📄 FULL OUTPUT JSON:');
      console.log(JSON.stringify(out, null, 2));
      got = true;
    } catch (err) {
      console.log('   parse err:', err.message);
    }
  }, { noAck: true, consumerTag });

  const deadline = Date.now() + WAIT_MS;
  while (!got && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));

  await ch.cancel(consumerTag).catch(() => {});
  await ch.close();
  await conn.close();

  if (got) console.log('\n✅ 成功');
  else console.log(`⚠️ ${WAIT_MS / 1000}s 内没等到结果，可能 LLM 超时 / 网络不通 / 消费者没跑`);

  process.exit(got ? 0 : 1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(2);
});
