/**
 * 单文件内嵌面板（原生 HTML/CSS/JS，无依赖，无构建步骤）。
 * http.ts GET / 直接返回这里导出的 DASHBOARD_HTML。
 */

export const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<title>ticket-reviewer · gate3</title>
<style>
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    margin: 0; padding: 20px; background: #f5f6fa; color: #2c3e50;
  }
  h1 { font-size: 18px; margin: 0 0 8px; display: flex; align-items: center; gap: 10px; }
  h1 .pill { font-size: 11px; padding: 3px 8px; border-radius: 10px; font-weight: 500; }
  .pill.ready { background: #d4edda; color: #155724; }
  .pill.not-ready { background: #f8d7da; color: #721c24; }
  .pill.connecting { background: #fff3cd; color: #856404; }
  .meta { color: #6c757d; font-size: 12px; margin-bottom: 20px; }
  .meta span { margin-right: 16px; }

  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: #fff; border-radius: 8px; padding: 14px 16px; box-shadow: 0 1px 3px rgba(0,0,0,.06); }
  .card .val { font-size: 22px; font-weight: 600; }
  .card .lbl { font-size: 12px; color: #6c757d; margin-top: 4px; }
  .card.approve .val { color: #28a745; }
  .card.needs_info .val { color: #ffc107; }
  .card.reject .val { color: #dc3545; }
  .card.error .val { color: #dc3545; }
  .card.score .val { color: #3b82f6; }
  .card.inflight .val { color: #6f42c1; }

  table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 8px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,.06); table-layout: fixed; }
  th, td { padding: 10px 14px; text-align: left; font-size: 13px; border-bottom: 1px solid #eee; vertical-align: middle; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  th { background: #f8f9fa; font-weight: 600; color: #495057; white-space: nowrap; }
  tr:last-child td { border-bottom: none; }
  tr:hover td { background: #fafbfc; }
  tr.expanded td { background: #f0f7ff; }
  tr.rec-row { cursor: pointer; }
  tr.detail-row > td { padding: 6px 14px 14px; background: #fbfcfe; }
  tr.detail-row:hover > td { background: #fbfcfe; }
  .detail-wrap { border: 1px solid #e6ebf3; border-radius: 8px; padding: 10px 14px; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.04); }
  .toggle-ind { color: #3b82f6; font-size: 12px; }

  .v-approve { color: #1e7e34; font-weight: 600; }
  .v-needs_info { color: #856404; font-weight: 600; }
  .v-reject { color: #c82333; font-weight: 600; }
  .v-error { color: #c82333; font-weight: 600; }
  .v-processing { color: #adb5bd; font-style: italic; }

  .score-badge { display: inline-block; padding: 2px 10px; border-radius: 12px; font-size: 11px; font-weight: 700; }
  .score-high { background: #d4edda; color: #155724; border: 1px solid #c3e6cb; }
  .score-mid { background: #fff3cd; color: #856404; border: 1px solid #ffeeba; }
  .score-low { background: #f8d7da; color: #721c24; border: 1px solid #f5c6cb; }

  .btn { background: transparent; border: none; color: #3b82f6; cursor: pointer; font-size: 12px; padding: 2px 8px; border-radius: 4px; }
  .btn:hover { background: #e7f0ff; }
  .btn-col { text-align: center; }

  .pager { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 12px; font-size: 12px; color: #495057; }
  .pg-btn { display: inline-block; padding: 4px 14px; border: 1px solid #dee2e6; border-radius: 6px; background: #fff; color: #495057; cursor: pointer; font-size: 12px; line-height: 18px; user-select: none; }
  .pg-btn:hover { background: #f1f3f5; }
  .pg-btn.disabled { color: #adb5bd; cursor: not-allowed; background: #f8f9fa; }
  .pg-input { width: 70px; padding: 4px 6px; border: 1px solid #dee2e6; border-radius: 6px; font-size: 12px; text-align: center; }
  .pg-select { padding: 4px 6px; border: 1px solid #dee2e6; border-radius: 6px; font-size: 12px; background: #fff; color: #495057; }
  .pg-info { color: #6c757d; }

  details { background: #fff; border-radius: 8px; padding: 0 16px; margin: 10px 0; box-shadow: 0 2px 6px rgba(0,0,0,.08); border: 1px solid #eee; }
  details summary { cursor: pointer; padding: 12px 0; font-weight: 500; font-size: 14px; list-style: none; display: flex; justify-content: space-between; align-items: center; }
  details summary::-webkit-details-marker { display: none; }
  details summary::after { content: '▼'; font-size: 10px; color: #6c757d; }
  details[open] summary::after { content: '▲'; }
  details pre { background: #f8f9fa; padding: 10px; border-radius: 4px; font-size: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; margin: 10px 0; max-height: 400px; overflow-y: auto; }

  /* 详情面板结构化样式（扁平紧凑） */
  .d-meta { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: #6c757d; padding: 6px 0; border-bottom: 1px dashed #e8e8e8; margin-bottom: 10px; }
  .d-meta b { color: #2c3e50; font-weight: 500; }
  .d-block { margin-bottom: 12px; }
  .d-block-title { font-size: 12px; font-weight: 700; color: #2c3e50; margin-bottom: 4px; padding-bottom: 3px; border-bottom: 1px solid #eee; display: flex; align-items: center; gap: 8px; }
  .d-badge { display: inline-block; padding: 0 8px; border-radius: 8px; font-size: 11px; font-weight: 600; color: #fff; line-height: 18px; }
  .d-badge.confirmed, .d-badge.match { background: #28a745; }
  .d-badge.unverified, .d-badge.unknown { background: #ffc107; color: #333; }
  .d-badge.contradicted, .d-badge.mismatch { background: #dc3545; }
  .d-finding { margin-bottom: 6px; padding: 4px 0; }
  .d-finding-head { display: flex; justify-content: space-between; align-items: baseline; font-size: 12px; font-weight: 600; color: #495057; margin-bottom: 2px; }
  .d-finding-body { font-size: 12px; color: #555; line-height: 1.5; word-break: break-all; }
  .d-finding-score { font-size: 11px; color: #888; font-weight: normal; margin-left: 6px; }
  .d-scores-row { display: flex; align-items: center; gap: 8px; font-size: 12px; flex-wrap: wrap; margin-bottom: 2px; }
  .d-scores-row .score-badge { margin-left: auto; }
  .d-request { background: #fffbe6; border: 1px solid #ffe58f; border-radius: 4px; padding: 8px 10px; margin-bottom: 12px; }
  .d-request-title { font-size: 12px; font-weight: 700; color: #ad6800; margin-bottom: 4px; }
  .d-request li { font-size: 12px; color: #555; line-height: 1.5; margin-bottom: 2px; }
  .d-evidence { font-size: 12px; color: #6c757d; padding: 4px 0; }
  .d-evidence li { margin-bottom: 2px; font-family: monospace; word-break: break-all; font-size: 11px; }
  .d-close { float: right; margin-top: 6px; font-size: 11px; background: #f0f0f0; border: 1px solid #e0e0e0; padding: 3px 8px; border-radius: 4px; cursor: pointer; color: #6c757d; }
  .d-close:hover { background: #e0e0e0; color: #333; }

  .rc-badge { display: inline-block; padding: 0 8px; border-radius: 8px; font-size: 11px; font-weight: 600; background: #e7f0ff; color: #3b82f6; line-height: 18px; }

  .lang-switch { margin-left: auto; font-size: 12px; font-weight: 500; color: #3b82f6; border: 1px solid #cfe0ff; background: #f5f9ff; padding: 3px 10px; border-radius: 10px; cursor: pointer; user-select: none; }
  .lang-switch:hover { background: #e7f0ff; }

  .refresh-info { font-size: 11px; color: #adb5bd; text-align: right; margin-top: 12px; }
</style>
</head>
<body>
  <h1>ticket-reviewer · gate3 <span id="status-pill" class="pill connecting" data-i18n="statusConnecting">Connecting…</span><span class="lang-switch" id="lang-switch">中文</span></h1>
  <div class="meta">
    <span><span data-i18n="uptime">uptime</span>: <b id="uptime">-</b></span>
    <span><span data-i18n="started">started</span>: <b id="started">-</b></span>
    <span data-i18n="refresh">refresh: 3s</span>
  </div>

  <div class="cards">
    <div class="card inflight"><div class="val" id="c-processing">0</div><div class="lbl" data-i18n="processing">processing</div></div>
    <div class="card approve"><div class="val" id="c-approved">0</div><div class="lbl">approve</div></div>
    <div class="card needs_info"><div class="val" id="c-needs_info">0</div><div class="lbl">needs_info</div></div>
    <div class="card reject"><div class="val" id="c-rejected">0</div><div class="lbl">reject</div></div>
    <div class="card error"><div class="val" id="c-errors">0</div><div class="lbl">error</div></div>
    <div class="card approve"><div class="val" id="c-llm_ok">0</div><div class="lbl">LLM ok</div></div>
    <div class="card error"><div class="val" id="c-llm_error">0</div><div class="lbl">LLM error</div></div>
    <div class="card needs_info"><div class="val" id="c-llm_timeout">0</div><div class="lbl">LLM timeout</div></div>
    <div class="card score"><div class="val" id="c-degraded">0</div><div class="lbl">degraded</div></div>
    <div class="card score"><div class="val" id="c-total">0</div><div class="lbl" data-i18n="totalReceived">total received</div></div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width:70px" data-i18n="thTime">Time</th>
        <th style="width:200px">task_id</th>
        <th style="width:70px">verdict</th>
        <th style="width:60px">scores</th>
        <th style="width:160px">reason_code</th>
        <th style="width:140px" data-i18n="thPlatform">Platform</th>
        <th style="width:50px" data-i18n="thEvidence">Evidence</th>
        <th style="width:60px" data-i18n="thDuration">Duration</th>
        <th style="width:70px"></th>
      </tr>
    </thead>
    <tbody id="records"></tbody>
  </table>

  <div class="pager">
    <span class="pg-btn" id="pg-prev">Prev</span>
    <span class="pg-btn" id="pg-next">Next</span>
    <span data-i18n="jumpTo">Jump to</span>
    <input class="pg-input" id="pg-input" type="number" min="1" value="1">
    <span data-i18n="pageUnit">Page</span>
    <span class="pg-btn" id="pg-go" data-i18n="go">Go</span>
    <span data-i18n="perPage">Rows</span>
    <select class="pg-select" id="pg-size">
      <option value="15">15</option>
      <option value="30">30</option>
      <option value="50">50</option>
      <option value="100">100</option>
    </select>
    <span data-i18n="rowsUnit"></span>
    <span class="pg-info" id="pg-info"></span>
  </div>

  <div class="refresh-info" data-i18n="autoRefresh">Auto-refresh · Click any row to expand/collapse details</div>

<script>
let startTime = Date.now();
let openId = null;
let currentData = null;
let lastRenderKey = null;
const PAGE_SIZE = 15;
let pageSize = PAGE_SIZE;
let pageSizeLocked = false;  // 用户手动选择后不再被服务端配置覆盖
let page = 1;
let totalPages = 1;

// ── i18n（默认英文，选择持久化到 localStorage）──
const I18N = {
  en: {
    statusConnecting: 'Connecting…', statusDisconnected: 'Disconnected',
    statusAmqp: 'AMQP disconnected', statusStarting: 'Starting', statusOk: 'OK',
    uptime: 'uptime', started: 'started', refresh: 'refresh: 3s',
    processing: 'processing', totalReceived: 'total received',
    thTime: 'Time', thPlatform: 'Platform', thEvidence: 'Evidence', thDuration: 'Duration',
    prev: 'Prev', next: 'Next', jumpTo: 'Jump to', pageUnit: 'Page', go: 'Go',
    perPage: 'Rows', rowsUnit: '', pagerInfo: '{total} items · {tp} pages',
    autoRefresh: 'Auto-refresh · Click any row to expand/collapse details',
    openDetail: 'Click to expand', closeDetail: 'Click to collapse',
    detailBtn: 'Details ▼', collapseBtn: 'Collapse ▲',
    dimRootCause: 'Root cause', dimPriority: 'Priority', dimAssignee: 'Assignee', dimOwnership: 'Ownership',
    totalScore: 'Total', scoreReasons: 'Show scoring rationale',
    requestedEvidence: 'needs_info · Requested evidence', evidenceRefs: 'Evidence Refs',
    reviewMeta: 'Review meta',
    reqServiceUnavailable: 'Review service temporarily unavailable, please retry later (no ticket material needed).',
    reqParseError: 'Review model output abnormal, please retry later (no ticket material needed).',
    contractViolation: 'Contract violation',
    cfRootCause: 'root cause', cfDrafts: 'drafts', cfEvidenceRefs: 'evidence refs',
    cfMissingOrEmpty: 'missing or empty',
    cfNoPlatformDraft: 'no recognizable jira / azure_devops draft',
    cfMissingOrNotArray: 'missing or not an array',
    cfEmptyArray: 'empty array',
    cfNoUri: 'no entry with a non-empty uri',
    cfMissing: 'missing',
    rawLlm: 'Raw LLM output (agent_text_preview)', close: 'Close',
    metaPlatform: 'Platform', metaEvidence: 'Evidence', metaDuration: 'Duration',
  },
  zh: {
    statusConnecting: '连接中…', statusDisconnected: '连接断开',
    statusAmqp: 'AMQP 未连接', statusStarting: '启动中', statusOk: 'OK',
    uptime: '运行时长', started: '启动时间', refresh: '刷新: 3s',
    processing: 'processing · 处理中', totalReceived: '累计接收',
    thTime: '时间', thPlatform: '平台', thEvidence: '证据', thDuration: '耗时',
    prev: '上一页', next: '下一页', jumpTo: '跳至', pageUnit: '页', go: '跳转',
    perPage: '每页', rowsUnit: '条', pagerInfo: '共 {tp} 页 · {total} 条',
    autoRefresh: '自动刷新中 · 点击任意一行展开/收起详情',
    openDetail: '点击展开详情', closeDetail: '点击收起详情',
    detailBtn: '详情 ▼', collapseBtn: '收起 ▲',
    dimRootCause: '根因', dimPriority: '优先级', dimAssignee: '责任人', dimOwnership: '归属',
    totalScore: '总分', scoreReasons: '展开各维度打分理由',
    requestedEvidence: 'needs_info · 需补充的证据', evidenceRefs: 'Evidence Refs',
    reviewMeta: '评审元信息',
    reqServiceUnavailable: '评审服务暂不可用，请稍后重试（无需补充工单材料）',
    reqParseError: '评审模型输出异常，请稍后重试（无需补充工单材料）',
    contractViolation: '契约校验失败',
    cfRootCause: '根因', cfDrafts: '草稿', cfEvidenceRefs: '证据引用',
    cfMissingOrEmpty: '缺失或为空',
    cfNoPlatformDraft: '没有可识别的 jira / azure_devops 草稿',
    cfMissingOrNotArray: '缺失或不是数组',
    cfEmptyArray: '为空数组',
    cfNoUri: '没有任何条目带非空 uri',
    cfMissing: '缺失',
    rawLlm: '原始 LLM 输出（agent_text_preview）', close: '收起',
    metaPlatform: '平台', metaEvidence: '证据', metaDuration: '耗时',
  },
};
let lang = 'en';
try {
  const savedLang = localStorage.getItem('tr-lang');
  if (savedLang === 'zh' || savedLang === 'en') lang = savedLang;
} catch (e) { /* localStorage 不可用时用默认 */ }

function t(key) {
  return (I18N[lang] && I18N[lang][key] != null) ? I18N[lang][key] : key;
}

// 出站 requested_evidence 里的 contract_violation 是中文数据；看板按 field + reason 映射本地化，
// 未知文案原样保留。
function localizeContractViolation(item) {
  const m = /^contract_violation:\\s*(.+?)\\s+—\\s+(.+)$/.exec(item);
  if (!m) return item;
  const fieldKey = {
    'agent.root_cause': 'cfRootCause',
    'agent.drafts': 'cfDrafts',
    'agent.evidence_refs': 'cfEvidenceRefs',
  }[m[1]];
  const reasonKey = {
    '缺失或为空': 'cfMissingOrEmpty',
    '缺失或为空对象': 'cfMissingOrEmpty',
    '没有可识别的 jira / azure_devops 草稿': 'cfNoPlatformDraft',
    '缺失或不是数组': 'cfMissingOrNotArray',
    '为空数组': 'cfEmptyArray',
    '没有任何条目带非空 uri': 'cfNoUri',
    'missing': 'cfMissing',
  }[m[2]];
  if (!fieldKey && !reasonKey) return item;
  return t('contractViolation') + ': ' + (fieldKey ? t(fieldKey) : m[1]) + ' — ' + (reasonKey ? t(reasonKey) : m[2]);
}

function applyLang() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.getAttribute('data-i18n'));
  });
  document.getElementById('pg-prev').textContent = t('prev');
  document.getElementById('pg-next').textContent = t('next');
  document.getElementById('lang-switch').textContent = lang === 'zh' ? 'EN' : '中文';
}

document.getElementById('lang-switch').addEventListener('click', () => {
  lang = lang === 'zh' ? 'en' : 'zh';
  try { localStorage.setItem('tr-lang', lang); } catch (e) { /* ignore */ }
  applyLang();
  lastRenderKey = null;
  if (currentData) render(currentData);
});

function fmtTime(ts) {
  // 北京时间（UTC+8），不依赖宿主时区
  const d = new Date(ts + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
}
function fmtDuration(ms) {
  if (!ms) return '-';
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(1) + 's';
}
function scoreClass(s) {
  if (s >= 80) return 'score-high';
  if (s >= 40) return 'score-mid';
  return 'score-low';
}

async function refresh() {
  try {
    const r = await fetch('/api/status');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    render(data);
  } catch (e) {
    document.getElementById('status-pill').textContent = t('statusDisconnected');
    document.getElementById('status-pill').className = 'pill not-ready';
    document.getElementById('status-pill').title = e.message;
  }
}

function render(d) {
  currentData = d;
  const counters = d.counters || {};
  document.getElementById('c-approved').textContent = counters.approved || 0;
  document.getElementById('c-needs_info').textContent = counters.needs_info || 0;
  document.getElementById('c-rejected').textContent = counters.rejected || 0;
  document.getElementById('c-errors').textContent = counters.errors || 0;
  document.getElementById('c-llm_ok').textContent = counters.llm_ok || 0;
  document.getElementById('c-llm_error').textContent = counters.llm_error || 0;
  document.getElementById('c-llm_timeout').textContent = counters.llm_timeout || 0;
  document.getElementById('c-degraded').textContent = counters.degraded || 0;
  const processingCount = (d.records || []).filter((r) => r.status === 'processing').length;
  document.getElementById('c-processing').textContent = processingCount;
  document.getElementById('c-total').textContent = counters.received || 0;

  // 状态 pill
  const pill = document.getElementById('status-pill');
  if (d.amqp_connected === false) {
    pill.textContent = t('statusAmqp');
    pill.className = 'pill not-ready';
  } else if (d.consumer_listening === false) {
    pill.textContent = t('statusStarting');
    pill.className = 'pill connecting';
  } else {
    pill.textContent = t('statusOk');
    pill.className = 'pill ready';
  }

  const uptimeSec = Math.floor((Date.now() - d.started_at) / 1000);
  document.getElementById('uptime').textContent =
    Math.floor(uptimeSec / 60) + 'm ' + (uptimeSec % 60) + 's';
  document.getElementById('started').textContent = fmtTime(d.started_at);

  // records（数据未变且展开态未变则跳过重建，避免每 3s 刷新打断详情内的折叠状态）
  const records = d.records || [];
  // 每页条数：初始值取服务端 page_size（AGENT_PAGE_SIZE / YAML agent.pageSize），用户手动选择后以用户为准
  if (!pageSizeLocked && Number.isFinite(d.page_size) && d.page_size > 0 && d.page_size !== pageSize) {
    pageSize = d.page_size;
    page = 1;
  }
  totalPages = Math.max(1, Math.ceil(records.length / pageSize));
  if (page > totalPages) page = totalPages;
  const pageRecords = records.slice((page - 1) * pageSize, page * pageSize);
  updatePager(records.length);
  const renderKey = JSON.stringify(pageRecords) + '|' + (openId || '') + '|' + page + '|' + pageSize + '|' + lang;
  if (renderKey === lastRenderKey) return;
  lastRenderKey = renderKey;

  const tbody = document.getElementById('records');
  tbody.innerHTML = '';
  pageRecords.forEach((rec) => {
    const isOpen = openId === rec.msg_id;
    const platformsTd = Array.isArray(rec.platforms) ? rec.platforms.join(', ') : '';
    const scoreTd = rec.scores && rec.scores.total != null
      ? '<span class="score-badge ' + scoreClass(rec.scores.total) + '">' + rec.scores.total + '</span>'
      : '-';
    const tr = document.createElement('tr');
    tr.className = 'rec-row' + (isOpen ? ' expanded' : '');
    tr.title = isOpen ? t('closeDetail') : t('openDetail');
    tr.innerHTML =
      '<td>' + fmtTime(rec.received_at) + '</td>' +
      '<td>' + (rec.msg_id || '') + '</td>' +
      '<td class="v-' + (rec.verdict || 'processing') + '">' + (rec.verdict || '-') + '</td>' +
      '<td>' + scoreTd + '</td>' +
      '<td>' + (rec.reason_code || '-') + '</td>' +
      '<td>' + platformsTd + '</td>' +
      '<td>' + (rec.evidences_count ?? '-') + '</td>' +
      '<td>' + fmtDuration(rec.duration_ms) + '</td>' +
      '<td class="btn-col"><span class="toggle-ind">' + (isOpen ? t('collapseBtn') : t('detailBtn')) + '</span></td>';
    tr.addEventListener('click', () => {
      openId = openId === rec.msg_id ? null : rec.msg_id;
      render(currentData);
    });
    tbody.appendChild(tr);

    if (isOpen) {
      const detailTr = document.createElement('tr');
      detailTr.className = 'detail-row';
      const td = document.createElement('td');
      td.colSpan = 9;
      td.innerHTML = '<div class="detail-wrap">' + buildDetailHtml(rec) + '</div>';
      detailTr.appendChild(td);
      tbody.appendChild(detailTr);
      const closeBtn = td.querySelector('.d-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openId = null;
          render(currentData);
        });
      }
    }
  });
}

function buildDetailHtml(rec) {
  const PLATFORM_LABEL = { jira: 'Jira', azure_devops: 'Azure DevOps' };
  const DIM_LABEL = {
    root_cause: t('dimRootCause'),
    priority: t('dimPriority'),
    assignee: t('dimAssignee'),
    ownership: t('dimOwnership'),
  };

  let html = '';

  // === 元信息行 ===
  html += '<div class="d-meta">';
  if (rec.reason_code) html += '<span>reason_code: <span class="rc-badge">' + rec.reason_code + '</span></span>';
  if (Array.isArray(rec.platforms)) html += '<span>' + t('metaPlatform') + ': <b>' + rec.platforms.join(', ') + '</b></span>';
  html += '<span>' + t('metaEvidence') + ': <b>' + (rec.evidences_count ?? '-') + '</b></span>';
  html += '<span>' + t('metaDuration') + ': <b>' + fmtDuration(rec.duration_ms) + '</b></span>';
  html += '<span>received: <b>' + fmtTime(rec.received_at) + '</b></span>';
  if (rec.finished_at) html += '<span>finished: <b>' + fmtTime(rec.finished_at) + '</b></span>';
  html += '</div>';

  // === scores 块（扁平横排） ===
  if (rec.scores) {
    const s = rec.scores;
    html += '<div class="d-scores-row">';
    html += '<b>Scores</b>';
    ['root_cause', 'priority', 'ownership'].forEach((key) => {
      const item = s[key];
      if (!item) return;
      html += '<span>' + DIM_LABEL[key] + '</span>';
      html += '<span class="d-badge ' + item.status + '">' + item.status + '</span>';
      html += '<span style="color:#888">' + item.score + '</span>';
    });
    if (s.total != null) html += '<span class="score-badge ' + scoreClass(s.total) + '">' + t('totalScore') + ' ' + s.total + '</span>';
    html += '</div>';
  }

  // scores 详情理由（如有 detail，折叠在后面）
  if (rec.scores) {
    const details = ['root_cause', 'priority', 'ownership']
      .map((k) => { const item = rec.scores[k]; return item && item.detail ? DIM_LABEL[k] + ': ' + item.detail : null; })
      .filter(Boolean);
    if (details.length > 0) {
      html += '<details style="margin:4px 0"><summary style="font-size:11px;color:#888;cursor:pointer">' + t('scoreReasons') + '</summary>';
      details.forEach((d) => { html += '<div style="font-size:11px;color:#555;margin:2px 0">• ' + d + '</div>'; });
      html += '</details>';
    }
  }

  // === 评审元信息（agent_used / degraded / error_class / 模型 / 耗时） ===
  if (rec.review_meta) {
    const m = rec.review_meta;
    html += '<div class="d-block"><div class="d-block-title">' + t('reviewMeta') + '</div>';
    html += '<div style="font-size:12px;color:#555">'
      + 'agent_used=' + (m.agent_used ? 'yes' : 'no')
      + ' · degraded=' + (m.degraded ? 'yes' : 'no')
      + (m.error_class ? ' · error=' + m.error_class : '')
      + (m.backend ? ' · backend=' + m.backend : '')
      + (m.model ? ' · model=' + m.model : '')
      + (m.latency_ms != null ? ' · ' + m.latency_ms + 'ms' : '')
      + (rec.parse_retry != null ? ' · parse_retry=' + rec.parse_retry : '')
      + '</div></div>';
  }

  // === review 块 ===
  const review = rec.review || {};

  // requested_evidence（needs_info 时的补充请求，放在最前）
  if (Array.isArray(review.requested_evidence) && review.requested_evidence.length > 0) {
    // 评审服务/解析失败时的固定文案由 reason_code 驱动本地化；真实证据请求保持原文
    const retryKey = rec.reason_code === 'parse_error' ? 'reqParseError'
      : rec.reason_code === 'llm_unavailable' ? 'reqServiceUnavailable' : null;
    const evItems = retryKey
      ? review.requested_evidence.map((e, i) => (i === 0 ? t(retryKey) : e))
      : rec.reason_code === 'contract_error'
        ? review.requested_evidence.map(localizeContractViolation)
        : review.requested_evidence;
    html += '<div class="d-request">';
    html += '<div class="d-request-title">' + t('requestedEvidence') + '</div>';
    html += '<ol>';
    evItems.forEach((e) => { html += '<li>' + e + '</li>'; });
    html += '</ol></div>';
  }

  // evidence_refs
  if (Array.isArray(review.evidence_refs) && review.evidence_refs.length > 0) {
    html += '<div class="d-block">';
    html += '<div class="d-block-title">' + t('evidenceRefs') + '</div>';
    html += '<ul class="d-evidence">';
    review.evidence_refs.forEach((ev) => {
      html += '<li>' + (ev.type || '') + ': ' + (ev.uri || '') + '</li>';
    });
    html += '</ul></div>';
  }

  // 遍历平台
  const SKIP_KEYS = { evidence_refs: 1, requested_evidence: 1, agent_text_preview: 1, cross_platform_notes: 1, verdict_reason: 1 };
  Object.keys(review).forEach((pKey) => {
    if (SKIP_KEYS[pKey]) return;
    const pData = review[pKey];
    if (!pData || !pData.findings) return;
    const label = PLATFORM_LABEL[pKey] || pKey;
    html += '<div class="d-block">';
    html += '<div class="d-block-title">' + label + '</div>';
    ['root_cause', 'priority', 'assignee'].forEach((dim) => {
      const f = pData.findings[dim];
      if (!f) return;
      html += '<div class="d-finding">';
      html += '<div class="d-finding-head">' + DIM_LABEL[dim] + ' <span class="d-badge ' + f.status + '">' + f.status + '</span></div>';
      html += '<div class="d-finding-body">' + (f.description || '-') + '</div>';
      html += '</div>';
    });
    html += '</div>';
  });

  if (rec.error) {
    html += '<div class="d-block"><div class="d-block-title" style="color:#dc3545">Error</div><pre style="color:#dc3545">' + rec.error + '</pre></div>';
  }

  html += '<div style="text-align:right;margin-top:6px"><button class="d-close" style="float:none">' + t('close') + '</button></div>';
  return html;
}

function updatePager(total) {
  const prev = document.getElementById('pg-prev');
  const next = document.getElementById('pg-next');
  const info = document.getElementById('pg-info');
  const input = document.getElementById('pg-input');
  const select = document.getElementById('pg-size');
  prev.className = 'pg-btn' + (page <= 1 ? ' disabled' : '');
  next.className = 'pg-btn' + (page >= totalPages ? ' disabled' : '');
  info.textContent = t('pagerInfo').replace('{total}', String(total)).replace('{tp}', String(totalPages));
  if (document.activeElement !== input) input.value = page;
  input.max = totalPages;
  // 同步下拉框：服务端返回非预设值（如 20）时动态补一个选项
  select.value = String(pageSize);
  if (select.value !== String(pageSize)) {
    const opt = document.createElement('option');
    opt.value = String(pageSize);
    opt.textContent = String(pageSize);
    select.appendChild(opt);
    select.value = String(pageSize);
  }
}

function gotoPage(p) {
  const target = Math.min(Math.max(1, p), totalPages);
  if (target === page) return;
  page = target;
  openId = null;  // 翻页后收起详情
  render(currentData);
}

document.getElementById('pg-prev').addEventListener('click', () => gotoPage(page - 1));
document.getElementById('pg-next').addEventListener('click', () => gotoPage(page + 1));
document.getElementById('pg-go').addEventListener('click', () => {
  const v = parseInt(document.getElementById('pg-input').value, 10);
  if (Number.isFinite(v)) gotoPage(v);
});
document.getElementById('pg-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const v = parseInt(e.target.value, 10);
    if (Number.isFinite(v)) gotoPage(v);
  }
});
document.getElementById('pg-size').addEventListener('change', (e) => {
  const v = parseInt(e.target.value, 10);
  if (!Number.isFinite(v) || v <= 0) return;
  pageSize = v;
  pageSizeLocked = true;  // 用户选择后不再被服务端配置覆盖
  page = 1;
  openId = null;
  render(currentData);
});

applyLang();
refresh();
setInterval(refresh, 3000);
</script>
</body>
</html>
`;
