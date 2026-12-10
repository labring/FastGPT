ARG PG_IMAGE=public.ecr.aws/docker/library/postgres:18.7
FROM ${PG_IMAGE}

ARG PG_MAJOR=18
ARG PGVECTOR_APT_VERSION=

# 从官方 PGDG 源安装 pgvector，避免 Dockerfile 基础镜像依赖 Docker Hub
RUN set -eux; \
  apt-get update; \
  pkg="postgresql-${PG_MAJOR}-pgvector"; \
  if [ -n "${PGVECTOR_APT_VERSION}" ]; then \
    pkg="${pkg}=${PGVECTOR_APT_VERSION}"; \
  fi; \
  apt-get install -y --no-install-recommends "${pkg}"; \
  pgvector_ver="$(dpkg-query -W -f='${Version}' "postgresql-${PG_MAJOR}-pgvector" | sed 's/-.*//')"; \
  test -n "${pgvector_ver}"; \
  test -f "/usr/lib/postgresql/${PG_MAJOR}/lib/vector.so"; \
  test -f "/usr/share/postgresql/${PG_MAJOR}/extension/vector.control"; \
  test -f "/usr/share/postgresql/${PG_MAJOR}/extension/btree_gin.control"; \
  printf '%s\n' "${pgvector_ver}" > /etc/pgvector-version; \
  rm -rf /var/lib/apt/lists/*
