# Project instructions

## 项目定位

Ticket Review Agent 是 DSH（DeepSeek Harness）里的一个 LLM 工单评审插件：消费编排层投递的工单草稿，做**三维度（root_cause / priority / assignee）× 双平台（Jira / Azure DevOps）**单轮评审，把 `verdict + reason_code + review` 返回给编排层。

支持两种运行形态，共用同一套评审内核：

- **DSH / Cordis 插件**：入口 `src/index.ts`
- **standalone 容器**：入口 `src/main.ts`，自带 HTTP 状态面板

Agent 只做单轮评审；`needs_info` 之后的复核轮次与 `human_required` 由编排层负责。

## 目录与模块

```text
src/core/        消费流水线（consumer）、契约与快照（ingest）、输出封装（output）
src/review/      LLM 调用（reviewer）、Prompt（prompt）、解析（parse）、一致性校验（consistency）
src/evidence/    证据预取
src/runtime/     运行状态、持久化、日志
src/web/         standalone HTTP、DSH 路由、内嵌面板
src/index.ts     DSH 插件入口
src/main.ts      standalone 入口
src/types.ts     全量类型定义
docs/            设计文档、字段契约、评审流程图
examples/        协议样例（input / output）
scripts/         联调脚本与 e2e 回归
```

模块内不跨层引用：`web` 只能依赖 `core` / `runtime` 的公开接口，`core` 不反向依赖 `web`。新增文件时先确认归属模块，不要继续平铺到 `src/` 根目录。

## 开发约定

- Node.js >= 22（与 `Dockerfile` 的 `node:22-alpine` 保持一致）。
- TypeScript `strict` + `noUnusedLocals` + `noUnusedParameters`；ESM + NodeNext，**相对导入必须带 `.js` 后缀**。
- 构建产物为 `dist/`，与源码目录结构一致；`dist/`、`node_modules/` 不入库。
- `npm run build`：tsc 编译。
- `npm run e2e`：mock LLM 的端到端回归（不依赖真实 MQ）；`node scripts/e2e-consistency.mjs` 覆盖一致性校验场景。
- `npm test` 目前指向 vitest，但仓库尚未包含测试文件；新增单测后应放到 `tests/` 并同步更新脚本。
- 修改文件路径或移动模块时，同步更新 `README.md`、`docs/` 与 `scripts/` 中的引用。

## 文档约定

- 文档以中文为主；`README.md` 为中文入口，`README.en.md` 为英文入口。
- 字段契约保持中英两份：`docs/field-contract.md` / `docs/field-contract.en.md`，修改协议时两份同步。
- 行为、配置项、接口或目录结构变更时，同步更新 `docs/architecture.md` 与 `README.md`。
- 用户可见的变更记录在 `CHANGELOG.md`（Keep a Changelog 格式 + SemVer）。

## 安全与运行数据

- 不提交凭据、`.env`、RabbitMQ 口令、LLM API Key。
- 不提交本机运行状态（DSH profile、`ticket-review-state.json` 等）。
- 样例中的 IP、节点名、凭据均为脱敏值；不要用真实生产消息替换。
- 联调脚本通过 `AMQP_URL` 注入连接信息，代码中不内置口令。

## Git 约定

- 提交信息使用 Conventional Commits：`<type>[optional scope]: <description>`，描述用英文祈使句。
- 允许的类型：`feat`、`fix`、`refactor`、`docs`、`test`、`build`、`ci`、`perf`、`style`、`chore`、`revert`。
- 历史默认只追加：不 amend 已发布的提交，不 force push，除非用户明确要求。
