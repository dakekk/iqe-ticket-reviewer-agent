#!/usr/bin/env node
/**
 * 往 ticket-reviewer 投递编排层 v2 envelope 格式的 command。
 * 对齐 iqe-agent-orchestrator 的 envelope.py make_command() / wrap_input() 协议。
 *
 * Usage:
 *   node send-orch-envelope.mjs                              # 生成最小 mock，默认 gate3
 *   node send-orch-envelope.mjs --mode=gate1                 # 指定 mode
 *   node send-orch-envelope.mjs /path/to/gate3-input.json    # 读文件作为 payload.input
 *   AMQP_URL=amqp://... EXCHANGE=ci.cmd ROUTING_KEY=... node send-orch-envelope.mjs
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import amqp from 'amqplib';

// ──────────────── 配置 ────────────────
// ci.cmd publish 需要 write(ci.cmd) 权限 → 用 ci_orch 账号（gate3 账号只有 write(ci.result)）
const AMQP_URL = process.env.AMQP_URL || 'amqp://ci_orch@localhost:5672/ci';
const EXCHANGE = process.env.EXCHANGE || 'ci.cmd';
const RESULT_EXCHANGE = process.env.RESULT_EXCHANGE || 'ci.result';
const STAGE = process.env.STAGE || 'reviewer';
const MODE = process.env.MODE || 'gate3';
const ROUTING_KEY = process.env.ROUTING_KEY || `ci.cmd.${STAGE}.${MODE}`;
const RESULT_ROUTING_KEY = process.env.RESULT_ROUTING_KEY || `ci.result.${STAGE}.${MODE}`;
const QUEUE = process.env.QUEUE || `q.agent.${STAGE}.${MODE}`;

// ──────────────── 参数解析 ────────────────
const args = process.argv.slice(2);
const filePos = args.find((a) => !a.startsWith('--'));
const argMode = args.find((a) => a.startsWith('--mode='))?.slice(7);
const finalMode = argMode || MODE;

// ──────────────── 工具 ────────────────
function ulid(now = Date.now()) {
  const ENC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let t = '';
  let rest = now;
  for (let i = 0; i < 10; i++) { t = ENC[rest % 32] + t; rest = Math.floor(rest / 32); }
  const bytes = randomBytes(10);
  let r = '';
  for (const b of bytes) r += ENC[b % 32];
  return t + r;
}

function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ──────────────── payload.input 构造 ────────────────
// 对齐 orchestrator wrap_input()：业务数据包成 { orchestrator, agent } 两段式
function buildMockInput() {
  const taskId = `task-mock-${Date.now().toString(36)}`;
  return {
    orchestrator: {
      task_id: taskId,
      run_id: `run-${ulid().slice(-8)}`,
      step_id: 'g3',
      attempt: 1,
      scenario_hint: 'manual_test',
    },
    agent: {
      // orchestrator gate3 扁平形状的最小集
      task_id: taskId,
      source: 'mock',
      job: 'ticket-review-test',
      build: 117522,
      signal: 'error',
      rca: 'driver',
      component: 'amdgpu_dm',
      signature: 'driver:crash:877804487963',
      key_frames: [
        'amdgpu: failed to process VM fault on ring gfx_0',
        'Kernel panic - not syncing: Fatal exception in interrupt',
      ],
      evidence_count: 2,
      loop_seq: 1,
      requested_focus: null,
      // ticketing 块（Agent LLM 评审的核心目标）
      ticketing: {
        assignee_team: 'OS-Driver',
        ticket_status: 'created',
        external_key: 'OST-1213',
        backend: 'jira-mock',
        url: 'http://jira.mock/browse/OST-1213',
        priority: 'P1',
        duplicate_of: null,
        linked_patches: ['a1b2c3d'],
        task_id: taskId,
        audit: { routing_rule: 'rca×regression', autocreate: true },
        sections: [
          { key: 'rca',        title: '根因结论',     content: '根因判定：driver（组件 amdgpu_dm），dmesg 显示 dc_dmub_srv_log_diagnostic_data 报错，20 次复现中出现 3 次，与 GPU hang 现象吻合，guilty commit a1b2c3d。' },
          { key: 'repro',      title: '复现结论',     content: '受控复现：yes，锁定机位 + 同参重建 + dmesg 指纹比对一致。' },
          { key: 'regression', title: '回归判定',     content: '判定为回归，guilty patch a1b2c3d 引入 DMCUB 初始化竞态。' },
          { key: 'evidence',   title: '证据清单',     content: '- repro_log db://evidence/3245 原始 case log\n- rerun_log db://evidence/3246 复现 dmesg\n- patch db://evidence/3247 a1b2c3d diff' },
          { key: 'impact',     title: '影响面',       content: '影响 job：os-staging-test#1223、os-staging-test#1224，覆盖 3 台 Navi31 DUT，稳定复现。' },
          { key: 'next_steps', title: '建议下一步',   content: '建议：OS-Driver 复核 a1b2c3d，确认是否可 revert，或 cherry-pick 修复 commit b4c5d6e。' },
        ],
      },
      // Agent 原有字段兼容（Agent 已放宽 contract 校验，缺了不卡）
      root_cause: {
        summary: 'dc_dmub_srv_log_diagnostic_data: DMCUB error on mode1_reset, low freq on 20th cycle',
        issue_domain: 'dkms_kernel_driver',
        component: 'amdgpu_dm',
      },
      evidence_refs: [
        { type: 'original_case_log', uri: 'db://evidence/3245' },
        { type: 'rerun_log', uri: 'db://evidence/3246' },
      ],
      drafts: {
        jira: { Priority: 'P1', project: 'RAS', issue_type: 'Bug',
          summary: '[RAS][Navi31] mode1_reset: DMCUB error on 20th cycle',
          description: '根因 driver 竞态，影响 3 DUT 稳定复现', assignee: 'OS-Driver' },
        azure_devops: { template_ref: 'BugTemplate', fields: {
          'Microsoft.VSTS.Common.Priority': 'P1',
          'System.AssignedTo': 'OS-Driver',
        }},
      },
      case_id: `case-${taskId}`,
      draft_id: `draft-${taskId}`,
    },
  };
}

// ──────────────── 构造 v2 envelope ────────────────
function makeCommandEnvelope(payloadInput) {
  const now = Date.now();
  const msgId = ulid(now);
  const taskId = payloadInput.orchestrator?.task_id || `task-mock-${now.toString(36)}`;
  const runId = payloadInput.orchestrator?.run_id || `run-${ulid().slice(-8)}`;
  const stepId = payloadInput.orchestrator?.step_id || `${finalMode}`;
  const attempt = payloadInput.orchestrator?.attempt || 1;

  return {
    msg_id: msgId,
    msg_type: 'command',
    schema: 'v2',
    produced_at: isoNow(),
    produced_by: 'orchestrator',
    correlation_id: taskId,
    run_id: runId,
    task_id: taskId,
    stage: STAGE,
    step_id: stepId,
    attempt,
    idempotency_key: `${taskId}:${stepId}:${attempt}`,
    ttl_ms: 900000,
    priority: 5,
    scenario_hint: 'manual_test',
    payload: {
      mode: finalMode,
      input: payloadInput,
    },
  };
}

// ──────────────── 主流程 ────────────────
async function main() {
  let payloadInput;
  if (filePos) {
    payloadInput = JSON.parse(readFileSync(filePos, 'utf8'));
    // 支持文件直接是 { orchestrator, agent } 两段式 或 扁平业务数据
    if (!payloadInput.orchestrator && !payloadInput.agent) {
      // 纯业务数据，自动 wrap
      payloadInput = {
        orchestrator: { task_id: `task-file-${Date.now().toString(36)}` },
        agent: payloadInput,
      };
    }
    console.log('📂 从文件读取 payload.input:', filePos);
  } else {
    payloadInput = buildMockInput();
    console.log(`🧪 生成 mock payload.input（mode=${finalMode}）`);
  }

  const envelope = makeCommandEnvelope(payloadInput);
  const bodyBuf = Buffer.from(JSON.stringify(envelope));

  console.log('\n=== v2 envelope ===');
  console.log('msg_id          :', envelope.msg_id);
  console.log('task_id         :', envelope.task_id);
  console.log('stage / mode    :', envelope.stage, '/', envelope.payload.mode);
  console.log('step_id / attempt:', envelope.step_id, '/', envelope.attempt);
  console.log('idempotency_key :', envelope.idempotency_key);
  console.log('correlation_id  :', envelope.correlation_id);
  console.log('ttl_ms          :', envelope.ttl_ms);
  console.log('payload bytes   :', bodyBuf.length);

  const conn = await amqp.connect(AMQP_URL);
  const ch = await conn.createChannel();

  // agent 账号只有 queue configure 权限，没有 exchange configure → 跳过 assertExchange
  // checkQueue = AMQP 协议里的纯 passive 存在性检查，不校验任何参数
  try {
    await ch.checkQueue(QUEUE);
    console.log(`✅ queue ${QUEUE} 存在`);
  } catch (e) {
    console.error(`❌ queue ${QUEUE} 不存在（需要 orchestrator 先启动）：`, e.message);
    process.exit(2);
  }
  console.log('ℹ️ 跳过 exchange assert（agent 账号无 configure 权限，orchestrator 已建好）');

  // publish
  const ok = ch.publish(EXCHANGE, ROUTING_KEY, bodyBuf, {
    persistent: true,
    contentType: 'application/json',
    messageId: envelope.msg_id,
    appId: 'orchestrator-mock',
    timestamp: Math.floor(Date.now() / 1000),
  });
  console.log(`\n📨 PUBLISHED → ${EXCHANGE} / ${ROUTING_KEY}  ok=${ok}`);

  // ── 可选：等 result 回包 ──
  const WAIT_MS = 600000;
  console.log(`⏳ 等 result 回包（最多 ${WAIT_MS / 1000}s，Ctrl+C 跳过）...`);

  // replyQueue 用 guest 账号创建（ci_orch 在 /ci 下 configure 正则不匹配随机队列名）
  let replyCh = ch;
  let replyConn = conn;
  try {
    replyConn = await amqp.connect(
      AMQP_URL.replace(/ci_orch|ci_agent_reviewer_gate3/, 'guest').replace(/:[^@]*@/, ':guest@'),
    );
    replyCh = await replyConn.createChannel();
  } catch {
    // guest 连不上就放弃回包监听，publish 已经成功
    console.warn('⚠️ guest 账号连不上，跳过等回包（publish 已成功）');
    await ch.close(); await conn.close();
    process.exit(0);
  }

  let got = false;
  const consumerTag = `res-${ulid().slice(-6)}`;
  let replyQueueName = '';
  try {
    const q = await replyCh.assertQueue('', { exclusive: true, autoDelete: true });
    replyQueueName = q.queue;
    await replyCh.bindQueue(q.queue, RESULT_EXCHANGE, 'ci.result.#');
    console.log(`✅ 已绑定 ${q.queue} → ${RESULT_EXCHANGE} / ci.result.#`);
  } catch (e) {
    console.warn(`⚠️ bindQueue 失败：${e.message}，跳过等回包`);
    await replyCh.close(); await replyConn.close();
    await ch.close(); await conn.close();
    process.exit(0);
  }

  replyCh.consume(replyQueueName, (msg) => {
    if (!msg) return;
    try {
      const env = JSON.parse(msg.content.toString('utf8'));
      // 过滤：task_id + idempotency_key 匹配才算我们的回包
      const echoTaskId = env.task_id || env.correlation_id;
      const echoIdemKey = env.idempotency_key;
      if (echoTaskId !== envelope.task_id && echoIdemKey !== envelope.idempotency_key) return;

      const status = env.payload?.status;
      const output = env.payload?.output || {};
      const agentOut = output.agent || output;

      console.log('\n📥 GOT RESULT v2 envelope:');
      console.log('   msg_type      :', env.msg_type);
      console.log('   status        :', status);
      console.log('   task_id       :', echoTaskId);
      console.log('   stage         :', env.stage, env.step_id, '(attempt', env.attempt, ')');
      console.log('   duration_ms   :', env.payload?.duration_ms);
      console.log('   verdict       :', agentOut.verdict ?? '(嵌套在 agent 内)');
      console.log('   reason_code   :', agentOut.reason_code);
      if (agentOut.scores) {
        console.log('   scores        :', JSON.stringify(agentOut.scores));
      }
      console.log('\n📄 FULL RESULT JSON:');
      console.log(JSON.stringify(env, null, 2));

      got = true;
      replyCh.ack(msg);
    } catch (err) {
      console.log('   parse err:', err.message);
    }
  }, { noAck: false, consumerTag });

  const deadline = Date.now() + WAIT_MS;
  while (!got && Date.now() < deadline) {
    const elapsed = Math.floor((Date.now() - (deadline - WAIT_MS)) / 1000);
    process.stdout.write(`\r   等待中... ${elapsed}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log();

  await replyCh.cancel(consumerTag).catch(() => {});
  await replyCh.close();
  await replyConn.close();
  await ch.close();
  await conn.close();

  if (got) console.log('\n✅ 收到 result 回包，链路 OK');
  else console.log(`⚠️ ${WAIT_MS / 1000}s 内没等到 result，可能：Agent 没跑 / LLM 超时 / verdict 解析失败入 DLQ`);

  process.exit(got ? 0 : 1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(2);
});
