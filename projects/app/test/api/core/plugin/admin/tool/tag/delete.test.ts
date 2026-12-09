import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import type { SystemPluginToolRepository } from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn()
}));

const { systemToolOverrides } = vi.hoisted(
  (): {
    systemToolOverrides: Partial<Pick<SystemPluginToolRepository, 'removeTagFromAll'>>;
  } => ({ systemToolOverrides: {} })
);

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SystemPluginToolRepository',
    overrides: systemToolOverrides
  });
});

import { handler } from '@/pages/api/core/plugin/admin/tool/tag/delete';

describe('admin plugin tool tag delete handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    resetDalRepoOverrides(systemToolOverrides);
    await connectionMongo.connection.db
      ?.collection('system_plugin_tool_tags')
      .deleteMany({ tagId: { $regex: '^test-del-tag-' } });
    await connectionMongo.connection.db
      ?.collection('system_plugin_tools')
      .deleteMany({ pluginId: { $regex: '^systemTool-del-tag-' } });
  });

  it('rejects when tag does not exist', async () => {
    await expect(
      handler({
        query: { tagId: 'test-del-tag-missing' }
      } as ApiRequestProps<Record<string, never>, { tagId: string }>)
    ).rejects.toBe('Tag not found');
  });

  it('deletes the tag and removes it from referencing tools in one shared transaction', async () => {
    const tagRepo = injectRepo(SystemPluginToolTagRepoToken);
    const toolRepo = injectRepo(SystemPluginToolRepoToken);

    await tagRepo.create({
      data: { tagId: 'test-del-tag-ok', tagName: 'Delete Me', tagOrder: 0 }
    });
    await toolRepo.create({
      data: {
        pluginId: 'systemTool-del-tag-ok',
        customConfig: { tags: ['test-del-tag-ok', 'keep-tag'] }
      }
    });

    await handler({
      query: { tagId: 'test-del-tag-ok' }
    } as ApiRequestProps<Record<string, never>, { tagId: string }>);

    expect((await tagRepo.listAll()).some((t) => t.tagId === 'test-del-tag-ok')).toBe(false);
    expect(
      (await toolRepo.findByPluginId({ pluginId: 'systemTool-del-tag-ok' }))?.customConfig?.tags
    ).toEqual(['keep-tag']);
  });

  it('rolls back tag deletion when removing tag references from system tools fails', async () => {
    const tagRepo = injectRepo(SystemPluginToolTagRepoToken);
    const toolRepo = injectRepo(SystemPluginToolRepoToken);

    await tagRepo.create({
      data: { tagId: 'test-del-tag-rb', tagName: 'Rollback Me', tagOrder: 0 }
    });
    await toolRepo.create({
      data: {
        pluginId: 'systemTool-del-tag-rb',
        customConfig: { tags: ['test-del-tag-rb'] }
      }
    });

    systemToolOverrides.removeTagFromAll = vi.fn<SystemPluginToolRepository['removeTagFromAll']>(
      async () => {
        throw new Error('simulated removeTagFromAll failure');
      }
    );

    await expect(
      handler({
        query: { tagId: 'test-del-tag-rb' }
      } as ApiRequestProps<Record<string, never>, { tagId: string }>)
    ).rejects.toThrow('simulated removeTagFromAll failure');

    expect((await tagRepo.listAll()).some((t) => t.tagId === 'test-del-tag-rb')).toBe(true);
    expect(
      (await toolRepo.findByPluginId({ pluginId: 'systemTool-del-tag-rb' }))?.customConfig?.tags
    ).toEqual(['test-del-tag-rb']);
  });
});
