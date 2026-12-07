import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import {
  SystemPluginToolTagReadSchema,
  type SystemPluginToolTagRepository
} from '@fastgpt/dal/db/repos/systemPluginToolTag/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  getLocale: vi.fn(),
  getInstance: vi.fn(),
  getSystemToolList: vi.fn(),
  listAllTags: vi.fn<SystemPluginToolTagRepository['listAll']>()
}));

const { tagRepoOverrides } = vi.hoisted(
  (): {
    tagRepoOverrides: Partial<Pick<SystemPluginToolTagRepository, 'listAll'>>;
  } => ({ tagRepoOverrides: {} })
);

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: mocks.getLocale
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: mocks.getInstance
  }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'SystemPluginToolTagRepository',
    overrides: tagRepoOverrides
  });
});

import { handler } from '@/pages/api/core/plugin/admin/tool/list';

describe('admin system tool list handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSystemAdmin.mockResolvedValue(undefined);
    mocks.getLocale.mockReturnValue('zh-CN');
    mocks.getInstance.mockReturnValue({
      getSystemToolList: mocks.getSystemToolList
    });
    mocks.listAllTags.mockResolvedValue([
      {
        _id: createEntityId(),
        tagId: 'search',
        tagName: {
          en: 'Search',
          'zh-CN': '搜索'
        },
        tagOrder: 0,
        isSystem: true
      },
      {
        _id: createEntityId(),
        tagId: 'unused',
        tagName: {
          en: 'Unused',
          'zh-CN': '未使用'
        },
        tagOrder: 1,
        isSystem: true
      }
    ]);
    tagRepoOverrides.listAll = mocks.listAllTags;
  });

  afterEach(() => {
    resetDalRepoOverrides(tagRepoOverrides);
  });

  it('returns admin tools with etag and localized tags', async () => {
    mocks.getSystemToolList.mockResolvedValueOnce([
      {
        id: 'systemTool-web-search',
        version: '1.2.3',
        etag: 'etag-1',
        status: 'Normal',
        source: 'system',
        isToolSet: false,
        avatar: 'search.svg',
        name: '联网搜索',
        intro: '搜索网页内容',
        author: 'FastGPT',
        tags: ['search'],
        currentCost: 0,
        systemKeyCost: 0,
        hasTokenFee: false,
        hasSystemSecret: false,
        systemSecretStatus: SystemToolSystemSecretStatusEnum.none
      }
    ]);

    const result = await handler(
      {
        query: {}
      } as ApiRequestProps<Record<string, never>, Record<string, never>>,
      {} as ApiResponseType<any>
    );

    expect(mocks.authSystemAdmin).toHaveBeenCalledTimes(1);
    expect(mocks.getSystemToolList).toHaveBeenCalledWith({
      sources: ['system'],
      includeDisabled: true,
      lang: 'zh-CN'
    });
    expect(result).toEqual([
      {
        id: 'systemTool-web-search',
        version: '1.2.3',
        etag: 'etag-1',
        status: 'Normal',
        isToolSet: false,
        avatar: 'search.svg',
        name: '联网搜索',
        intro: '搜索网页内容',
        author: 'FastGPT',
        tags: ['搜索'],
        currentCost: 0,
        systemKeyCost: 0,
        hasTokenFee: false,
        systemSecretStatus: SystemToolSystemSecretStatusEnum.none
      }
    ]);
  });

  it('returns system key column status from repo list item', async () => {
    mocks.getSystemToolList.mockResolvedValueOnce([
      {
        id: 'systemTool-web-search',
        version: '1.2.3',
        etag: 'etag-1',
        status: 'Normal',
        source: 'system',
        isToolSet: false,
        avatar: 'search.svg',
        name: '联网搜索',
        intro: '搜索网页内容',
        author: 'FastGPT',
        tags: ['search'],
        currentCost: 0,
        systemKeyCost: 0,
        hasTokenFee: false,
        hasSystemSecret: true,
        systemSecretStatus: SystemToolSystemSecretStatusEnum.configured
      }
    ]);

    const result = await handler(
      {
        query: {}
      } as ApiRequestProps<Record<string, never>, Record<string, never>>,
      {} as ApiResponseType<any>
    );

    expect(result[0]).toMatchObject({
      systemSecretStatus: SystemToolSystemSecretStatusEnum.configured
    });
  });

  it('falls back to English tag display in zh-CN when persisted historical tag omits zh-CN, honors explicit empty zh-CN, and falls back when optional locale is null', async () => {
    const enOnlyTag = SystemPluginToolTagReadSchema.parse({
      _id: createEntityId(),
      tagId: 'en-only-search',
      tagName: { en: 'Search' },
      tagOrder: 0,
      isSystem: true
    });
    const explicitEmptyZhTag = SystemPluginToolTagReadSchema.parse({
      _id: createEntityId(),
      tagId: 'explicit-empty-zh',
      tagName: { en: 'Search', 'zh-CN': '' },
      tagOrder: 1,
      isSystem: true
    });
    const nullKoTag = SystemPluginToolTagReadSchema.parse({
      _id: createEntityId(),
      tagId: 'null-ko-locale',
      tagName: { en: 'Tools', 'zh-CN': '工具', 'ko-KR': null },
      tagOrder: 2,
      isSystem: true
    });
    const toolItem = {
      id: 'systemTool-web-search',
      version: '1.2.3',
      etag: 'etag-1',
      status: 'Normal',
      source: 'system',
      isToolSet: false,
      avatar: 'search.svg',
      name: '联网搜索',
      intro: '搜索网页内容',
      author: 'FastGPT',
      tags: ['en-only-search', 'explicit-empty-zh', 'null-ko-locale'],
      currentCost: 0,
      systemKeyCost: 0,
      hasTokenFee: false,
      hasSystemSecret: false,
      systemSecretStatus: SystemToolSystemSecretStatusEnum.none
    };

    mocks.listAllTags.mockResolvedValueOnce([enOnlyTag, explicitEmptyZhTag, nullKoTag]);
    mocks.getSystemToolList.mockResolvedValueOnce([toolItem]);
    const zhCnResult = await handler(
      { query: {} } as ApiRequestProps<Record<string, never>, Record<string, never>>,
      {} as ApiResponseType<any>
    );
    expect(zhCnResult[0]?.tags).toEqual(['Search', '', '工具']);

    mocks.getLocale.mockReturnValueOnce('ko-KR');
    mocks.listAllTags.mockResolvedValueOnce([enOnlyTag, explicitEmptyZhTag, nullKoTag]);
    mocks.getSystemToolList.mockResolvedValueOnce([toolItem]);
    const koResult = await handler(
      { query: {} } as ApiRequestProps<Record<string, never>, Record<string, never>>,
      {} as ApiResponseType<any>
    );
    expect(koResult[0]?.tags).toEqual(['Search', 'Search', 'Tools']);
  });
});
