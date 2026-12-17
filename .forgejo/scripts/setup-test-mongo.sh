#!/usr/bin/env bash
set -euo pipefail

MONGODB_VERSION="8.2.6"
UBUNTU_TAG="ubuntu2204"
if [ -r /etc/os-release ]; then
  . /etc/os-release
  case "${VERSION_ID%%.*}" in
    24|26|28) UBUNTU_TAG="ubuntu2404" ;;
  esac
fi
ARCHIVE="mongodb-linux-x86_64-${UBUNTU_TAG}-${MONGODB_VERSION}"
CACHE_DIR="$HOME/.cache/mongodb-binaries/${ARCHIVE}"
if [ ! -f "${CACHE_DIR}/mongod" ]; then
  mkdir -p "${CACHE_DIR}"
  TMP_DIR="$(mktemp -d)"
  echo "Downloading MongoDB ${MONGODB_VERSION} (${UBUNTU_TAG}) via proxy..."
  curl --proxy "$HTTP_PROXY" -fsSL \
    "https://fastdl.mongodb.org/linux/${ARCHIVE}.tgz" \
    | tar xz -C "${TMP_DIR}"
  cp "${TMP_DIR}/${ARCHIVE}/bin/mongod" "${CACHE_DIR}/mongod.$$.tmp"
  chmod +x "${CACHE_DIR}/mongod.$$.tmp"
  mv -f "${CACHE_DIR}/mongod.$$.tmp" "${CACHE_DIR}/mongod"
  rm -rf "${TMP_DIR}"
  echo "MongoDB binary cached at ${CACHE_DIR}/mongod"
else
  echo "MongoDB binary already cached at ${CACHE_DIR}/mongod"
fi
chmod +x "${CACHE_DIR}/mongod"
echo "MONGOMS_SYSTEM_BINARY=${CACHE_DIR}/mongod" >> "$GITHUB_ENV"
