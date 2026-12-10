ARG PG_IMAGE=public.ecr.aws/docker/library/postgres:18.7
FROM ${PG_IMAGE}

ARG PG_MAJOR=18
ARG PG_VERSION=18.7
ARG PGVECTOR_APT_VERSION=

# 从官方 PGDG 源安装 pgvector，避免 Dockerfile 基础镜像依赖 Docker Hub；
# 锁定基础镜像自带的 postgresql* 包版本，防止安装扩展时静默升级服务端或客户端版本。
RUN set -eux; \
  pg_bin="/usr/lib/postgresql/${PG_MAJOR}/bin/postgres"; \
  test -x "${pg_bin}"; \
  before_ver="$("${pg_bin}" -V | awk '{print $3}')"; \
  test -n "${before_ver}"; \
  case "${PG_VERSION}" in \
    *.*) \
      test "${before_ver}" = "${PG_VERSION}" ;; \
    *) \
      case "${before_ver}" in \
        "${PG_VERSION}".*) ;; \
        *) echo "Unexpected PostgreSQL version ${before_ver} for PG_VERSION=${PG_VERSION}" >&2; exit 1 ;; \
      esac ;; \
  esac; \
  held_pkgs="$(dpkg-query -W -f='${db:Status-Abbrev}\t${Package}\n' 'postgresql*' | awk '$1 == "ii" { print $2 }')"; \
  test -n "${held_pkgs}"; \
  printf '%s\n' "${held_pkgs}" | xargs apt-mark hold; \
  apt-get update; \
  pkg="postgresql-${PG_MAJOR}-pgvector"; \
  if [ -n "${PGVECTOR_APT_VERSION}" ]; then \
    pkg="${pkg}=${PGVECTOR_APT_VERSION}"; \
  fi; \
  apt-get install -y --no-install-recommends "${pkg}"; \
  after_ver="$("${pg_bin}" -V | awk '{print $3}')"; \
  test "${after_ver}" = "${before_ver}"; \
  pgvector_ver="$(dpkg-query -W -f='${Version}' "postgresql-${PG_MAJOR}-pgvector" | sed 's/-.*//')"; \
  test -n "${pgvector_ver}"; \
  test -f "/usr/lib/postgresql/${PG_MAJOR}/lib/vector.so"; \
  test -f "/usr/share/postgresql/${PG_MAJOR}/extension/vector.control"; \
  test -f "/usr/share/postgresql/${PG_MAJOR}/extension/btree_gin.control"; \
  printf '%s\n' "${after_ver}" > /etc/pg-server-version; \
  printf '%s\n' "${pgvector_ver}" > /etc/pgvector-version; \
  rm -rf /var/lib/apt/lists/*
