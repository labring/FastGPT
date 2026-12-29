# --------- Install -----------
FROM node:24.22.1-alpine AS install
WORKDIR /app

ARG proxy

RUN npm install -g pnpm@11.29.1

# 复制package.json
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/dal ./packages/dal
COPY packages/global ./packages/global
COPY packages/service ./packages/service
COPY packages/web ./packages/web
COPY sdk ./sdk
COPY projects/mcp_server/package.json ./projects/mcp_server/package.json

RUN [ -z "$proxy" ] || sed -i 's/dl-cdn.alpinelinux.org/mirrors.ustc.edu.cn/g' /etc/apk/repositories
RUN apk add --no-cache\
    curl ca-certificates\
    && update-ca-certificates

# 安装依赖
RUN [ -f pnpm-lock.yaml ] || (echo "Lockfile not found." && exit 1)
# if proxy exists, set proxy
RUN if [ -z "$proxy" ]; then \
        pnpm i; \
    else \
        pnpm i --registry=https://registry.npmmirror.com; \
    fi

# --------- builder -----------
FROM node:24.22.1-alpine AS builder
WORKDIR /app

ARG proxy

COPY package.json pnpm-workspace.yaml .npmrc tsconfig.json ./
COPY ./projects/mcp_server /app/projects/mcp_server
COPY --from=install /app/packages /app/packages
COPY --from=install /app/sdk /app/sdk
COPY --from=install /app/node_modules /app/node_modules
COPY --from=install /app/projects/mcp_server/node_modules /app/projects/mcp_server/node_modules

RUN [ -z "$proxy" ] || sed -i 's/dl-cdn.alpinelinux.org/mirrors.ustc.edu.cn/g' /etc/apk/repositories
RUN apk add --no-cache libc6-compat curl bash && npm install -g pnpm@11.29.1

# Install curl and bash, then install bun
RUN curl -fsSL https://bun.sh/install | bash
ENV PATH="/root/.bun/bin:$PATH"

RUN pnpm --filter @fastgpt-sdk/otel build
RUN pnpm --filter=@fastgpt/mcp_server build

# runner
FROM node:24.22.1-alpine AS runner
WORKDIR /app

ARG proxy

RUN [ -z "$proxy" ] || sed -i 's/dl-cdn.alpinelinux.org/mirrors.ustc.edu.cn/g' /etc/apk/repositories
RUN apk add --no-cache libffi libffi-dev strace bash

COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/projects/mcp_server /app/projects/mcp_server
# Node 启动时需要读取包配置，避免继承构建上下文中仅 root 可读的权限。
RUN chmod 0644 /app/projects/mcp_server/package.json

ENV NODE_ENV=production
ENV PORT=3000

USER node

ENTRYPOINT ["sh","-c","node /app/projects/mcp_server/dist/index.js"]
