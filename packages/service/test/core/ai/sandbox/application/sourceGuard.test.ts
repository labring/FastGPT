import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

import type { AgentSkillRepository } from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const agentSkillRepoOverrides = vi.hoisted(
  (): Partial<Pick<AgentSkillRepository, 'findActiveTeamScopeById' | 'findDeletedIdsByIds'>> => ({})
);

const mocks = vi.hoisted(() => ({
  appExists: vi.fn(),
  appFindOne: vi.fn(),
  skillFindDeletedIds: vi.fn<AgentSkillRepository['findDeletedIdsByIds']>(),
  skillFindActiveScope: vi.fn<AgentSkillRepository['findActiveTeamScopeById']>()
}));

vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: { exists: mocks.appExists, findOne: mocks.appFindOne }
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AgentSkillRepository',
    overrides: agentSkillRepoOverrides
  });
});

import {
  assertSandboxSourceActive,
  assertSandboxSourceDeleted,
  resolveSandboxSourceTeamId
} from '@fastgpt/service/core/ai/sandbox/application/sourceGuard';

const docResult = (doc: unknown) => ({ lean: async () => doc });

describe('sandbox source guards', () => {
  beforeEach(() => {
    resetDalRepoOverrides(agentSkillRepoOverrides);
    agentSkillRepoOverrides.findActiveTeamScopeById = mocks.skillFindActiveScope;
    agentSkillRepoOverrides.findDeletedIdsByIds = mocks.skillFindDeletedIds;
    mocks.appExists.mockReset();
    mocks.appFindOne.mockReset();
    mocks.skillFindDeletedIds.mockReset();
    mocks.skillFindActiveScope.mockReset();
  });

  it('uses deleteTime as the active and deleted source fence', async () => {
    mocks.appFindOne.mockReturnValueOnce(docResult({ teamId: 'team-1' }));
    mocks.skillFindActiveScope.mockResolvedValueOnce({
      _id: 'skill-1',
      teamId: 'team-1',
      parentId: null
    });
    mocks.appExists.mockResolvedValueOnce({ _id: 'app-1' });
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

    expect(mocks.appFindOne).toHaveBeenCalledWith(
      { _id: 'app-1', deleteTime: null },
      { teamId: 1 }
    );
    expect(mocks.skillFindActiveScope).toHaveBeenCalledWith({ id: 'skill-1' });
    expect(mocks.appExists).toHaveBeenCalledWith({
      _id: 'app-1',
      deleteTime: { $ne: null }
    });
    expect(mocks.skillFindDeletedIds).toHaveBeenCalledWith({ ids: ['skill-1'] });
  });

  it('resolves the team id from the same existing-source projection read', async () => {
    mocks.appFindOne.mockReturnValueOnce(docResult({ teamId: 'team-app' }));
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
    mocks.appFindOne.mockReturnValue(docResult({}));

    await expect(
      resolveSandboxSourceTeamId({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' })
    ).resolves.toBeUndefined();
    await expect(
      assertSandboxSourceActive({ sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1' })
    ).resolves.toBeUndefined();
  });

  it('rejects sources outside the requested fence', async () => {
    mocks.appFindOne.mockReturnValueOnce(docResult(null));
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
});
