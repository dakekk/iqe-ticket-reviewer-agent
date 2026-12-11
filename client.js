/**
 * Ticket Review Agent 看板浏览器端。
 *
 * 注册侧边栏入口 + 主页面：
 *   - 实时展示评审记录：case / draft / verdict / reason / loop_seq / 平台 / 耗时
 *   - 三维度 Agent 复核详情（根因 / 优先级 / 责任人 × jira / azure_devops）
 *   - 展示连接状态、计数、并发与每页条数即时调整
 */

window.__ModuleLoader__.load({
	id: 'dsh-plugin-ticket-reviewer',
	factory(require) {
		const React = require('react');
		const { useCallback, useEffect, useRef, useState } = React;
		const h = React.createElement;

		const PANEL_ID = 'ticket-review';
		const STATE_ROUTE = '/ticket-review/state';
		const CONCURRENCY_ROUTE = '/ticket-review/concurrency';
		const PAGE_SIZE_ROUTE = '/ticket-review/page-size';
		const POLL_MS = 2000;
		const DEFAULT_PAGE_SIZE = 15;
		const CSS_TAG_ID = 'dsh-plugin-ticket-reviewer/panel.css';

		const STATUS_TEXT = {
			processing: '评审中',
			approved: '通过',
			needs_info: '需补充',
			rejected: '不支持',
			human_required: '需人工介入',
			error: '异常',
		};

		const VERDICT_TEXT = {
			approve: '通过',
			needs_info: '需补充',
			reject: '不支持',
		};

		const REASON_TEXT = {
			ok: '通过',
			root_cause_unverified: '根因证据不足',
			priority_missing: '优先级缺失',
			assignee_missing: '责任人缺失',
			contradicted: '与证据/现象矛盾',
			verdict_inconsistent: '模型放宽被拦截',
			llm_unavailable: '评审服务不可用',
			parse_error: '模型输出解析失败',
			contract_error: '合同校验失败',
			human_required: '需人工介入',
		};

		const FINDING_TEXT = {
			root_cause: '根因',
			priority: '优先级',
			assignee: '责任人',
		};

		const FINDING_STATUS = {
			confirmed: { text: '已确认', tone: 'good' },
			match: { text: '匹配', tone: 'good' },
			unverified: { text: '待验证', tone: 'warn' },
			unknown: { text: '未知', tone: 'warn' },
			contradicted: { text: '有矛盾', tone: 'bad' },
			mismatch: { text: '不匹配', tone: 'bad' },
		};

		const PLATFORM_TEXT = {
			jira: 'Jira',
			azure_devops: 'Azure DevOps',
		};

		function installStyles() {
			const existing = document.getElementById(CSS_TAG_ID);
			if (existing !== null) return existing;
			const tag = document.createElement('style');
			tag.id = CSS_TAG_ID;
			tag.textContent = `
.tr-page{width:100%;min-width:0;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.55}
.tr-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:18px 22px 12px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18))}
.tr-title{margin:0;font-size:18px;font-weight:600}
.tr-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#8a8f98)}
.tr-sub code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}
.tr-body{flex:1;min-height:0;overflow:auto;padding:16px 22px 22px;display:flex;flex-direction:column;gap:14px}
.tr-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px}
.tr-card{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-l2,rgba(127,127,127,.05))}
.tr-card b{display:block;font-size:20px;font-weight:600;line-height:1.2}
.tr-card span{font-size:12px;color:var(--dsw-alias-label-secondary,#8a8f98)}
.tr-panel{border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));border-radius:10px;padding:14px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.tr-panel h3{margin:0;font-size:14px;font-weight:600}
.tr-hint{font-size:12px;color:var(--dsw-alias-label-secondary,#8a8f98)}
.tr-input{width:88px;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-bg-base);color:inherit;font-size:14px}
.tr-field{display:flex;align-items:center;gap:6px}
.tr-btn{padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-brand-primary,#3b82f6);color:#fff;font-size:13px;cursor:pointer}
.tr-btn:disabled{opacity:.55;cursor:default}
.tr-error{color:#e5484d;font-size:13px}
.tr-table{width:100%;border-collapse:collapse;font-size:13px}
.tr-table th{text-align:left;font-weight:500;color:var(--dsw-alias-label-secondary,#8a8f98);padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.18));white-space:nowrap}
.tr-table td{padding:8px 10px;border-bottom:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.1));vertical-align:top;word-break:break-all}
.tr-badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;white-space:nowrap}
.tr-badge.processing{background:rgba(59,130,246,.15);color:#3b82f6}
.tr-badge.approved{background:rgba(46,160,67,.15);color:#2ea043}
.tr-badge.approve{background:rgba(46,160,67,.15);color:#2ea043}
.tr-badge.needs_info{background:rgba(210,153,34,.18);color:#b7791f}
.tr-badge.rejected{background:rgba(229,72,77,.15);color:#e5484d}
.tr-badge.reject{background:rgba(229,72,77,.15);color:#e5484d}
.tr-badge.error{background:rgba(229,72,77,.15);color:#e5484d}
.tr-badge.human_required{background:rgba(219,93,175,.15);color:#db5daf}
.tr-review-json{margin:8px 0 0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-base,rgba(127,127,127,.06));border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.12));font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto}
.tr-finding{border:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.12));border-radius:8px;padding:8px 12px;margin-top:8px;background:var(--dsw-alias-bg-base,rgba(127,127,127,.03))}
.tr-finding-head{display:flex;align-items:center;gap:8px;margin-bottom:4px}
.tr-finding-dim{font-size:12px;font-weight:600}
.tr-status{display:inline-block;padding:0 8px;border-radius:999px;font-size:11px;white-space:nowrap}
.tr-status.good{background:rgba(46,160,67,.15);color:#2ea043}
.tr-status.warn{background:rgba(210,153,34,.18);color:#b7791f}
.tr-status.bad{background:rgba(229,72,77,.15);color:#e5484d}
.tr-description{font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-word}
.tr-raw{margin-top:10px}
.tr-raw summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#8a8f98)}
.tr-empty{padding:24px;text-align:center;color:var(--dsw-alias-label-secondary,#8a8f98);font-size:13px}
.tr-row-clickable{cursor:pointer}
.tr-row-clickable:hover td{background:var(--dsw-alias-bg-l2,rgba(127,127,127,.06))}
.tr-toggle{color:var(--dsw-alias-brand-primary,#3b82f6);font-size:12px;white-space:nowrap}
.tr-detail-row td{background:var(--dsw-alias-bg-l2,rgba(127,127,127,.04))}
.tr-detail{padding:10px 14px 14px !important}
.tr-detail-title{font-size:12px;font-weight:600;margin-bottom:8px;color:var(--dsw-alias-label-secondary,#8a8f98)}
.tr-detail-table{width:100%;border-collapse:collapse;font-size:12px}
.tr-detail-table th{text-align:left;font-weight:500;color:var(--dsw-alias-label-secondary,#8a8f98);padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.15));white-space:nowrap}
.tr-detail-table td{padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l3,rgba(127,127,127,.08));word-break:break-word;vertical-align:top}
.tr-pager{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 2px 2px}
.tr-pager-btns{display:flex;gap:8px}
.tr-page-btn{padding:4px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:transparent;color:inherit;font-size:12px;cursor:pointer}
.tr-page-btn:disabled{opacity:.45;cursor:default}
.tr-pager-jump{display:flex;align-items:center;gap:6px}
.tr-jump-input{width:64px;padding:4px 6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));background:var(--dsw-alias-bg-base);color:inherit;font-size:12px}
.tr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.tr-platform-block{margin-top:10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.15));border-radius:8px;padding:10px 12px}
.tr-platform-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#8a8f98);margin-bottom:6px}
.tr-meta-chip{display:inline-block;margin-right:6px;margin-top:2px;padding:0 6px;border-radius:4px;font-size:11px;background:var(--dsw-alias-bg-l2,rgba(127,127,127,.1));color:var(--dsw-alias-label-secondary,#8a8f98)}
`,
			document.head.appendChild(tag);
			return tag;
		}

		function PanelIcon() {
			return h(
				'svg',
				{ width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
				h('path', { d: 'M9 11l3 3L22 4' }),
				h('path', { d: 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' }),
			);
		}

		function fmtTime(ts) {
			if (typeof ts !== 'number' || ts <= 0) return '-';
			const d = new Date(ts);
			const pad = (n) => String(n).padStart(2, '0');
			return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
		}

		function fmtDuration(ms) {
			if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '-';
			if (ms < 1000) return `${ms}ms`;
			if (ms < 60000) {
				const seconds = ms / 1000;
				return `${seconds >= 10 ? seconds.toFixed(0) : seconds.toFixed(1)}s`;
			}
			const totalSeconds = Math.floor(ms / 1000);
			const minutes = Math.floor(totalSeconds / 60);
			const seconds = totalSeconds % 60;
			return `${minutes}分${String(seconds).padStart(2, '0')}秒`;
		}

		function statusBadge(status) {
			return h('span', { className: `tr-badge ${status}` }, STATUS_TEXT[status] || status);
		}

		function verdictBadge(verdict) {
			return h('span', { className: `tr-badge ${verdict}` }, VERDICT_TEXT[verdict] || verdict);
		}

		/** 三维度 × 双平台 的展开详情块。 */
		function reviewDetail(key, review, meta, parseRetry) {
			if (!review) return null;
			const blocks = [];

			// 每个平台一个块
			for (const platformKey of ['jira', 'azure_devops']) {
				const platform = PLATFORM_TEXT[platformKey] || platformKey;
				const block = review[platformKey];
				if (!block || !block.findings) continue;
				const dims = Object.keys(FINDING_TEXT).filter((dim) => block.findings[dim]);
				blocks.push(
					h('div', { className: 'tr-platform-block', key: `${key}-${platformKey}` }, [
						h('div', { className: 'tr-platform-title', key: 'pt' }, `${platform} · 三维度判定`),
						...dims.map((dim) => {
							const finding = block.findings[dim];
							const status = FINDING_STATUS[finding.status];
							return h('div', { className: 'tr-finding', key: `${key}-${platformKey}-${dim}` }, [
								h('div', { className: 'tr-finding-head', key: 'head' }, [
									h('span', { className: 'tr-finding-dim', key: 'd' }, FINDING_TEXT[dim]),
									h(
										'span',
										{ key: 's', className: `tr-status ${status ? status.tone : 'warn'}`, title: finding.status || '' },
										status ? status.text : finding.status || '-',
									),
								]),
								h('div', { className: 'tr-description', key: 'r' }, finding.description || '-'),
							]);
						}),
					]),
				);
			}

			const hasVerdictFlag = review.verdict_inconsistent || review.conservative;

			return h('div', { key: `${key}-review`, style: { marginTop: '10px' } }, [
				h('div', { className: 'tr-detail-title', key: 'title' }, [
					'Agent 复核 · ',
					hasVerdictFlag
						? h(
								'span',
								{
									key: 'flag',
									className: 'tr-mono',
									title: review.verdict_inconsistent
										? '模型判定比基线宽松，fail-closed 拦截降级'
										: '模型判定比基线保守，采纳',
								},
								review.verdict_inconsistent ? '⚠️ verdict_inconsistent' : '🧊 conservative',
							)
						: null,
					h('span', { key: 'rc', className: 'tr-mono' }, ` reason_code: ${review.reason_code || '-'}`),
					meta
						? h(
								'span',
								{ key: 'meta', className: 'tr-mono' },
								` review_meta: agent_used=${meta.agent_used ? 'yes' : 'no'} · degraded=${meta.degraded ? 'yes' : 'no'}`
									+ (meta.error_class ? ` · error=${meta.error_class}` : '')
									+ (meta.model ? ` · model=${meta.model}` : '')
									+ (meta.latency_ms != null ? ` · ${meta.latency_ms}ms` : '')
									+ (parseRetry != null ? ` · parse_retry=${parseRetry}` : ''),
							)
						: null,
					review.requested_evidence && review.requested_evidence.length > 0
						? h('span', { key: 'ev', className: 'tr-mono' }, ` requested_evidence ×${review.requested_evidence.length}`)
						: null,
				]),
				...blocks,
				review.requested_evidence && review.requested_evidence.length > 0
					? h('div', { className: 'tr-platform-block', key: `${key}-req-ev` }, [
							h('div', { className: 'tr-platform-title', key: 'pt' }, '补充证据清单'),
							h(
								'ul',
								{ key: 'list', style: { margin: '6px 0 0 18px', padding: 0 } },
								...review.requested_evidence.map((ev, i) =>
									h('li', { key: `${key}-req-${i}`, className: 'tr-description' }, ev),
								),
							),
						])
					: null,
				review.agent_text_preview
					? h('details', { className: 'tr-raw', key: 'raw' }, [
							h('summary', { key: 's' }, '模型回复预览（点击展开）'),
							h('pre', { className: 'tr-review-json', key: 'pre' }, review.agent_text_preview),
						])
					: null,
			]);
		}

		function TicketReviewPage() {
			const [data, setData] = useState(null);
			const [error, setError] = useState('');
			const [draft, setDraft] = useState('');
			const [pageDraft, setPageDraft] = useState('');
			const [saving, setSaving] = useState(false);
			const [openKey, setOpenKey] = useState(null);
			const [page, setPage] = useState(0);
			const dirty = useRef(false);
			const pageDirty = useRef(false);
			const jumpRef = useRef(null);

			const load = useCallback(async () => {
				try {
					const response = await fetch(STATE_ROUTE, { headers: { accept: 'application/json' } });
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const payload = await response.json();
					setData(payload);
					setError('');
					if (!dirty.current) setDraft(String(payload.max_concurrency ?? ''));
					if (!pageDirty.current) setPageDraft(String(payload.page_size ?? DEFAULT_PAGE_SIZE));
				} catch (err) {
					setError(err && err.message ? err.message : String(err));
				}
			}, []);

			useEffect(() => {
				load();
				const timer = setInterval(load, POLL_MS);
				return () => clearInterval(timer);
			}, [load]);

			const save = useCallback(async () => {
				const value = Number(draft);
				const pageSizeValue = Number(pageDraft);
				if (!Number.isFinite(value) || value < 1 || value > 64) {
					setError('最大并发请输入 1-64 的整数');
					return;
				}
				if (!Number.isFinite(pageSizeValue) || pageSizeValue < 1 || pageSizeValue > 100) {
					setError('每页条数请输入 1-100 的整数');
					return;
				}
				setSaving(true);
				try {
					const responses = await Promise.all([
						fetch(CONCURRENCY_ROUTE, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ maxConcurrency: value }),
						}),
						fetch(PAGE_SIZE_ROUTE, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify({ pageSize: pageSizeValue }),
						}),
					]);
					const payloads = await Promise.all(responses.map((response) => response.json()));
					for (let i = 0; i < responses.length; i += 1) {
						if (!responses[i].ok || payloads[i].ok !== true) {
							throw new Error(payloads[i].error || `HTTP ${responses[i].status}`);
						}
					}
					dirty.current = false;
					pageDirty.current = false;
					setDraft(String(payloads[0].max_concurrency));
					setPageDraft(String(payloads[1].page_size));
					setPage(0);
					setOpenKey(null);
					setError('');
					await load();
				} catch (err) {
					setError(err && err.message ? err.message : String(err));
				} finally {
					setSaving(false);
				}
			}, [draft, pageDraft, load]);

			const counters = (data && data.counters) || {};
			const records = (data && data.records) || [];
			const connection = (data && data.connection) || {};
			const pageSize =
				data && Number.isFinite(Number(data.page_size)) && Number(data.page_size) > 0
					? Number(data.page_size)
					: DEFAULT_PAGE_SIZE;
			const totalPages = Math.max(1, Math.ceil(records.length / pageSize));
			const currentPage = Math.min(page, totalPages - 1);
			const pagedRecords = records.slice(currentPage * pageSize, currentPage * pageSize + pageSize);
			const goToPage = (target) => {
				const parsed = Math.floor(Number(target));
				if (!Number.isFinite(parsed)) return;
				const next = Math.min(totalPages, Math.max(1, parsed));
				setPage(next - 1);
				setOpenKey(null);
			};

			const pager =
				records.length > pageSize
					? h('div', { className: 'tr-pager', key: 'pager' }, [
							h('span', { className: 'tr-hint', key: 'info' }, `共 ${records.length} 条 · 第 ${currentPage + 1} / ${totalPages} 页`),
							h('div', { className: 'tr-pager-btns', key: 'btns' }, [
								h('button', { key: 'prev', className: 'tr-page-btn', disabled: currentPage === 0, onClick: () => { setPage(currentPage - 1); setOpenKey(null); } }, '上一页'),
								h('button', { key: 'next', className: 'tr-page-btn', disabled: currentPage >= totalPages - 1, onClick: () => { setPage(currentPage + 1); setOpenKey(null); } }, '下一页'),
								h('div', { className: 'tr-pager-jump', key: 'jump' }, [
									h('span', { className: 'tr-hint', key: 'l' }, '跳至'),
									h('input', { key: 'ji', ref: jumpRef, className: 'tr-jump-input', type: 'number', min: 1, max: totalPages, defaultValue: currentPage + 1, onKeyDown: (e) => { if (e.key === 'Enter') goToPage(e.target.value); } }),
									h('span', { className: 'tr-hint', key: 'u' }, '页'),
									h('button', { key: 'go', className: 'tr-page-btn', onClick: () => goToPage(jumpRef.current && jumpRef.current.value) }, '跳转'),
								]),
							]),
						])
					: null;

			const card = (label, value) => h('div', { className: 'tr-card' }, h('b', null, String(value ?? 0)), h('span', null, label));

			return h('div', { className: 'tr-page' }, [
				h('header', { className: 'tr-head', key: 'head' }, [
					h('div', { key: 'title' }, [
						h('h1', { className: 'tr-title', key: 't' }, '工单评审 · Ticket Review Agent'),
						h('p', { className: 'tr-sub', key: 's' }, [
							`queue ${connection.consumer_queue || '-'} · exchange ${connection.exchange || '-'} · `,
							h('span', { key: 'conn' }, connection.connected ? 'AMQP 已连接' : 'AMQP 未连接'),
						]),
					]),
					h('span', { className: 'tr-sub', key: 'upd' }, data ? `每 ${POLL_MS / 1000}s 刷新 · 更新于 ${fmtTime(Date.now())}` : '读取中…'),
				]),
				h('div', { className: 'tr-body', key: 'body' }, [
					error ? h('div', { className: 'tr-error', key: 'err' }, `读取/保存失败：${error}`) : null,
					h('div', { className: 'tr-cards', key: 'cards' }, [
						card('接单总数', counters.received),
						card('处理中', data ? data.inflight : 0),
						card('通过 approve', counters.approved),
						card('需补充 needs_info', counters.needs_info),
						card('不支持 reject', counters.rejected),
						card('需人工介入', counters.human_required),
						card('异常', counters.errors),
						card('LLM 成功', counters.llm_ok),
						card('LLM 失败', counters.llm_error),
						card('LLM 超时', counters.llm_timeout),
						card('降级结果', counters.degraded),
						card('最大并发', data ? data.max_concurrency : '-'),
					]),
					h('section', { className: 'tr-panel', key: 'cfg' }, [
						h('h3', { key: 'h' }, '运行设置'),
						h('label', { className: 'tr-field', key: 'conc' }, [
							h('span', { className: 'tr-hint', key: 'l' }, '最大并发'),
							h('input', { key: 'i', className: 'tr-input', type: 'number', min: 1, max: 64, value: draft, onChange: (e) => { dirty.current = true; setDraft(e.target.value); } }),
						]),
						h('label', { className: 'tr-field', key: 'page' }, [
							h('span', { className: 'tr-hint', key: 'l' }, '每页条数'),
							h('input', { key: 'i', className: 'tr-input', type: 'number', min: 1, max: 100, value: pageDraft, onChange: (e) => { pageDirty.current = true; setPageDraft(e.target.value); } }),
						]),
						h('button', { key: 'b', className: 'tr-btn', disabled: saving, onClick: save }, saving ? '保存中…' : '保存'),
						h('span', { className: 'tr-hint', key: 'hint' }, '并发 1-64（即时调整 prefetch）；每页 1-100；保存后写入状态文件，重启保留'),
					]),
					h('div', { key: 'table-wrap' }, [
						records.length === 0
							? h('div', { className: 'tr-empty', key: 'empty' }, '还没有收到消息（启动 RabbitMQ 后投递 ci.cmd.reviewer.ticket_review 队列即可观察）')
							: h('table', { className: 'tr-table', key: 'table' }, [
									h('thead', { key: 'thead' }, h('tr', null, [
										h('th', { key: 't' }, '时间'),
										h('th', { key: 'c' }, 'case_id'),
										h('th', { key: 'd' }, 'draft_id'),
										h('th', { key: 'v' }, 'verdict'),
										h('th', { key: 'r' }, 'reason_code'),
										h('th', { key: 'l' }, 'loop'),
										h('th', { key: 'p' }, '平台'),
										h('th', { key: 'e' }, '证据'),
										h('th', { key: 'di' }, '耗时'),
									])),
									h('tbody', { key: 'tbody' }, pagedRecords.map((record, index) => {
										const key = `${record.msg_id}-${record.received_at}-${index}`;
										const expandable = !!record.review;
										const open = openKey === key;
										const rows = [
											h('tr', {
												key,
												className: expandable ? 'tr-row tr-row-clickable' : 'tr-row',
												onClick: expandable ? () => setOpenKey(open ? null : key) : undefined,
												title: expandable ? '点击展开 Agent 复核详情（三维度 × 双平台）' : undefined,
											}, [
												h('td', { className: 'tr-mono' }, fmtTime(record.received_at)),
												h('td', { className: 'tr-mono' }, record.case_id || '-'),
												h('td', { className: 'tr-mono' }, record.draft_id || '-'),
												h('td', null, record.verdict ? verdictBadge(record.verdict) : statusBadge(record.status)),
												h('td', { className: 'tr-mono', title: REASON_TEXT[record.reason_code] || '' }, record.reason_code || '-'),
												h('td', { className: 'tr-mono' }, `×${record.loop_seq || 1}`),
												h('td', null, (record.platforms || []).map((p) => h('span', { key: p, className: 'tr-meta-chip' }, PLATFORM_TEXT[p] || p))),
												h('td', null, typeof record.evidences_count === 'number' ? `${record.evidences_count} 条` : '-'),
												h('td', { className: 'tr-mono' }, typeof record.duration_ms === 'number' ? fmtDuration(record.duration_ms) : '-'),
												h('td', null, expandable ? h('span', { className: 'tr-toggle' }, open ? ' 详情 ▾' : ' 详情 ▸') : null),
											]),
										];
										if (open) {
											rows.push(
												h('tr', { key: `${key}-detail`, className: 'tr-detail-row' }, h('td', { colSpan: 10, className: 'tr-detail' }, reviewDetail(key, record.review, record.review_meta, record.parse_retry))),
											);
										}
										return rows;
									}).flat()),
								]),
						pager,
					]),
				]),
			]);
		}

		function apply(ctx) {
			ctx.effect(() => {
				const tag = installStyles();
				return () => { if (tag && tag.parentNode) tag.parentNode.removeChild(tag); };
			}, 'ticket-review: stylesheet');
			ctx.slots.inject('sidebar.panellist', () =>
				ctx.slots.register(
					{ name: 'sidebar.panellist', id: PANEL_ID, order: 50, label: () => 'TicketReview' },
					PanelIcon,
				),
			);
			ctx.slots.inject('main', () =>
				ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(TicketReviewPage)),
			);
		}

		return { inject: ['slots'], apply };
	},
});
