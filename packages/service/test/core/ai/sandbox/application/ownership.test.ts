import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SandboxInstanceDTO,
  SandboxInstanceRepository
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const sandboxRepoOverrides = vi.hoisted(
  (): Partial<Pick<SandboxInstanceRepository, 'findBySource' | 'backfillTeamId'>> => ({})
);

const mocks = vi.hoisted(() => ({
  resolveSandboxSourceTeamId: vi.fn<() => Promise<string | undefined>>(),
  findBySource: vi.fn<SandboxInstanceRepository['findBySource']>(),
  backfillTeamId: vi.fn<SandboxInstanceRepository['backfillTeamId']>()
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/sourceGuard', () => ({
  resolveSandboxSourceTeamId: mocks.resolveSandboxSourceTeamId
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

import { ensureSandboxTeamOwnership } from '@fastgpt/service/core/ai/sandbox/application/ownership';

const identity = {
  sandboxId: 'sandbox-1',
  sourceType: ChatSourceTypeEnum.app as const,
  sourceId: 'app-1',
  userId: 'user-1'
};
const instance: SandboxInstanceDTO = {
  _id: '68ad85a7463006c963799a01',
  ...identity,
  provider: 'opensandbox',
  status: 'archived',
  lastActiveAt: new Date('2026-01-01T00:00:00.000Z')
};

describe('ensureSandboxTeamOwnership', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.findBySource = mocks.findBySource;
    sandboxRepoOverrides.backfillTeamId = mocks.backfillTeamId;
    mocks.resolveSandboxSourceTeamId.mockResolvedValue('team-1');
    mocks.findBySource.mockResolvedValue(null);
    mocks.backfillTeamId.mockResolvedValue(true);
  });

  it('resolves ownership for a new instance without persisting a record', async () => {
    await expect(ensureSandboxTeamOwnership(identity)).resolves.toMatchObject({ teamId: 'team-1' });
    expect(mocks.resolveSandboxSourceTeamId).toHaveBeenCalledWith(identity);
    expect(mocks.backfillTeamId).not.toHaveBeenCalled();
  });

  it('preserves matching existing ownership', async () => {
    mocks.findBySource.mockResolvedValue({ ...instance, teamId: 'team-1' });
    await expect(ensureSandboxTeamOwnership(identity)).resolves.toMatchObject({ teamId: 'team-1' });
    expect(mocks.backfillTeamId).not.toHaveBeenCalled();
  });

  it('backfills missing ownership', async () => {
    mocks.findBySource.mockResolvedValue(instance);
    await expect(ensureSandboxTeamOwnership(identity)).resolves.toMatchObject({ teamId: 'team-1' });
    expect(mocks.backfillTeamId).toHaveBeenCalledWith({
      sandboxId: identity.sandboxId,
      teamId: 'team-1'
    });
  });

  it('rejects missing source ownership or identity/team conflict', async () => {
    mocks.resolveSandboxSourceTeamId.mockResolvedValueOnce(undefined);
    await expect(ensureSandboxTeamOwnership(identity)).rejects.toThrow(
      'Sandbox source has no teamId'
    );

    mocks.findBySource.mockResolvedValueOnce({
      ...instance,
      sandboxId: 'other-sandbox'
    });
    await expect(ensureSandboxTeamOwnership(identity)).rejects.toThrow(
      'Sandbox identity does not match'
    );

    mocks.findBySource.mockResolvedValueOnce({
      ...instance,
      teamId: 'other-team'
    });
    await expect(ensureSandboxTeamOwnership(identity)).rejects.toThrow(
      'Sandbox team ownership mismatch'
    );
  });

  it('accepts verified concurrent backfill and rejects unconfirmed backfill', async () => {
    // 并发写入已持久化完成：再次确认命中
    mocks.findBySource
      .mockResolvedValueOnce(instance)
      .mockResolvedValueOnce({ ...instance, teamId: 'team-1' });
    mocks.backfillTeamId.mockResolvedValueOnce(false);
    await expect(ensureSandboxTeamOwnership(identity)).resolves.toMatchObject({ teamId: 'team-1' });

    // 并发未确认或归属不符：拒绝激活
    mocks.findBySource
      .mockResolvedValueOnce(instance)
      .mockResolvedValueOnce({ ...instance, teamId: 'other-team' });
    mocks.backfillTeamId.mockResolvedValueOnce(false);
    await expect(ensureSandboxTeamOwnership(identity)).rejects.toThrow(
      'Sandbox team ownership was not persisted'
    );
  });
});
