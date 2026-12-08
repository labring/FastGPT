/**
 * 沙盒原子层：封装 volume-manager 的持久卷创建和删除。
 *
 * 只负责 volume API 调用和 provider 卷配置转换，不管理 sandbox 生命周期。
 */
import {
  MANAGED_SESSION_VOLUME_CLAIM_REST_RE,
  SESSION_VOLUME_GENERATION_LENGTH
} from '../../constants';
import { randomUUID } from 'node:crypto';
import { Agent } from 'undici';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { OPEN_SANDBOX_DEFAULT_HOME_PATH } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  SANDBOX_WORKSPACE_VOLUME_NAME,
  SandboxVolumeEnsureResponseSchema,
  SandboxVolumeInspectResponseSchema,
  SandboxVolumeListResponseSchema,
  SandboxVolumeNameSchema,
  SandboxVolumeResizeResponseSchema,
  type SandboxVolumeInspectResponse,
  type SandboxVolumeResizeResponse
} from '@fastgpt/global/core/ai/sandbox/volume';
import type { Volume } from '@alibaba-group/opensandbox';
import { getInitialSandboxVolumeStorageSize } from '../../config';
import { shouldForwardAllowLegacyUnlabeled } from '../../legacy';
import type {
  SandboxStorageReadDTO,
  SandboxStorageType
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { withTimeoutSignal } from '../../utils';
import { getVolumeManagerEnvConfig, type VolumeManagerConfig } from './config';

const ORPHAN_VOLUME_MARKER_PREFIX = 'agent-sandbox:orphan-volume';
/** 短请求（inspect / resize / list）默认超时 30s，避免快速查询/PATCH 误落入 Terminating 长等待窗口。 */
const VOLUME_MANAGER_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** 长请求（ensure / remove）需覆盖 Kubernetes 等待旧代次 Terminating PVC 释放的 5 分钟上限。 */
const VOLUME_MANAGER_LONG_REQUEST_TIMEOUT_MS = 350_000;
const volumeManagerDispatcher = new Agent({
  headersTimeout: 360_000,
  bodyTimeout: 360_000
});

/** 构造孤儿持久卷两阶段对账 GC 的 Redis 观察标记键。 */
export const getOrphanVolumeMarkerKey = (claimName: string) =>
  asRedisLogicalKey(`${ORPHAN_VOLUME_MARKER_PREFIX}:${claimName}`);

export type VolumeManagerResult = {
  volumes: Volume[];
  storage: SandboxStorageType;
};

const requestVolumeManager = async ({
  path,
  method,
  vmConfig = getVolumeManagerEnvConfig(),
  signal,
  timeoutMs = VOLUME_MANAGER_DEFAULT_REQUEST_TIMEOUT_MS,
  jsonBody,
  allowNotFound = false,
  errorPrefix = 'volume-manager error'
}: {
  path: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  vmConfig?: VolumeManagerConfig;
  signal?: AbortSignal;
  timeoutMs?: number;
  jsonBody?: Record<string, unknown>;
  allowNotFound?: boolean;
  errorPrefix?: string;
}): Promise<{ res: Response; volumeNamePrefix: string }> => {
  const baseUrl = vmConfig.url.replace(/\/+$/, '');
  const headers: Record<string, string> = jsonBody ? { 'Content-Type': 'application/json' } : {};
  if (vmConfig.token) headers['Authorization'] = `Bearer ${vmConfig.token}`;
  const effectiveSignal = withTimeoutSignal(signal, timeoutMs);

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    signal: effectiveSignal,
    dispatcher: volumeManagerDispatcher,
    ...(jsonBody ? { body: JSON.stringify(jsonBody) } : {})
  } as RequestInit);
  if (!res.ok && !(allowNotFound && res.status === 404)) {
    const raw = await res.text().catch(() => '');
    let detail = '';
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'error' in parsed &&
          typeof parsed.error === 'string'
        ) {
          detail = parsed.error.trim();
        }
      } catch {
        // 非 volume-manager JSON 错误信封（如上游网关 502 HTML/文本）不回显原文，防止泄露内部信息。
      }
    }
    throw new Error(
      detail ? `${errorPrefix}: ${res.status} ${detail}` : `${errorPrefix}: ${res.status}`
    );
  }
  return { res, volumeNamePrefix: vmConfig.volumeNamePrefix };
};

const parseVolumeResponse = async <T extends { claimName: string }>({
  res,
  schema,
  expectedClaimName
}: {
  res: Response;
  schema: { parse: (input: unknown) => T };
  expectedClaimName: string;
}): Promise<T> => {
  const result = schema.parse(await res.json());
  if (result.claimName !== expectedClaimName) {
    throw new Error(
      `volume-manager returned unexpected claimName: expected ${expectedClaimName}, received ${result.claimName}`
    );
  }
  return result;
};

/**
 * 将 volume-manager 返回的 PVC 名称转换成 OpenSandbox 可识别的卷配置。
 *
 * OpenSandbox 持久卷固定挂载到 `$HOME`（`/home/sandbox`），工作区位于 `/home/sandbox/workspace`。
 */
export const buildVolumeConfig = (claimName: string): VolumeManagerResult => {
  const mountPath = OPEN_SANDBOX_DEFAULT_HOME_PATH;
  return {
    volumes: [
      {
        name: SANDBOX_WORKSPACE_VOLUME_NAME,
        pvc: {
          claimName,
          createIfNotExists: false,
          deleteOnSandboxTermination: false
        },
        mountPath
      }
    ],
    storage: {
      volumes: [
        {
          name: SANDBOX_WORKSPACE_VOLUME_NAME,
          claimName,
          mountPath
        }
      ],
      mountPath
    }
  };
};

/**
 * 从 volume-manager 管理的 PVC 名称中反解逻辑 `sandboxId`（兼容初始 `-0` 与 8 位 hex 代次后缀）。
 */
export const parseSandboxIdFromVolumeClaimName = ({
  claimName,
  volumeNamePrefix
}: {
  claimName: string;
  volumeNamePrefix: string;
}): string | undefined => {
  const normalizedPrefix = `${volumeNamePrefix.toLowerCase()}-`;
  if (!claimName.startsWith(normalizedPrefix)) {
    return undefined;
  }
  const rest = claimName.slice(normalizedPrefix.length);
  const match = MANAGED_SESSION_VOLUME_CLAIM_REST_RE.exec(rest);
  return match?.[1] || undefined;
};

/**
 * 读取 Mongo storage 中当前已提交的 workspace claimName。
 *
 * stopped/running 只能复用这个名称；archived restore 会先生成并持久化下一代名称。
 */
export const getSessionVolumeClaimName = (
  storage?: Pick<SandboxStorageReadDTO, 'volumes'> | null
) => storage?.volumes?.find((volume) => volume.name === SANDBOX_WORKSPACE_VOLUME_NAME)?.claimName;

/**
 * 为一次新的 workspace generation 生成唯一 claimName。
 */
export const createSessionVolumeClaimName = (params: {
  sandboxId: string;
  generationId?: string;
}) => {
  const { volumeNamePrefix } = getVolumeManagerEnvConfig();
  const generationId =
    params.generationId ??
    randomUUID().replaceAll('-', '').slice(0, SESSION_VOLUME_GENERATION_LENGTH);
  return SandboxVolumeNameSchema.parse(
    `${volumeNamePrefix}-${params.sandboxId}-${generationId}`.toLowerCase()
  );
};

const requestInspectSessionVolume = async (
  claimName: string,
  options?: { allowLegacyUnlabeled?: boolean; allowNotFound?: boolean; signal?: AbortSignal }
): Promise<SandboxVolumeInspectResponse | null> => {
  const vmConfig = getVolumeManagerEnvConfig();
  const allowLegacyUnlabeled = shouldForwardAllowLegacyUnlabeled({
    claimName,
    volumeNamePrefix: vmConfig.volumeNamePrefix,
    allowLegacyUnlabeled: options?.allowLegacyUnlabeled
  });
  const query = allowLegacyUnlabeled ? '?allowLegacyUnlabeled=true' : '';
  const { res } = await requestVolumeManager({
    path: `/v1/volumes/${encodeURIComponent(claimName)}${query}`,
    method: 'GET',
    vmConfig,
    signal: options?.signal,
    allowNotFound: options?.allowNotFound,
    errorPrefix: 'volume-manager inspect error'
  });
  if (options?.allowNotFound && res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  return parseVolumeResponse({
    res,
    schema: SandboxVolumeInspectResponseSchema,
    expectedClaimName: claimName
  });
};

/**
 * 读取指定持久卷的元数据与 Kubernetes PVC 扩容状态（只读，绝不触发新建卷）。
 */
export const inspectSessionVolume = async (
  claimName: string,
  options?: { allowLegacyUnlabeled?: boolean; signal?: AbortSignal }
): Promise<SandboxVolumeInspectResponse> => {
  const result = await requestInspectSessionVolume(claimName, options);
  if (!result) {
    throw new Error(`volume-manager inspect error: 404 ${claimName}`);
  }
  return result;
};

/**
 * 只读核验指定持久卷已存在且归属当前 volume-manager（绝不触发新建卷）。
 *
 * 用于 4.18.0 存量 `/workspace` 卷迁移前校验：避免旧卷缺失时停掉旧容器或隐式创建空卷后提交空归档。
 */
export const assertSessionVolumeExists = async (
  claimName: string,
  options?: { allowLegacyUnlabeled?: boolean; signal?: AbortSignal }
): Promise<string> => {
  const result = await inspectSessionVolume(claimName, options);
  return result.claimName;
};

/**
 * 只读检查指定持久卷是否存在于当前 volume-manager（404 返回 false，不抛异常，绝不触发建卷）。
 */
export const checkSessionVolumeExists = async (
  claimName: string,
  options?: { allowLegacyUnlabeled?: boolean; signal?: AbortSignal }
): Promise<boolean> => {
  const result = await requestInspectSessionVolume(claimName, {
    ...options,
    allowNotFound: true
  });
  return result !== null;
};

/**
 * 确保指定 sandbox 会话拥有可挂载的持久卷。
 *
 * claimName 必须先由 FastGPT 生成并持久化，volume-manager 不理解 sandboxId。
 */
export const ensureSessionVolume = async (
  claimName: string,
  options?: {
    storageSize?: string;
    signal?: AbortSignal;
  }
): Promise<string> => {
  const { res } = await requestVolumeManager({
    path: '/v1/volumes/ensure',
    method: 'POST',
    signal: options?.signal,
    timeoutMs: VOLUME_MANAGER_LONG_REQUEST_TIMEOUT_MS,
    jsonBody: {
      claimName,
      storageSize: options?.storageSize ?? getInitialSandboxVolumeStorageSize()
    }
  });
  const result = await parseVolumeResponse({
    res,
    schema: SandboxVolumeEnsureResponseSchema,
    expectedClaimName: claimName
  });
  // 清除可能残留的孤儿卷观察标记，防止新挂载/重挂卷被下一轮 GC 误删。
  await redisCacheAdapter.delete(getOrphanVolumeMarkerKey(result.claimName)).catch(() => undefined);
  return result.claimName;
};

/**
 * 幂等扩容指定 sandbox 会话关联的 Kubernetes PVC。
 */
export const resizeSessionVolume = async (
  claimName: string,
  params: { storageSize: string; signal?: AbortSignal }
): Promise<SandboxVolumeResizeResponse> => {
  const { res } = await requestVolumeManager({
    path: `/v1/volumes/${encodeURIComponent(claimName)}/resize`,
    method: 'PATCH',
    signal: params.signal,
    jsonBody: {
      storageSize: params.storageSize
    },
    errorPrefix: 'volume-manager resize error'
  });
  return parseVolumeResponse({
    res,
    schema: SandboxVolumeResizeResponseSchema,
    expectedClaimName: claimName
  });
};

/**
 * 删除指定 sandbox 会话关联的持久卷。
 *
 * 删除目标始终使用 Mongo 中持久化的完整 claimName。
 * 404 视为已清理，volume-manager 的成功响应表示 driver 已完成对应 runtime 的删除语义
 * （Kubernetes 会等待目标 PVC generation 结束）。
 */
export const deleteSessionVolume = async (
  claimName: string,
  options?: { allowLegacyUnlabeled?: boolean; signal?: AbortSignal }
): Promise<void> => {
  const vmConfig = getVolumeManagerEnvConfig();
  const allowLegacyUnlabeled = shouldForwardAllowLegacyUnlabeled({
    claimName,
    volumeNamePrefix: vmConfig.volumeNamePrefix,
    allowLegacyUnlabeled: options?.allowLegacyUnlabeled
  });
  const query = allowLegacyUnlabeled ? '?allowLegacyUnlabeled=true' : '';
  const { res } = await requestVolumeManager({
    path: `/v1/volumes/${encodeURIComponent(claimName)}${query}`,
    method: 'DELETE',
    vmConfig,
    signal: options?.signal,
    timeoutMs: VOLUME_MANAGER_LONG_REQUEST_TIMEOUT_MS,
    allowNotFound: true
  });
  await res.body?.cancel().catch(() => undefined);
  await redisCacheAdapter.delete(getOrphanVolumeMarkerKey(claimName)).catch(() => undefined);
};

/**
 * 列出 volume-manager 中符合命名前缀的持久卷名称，供孤儿卷对账 GC 使用。
 */
export const listSessionVolumes = async (options?: { signal?: AbortSignal }): Promise<string[]> => {
  const { res, volumeNamePrefix } = await requestVolumeManager({
    path: '/v1/volumes',
    method: 'GET',
    signal: options?.signal,
    errorPrefix: 'volume-manager list error'
  });
  const prefix = `${volumeNamePrefix.toLowerCase()}-`;
  return SandboxVolumeListResponseSchema.parse(await res.json()).items.filter((name) =>
    name.startsWith(prefix)
  );
};

/**
 * 为运行态 sandbox 准备持久卷配置。
 *
 * 确保指定 claim 后返回必需的卷配置；连接配置缺失由 config 边界报错。
 */
export const getSessionVolumeConfig = async (
  claimName: string,
  options?: { storageSize?: string; signal?: AbortSignal }
): Promise<VolumeManagerResult> => {
  const ensuredClaimName = await ensureSessionVolume(claimName, options);
  return buildVolumeConfig(ensuredClaimName);
};
