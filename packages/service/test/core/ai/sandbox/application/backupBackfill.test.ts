import { DbConfigurationError, DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import {
  SandboxStorageReadSchema,
  type SandboxInstanceDTO,
  type SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches/lease';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as h from './backupTestHelper';

const repoOverrides = vi.hoisted((): Partial<SandboxInstanceRepository> => ({}));
const m = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  withKeyLease: vi.fn(),
  withSandboxLease: vi.fn(),
  checkSessionVolumeExists: vi.fn(),
  connectSandboxForArchive: vi.fn(),
  createAndUploadWorkspaceArchive: vi.fn(),
  handleMissingVolumeOnArchiveWithinLease: vi.fn(),
  promoteUploadedArchiveTx: vi.fn(),
  recoverArchivingSandboxWithinLease: vi.fn(),
  withRollbackResourceClient: vi.fn(),
  disconnectSandbox: vi.fn(),
  findBySandboxId: vi.fn(),
  findStoppedBackupCandidates: vi.fn(),
  claimOperation: vi.fn(),
  advanceOperation: vi.fn(),
  completeOperation: vi.fn(),
  markOperationFailed: vi.fn(),
  touchOperationHeartbeat: vi.fn(),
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
  disconnectSandbox: m.disconnectSandbox
}));
vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/service', async (o) => ({
  ...(await o()),
  checkSessionVolumeExists: m.checkSessionVolumeExists
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/archive', async (o) => ({
  ...(await o()),
  connectSandboxForArchive: m.connectSandboxForArchive,
  createAndUploadWorkspaceArchive: m.createAndUploadWorkspaceArchive,
  handleMissingVolumeOnArchiveWithinLease: m.handleMissingVolumeOnArchiveWithinLease,
  promoteUploadedArchiveTx: m.promoteUploadedArchiveTx
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/lifecycle/service', () => ({
  recoverArchivingSandboxWithinLease: m.recoverArchivingSandboxWithinLease,
  withRollbackResourceClient: m.withRollbackResourceClient
}));

import {
  backfillLegacyStoppedSandbox,
  backfillLegacyStoppedSandboxes
} from '@fastgpt/service/core/ai/sandbox/application/backupBackfill';

const arg0 = h.firstCallArg;
const PREV_ARCHIVE = h.makeBackupArchive('old', {
  sandboxId: 'sb-legacy',
  sizeBytes: 32,
  archivedAt: new Date('2026-06-20T00:00:00.000Z')
});
const NEW_ARCHIVE = h.makeBackupArchive('new', { sandboxId: 'sb-legacy', sizeBytes: 96 });
const makeStopped = (
  o: Partial<SandboxInstanceDTO> = {},
  st?: Parameters<typeof h.makeBackupDoc>[1]
) =>
  h.makeBackupDoc(
    {
      _id: '68ad85a7463006c963799a02',
      sandboxId: 'sb-legacy',
      instanceId: undefined,
      status: 'stopped',
      lastActiveAt: new Date('2026-06-28T00:00:00.000Z'),
      ...o
    },
    { archive: PREV_ARCHIVE, ...st }
  );

describe('legacy stopped warm-volume auto-backfill (Stage C)', () => {
  const [tempSandboxDelete, assertContainerReleased] = [
    vi.fn(async () => undefined),
    vi.fn(async () => undefined)
  ];
  let lastLeaseSignal: AbortSignal | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    lastLeaseSignal = undefined;
    resetDalRepoOverrides(repoOverrides);
    h.bindBackupRepoOverrides(repoOverrides, m);
    h.setupCommonBackupMocks(m, {
      defaultArchive: NEW_ARCHIVE,
      onSandboxSignal: (s) => (lastLeaseSignal = s)
    });
    const baseDoc = makeStopped();
    const mkOp = (phase: string) => ({
      id: 'op-1',
      type: 'archive' as const,
      phase,
      previousStatus: 'stopped' as const,
      startedAt: h.BACKUP_TEST_NOW,
      heartbeatAt: h.BACKUP_TEST_NOW
    });
    m.claimOperation.mockImplementation(async ({ resource }) => ({
      ...baseDoc,
      ...resource,
      status: 'archiving',
      operation: mkOp('claimed')
    }));
    m.advanceOperation.mockImplementation(async ({ resource, phase, set }) => ({
      ...baseDoc,
      ...resource,
      ...(set?.instanceId !== undefined ? { instanceId: set.instanceId } : {}),
      ...(set?.storage ? { storage: SandboxStorageReadSchema.parse(set.storage) } : {}),
      status: 'archiving',
      operation: mkOp(phase)
    }));
    for (const [k, v] of [
      ['completeOperation', baseDoc],
      ['markOperationFailed', true],
      ['handleMissingVolumeOnArchiveWithinLease', { status: 'success' }],
      ['recoverArchivingSandboxWithinLease', baseDoc],
      [
        'connectSandboxForArchive',
        { id: 'temp-container-1', delete: tempSandboxDelete, close: vi.fn(async () => undefined) }
      ]
    ] as const)
      m[k].mockResolvedValue(v);
    m.withRollbackResourceClient.mockImplementation(async ({ fn }) =>
      fn({ client: { delete: vi.fn() }, assertContainerReleased })
    );
  });

  it('walks rollbackClaimed -> rollbackProviderReleased -> stopped, passes lease.signal to connect, backfills stale cleanStoppedAt, and clamps cleanStoppedAt >= lastActiveAt', async () => {
    const futureAt = new Date(Date.now() + 60_000);
    m.findBySandboxId.mockResolvedValueOnce(
      makeStopped(
        { lastActiveAt: futureAt },
        { backupState: { cleanStoppedAt: new Date(futureAt.getTime() - 10_000) } }
      )
    );
    expect(await backfillLegacyStoppedSandbox({ sandboxId: 'sb-legacy' })).toBe('backfilled');
    const step0Set = arg0(m.advanceOperation)?.set;
    expect([
      m.advanceOperation.mock.calls.map((c) => c[0].phase),
      arg0(m.connectSandboxForArchive)?.signal === lastLeaseSignal,
      arg0(m.createAndUploadWorkspaceArchive)?.signal !== lastLeaseSignal,
      arg0(m.createAndUploadWorkspaceArchive)?.excludePatterns,
      tempSandboxDelete.mock.calls.length,
      assertContainerReleased.mock.calls.length,
      step0Set.storage.backupState.cleanStoppedAt.getTime() >= futureAt.getTime()
    ]).toEqual([
      ['rollbackClaimed', 'rollbackProviderReleased'],
      true,
      true,
      undefined,
      1,
      1,
      true
    ]);
    expect(arg0(m.createAndUploadWorkspaceArchive)).toMatchObject({
      sandboxId: 'sb-legacy',
      expiredTime: expect.any(Date)
    });
    expect(step0Set).toMatchObject({
      instanceId: 'temp-container-1',
      storage: {
        volumes: makeStopped().storage?.volumes,
        mountPath: '/home/sandbox',
        archive: NEW_ARCHIVE,
        backupState: { lastSnapshotAt: expect.any(Date), consecutiveBackupFailures: 0 }
      }
    });
    expect([arg0(m.promoteUploadedArchiveTx), arg0(m.completeOperation)]).toEqual([
      expect.objectContaining({ newArchive: NEW_ARCHIVE, previousArchive: PREV_ARCHIVE }),
      expect.objectContaining({ fromStatus: 'archiving', status: 'stopped', unset: ['instanceId'] })
    ]);
  });

  it('enforces PVC 404 pre-check, unready skillEdit & fresh cleanStoppedAt skip, lease yield, failure cap, Step 0/1 recovery, and OB gate', async () => {
    const run = () => backfillLegacyStoppedSandbox({ sandboxId: 'sb-legacy' });
    const base = makeStopped();
    const prep = (...docs: SandboxInstanceDTO[]) => {
      vi.clearAllMocks();
      docs.forEach((d) => m.findBySandboxId.mockResolvedValueOnce(d));
    };
    const recAndFail = () => [
      m.recoverArchivingSandboxWithinLease.mock.calls.length,
      m.recordBackupFailure.mock.calls.length
    ];
    for (const skipDoc of [
      makeStopped({ sourceType: ChatSourceTypeEnum.skillEdit, versionId: '' }),
      makeStopped({}, { backupState: { cleanStoppedAt: base.lastActiveAt } }),
      makeStopped({}, { backupState: { consecutiveBackupFailures: 12 } })
    ]) {
      prep(skipDoc);
      expect([await run(), m.claimOperation.mock.calls.length]).toEqual(['skipped', 0]);
    }
    prep(base);
    m.checkSessionVolumeExists.mockResolvedValueOnce(false);
    expect([
      await run(),
      m.handleMissingVolumeOnArchiveWithinLease.mock.calls.length,
      m.connectSandboxForArchive.mock.calls.length
    ]).toEqual(['skipped', 1, 0]);
    prep();
    m.withSandboxLease.mockRejectedValueOnce(
      new RedisLeaseUnavailableError({ key: 'k', label: 'b' })
    );
    expect(await run()).toBe('skipped');
    const docWith2 = makeStopped({}, { backupState: { consecutiveBackupFailures: 2 } });
    prep(docWith2, { ...docWith2, status: 'archiving' });
    m.createAndUploadWorkspaceArchive.mockRejectedValueOnce(new Error('ide-agent 500'));
    m.recordBackupFailure.mockRejectedValueOnce(new Error('mongo write err'));
    expect([await run(), ...recAndFail()]).toEqual(['failed', 1, 1]);
    expect(arg0(m.recordBackupFailure)).toMatchObject({
      status: 'stopped',
      expectedArchiveObjectKey: PREV_ARCHIVE.objectKey,
      expectedConsecutiveFailures: 2,
      consecutiveBackupFailures: 3
    });
    expect(
      m.logger.warn.mock.calls.map((c) => [c[1]?.sandboxId, c[1]?.operation, c[1]?.error?.message])
    ).toEqual([
      ['sb-legacy', 'legacy_backfill', expect.stringContaining('mongo write err')],
      ['sb-legacy', 'legacy_backfill', expect.stringContaining('ide-agent 500')]
    ]);
    prep(base, { ...base, status: 'archiving' });
    tempSandboxDelete.mockRejectedValueOnce(new Error('delete 500'));
    expect([await run(), ...recAndFail()]).toEqual(['failed', 1, 0]);
    prep(makeStopped({ sourceType: UNKNOWN_ENUM_VALUE }));
    expect([
      await run(),
      m.logger.debug.mock.calls[0]?.[1]?.sandboxId,
      m.logger.warn.mock.calls.length
    ]).toEqual(['skipped', 'sb-legacy', 0]);
    for (const fatalErr of [
      new DbConfigurationError('dialect mismatch'),
      new DbTransactionOutcomeUnknownError('commit ack lost')
    ]) {
      prep(base);
      m.findStoppedBackupCandidates.mockResolvedValueOnce({ items: [base] });
      m.claimOperation.mockRejectedValueOnce(fatalErr);
      await expect(backfillLegacyStoppedSandboxes()).rejects.toBe(fatalErr);
      expect(recAndFail()).toEqual([0, 0]);
    }
    prep();
    resetDalRepoOverrides(repoOverrides);
    await h.runWithMockOceanBaseDialect(async () => {
      await backfillLegacyStoppedSandboxes();
      expect(m.withKeyLease).not.toHaveBeenCalled();
    });
  });
});
