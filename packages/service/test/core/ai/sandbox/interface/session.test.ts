import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<Pick<SandboxInstanceRepository, 'existsBySandboxId' | 'touchRunning'>> => ({})
);

const mocks = vi.hoisted(() => ({
  existsBySandboxId: vi.fn<SandboxInstanceRepository['existsBySandboxId']>(),
  assertSandboxSourceActive: vi.fn<() => Promise<void>>(),
  touchRunning: vi.fn<SandboxInstanceRepository['touchRunning']>(),
  enqueueSandboxDiskCheck: vi.fn<() => void>()
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/diskCheck', () => ({
  enqueueSandboxDiskCheck: mocks.enqueueSandboxDiskCheck
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/sourceGuard', () => ({
  assertSandboxSourceActive: mocks.assertSandboxSourceActive
}));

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

import {
  checkSandboxSessionExist,
  keepaliveSandboxSession
} from '@fastgpt/service/core/ai/sandbox/interface/session';

const query = {
  sandboxId: 'sandbox-1',
  sourceType: ChatSourceTypeEnum.app as const,
  sourceId: 'app-1',
  userId: 'user-1',
  chatId: 'chat-1'
};

describe('sandbox session interface', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.existsBySandboxId = mocks.existsBySandboxId;
    sandboxRepoOverrides.touchRunning = mocks.touchRunning;
    mocks.existsBySandboxId.mockResolvedValue(true);
    mocks.assertSandboxSourceActive.mockResolvedValue(undefined);
    mocks.touchRunning.mockResolvedValue({
      _id: '68ad85a7463006c963799a01',
      provider: 'opensandbox',
      sandboxId: query.sandboxId,
      sourceType: query.sourceType,
      sourceId: query.sourceId,
      userId: query.userId,
      status: 'running',
      lastActiveAt: new Date('2026-01-01T00:00:00.000Z'),
      storage: {
        volumes: [{ name: 'workspace', claimName: 'claim-1', mountPath: '/home/sandbox' }]
      }
    });
  });

  it('checks local session existence without touching runtime active timestamp', async () => {
    await expect(checkSandboxSessionExist(query)).resolves.toBe(true);

    expect(mocks.existsBySandboxId).toHaveBeenCalledWith({
      sandboxId: query.sandboxId
    });
    expect(mocks.touchRunning).not.toHaveBeenCalled();
  });

  it('refreshes lastActiveAt in Mongo and enqueues async disk check without opening remote connections', async () => {
    await expect(keepaliveSandboxSession(query)).resolves.toBeUndefined();

    expect(mocks.assertSandboxSourceActive).toHaveBeenCalledWith({
      sourceType: query.sourceType,
      sourceId: query.sourceId
    });
    expect(mocks.touchRunning).toHaveBeenCalledWith({
      sandboxId: query.sandboxId,
      sourceType: query.sourceType,
      sourceId: query.sourceId,
      userId: query.userId
    });
    expect(mocks.enqueueSandboxDiskCheck).toHaveBeenCalledWith({
      sandboxId: query.sandboxId,
      workspaceClaimName: 'claim-1',
      sourceType: query.sourceType
    });
  });

  it('returns cleanly as a no-op when the sandbox record is not running (stopped/archived)', async () => {
    mocks.touchRunning.mockResolvedValueOnce(null);

    await expect(keepaliveSandboxSession(query)).resolves.toBeUndefined();
    expect(mocks.enqueueSandboxDiskCheck).not.toHaveBeenCalled();
  });

  it('propagates missing source and database errors', async () => {
    mocks.assertSandboxSourceActive.mockRejectedValueOnce(new Error('source deleted'));

    await expect(keepaliveSandboxSession(query)).rejects.toThrow('source deleted');
    expect(mocks.touchRunning).not.toHaveBeenCalled();
    expect(mocks.enqueueSandboxDiskCheck).not.toHaveBeenCalled();
  });
});
