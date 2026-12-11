# iqe-ticket-reviewer-agent

[简体中文](README.md) | English

A ticket quality review agent: it consumes ticket messages from RabbitMQ, calls an LLM to review three dimensions — **root cause / priority / assignee** — and publishes the verdict back to the orchestrator.

Two deployment modes share the same review core:

- **DSH / Cordis plugin**: registers JSON routes consumed by the host's DSH web UI
- **Standalone container**: ships an HTTP dashboard (default `8787`) and can be deployed independently

---

## Features

| Capability | Description |
| --- | --- |
| Three-dimension review | `root_cause` / `priority` / `assignee` on both Jira and Azure DevOps |
| Verdict consistency check | fail-closed: only blocks when the model is more lenient than the baseline; conservative model verdicts are accepted |
| Declared-value preservation | after backfill, validates and corrects drift in `Priority` and other declared values |
| Evidence prefetch | `evidenceFetch` toggle; per-item failures degrade to `inaccessible` without blocking the review |
| Scoring | 0–100 per dimension; fallback total = root cause 40% / priority 30% / assignee 30% |
| Message compatibility | supports orchestrator v2 envelope and the legacy plain `{ orchestrator, agent }` format |
| Idempotency | dedupes by `idempotency_key` to avoid reprocessing broker redeliveries |
| Dashboard | embedded single-file HTML: live counters, pagination, detail expansion, EN/CN toggle, Beijing time |
| Dual LLM backends | DSH `AgentsService` or any OpenAI-compatible endpoint (`/v1/chat/completions`) |

---

## Repository layout

```
src/
  core/
    consumer.ts      # RabbitMQ consume loop + processEnvelope pipeline
    ingest.ts        # contract checks, platform detection, declared snapshot, backfill verification
    output.ts        # output assembly and backfill preservation
  review/
    reviewer.ts      # LLM client abstraction (LlmClient), parsing, structural validation, repair retry
    prompt.ts        # three-part prompt (System + rubric + JSON Schema)
    parse.ts         # JSON extraction and validation
    consistency.ts   # verdict consistency check (fail-closed)
  evidence/
    evidence.ts      # evidence prefetch
  runtime/
    state.ts         # runtime records, counters, concurrency, pagination
    persistence.ts   # JSON file persistence (debounce + atomic write)
    logger.ts        # logging (text / json)
  web/
    http.ts / ui.ts  # standalone HTTP server and embedded dashboard
    server.ts        # DSH plugin routes
  index.ts           # DSH plugin entry
  main.ts            # standalone entry
  types.ts           # full type definitions
docs/                # design docs, field contract, review flow
examples/            # protocol examples (input / output)
scripts/             # integration and e2e scripts
```

---

## Review pipeline

```
① Contract check (L1)        → failure becomes needs_info / contract_error
② Normalize + freeze declared snapshot
②.5 Evidence prefetch (toggle)
③ Build prompt
④ LLM review → parse → structural validation → one repair retry on parse failure
⑤ Verdict consistency check (fail-closed)
⑥ Assemble output + backfill preservation check
⑦ Publish result + ack
```

The agent performs a **single-round review**: re-review rounds after `needs_info` and the `human_required` state are owned by the orchestrator.

---

## MQ topology

| Item | Default |
| --- | --- |
| Consume exchange / routing key | `ci.cmd` / `ci.cmd.reviewer.gate3` |
| Consume queue | `q.agent.reviewer.gate3` |
| Result exchange / routing key | `ci.result` / `ci.result.reviewer.gate3` |
| Result queue (consumed by orchestrator) | `q.orch.reviewer.gate3` |
| Topology declaration | `assertTopology=false` by default; created by the orchestrator only |

Exchanges, routing keys and queues can be overridden with `QUEUE_*` environment variables.

---

## Quick start

### 1. Install and build

```bash
npm ci          # install exactly per package-lock.json
npm run build   # tsc → dist/
```

> `node_modules/` and `dist/` are not committed. A fresh clone must run `npm ci` first, otherwise `tsc: not found`.

### 2. Standalone

```bash
export AMQP_HOST=127.0.0.1
export AMQP_VHOST=/ci
export AMQP_USER=gate3
export AMQP_PASSWORD=<your-password>

export LLM_BACKEND=openai
export LLM_BASE_URL=https://your-endpoint/v1
export LLM_MODEL=your-model
export LLM_API_KEY=<your-key>

node dist/main.js
```

Open `http://127.0.0.1:8787/` for the dashboard.

### 3. Docker

```bash
docker build -t ticket-reviewer:latest .

docker run -d --name ticket-reviewer \
  -p 8787:8787 \
  -v ticket-review-data:/data \
  -e AMQP_HOST=host.docker.internal \
  -e AMQP_VHOST=/ci \
  -e AMQP_USER=gate3 \
  -e AMQP_PASSWORD=<your-password> \
  -e LLM_BACKEND=openai \
  -e LLM_BASE_URL=https://your-endpoint/v1 \
  -e LLM_MODEL=your-model \
  -e LLM_API_KEY=<your-key> \
  ticket-reviewer:latest
```

- The state file lives at `/data/ticket-review-state.json` inside the container. **Mount the volume**, otherwise history is lost when the container is recreated.
- Logs go to stdout/stderr; use `docker logs -f ticket-reviewer`. json-file log rotation is preconfigured.

### 4. DSH plugin

```bash
export AMQP_PASSWORD=<your-password>
dsh --profile <profile> --no-open
```

The plugin exposes the following routes via `src/web/server.ts`:

| Method | Path | Description |
| --- | --- | --- |
| GET | `/ticket-review/state` | counters + recent records |
| POST | `/ticket-review/concurrency` | adjust consumer concurrency |
| POST | `/ticket-review/page-size` | adjust dashboard page size |

---

## Dashboard

`GET /` serves an embedded single-file dashboard with no frontend dependencies; it polls every 3 seconds:

| Route | Description |
| --- | --- |
| `GET /` | dashboard page |
| `GET /healthz` | liveness probe |
| `GET /readyz` | readiness probe (AMQP connection + consumer listening) |
| `GET /api/status` | counters, concurrency, page size, record list |
| `GET /api/records/:id` | single record detail |

Dashboard capabilities: verdict/scores badges, click a row to expand details (one at a time), pagination (default 15 per page, configurable via `AGENT_PAGE_SIZE` or the in-page selector), auto refresh, EN/CN toggle (English by default), and Beijing time (UTC+8).

---

## Configuration

Three sources, priority: **environment variables > YAML (`TICKET_REVIEW_CONFIG`) > code defaults**.

| Variable | Default | Description |
| --- | --- | --- |
| `AMQP_HOST` / `AMQP_PORT` / `AMQP_VHOST` | `127.0.0.1` / `5672` / `/ci` | MQ connection (vhost must match the broker) |
| `AMQP_USER` / `AMQP_PASSWORD` | `gate3` / empty | username and password; **the password must be injected, no default is built in** |
| `QUEUE_*` | see MQ topology | exchange / routing key / queue overrides |
| `LLM_BACKEND` | `dsh` | `dsh` or `openai`; standalone requires `openai` |
| `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY` | empty | OpenAI-compatible endpoint configuration |
| `LLM_TIMEOUT_MS` | `900000` | total budget for LLM review (including transient-error retries); should be less than the envelope `ttl_ms` |
| `AGENT_MAX_CONCURRENCY` | `3` | consumer concurrency (prefetch), clamped to 1–64 |
| `AGENT_PAGE_SIZE` | `15` | dashboard page size, clamped to 1–100 |
| `AGENT_HTTP_PORT` | `8787` | standalone HTTP port |
| `AGENT_STATE_FILE` | see below | state file path; empty string keeps state in memory only |
| `EVIDENCE_FETCH_ENABLED` / `_TIMEOUT_MS` | `false` / `5000` | evidence prefetch toggle and timeout |
| `POLICY_PRIORITY_MISSING_BLOCKS_APPROVE` | `true` | block `approve` when priority is missing |
| `POLICY_ASSIGNEE_UNKNOWN_BLOCKS_APPROVE` | `false` | block `approve` when assignee is unknown |
| `LOG_FORMAT` | `text` | `text` for human-readable logs; `json` for pino structured logs (container ingestion) |

---

## Output contract

Results look like:

```json
{
  "orchestrator": { "task_id": "...", "stage": "reviewer", "step_id": "t1", "attempt": 1, "idempotency_key": "...", "ttl_ms": 600000, "produced_by": "reviewer" },
  "agent": {
    "verdict": "approve",
    "reason_code": "ok",
    "scores": { "total": 90, "root_cause": { "status": "confirmed", "score": 100 } },
    "review": { "jira": { "findings": { "...": "..." } }, "requested_evidence": [] }
  }
}
```

- Legal `verdict` values: `approve` / `needs_info` / `reject`. The model output is the single source of truth, and `review` does not repeat it.
- `agent.review` does not contain `verdict`, `evidence_refs`, or `reason_code`; `reason_code` lives only at `agent.reason_code`.
- `reason_code` values: `ok`, `contradicted`, `root_cause_unverified`, `priority_missing`, `assignee_missing`, `verdict_inconsistent`, `llm_unavailable`, `contract_error`, `parse_error`.

---

## Known behavior: when the LLM is unavailable

The review currently **depends entirely on the LLM** and has no rule-based fallback verdict. When the LLM is unreachable (no client / network failure / HTTP error / timeout) or its output cannot be parsed:

- The result is still `needs_info`, but `reason_code` distinguishes the failure: `llm_unavailable` for operational failures, `parse_error` when the model produced output that could not be parsed. It is no longer overwritten by `root_cause_unverified`.
- `agent.review_meta` records `agent_used=false`, `degraded=true`, `error_class` (parse / timeout / network / http / no_client / unknown), and backend / model / latency_ms
- Findings are `unverified` / `unknown` with the description `agent output unavailable`; `requested_evidence` asks the caller to retry later instead of requesting more ticket material
- The dashboard status is not `error`; the error message is kept in the "raw LLM output" detail
- The orchestrator still treats `needs_info` as missing information and redelivers, turning to `human_required` after at most two rounds

During an LLM outage, messages still burn retry rounds. Possible follow-ups: trip a circuit breaker after consecutive failures, shorten `LLM_TIMEOUT_MS`, degrade to `nack(requeue)`, and add a rule-based fallback.

---

## Development and testing

| Command | Purpose |
| --- | --- |
| `node scripts/send-command.mjs [file.json]` | publish a plain `{orchestrator, agent}` to the consume queue and wait for the result |
| `node scripts/send-orch-envelope.mjs [file]` | publish a command using the orchestrator account |
| `node scripts/mq-check.mjs` | inspect queue depth and listen for results |
| `npm run e2e` | end-to-end regression with a mock LLM (no real MQ required) |

Connection details are injected through `AMQP_URL`; no credentials are built into the scripts.

---

## Documentation

- [docs/architecture.md](docs/architecture.md): full design document (pipeline, rubric, reason_code table, configuration) — Chinese
- [docs/field-contract.md](docs/field-contract.md): field contract protocol (Chinese)
- [docs/field-contract.en.md](docs/field-contract.en.md): field contract protocol (English)
- [docs/pipeline.md](docs/pipeline.md): gate3 review flow — Chinese
- [examples/protocol/v1/](examples/protocol/v1/): protocol examples (input / output)
- [AGENTS.md](AGENTS.md): project conventions — Chinese
