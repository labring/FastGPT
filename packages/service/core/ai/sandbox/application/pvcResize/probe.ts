/** 管理后台端到端实测 K8s 动态 PVC 在线扩容（基于已保存配置，1Gi -> 2Gi，Redis 租约防并发）。 */
import { randomUUID } from 'node:crypto';
import { LeaseCache, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { replaceSensitiveText } from '@fastgpt/global/common/string/tools';
import { isValidServiceBaseUrl } from '@fastgpt/global/common/string/url';
import { delayWithSignal } from '@fastgpt/global/common/system/utils';
import { DEFAULT_SANDBOX_VOLUME_NAME_PREFIX } from '@fastgpt/global/common/system/config/schemas/subservice';
import { MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import type { TestSandboxPvcResizeResponse } from '@fastgpt/global/openapi/admin/system/instanceConfig/testSandboxPvcResize';
import { getLogger, LogCategories } from '../../../../../common/logger';
import { getAgentSandboxOpenSandboxConfig, isAgentSandboxEnabled } from '../../config';
import {
  SANDBOX_LEASE_RENEW_INTERVAL_MS,
  SANDBOX_LEASE_TTL_MS,
  SANDBOX_PVC_RESIZE_INITIAL_GI
} from '../../constants';
import {
  createRuntimeOpenSandboxClient,
  disconnectSandbox,
  type OpenSandboxClient
} from '../../infrastructure/opensandbox/opensandbox';
import {
  buildVolumeConfig,
  deleteSessionVolume,
  ensureSessionVolume,
  resizeSessionVolume
} from '../../infrastructure/volume/service';
import { withTimeoutSignal } from '../../utils';
import { getSandboxFilesystemUsage, invalidateIdeAgentPasswordCache } from '../ideAgent';
import { waitForFilesystemExpansion } from './service';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const probeLeaseCache = new LeaseCache();

const PVC_RESIZE_PROBE_LEASE_KEY = 'agent-sandbox:pvc-resize-probe';
/** 建 1Gi 卷若实际挂载超过 1800MiB，说明存储后端强制放大到了 >=2Gi（最小卷限制）。 */
const MAX_ACCEPTED_INITIAL_BYTES = 1800 * MIB_BYTES;
const MIN_EXPECTED_RESIZE_DELTA_BYTES = 512 * MIB_BYTES;
/** 覆盖云盘 CSI 控制器扩盘 p99 + OpenSandbox 1.3.0 Pod metadata nudge 与在线 resize2fs。 */
const RESIZE_VERIFY_TIMEOUT_MS = 45_000;
/** FileSystemResizePending + Pod nudge 后的节点扩容预算：覆盖秒级 resize2fs，并在缺失 metadata_sync_pods 时快速失败。 */
const POST_NUDGE_VERIFY_TIMEOUT_MS = 12_000;
const PROBE_READY_TIMEOUT_SECONDS = 60;
const PROBE_OP_TIMEOUT_MS = 15_000;

const sanitizeError = ({
  error,
  fallback,
  secrets = []
}: {
  error: unknown;
  fallback: string;
  secrets?: ReadonlyArray<string>;
}): string => {
  let msg = getErrorMessage(error, '').trim() || fallback;
  for (const s of secrets) {
    const trimmed = s.trim();
    if (trimmed.length >= 4) msg = msg.replaceAll(trimmed, '***');
  }
  return replaceSensitiveText(msg)
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .slice(0, 300);
};

/** 基于已保存的 Kubernetes 沙盒配置，端到端实测动态 PVC 在线扩容能力。 */
export async function testSandboxPvcResize(): Promise<TestSandboxPvcResizeResponse> {
  const startTime = Date.now();
  const fail = (error: string, initialBytes?: number): TestSandboxPvcResizeResponse => ({
    supported: false,
    responseTimeMs: Date.now() - startTime,
    ...(initialBytes !== undefined ? { initialBytes } : {}),
    error
  });

  const opensandbox = getAgentSandboxOpenSandboxConfig();
  if (!isAgentSandboxEnabled() || opensandbox.runtime !== 'kubernetes') {
    return fail('Agent Sandbox Kubernetes runtime must be enabled and saved before testing');
  }
  if (!isValidServiceBaseUrl(opensandbox.baseUrl) || !opensandbox.apiKey.trim()) {
    return fail('Saved OpenSandbox base URL and API Key are required');
  }
  if (!opensandbox.image.trim()) {
    return fail('Saved Agent Sandbox image is required');
  }
  if (
    !isValidServiceBaseUrl(opensandbox.volumeManagerUrl) ||
    !opensandbox.volumeManagerToken.trim()
  ) {
    return fail('Saved Volume Manager URL and Token are required');
  }

  const initialStorageSize = `${SANDBOX_PVC_RESIZE_INITIAL_GI}Gi`;
  const targetGi = SANDBOX_PVC_RESIZE_INITIAL_GI + 1;
  const targetStorageSize = `${targetGi}Gi`;
  const prefix = (
    opensandbox.volumeNamePrefix.trim() || DEFAULT_SANDBOX_VOLUME_NAME_PREFIX
  ).toLowerCase();
  const probeSandboxId = `probe-pvc-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const claimName = `${prefix}-${probeSandboxId}-0`;

  try {
    return await probeLeaseCache.withLease({
      key: PVC_RESIZE_PROBE_LEASE_KEY,
      label: 'admin-test-sandbox-pvc-resize',
      ttlMs: SANDBOX_LEASE_TTL_MS,
      renewIntervalMs: SANDBOX_LEASE_RENEW_INTERVAL_MS,
      fn: async (lease) => {
        let sandbox: OpenSandboxClient | undefined;
        const opSignal = () => withTimeoutSignal(lease.signal, PROBE_OP_TIMEOUT_MS);
        try {
          await ensureSessionVolume(claimName, {
            storageSize: initialStorageSize,
            signal: opSignal()
          });

          sandbox = createRuntimeOpenSandboxClient({
            sandboxId: probeSandboxId,
            resourceLimits: { cpuCount: 0.5, memoryMiB: 512 },
            volumes: buildVolumeConfig(claimName).volumes,
            createConfig: {
              timeoutSeconds: 300,
              readyTimeoutSeconds: PROBE_READY_TIMEOUT_SECONDS,
              metadata: { probe: 'pvc-resize' }
            }
          });
          await sandbox.create({ signal: lease.signal });

          // Pod 刚就绪时 ide-agent 1319 端口可能尚未监听，仅对抛出的瞬时错误短重试（404 返回 null 不重试）。
          let before: Awaited<ReturnType<typeof getSandboxFilesystemUsage>> = null;
          for (let attempt = 1; ; attempt += 1) {
            try {
              before = await getSandboxFilesystemUsage(sandbox, { signal: lease.signal });
              break;
            } catch (error) {
              if (lease.signal.aborted || attempt >= 5) throw error;
              await delayWithSignal(250 * attempt, lease.signal);
            }
          }
          if (!before || before.totalBytes <= 0) {
            return fail(
              'Sandbox image does not support /filesystem-usage; please upgrade the agent sandbox image'
            );
          }

          const initialBytes = before.totalBytes;
          if (initialBytes > MAX_ACCEPTED_INITIAL_BYTES) {
            return fail(
              `Requested ${initialStorageSize} PVC was provisioned as ${Math.round(initialBytes / MIB_BYTES)}MiB; storage backend enforces a larger minimum volume size`,
              initialBytes
            );
          }

          await resizeSessionVolume(claimName, {
            storageSize: targetStorageSize,
            signal: opSignal()
          });

          const waitResult = await waitForFilesystemExpansion({
            sandbox,
            claimName,
            targetGi,
            beforeTotalBytes: initialBytes,
            requiredGrowthBytes: MIN_EXPECTED_RESIZE_DELTA_BYTES,
            waitTimeoutMs: RESIZE_VERIFY_TIMEOUT_MS,
            postNudgeTimeoutMs: POST_NUDGE_VERIFY_TIMEOUT_MS,
            signal: lease.signal
          });
          if (waitResult.totalBytes === undefined) {
            if (waitResult.sawCapacityReached && !waitResult.sawFileSystemResizePending) {
              return fail(
                `PVC status.capacity reached ${targetStorageSize}, but container filesystem did not reflect the expanded size within ${Math.round(RESIZE_VERIFY_TIMEOUT_MS / 1000)}s; verify the CSI driver exposes online capacity growth to mounted containers`,
                initialBytes
              );
            }
            if (!waitResult.sawFileSystemResizePending) {
              return fail(
                `Timed out waiting for CSI controller to expand PVC to ${targetStorageSize} within ${Math.round(RESIZE_VERIFY_TIMEOUT_MS / 1000)}s; verify StorageClass allowVolumeExpansion: true, CSI external-resizer health, and that the CSI driver does not require offline expansion`,
                initialBytes
              );
            }
            if (!waitResult.nudgeSucceeded) {
              const nudgeDetail = waitResult.lastNudgeError
                ? sanitizeError({
                    error: waitResult.lastNudgeError,
                    fallback: 'metadata patch failed',
                    secrets: [opensandbox.apiKey, opensandbox.volumeManagerToken]
                  })
                : 'metadata patch unavailable';
              return fail(
                `PVC controller expansion to ${targetStorageSize} succeeded, but OpenSandbox metadata patch failed (${nudgeDetail}); verify OpenSandbox >= 1.3.0 and API permissions`,
                initialBytes
              );
            }
            return fail(
              `PVC controller expansion to ${targetStorageSize} succeeded (FileSystemResizePending), but container filesystem did not grow within ${Math.round(POST_NUDGE_VERIFY_TIMEOUT_MS / 1000)}s after Pod metadata nudge; verify OpenSandbox [kubernetes] metadata_sync_pods = true (with controller >= 1.3.0) and CSI online node expansion support`,
              initialBytes
            );
          }

          return {
            supported: true,
            responseTimeMs: Date.now() - startTime,
            initialBytes,
            resizedBytes: waitResult.totalBytes
          };
        } finally {
          // 清理顺序：先删 Pod 解除 RWO PVC 挂载，再删 PVC。
          if (sandbox) {
            if (sandbox.id) invalidateIdeAgentPasswordCache(sandbox.id);
            await sandbox
              .delete({ signal: AbortSignal.timeout(PROBE_OP_TIMEOUT_MS) })
              .catch((err) => {
                logger.warn('[Sandbox PvcResizeProbe] Failed to delete temporary test Pod', {
                  sandboxId: probeSandboxId,
                  error: err
                });
              });
            await disconnectSandbox(sandbox);
          }
          await deleteSessionVolume(claimName, {
            signal: AbortSignal.timeout(PROBE_OP_TIMEOUT_MS)
          }).catch((err) => {
            logger.warn('[Sandbox PvcResizeProbe] Failed to delete temporary test PVC', {
              claimName,
              error: err
            });
          });
        }
      }
    });
  } catch (error) {
    if (error instanceof RedisLeaseUnavailableError) {
      return fail('Another PVC dynamic resize test is already running');
    }
    return fail(
      sanitizeError({
        error,
        fallback: 'PVC dynamic resize test failed',
        secrets: [opensandbox.apiKey, opensandbox.volumeManagerToken]
      })
    );
  }
}
