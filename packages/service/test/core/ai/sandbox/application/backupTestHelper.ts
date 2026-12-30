import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import type {
  SandboxArchiveInfoType,
  SandboxInstanceDTO,
  SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { type WithLeaseOptions } from '@fastgpt/dal/redis/caches/lease';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { createDalRepoContainerMock } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { vi } from 'vitest';

type AnyMock = ReturnType<typeof vi.fn>;
const isMock = (v: unknown): v is AnyMock => typeof v === 'function' && 'mockResolvedValue' in v;

export const BACKUP_TEST_NOW = new Date('2026-07-01T12:00:00.000Z');
export const firstCallArg = (fn: AnyMock) => fn.mock.calls[0]?.[0];
export const makeBackupArchive = (
  gen: string,
  o?: { sandboxId?: string; sizeBytes?: number; archivedAt?: Date }
): SandboxArchiveInfoType => ({
  objectKey: `sandbox/${o?.sandboxId ?? 'sb-1'}/${gen}.tar.zst`,
  generation: gen,
  format: 'tar.zst',
  sizeBytes: o?.sizeBytes ?? 128,
  archivedAt: o?.archivedAt ?? BACKUP_TEST_NOW
});
export const makeBackupDoc = (
  o: Partial<SandboxInstanceDTO> = {},
  st?: Partial<NonNullable<SandboxInstanceDTO['storage']>>
): SandboxInstanceDTO => ({
  _id: '68ad85a7463006c963799a01',
  provider: 'opensandbox',
  sandboxId: 'sb-1',
  instanceId: 'remote-1',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  userId: 'user-1',
  teamId: 'team-1',
  status: 'running',
  lastActiveAt: new Date('2026-07-01T10:30:00.000Z'),
  storage: {
    volumes: [{ name: 'workspace', claimName: 'claim-sb-1', mountPath: '/home/sandbox' }],
    mountPath: '/home/sandbox',
    ...st
  },
  ...o
});
export const mockSandboxRepoContainer = async (
  orig: <T = unknown>() => Promise<T>,
  overrides: Partial<SandboxInstanceRepository>
) =>
  createDalRepoContainerMock({
    actual: await orig<typeof import('@fastgpt/dal/db/container')>(),
    tokenName: 'SandboxInstanceRepository',
    overrides
  });
export const setupCommonBackupMocks = (
  m: Record<string, unknown>,
  opts: { defaultArchive: SandboxArchiveInfoType; onSandboxSignal?: (signal: AbortSignal) => void }
) => {
  global.systemInstanceConfig = createDefaultInstanceConfig();
  Object.assign(getTestInstanceConfig().subservice.agentSandbox.common, {
    lifecycleConcurrency: 2,
    suspendMinutes: 60
  });
  const noop = async () => undefined;
  const get = (k: string) => (isMock(m[k]) ? m[k] : undefined);
  get('withKeyLease')?.mockImplementation(async (o: WithLeaseOptions<unknown>) =>
    o.fn({ signal: new AbortController().signal, assertValid: vi.fn() })
  );
  get('withSandboxLease')?.mockImplementation(async ({ fn }) => {
    const signal = new AbortController().signal;
    opts.onSandboxSignal?.(signal);
    return fn({ signal, assertValid: vi.fn() });
  });
  const resolved: Record<string, unknown> = {
    disconnectSandbox: undefined,
    promoteUploadedArchiveTx: undefined,
    stopSandboxResource: undefined,
    stopSandboxResources: undefined,
    checkSessionVolumeExists: true,
    createAndUploadWorkspaceArchive: opts.defaultArchive,
    findArchiveCandidates: { items: [] },
    archiveSandboxResourceWithinLease: { status: 'success' },
    stopSandboxResourceWithinLease: null
  };
  for (const [k, v] of Object.entries(resolved)) get(k)?.mockResolvedValue(v);
  get('recordBackupFailure')?.mockImplementation(async (p) =>
    makeBackupDoc(
      { sandboxId: p.sandboxId },
      { backupState: { consecutiveBackupFailures: p.consecutiveBackupFailures } }
    )
  );
  get('createRuntimeOpenSandboxClient')?.mockReturnValue({
    connectRunning: vi.fn(noop),
    close: vi.fn(noop)
  });
  get('createOpenSandboxResourceClient')?.mockReturnValue({
    getInfo: vi.fn(async () => ({ id: 'remote-1', status: { state: 'Running' } })),
    close: vi.fn(noop)
  });
};
export const runWithMockOceanBaseDialect = async (fn: () => Promise<void>) => {
  const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
  await closeDbRuntime();
  configureDbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
    oceanBaseExecutorResolver: () => db
  });
  try {
    await fn();
  } finally {
    await closeDbRuntime();
    configureDbRuntime({ dialect: 'mongo', mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt' });
  }
};
export const mockTxModule = () => ({
  resolveTransactionDialect: vi.fn(() => 'mongo'),
  runInTransaction: vi.fn(async (fn: (tx: { __mockTx: true }) => Promise<unknown>) =>
    fn({ __mockTx: true })
  )
});
export const mockLeaseCacheModule = async (orig: <T = unknown>() => Promise<T>, fn: AnyMock) => ({
  ...(await orig<object>()),
  LeaseCache: class {
    withLease = fn;
  }
});
const REPO_KEYS =
  'findBySandboxId findArchiveCandidates findRunningBackupCandidates findStoppedBackupCandidates commitRunningBackup recordBackupFailure claimOperation advanceOperation completeOperation markOperationFailed touchOperationHeartbeat'.split(
    ' '
  );
export const bindBackupRepoOverrides = (
  target: Partial<SandboxInstanceRepository>,
  src: Record<string, unknown>
) => {
  for (const k of REPO_KEYS) if (k in src) Object.assign(target, { [k]: src[k] });
};
