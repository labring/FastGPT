import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import * as leaseModule from '@fastgpt/service/core/ai/sandbox/application/lease';
import {
  reconcileOrphanSandboxVolumes,
  stopSandboxResourceWithinLease
} from '@fastgpt/service/core/ai/sandbox/application/resource';
import * as sandboxConfigModule from '@fastgpt/service/core/ai/sandbox/config';
import * as opensandboxModule from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import * as volumeConfigModule from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/config';
import * as volumeServiceModule from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import {
  ensureSandboxInstanceTestIndexes,
  getSandboxInstanceCollection
} from '@test/utils/sandboxInstanceFixture';

const sandboxRepoOverrides = vi.hoisted((): Partial<SandboxInstanceRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SandboxInstanceRepository',
    overrides: sandboxRepoOverrides
  });
});

let previousSystemInstanceConfig: typeof global.systemInstanceConfig;

const prefix = 'sandbox-v3-volume-compat-test-';
const oldDate = new Date('2026-01-01T00:00:00.000Z');

const createAppIdentity = () => {
  const id = getNanoid();
  return {
    sandboxId: `${prefix}sb-${id}`,
    sourceId: `${prefix}app-${id}`,
    userId: `${prefix}user-${id}`
  };
};

describe('sandbox v3 single-object storage.volumes compat', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    previousSystemInstanceConfig = global.systemInstanceConfig;
    const snapshot = createDefaultInstanceConfig();
    snapshot.subservice.agentSandbox.enabled = true;
    Object.assign(snapshot.subservice.agentSandbox.opensandbox, {
      baseUrl: 'http://opensandbox.test',
      apiKey: 'test-key',
      runtime: 'kubernetes',
      useServerProxy: false,
      image: 'registry.example.com/fastgpt/sandbox:v1.0.0'
    });
    global.systemInstanceConfig = snapshot;
    await ensureSandboxInstanceTestIndexes();
    await getSandboxInstanceCollection().deleteMany({ sandboxId: { $regex: `^${prefix}` } });
  });

  afterEach(() => {
    resetDalRepoOverrides(sandboxRepoOverrides);
    global.systemInstanceConfig = previousSystemInstanceConfig;
    vi.restoreAllMocks();
  });

  it('preserves PVC references for stopped v3 instances with single-object storage.volumes across 31-minute GC rounds and in-lock recheck', async () => {
    const v3Id = `${prefix}v3single`;
    const v3Claim = `fastgpt-session-${v3Id}-0`;
    const orphanClaim = `fastgpt-session-${prefix}orphan-0`;

    await getSandboxInstanceCollection().insertOne({
      provider: 'opensandbox',
      sourceType: ChatSourceTypeEnum.app,
      sandboxId: v3Id,
      sourceId: `${prefix}app-v3-single`,
      userId: `${prefix}user-v3-single`,
      teamId: 'team-vol-single',
      status: SandboxInstanceStatusEnum.stopped,
      storage: {
        volumes: { claimName: v3Claim }
      },
      lastActiveAt: oldDate,
      createdAt: oldDate
    });

    const repo = injectRepo(SandboxInstanceRepoToken);
    await expect(
      repo.findExistingVolumeClaimNames({ claimNames: [v3Claim, orphanClaim] })
    ).resolves.toEqual([v3Claim]);

    const firstSeenAt = new Date('2026-06-01T00:00:00.000Z');
    const expiredAt = new Date(firstSeenAt.getTime() + 31 * 60_000);
    const redisStore = new Map<string, string>();
    redisStore.set(
      volumeServiceModule.getOrphanVolumeMarkerKey(v3Claim),
      String(firstSeenAt.getTime())
    );
    redisStore.set(
      volumeServiceModule.getOrphanVolumeMarkerKey(orphanClaim),
      String(firstSeenAt.getTime())
    );

    vi.spyOn(sandboxConfigModule, 'isAgentSandboxOpenSandboxConfigured').mockReturnValue(true);
    vi.spyOn(sandboxConfigModule, 'getAgentSandboxLifecycleConcurrency').mockReturnValue(2);
    vi.spyOn(opensandboxModule, 'listManagedOpenSandboxes').mockResolvedValue([]);
    vi.spyOn(volumeConfigModule, 'getVolumeManagerEnvConfig').mockReturnValue({
      url: 'http://volume-manager.local',
      token: 'token',
      volumeNamePrefix: 'fastgpt-session'
    });
    vi.spyOn(volumeServiceModule, 'listSessionVolumes').mockResolvedValue([v3Claim, orphanClaim]);
    const deleteVolumeSpy = vi
      .spyOn(volumeServiceModule, 'deleteSessionVolume')
      .mockResolvedValue(undefined);
    vi.spyOn(redisCacheAdapter, 'get').mockImplementation(
      async (key) => redisStore.get(key) ?? null
    );
    vi.spyOn(redisCacheAdapter, 'set').mockImplementation(async ({ key, value }) => {
      redisStore.set(key, value);
    });
    vi.spyOn(redisCacheAdapter, 'delete').mockImplementation(async (key) => redisStore.delete(key));
    vi.spyOn(leaseModule, 'withSandboxLease').mockImplementation(async ({ fn }) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );

    // 首轮与 31 分钟后复检均保留被单对象 storage.volumes 引用的 v3 PVC，同时清理无主孤儿 PVC
    await reconcileOrphanSandboxVolumes({
      now: firstSeenAt,
      scope: { claimNames: new Set([v3Claim, orphanClaim]) }
    });
    await reconcileOrphanSandboxVolumes({
      now: expiredAt,
      scope: { claimNames: new Set([v3Claim, orphanClaim]) }
    });

    expect(deleteVolumeSpy).toHaveBeenCalledExactlyOnceWith(orphanClaim);
    expect(redisStore.has(volumeServiceModule.getOrphanVolumeMarkerKey(v3Claim))).toBe(false);

    // 即便跳过预检直接进入锁内复核阶段，单对象 storage.volumes 仍必须拦住删除并清掉 marker
    redisStore.set(
      volumeServiceModule.getOrphanVolumeMarkerKey(v3Claim),
      String(firstSeenAt.getTime())
    );
    sandboxRepoOverrides.findExistingVolumeClaimNames = vi.fn(async () => {
      delete sandboxRepoOverrides.findExistingVolumeClaimNames;
      return [];
    });

    await reconcileOrphanSandboxVolumes({
      now: expiredAt,
      scope: { claimNames: new Set([v3Claim]) }
    });

    expect(deleteVolumeSpy).toHaveBeenCalledTimes(1);
    expect(redisStore.has(volumeServiceModule.getOrphanVolumeMarkerKey(v3Claim))).toBe(false);
  });

  it('enforces touchRunning and lease stop claimName guard consistently for single-object and array storage.volumes', async () => {
    const repo = injectRepo(SandboxInstanceRepoToken);
    const singleIdentity = createAppIdentity();
    const arrayIdentity = createAppIdentity();
    const singleClaim = `fastgpt-session-${singleIdentity.sandboxId}-0`;
    const arrayClaim = `fastgpt-session-${arrayIdentity.sandboxId}-0`;
    const stopCalls: string[] = [];

    await getSandboxInstanceCollection().insertMany([
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        ...singleIdentity,
        teamId: 'team-single',
        instanceId: 'remote-single',
        status: SandboxInstanceStatusEnum.running,
        storage: {
          volumes: {
            name: 'workspace',
            claimName: singleClaim,
            mountPath: '/home/sandbox'
          }
        },
        lastActiveAt: oldDate,
        createdAt: oldDate
      },
      {
        provider: 'opensandbox',
        sourceType: ChatSourceTypeEnum.app,
        ...arrayIdentity,
        teamId: 'team-array',
        instanceId: 'remote-array',
        status: SandboxInstanceStatusEnum.running,
        storage: {
          volumes: [{ name: 'workspace', claimName: arrayClaim, mountPath: '/home/sandbox' }]
        },
        lastActiveAt: oldDate,
        createdAt: oldDate
      }
    ]);

    vi.spyOn(sandboxConfigModule, 'isAgentSandboxOpenSandboxConfigured').mockReturnValue(true);
    vi.spyOn(opensandboxModule, 'createOpenSandboxResourceClient').mockImplementation(
      ({ sandboxId, instanceId }) => {
        const client = opensandboxModule.createRuntimeOpenSandboxClient({
          sandboxId,
          remoteSandboxId: instanceId
        });
        vi.spyOn(client, 'stop').mockImplementation(async () => {
          stopCalls.push(sandboxId);
        });
        return client;
      }
    );
    vi.spyOn(opensandboxModule, 'disconnectSandbox').mockResolvedValue(undefined);

    const lease = {
      signal: new AbortController().signal,
      assertValid: () => undefined
    };

    for (const { identity, claimName } of [
      { identity: singleIdentity, claimName: singleClaim },
      { identity: arrayIdentity, claimName: arrayClaim }
    ]) {
      await expect(
        repo.touchRunning({
          ...identity,
          sourceType: ChatSourceTypeEnum.app,
          expectedWorkspaceClaimName: `${claimName}-stale`
        })
      ).resolves.toBeNull();

      const touched = await repo.touchRunning({
        ...identity,
        sourceType: ChatSourceTypeEnum.app,
        expectedWorkspaceClaimName: claimName
      });
      expect(touched?.status).toBe(SandboxInstanceStatusEnum.running);
      expect(touched!.lastActiveAt.getTime()).toBeGreaterThan(oldDate.getTime());

      const staleStopped = await stopSandboxResourceWithinLease({
        current: {
          ...touched!,
          storage: {
            volumes: [
              {
                name: 'workspace',
                claimName: `${claimName}-stale`,
                mountPath: '/home/sandbox'
              }
            ]
          }
        },
        lease
      });
      expect(staleStopped).toBeNull();
      expect(stopCalls).not.toContain(identity.sandboxId);
      expect((await repo.findBySandboxId({ sandboxId: identity.sandboxId }))?.status).toBe(
        SandboxInstanceStatusEnum.running
      );

      const stopped = await stopSandboxResourceWithinLease({
        current: touched!,
        lease
      });
      expect(stopped?.status).toBe(SandboxInstanceStatusEnum.stopped);
      expect(stopped?.instanceId).toBeUndefined();
      expect(stopCalls.filter((id) => id === identity.sandboxId)).toHaveLength(1);
    }
  });
});
