# ──────────────────── Builder ────────────────────
# 装 devDeps（含 cordis types）→ tsc 编译 → prune 掉 devDeps
# Runtime 镜像只拿 builder 产物（dist + prune 后的 node_modules + package.json）

FROM node:22-alpine AS builder

WORKDIR /app

# 先复制 package.json + package-lock.json 让 docker layer 缓存生效
COPY package.json package-lock.json* ./

# 装全部依赖（含 devDeps，构建 typescript 需要；含 cordis peerDep——编译时需要类型）
RUN npm install --no-audit --no-fund

# 复制源码并编译
COPY tsconfig.json ./
COPY src src/
RUN npm run build

# prune 掉 devDeps，产出纯 runtime node_modules
RUN npm prune --omit=dev --no-audit --no-fund && rm -rf /root/.npm

# ──────────────────── Runtime ────────────────────
FROM node:22-alpine AS runtime

# timezone / tls / curl 用于诊断；runtime 本身不需要
RUN apk add --no-cache tini

WORKDIR /app

# 非 root 用户运行（容器安全基线）
RUN addgroup -S app && adduser -S app -G app

# 拷贝编译产物 + prune 后的 node_modules
COPY --from=builder --chown=app:app /app/dist ./dist
COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/package.json ./package.json

# 状态文件目录（幂等记录跨重启保留；空目录无害，不配也可用）
RUN mkdir -p /data && chown app:app /data

USER app

# main.ts 必需启动参数——不在镜像里内置，缺了启动即退出（防止悄悄跑挂）
# 敏感值（密码/API key）走 Secret 或 env 注入
ENV \
  NODE_ENV=production \
  LLM_BACKEND=openai \
  LLM_BASE_URL="" \
  LLM_MODEL="" \
  AMQP_HOST="127.0.0.1" \
  AMQP_PORT=5672 \
  AMQP_VHOST="/ci" \
  AMQP_USER="gate3" \
  QUEUE_EXCHANGE="ci.cmd" \
  QUEUE_CONSUMER="q.agent.reviewer.gate3" \
  QUEUE_RESULT_EXCHANGE="ci.result" \
  QUEUE_RESULT_QUEUE="q.orch.reviewer.gate3" \
  LOG_FORMAT=text \
  AGENT_HTTP_PORT=8787

EXPOSE 8787

# 状态文件默认路径；容器里挂 volume 覆盖（-v /host/path:/data）
ENV AGENT_STATE_FILE=/data/ticket-review-state.json

# 启动子进程（tini 作为 PID 1：正确转发 SIGTERM 给 node，避免僵尸进程）
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]
