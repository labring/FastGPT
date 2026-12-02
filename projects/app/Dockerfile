# --------- install dependence -----------
FROM node:24.22.1-bookworm-slim AS maindeps
WORKDIR /app

ARG proxy

RUN [ -z "$proxy" ] || sed -i 's/deb.debian.org/mirrors.ustc.edu.cn/g' /etc/apt/sources.list.d/debian.sources
RUN npm install -g pnpm@10.33.2

# copy packages and one project
COPY pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY ./packages ./packages
COPY ./sdk ./sdk
COPY ./projects/app/package.json ./projects/app/package.json

RUN [ -f pnpm-lock.yaml ] || (echo "Lockfile not found." && exit 1)

# if proxy exists, set proxy
RUN if [ -z "$proxy" ]; then \
        pnpm i; \
    else \
        pnpm i --registry=https://registry.npmmirror.com; \
    fi

# --------- builder -----------
FROM node:24.22.1-bookworm-slim AS builder
WORKDIR /app

ARG proxy
ARG base_url
ARG SKIP_TYPE_CHECK=false

# copy common node_modules and one project node_modules
COPY package.json pnpm-workspace.yaml .npmrc tsconfig.json eslint.config.mjs ./
COPY --from=maindeps /app/node_modules ./node_modules
COPY --from=maindeps /app/packages ./packages
COPY --from=maindeps /app/sdk ./sdk
COPY ./projects/app ./projects/app
COPY --from=maindeps /app/projects/app/node_modules ./projects/app/node_modules

RUN [ -z "$proxy" ] || sed -i 's/deb.debian.org/mirrors.ustc.edu.cn/g' /etc/apt/sources.list.d/debian.sources

RUN npm install -g pnpm@10.33.2

ENV NODE_OPTIONS="--max-old-space-size=6144"
ENV NEXT_PUBLIC_BASE_URL=$base_url
ENV SKIP_TYPE_CHECK=$SKIP_TYPE_CHECK
# Build SDK workspace packages first so subpath exports like
# @fastgpt-sdk/otel/logger have generated dist type files.
RUN pnpm build:sdks
RUN pnpm --filter @fastgpt/workflow-core build
RUN pnpm --filter=app build

# Remove build-time-only packages from standalone output before copying to runner.
RUN rm -rf projects/app/.next/standalone/node_modules/.pnpm/typescript@*/ \
    projects/app/.next/standalone/node_modules/.pnpm/*-linux-x64-musl@*/

# --------- runner -----------
FROM node:24.22.1-bookworm-slim AS runner
WORKDIR /app

ARG proxy
ARG base_url

# create user and use it
RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 -g nodejs nextjs

RUN [ -z "$proxy" ] || sed -i 's/deb.debian.org/mirrors.ustc.edu.cn/g' /etc/apt/sources.list.d/debian.sources
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates procps \
  && rm -rf /var/lib/apt/lists/*

# copy running files
COPY --from=builder /app/projects/app/public /app/projects/app/public
COPY --from=builder /app/projects/app/next.config.ts /app/projects/app/next.config.ts
COPY --from=builder /app/projects/app/next-i18next.config.js /app/projects/app/next-i18next.config.js
COPY --from=builder --chown=nextjs:nodejs /app/projects/app/.next/standalone /app/
COPY --from=builder --chown=nextjs:nodejs /app/projects/app/.next/static /app/projects/app/.next/static
# next-i18next loads locale json files from ../../packages/web/i18n at runtime.
COPY --from=builder --chown=nextjs:nodejs /app/packages/web/i18n /app/packages/web/i18n
# copy server chunks
COPY --from=builder --chown=nextjs:nodejs /app/projects/app/.next/server/chunks /app/projects/app/.next/server/chunks
# copy worker
COPY --from=builder --chown=nextjs:nodejs /app/projects/app/worker /app/projects/app/worker
COPY --from=builder --chown=nextjs:nodejs /app/projects/app/worker /app/worker
# LiteParse is externalized from the worker bundle and loads this file at runtime.
RUN test -f /app/worker/node_modules/@llamaindex/liteparse-wasm/pkg/liteparse_wasm_bg.wasm

# anydoc is a N-API package; loading it here verifies that the matching gnu binary was packaged.
RUN node -e "require('/app/worker/node_modules/@fastgpt-sdk/anydoc')"

COPY --from=maindeps /app/node_modules/@zilliz/milvus2-sdk-node ./node_modules/@zilliz/milvus2-sdk-node

# copy package.json to version file
COPY --from=builder /app/projects/app/package.json ./package.json
# 用于 IP 推测
COPY --chown=nextjs:nodejs ./projects/app/data/GeoLite2-City.mmdb /app/data/GeoLite2-City.mmdb

# 辅助脚本用于重置 root 密码
COPY --from=builder --chown=nextjs:nodejs /app/projects/app/scripts/dist/reset-root-password.cjs /app/scripts/reset-root-password.cjs
RUN RESET_ROOT_PASSWORD_SELFTEST=1 node /app/scripts/reset-root-password.cjs


ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV NEXT_PUBLIC_BASE_URL=$base_url

EXPOSE 3000

USER nextjs

# 不在启动参数写死 --max-old-space-size，避免 V8 进程级参数覆盖 WorkerPool 单线程 resourceLimits；
# Node 24 会按容器 cgroup 内存自动估算主线程堆上限，各 Worker 池按自身 resourceLimits 独立收敛。
ENTRYPOINT ["node","./projects/app/server.js"]
