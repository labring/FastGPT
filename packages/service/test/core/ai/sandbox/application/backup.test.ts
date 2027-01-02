import { DbConfigurationError, DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import {
  RedisLeaseLostError,
  RedisLeaseUnavailableError,
  type WithLeaseOptions
} from '@fastgpt/dal/redis/caches/lease';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  SandboxNotFoundError,
  SandboxStateError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as h from './backupTestHelper';

const [NOW, arg0, SKILL] = [
  h.BACKUP_TEST_NOW,
  h.firstCallArg,
  ChatSourceTypeEnum.skillEdit
] as const;
const repoOverrides = vi.hoisted((): Partial<SandboxInstanceRepository> => ({}));
const m = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  withKeyLease: vi.fn(),
  withSandboxLease: vi.fn(),
  createRuntimeOpenSandboxClient: vi.fn(),
  createOpenSandboxResourceClient: vi.fn(),
  disconnectSandbox: vi.fn(),
  checkSessionVolumeExists: vi.fn(),
  createAndUploadWorkspaceArchive: vi.fn(),
  promoteUploadedArchiveTx: vi.fn(),
  archiveSandboxResourceWithinLease: vi.fn(),
  stopSandboxResource: vi.fn(),
  stopSandboxResources: vi.fn(),
  stopSandboxResourceWithinLease: vi.fn(),
  findBySandboxId: vi.fn(),
  findArchiveCandidates: vi.fn(),
  findRunningBackupCandidates: vi.fn(),
  commitRunningBackup: vi.fn(),
  recordBackupFailure: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', async (o) => ({
  ...(await o()),
  getLogger: () => m.logger
}));
vi.mock('@fastgpt/dal/redis/caches', async (o) =>
  (await import('./backupTestHelper')).mockLeaseCacheModule(o, m.withKeyLease)
);
vi.mock('@fastgpt/dal/db/transaction', async () =>
  (await import('./backupTestHelper')).mockTxModule()
);
vi.mock('@fastgpt/dal/db/container', async (o) =>
  (await import('./backupTestHelper')).mockSandboxRepoContainer(o, repoOverrides)
);
vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: m.withSandboxLease
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox', () => ({
  createRuntimeOpenSandboxClient: m.createRuntimeOpenSandboxClient,
  createOpenSandboxResourceClient: m.createOpenSandboxResourceClient,
  disconnectSandbox: m.disconnectSandbox
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service', async (o) => ({
  ...(await o()),
  checkSessionVolumeExists: m.checkSessionVolumeExists
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/archive', async (o) => ({
  ...(await o()),
  createAndUploadWorkspaceArchive: m.createAndUploadWorkspaceArchive,
  promoteUploadedArchiveTx: m.promoteUploadedArchiveTx,
  archiveSandboxResourceWithinLease: m.archiveSandboxResourceWithinLease
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/resource', () => ({
  stopSandboxResource: m.stopSandboxResource,
  stopSandboxResources: m.stopSandboxResources,
  stopSandboxResourceWithinLease: m.stopSandboxResourceWithinLease
}));

import {
  stopInactiveSandboxes,
  stopInactiveSandboxWithBackup
} from '@fastgpt/service/core/ai/sandbox/application/backupStop';

const [PREV, NEXT] = [h.makeBackupArchive('gen0', { sizeBytes: 64 }), h.makeBackupArchive('gen1')];
const [ACTIVE_AT, IDLE_AT] = [new Date('2026-07-01T11:25:00Z'), new Date('2026-07-01T10:30:00Z')];
const mk = (
  o: Parameters<typeof h.makeBackupDoc>[0] = {},
  st?: Parameters<typeof h.makeBackupDoc>[1]
) => h.makeBackupDoc({ lastActiveAt: IDLE_AT, ...o }, { archive: PREV, ...st });
const snapDoc = (sandboxId: string, ms: number) =>
  mk({ sandboxId, lastActiveAt: ACTIVE_AT }, { backupState: { lastSnapshotAt: new Date(ms) } });

describe('sandbox periodic S3 backup (Stage A) and unified idle pre-stop (Stage B)', () => {
  const { commitRunningBackup: commit, findBySandboxId: findId } = m;
  const { findRunningBackupCandidates: findRun, recordBackupFailure: fail } = m;
  const { stopSandboxResource: stopR, stopSandboxResourceWithinLease: stopW } = m;

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(repoOverrides);
    h.bindBackupRepoOverrides(repoOverrides, m);
    h.setupCommonBackupMocks(m, { defaultArchive: NEXT });
  });

  it('runs unified stopInactiveSandboxes for Stage A/B dispatch, dirty-skip boundaries, skillEdit CAS, concurrency cap, isolation, and OB fallback', async () => {
    const cfg = getTestInstanceConfig().subservice.agentSandbox.common;
    cfg.lifecycleConcurrency = 1;
    let [inFlight, peak] = [0, 0];
    m.createAndUploadWorkspaceArchive.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      return (inFlight--, NEXT);
    });
    const docs = [
      mk({ sandboxId: 'sb-idle' }),
      snapDoc('sb-act', ACTIVE_AT.getTime() + 150_000),
      snapDoc('sb-recent', NOW.getTime() - 1_740_000),
      snapDoc('sb-clean', ACTIVE_AT.getTime() + 151_000),
      mk({ sandboxId: 'sb-sk-deploy', sourceType: SKILL, versionId: '', lastActiveAt: ACTIVE_AT }),
      mk({ sandboxId: 'sb-sk-v1', sourceType: SKILL, versionId: 'v1', lastActiveAt: ACTIVE_AT })
    ];
    const [idleDoc, activeDoc] = docs;
    findRun.mockResolvedValueOnce({ items: docs });
    findId.mockImplementation(
      async ({ sandboxId }) => docs.find((x) => x.sandboxId === sandboxId) ?? null
    );
    const nextStorage = { ...idleDoc.storage, archive: NEXT };
    commit
      .mockResolvedValueOnce({ ...idleDoc, storage: nextStorage })
      .mockResolvedValueOnce({ ...activeDoc, storage: nextStorage })
      .mockResolvedValueOnce(null);
    await stopInactiveSandboxes(NOW);
    expect([
      peak,
      m.promoteUploadedArchiveTx.mock.calls.length,
      arg0(stopW)?.current?.sandboxId,
      m.createAndUploadWorkspaceArchive.mock.calls.map((c) => c[0]?.excludePatterns)
    ]).toEqual([1, 2, 'sb-idle', [undefined, undefined, undefined]]);
    expect(commit.mock.calls.map((x) => [x[0].sandboxId, x[0].expectedVersionId])).toEqual([
      ['sb-idle', undefined],
      ['sb-act', undefined],
      ['sb-sk-v1', 'v1']
    ]);
    vi.clearAllMocks();
    cfg.lifecycleConcurrency = 2;
    const iso = [
      mk({ sandboxId: 'sb-unk', sourceType: UNKNOWN_ENUM_VALUE, lastActiveAt: ACTIVE_AT }),
      mk({ sandboxId: 'sb-lost', lastActiveAt: ACTIVE_AT }),
      mk({ sandboxId: 'sb-ok', lastActiveAt: ACTIVE_AT })
    ];
    findRun.mockResolvedValueOnce({ items: iso });
    findId
      .mockResolvedValueOnce(iso[0])
      .mockRejectedValueOnce(new RedisLeaseLostError({ key: 'k', label: 'lost' }))
      .mockResolvedValueOnce(iso[2]);
    commit.mockResolvedValueOnce(null);
    await stopInactiveSandboxes(NOW);
    expect([
      m.logger.debug.mock.calls[0]?.[1]?.sandboxId,
      m.logger.warn.mock.calls[0]?.[1]?.sandboxId,
      arg0(commit)?.sandboxId
    ]).toEqual(['sb-unk', 'sb-lost', 'sb-ok']);
    const lost = new RedisLeaseLostError({ key: 'k', label: 'l' });
    for (const err of [
      new DbConfigurationError('d'),
      new DbTransactionOutcomeUnknownError('ack')
    ]) {
      vi.clearAllMocks();
      findRun.mockResolvedValueOnce({ items: [activeDoc] });
      findId.mockResolvedValueOnce(activeDoc);
      commit.mockRejectedValueOnce(err);
      await expect(stopInactiveSandboxes(NOW)).rejects.toBe(err);
    }
    vi.clearAllMocks();
    const assertValid = () => {
      throw lost;
    };
    m.withKeyLease.mockImplementationOnce(async (o: WithLeaseOptions<unknown>) =>
      o.fn({ signal: AbortSignal.abort(), assertValid })
    );
    await expect(stopInactiveSandboxes(NOW)).rejects.toBe(lost);
    vi.clearAllMocks();
    resetDalRepoOverrides(repoOverrides);
    repoOverrides.findArchiveCandidates = m.findArchiveCandidates;
    m.findArchiveCandidates.mockResolvedValueOnce({
      items: [{ _id: idleDoc._id, sandboxId: 'sb-idle', status: 'running', lastActiveAt: IDLE_AT }]
    });
    await h.runWithMockOceanBaseDialect(async () => {
      await stopInactiveSandboxes(NOW);
      expect(arg0(m.findArchiveCandidates)?.statuses).toEqual(['running']);
      expect(m.stopSandboxResources).toHaveBeenCalledTimes(1);
    });
  });

  it('handles Stage B clean stop, skillEdit quota-safe fallback, dead/missing-PVC convergence, fatal DB errors, and lastActiveAt CAS guardrails', async () => {
    const doc = mk();
    let cur = doc;
    fail.mockImplementation(async ({ consecutiveBackupFailures: f }) => ({
      ...cur,
      storage: { ...cur.storage, backupState: { consecutiveBackupFailures: f } }
    }));
    const stopOne = (r: ReturnType<typeof mk>) =>
      stopInactiveSandboxWithBackup({ resource: r, now: NOW });
    const runFail = async (
      err: unknown,
      opts?: { target?: ReturnType<typeof mk>; info?: { id: string; status: { state: string } } }
    ) => {
      cur = opts?.target ?? doc;
      vi.clearAllMocks();
      findId.mockReset().mockResolvedValue(cur);
      m.createAndUploadWorkspaceArchive.mockRejectedValueOnce(err);
      if (opts?.info)
        m.createOpenSandboxResourceClient.mockReturnValueOnce({
          getInfo: vi.fn(async () => opts.info),
          close: vi.fn(async () => undefined)
        });
      await stopOne(cur);
    };
    const backedUp = mk({}, { archive: NEXT });
    findId.mockResolvedValueOnce(doc).mockResolvedValueOnce(backedUp);
    commit.mockResolvedValueOnce(backedUp);
    await stopOne(doc);
    expect(arg0(stopW)).toMatchObject({ current: backedUp, cleanStoppedAt: expect.any(Date) });
    const skIdle = mk({ sourceType: SKILL, versionId: '' });
    for (const [init, post, fb] of [
      [skIdle, undefined, true],
      [mk({ sourceType: SKILL, versionId: '', lastActiveAt: ACTIVE_AT }), undefined, false],
      [mk({ sourceType: SKILL, versionId: 'v1' }), skIdle, false]
    ] as const) {
      vi.clearAllMocks();
      findId.mockResolvedValueOnce(init);
      if (post) {
        findId.mockResolvedValueOnce(post);
        commit.mockResolvedValueOnce({ ...init, storage: backedUp.storage });
      }
      await stopOne(init);
      expect(stopW).not.toHaveBeenCalled();
      expect(stopR.mock.calls).toEqual(fb ? [[init, { waitTimeoutMs: 0 }]] : []);
    }
    const [noInst, stoppedDoc] = [
      mk({ instanceId: undefined }),
      { ...doc, status: 'stopped' as const, instanceId: undefined }
    ];
    const noVol = () => m.checkSessionVolumeExists.mockResolvedValueOnce(false);
    const failArch = (error: string) =>
      m.archiveSandboxResourceWithinLease.mockResolvedValueOnce({ status: 'failed', error });
    const deadErr = (currentState: 'Stopped' | 'Error') =>
      new SandboxStateError('d', { currentState });
    const archArg = () => arg0(m.archiveSandboxResourceWithinLease)?.resource;
    for (const state of ['Stopped', 'Error'] as const) {
      noVol();
      stopW.mockResolvedValueOnce(stoppedDoc);
      await runFail(deadErr(state), { info: { id: 'remote-1', status: { state } } });
      expect([arg0(stopW)?.current, archArg(), fail.mock.calls.length]).toEqual([
        doc,
        stoppedDoc,
        0
      ]);
    }
    const gone = new SandboxNotFoundError('gone');
    noVol();
    failArch('alive');
    await expect(runFail(gone)).rejects.toThrow('alive');
    expect(stopW).not.toHaveBeenCalled();
    noVol();
    stopW.mockResolvedValueOnce(stoppedDoc);
    failArch('aErr');
    await expect(
      runFail(deadErr('Stopped'), { info: { id: 'remote-1', status: { state: 'Stopped' } } })
    ).rejects.toThrow('aErr');
    m.withSandboxLease.mockRejectedValueOnce(new Error('redis down'));
    await expect(runFail(gone)).rejects.toThrow('redis down');
    noVol();
    await runFail(new Error('502'), { info: { id: 'other', status: { state: 'Running' } } });
    expect(archArg()).toBe(doc);

    const [s3Err, near] = [
      new Error('S3'),
      mk({}, { backupState: { consecutiveBackupFailures: 11 } })
    ];
    vi.clearAllMocks();
    findId.mockReset().mockResolvedValue(near);
    commit.mockRejectedValueOnce(new DbTransactionOutcomeUnknownError('ack'));
    await expect(stopOne(near)).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
    expect([fail.mock.calls.length, stopR.mock.calls.length]).toEqual([0, 0]);
    fail.mockRejectedValueOnce(new DbConfigurationError('bad'));
    await expect(runFail(s3Err, { target: near })).rejects.toThrow(DbConfigurationError);
    for (const upd of [null, { ...near, lastActiveAt: NOW }]) {
      fail.mockResolvedValueOnce(upd);
      await runFail(s3Err, { target: near });
      expect(stopR).not.toHaveBeenCalled();
      if (!upd) expect(m.logger.error).not.toHaveBeenCalled();
    }
    expect(arg0(fail)).toMatchObject({
      expectedArchiveObjectKey: PREV.objectKey,
      expectedConsecutiveFailures: 11,
      consecutiveBackupFailures: 12
    });
    const cfg = getTestInstanceConfig().subservice.agentSandbox.common;
    const idleAt = (hr: number) => mk({ lastActiveAt: new Date(NOW.getTime() - hr * 3_600_000) });
    const idle25h = idleAt(25);
    cfg.suspendMinutes = 1500;
    await runFail(s3Err, { target: idleAt(25.5) });
    expect([arg0(fail)?.consecutiveBackupFailures, stopR.mock.calls.length]).toEqual([1, 0]);
    cfg.suspendMinutes = 60;
    await runFail(s3Err, { target: idle25h });
    const logMeta = {
      sandboxId: idle25h.sandboxId,
      operation: 'pre_stop_backup',
      errorCategory: 'unknown'
    };
    expect(arg0(fail)?.consecutiveBackupFailures).toBe(12);
    expect(stopR).toHaveBeenCalledWith(idle25h, { waitTimeoutMs: 0 });
    expect(m.logger.error.mock.calls[0]?.[1]).toMatchObject({
      ...logMeta,
      error: expect.any(Error)
    });
    stopR.mockRejectedValueOnce(new DbConfigurationError('g'));
    await expect(runFail(s3Err, { target: idle25h })).rejects.toThrow(DbConfigurationError);
    vi.clearAllMocks();
    const badSrc = mk({ sandboxId: 'sb-unk', sourceType: UNKNOWN_ENUM_VALUE });
    findRun.mockResolvedValueOnce({ items: [idle25h, badSrc, noInst] });
    findId
      .mockReset()
      .mockResolvedValueOnce(idle25h)
      .mockResolvedValueOnce({ ...badSrc, instanceId: undefined })
      .mockResolvedValueOnce(noInst);
    m.createAndUploadWorkspaceArchive.mockRejectedValueOnce(s3Err);
    fail.mockRejectedValueOnce(new Error('mongo write timeout'));
    await stopInactiveSandboxes(NOW);
    expect(m.logger.error.mock.calls[0]?.[1]).toMatchObject({
      ...logMeta,
      error: expect.objectContaining({ message: expect.stringContaining('mongo write timeout') })
    });
    expect(m.logger.debug.mock.calls[0]?.[1]?.sandboxId).toBe('sb-unk');
    expect(stopR.mock.calls).toEqual([[noInst, { waitTimeoutMs: 0 }]]);
    vi.clearAllMocks();
    m.withKeyLease.mockRejectedValueOnce(new RedisLeaseUnavailableError({ key: 'k', label: 'b' }));
    await stopInactiveSandboxes(NOW);
    expect(findRun).not.toHaveBeenCalled();
  });
});
