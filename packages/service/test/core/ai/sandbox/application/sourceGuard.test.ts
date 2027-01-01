import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

import type { AgentSkillRepository } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const agentSkillRepoOverrides = vi.hoisted(
  (): Partial<Pick<AgentSkillRepository, 'findActiveTeamScopeById' | 'findDeletedIdsByIds'>> => ({})
);
const appRepoOverrides = vi.hoisted(
  (): Partial<Pick<AppRepository, 'findActiveTeamScopeById' | 'existsDeletedById'>> => ({})
);

const mocks = vi.hoisted(() => ({
  appExistsDeleted: vi.fn<AppRepository['existsDeletedById']>(),
  appFindActiveScope: vi.fn<AppRepository['findActiveTeamScopeById']>(),
  skillFindDeletedIds: vi.fn<AgentSkillRepository['findDeletedIdsByIds']>(),
  skillFindActiveScope: vi.fn<AgentSkillRepository['findActiveTeamScopeById']>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withAppMock = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withAppMock,
    tokenName: 'AgentSkillRepository',
    overrides: agentSkillRepoOverrides
  });
});

import {
  assertSandboxSourceActive,
  assertSandboxSourceDeleted,
  isSandboxSourceMissingError,
  resolveSandboxSourceTeamId,
  SandboxSourceMissingError
} from '@fastgpt/service/core/ai/sandbox/application/sourceGuard';

describe('sandbox source guards', () => {
  beforeEach(() => {
    resetDalRepoOverrides(appRepoOverrides);
    resetDalRepoOverrides(agentSkillRepoOverrides);
    appRepoOverrides.findActiveTeamScopeById = mocks.appFindActiveScope;
    appRepoOverrides.existsDeletedById = mocks.appExistsDeleted;
    agentSkillRepoOverrides.findActiveTeamScopeById = mocks.skillFindActiveScope;
    agentSkillRepoOverrides.findDeletedIdsByIds = mocks.skillFindDeletedIds;
    mocks.appExistsDeleted.mockReset();
    mocks.appFindActiveScope.mockReset();
    mocks.skillFindDeletedIds.mockReset();
    mocks.skillFindActiveScope.mockReset();
  });

  it('uses deleteTime as the active and deleted source fence', async () => {
    mocks.appFindActiveScope.mockResolvedValueOnce({ _id: 'app-1', teamId: 'team-1' });
    mocks.skillFindActiveScope.mockResolvedValueOnce({
      _id: 'skill-1',
      teamId: 'team-1',
      parentId: null
    });
    mocks.appExistsDeleted.mockResolvedValueOnce(true);
    mocks.skillFindDeletedIds.mockResolvedValueOnce(['skill-1']);

    await assertSandboxSourceActive({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' });
    await assertSandboxSourceActive({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill-1'
    });
    await assertSandboxSourceDeleted({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1'
    });
    await assertSandboxSourceDeleted({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill-1'
    });

    expect(mocks.appFindActiveScope).toHaveBeenCalledWith({ id: 'app-1' });
    expect(mocks.skillFindActiveScope).toHaveBeenCalledWith({ id: 'skill-1' });
    expect(mocks.appExistsDeleted).toHaveBeenCalledWith({ id: 'app-1' });
    expect(mocks.skillFindDeletedIds).toHaveBeenCalledWith({ ids: ['skill-1'] });
  });

  it('resolves the team id from the same existing-source projection read', async () => {
    mocks.appFindActiveScope.mockResolvedValueOnce({ _id: 'app-1', teamId: 'team-app' });
    mocks.skillFindActiveScope.mockResolvedValueOnce({
      _id: 'skill-1',
      teamId: 'team-skill',
      parentId: null
    });

    await expect(
      resolveSandboxSourceTeamId({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' })
    ).resolves.toBe('team-app');
    await expect(
      resolveSandboxSourceTeamId({ sourceType: ChatSourceTypeEnum.skillEdit, sourceId: 'skill-1' })
    ).resolves.toBe('team-skill');
  });

  it('returns undefined when the source exists without a team id', async () => {
    mocks.appFindActiveScope.mockResolvedValue({ _id: 'app-1', teamId: undefined });

    await expect(
      resolveSandboxSourceTeamId({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' })
    ).resolves.toBeUndefined();
    await expect(
      assertSandboxSourceActive({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' })
    ).resolves.toBeUndefined();
  });

  it('rejects sources outside the requested fence', async () => {
    mocks.appFindActiveScope.mockResolvedValueOnce(null);
    mocks.skillFindActiveScope.mockResolvedValueOnce(null);
    mocks.skillFindDeletedIds.mockResolvedValueOnce([]);

    await expect(
      assertSandboxSourceActive({ sourceType: ChatSourceTypeEnum.app, sourceId: 'deleted-app' })
    ).rejects.toThrow('Sandbox source is missing or deleted');
    await expect(
      resolveSandboxSourceTeamId({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: 'deleted-skill'
      })
    ).rejects.toThrow('Sandbox source is missing or deleted');
    await expect(
      assertSandboxSourceDeleted({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: 'deleted-skill'
      })
    ).rejects.toThrow('Sandbox source is not marked for deletion');
  });

  it('identifies native and cross-chunk SandboxSourceMissingError while rejecting non-Error values', async () => {
    mocks.appFindActiveScope.mockResolvedValueOnce(null);

    const missingErr = await assertSandboxSourceActive({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'deleted-app'
    }).catch((err: unknown) => err);

    expect(missingErr).toBeInstanceOf(SandboxSourceMissingError);
    expect(isSandboxSourceMissingError(missingErr)).toBe(true);

    const crossChunkErr = Object.assign(
      new Error('Sandbox source is missing or deleted: app/deleted-app'),
      {
        [Symbol.for('fastgpt.SandboxSourceMissingError')]: true
      }
    );
    expect(isSandboxSourceMissingError(crossChunkErr)).toBe(true);

    // 仅展开保留 Symbol 标记但丢失 Error 原型的普通对象、普通 Error 与原始值均不得通过守卫
    expect(
      isSandboxSourceMissingError(
        missingErr instanceof SandboxSourceMissingError ? { ...missingErr } : {}
      )
    ).toBe(false);
    expect(isSandboxSourceMissingError(new Error('Sandbox source is missing or deleted'))).toBe(
      false
    );
    expect(isSandboxSourceMissingError(null)).toBe(false);
    expect(isSandboxSourceMissingError('SandboxSourceMissingError')).toBe(false);
  });
});
