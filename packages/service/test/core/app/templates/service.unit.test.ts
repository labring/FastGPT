import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoToken } from '@fastgpt/dal/db/container';
import { DbBoundedDeleteBudgetError } from '@fastgpt/dal/db/errors';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import type {
  AppTemplateMetaRecord,
  AppTemplateRecord,
  AppTemplateRepository
} from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import { AppTemplateTypeRepoToken } from '@fastgpt/dal/db/repos/appTemplateType/repo';
import type { AppTemplateTypeRepository } from '@fastgpt/dal/db/repos/appTemplateType/repo.type';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';

const mocks = vi.hoisted(() => ({
  refreshAvatar: vi.fn<(...args: unknown[]) => Promise<void>>(),
  deleteAvatar: vi.fn<(...args: unknown[]) => Promise<void>>(),
  listWorkflows: vi.fn<() => Promise<unknown[]>>(),
  cacheRefresh: vi.fn<(...args: unknown[]) => Promise<number>>(),
  loggerWarn: vi.fn<(...args: unknown[]) => void>()
}));

vi.mock('@fastgpt/service/common/s3/sources/avatar', () => ({
  getS3AvatarSource: () => ({
    refreshAvatar: mocks.refreshAvatar,
    deleteAvatar: mocks.deleteAvatar
  })
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: { listWorkflows: mocks.listWorkflows }
}));

vi.mock('@fastgpt/dal/redis/caches', () => ({
  systemVersionCache: {
    getOrInitialize: vi.fn(async () => 'v1'),
    refresh: mocks.cacheRefresh
  }
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      warn: mocks.loggerWarn,
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    })
  };
});

import { AppTemplateData } from '@fastgpt/service/core/app/templates/service';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';

const createMockSession = () => {
  let registeredCount = 0;
  const callbacks: Array<() => Promise<void> | void> = [];
  const managed = createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: undefined,
    onAfterCommit: (cb) => {
      registeredCount += 1;
      callbacks.push(cb);
    }
  });
  return {
    session: managed.session,
    flushAfterCommit: async () => {
      managed.dispose('committed');
      for (const cb of callbacks.splice(0, callbacks.length)) {
        await cb();
      }
    },
    callbackCount: () => registeredCount
  };
};

const createRepoStubs = () => {
  const appTemplateRepo: AppTemplateRepository = {
    listAll: vi.fn<AppTemplateRepository['listAll']>(async () => []),
    listTemplateIds: vi.fn<AppTemplateRepository['listTemplateIds']>(async () => []),
    countByTag: vi.fn<AppTemplateRepository['countByTag']>(async () => ({
      templateCount: 0,
      tagCount: 0
    })),
    findByTemplateId: vi.fn<AppTemplateRepository['findByTemplateId']>(async () => null),
    findMetaByTemplateId: vi.fn<AppTemplateRepository['findMetaByTemplateId']>(async () => null),
    create: vi.fn<AppTemplateRepository['create']>(
      async (input): Promise<AppTemplateRecord> => ({
        _id: '000000000000000000000001',
        templateId: input.templateId,
        name: input.name,
        type: input.type,
        tags: input.tags,
        workflow: { nodes: [], edges: [] }
      })
    ),
    upsertByTemplateId: vi.fn<AppTemplateRepository['upsertByTemplateId']>(
      async (input): Promise<AppTemplateMetaRecord | null> => ({
        _id: '000000000000000000000001',
        templateId: input.templateId,
        name: input.name ?? 'Previous Name',
        avatar: '/old-avatar.png'
      })
    ),
    updateOrders: vi.fn<AppTemplateRepository['updateOrders']>(async () => undefined),
    updateQuickTemplateFlags: vi.fn<AppTemplateRepository['updateQuickTemplateFlags']>(
      async () => undefined
    ),
    deleteByTemplateId: vi.fn<AppTemplateRepository['deleteByTemplateId']>(
      async (input): Promise<AppTemplateMetaRecord | null> => ({
        _id: '000000000000000000000001',
        templateId: input.templateId,
        avatar: '/old-avatar.png'
      })
    ),
    deleteByTag: vi.fn<AppTemplateRepository['deleteByTag']>(async () => 1)
  };

  const appTemplateTypeRepo: AppTemplateTypeRepository = {
    list: vi.fn<AppTemplateTypeRepository['list']>(async () => []),
    findByTypeId: vi.fn<AppTemplateTypeRepository['findByTypeId']>(async () => null),
    upsert: vi.fn<AppTemplateTypeRepository['upsert']>(async () => ({
      _id: '000000000000000000000002',
      typeId: 't1',
      typeName: 'Type 1',
      typeOrder: 0
    })),
    updateOrders: vi.fn<AppTemplateTypeRepository['updateOrders']>(async () => undefined),
    deleteByTypeId: vi.fn<AppTemplateTypeRepository['deleteByTypeId']>(async () => 1)
  };

  return { appTemplateRepo, appTemplateTypeRepo };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.refreshAvatar.mockResolvedValue(undefined);
  mocks.deleteAvatar.mockResolvedValue(undefined);
  mocks.listWorkflows.mockResolvedValue([]);
  mocks.cacheRefresh.mockResolvedValue(2);
});

describe('AppTemplateData constructor DI & afterCommit unit behavior', () => {
  it('commits self-managed create tx and triggers refreshVersion only after commit', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    let capturedRepos: readonly RepoToken<object>[] = [];
    const { session, flushAfterCommit } = createMockSession();

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn, repos) => {
        capturedRepos = repos;
        await fn(session);
        expect(mocks.cacheRefresh).not.toHaveBeenCalled();
        await flushAfterCommit();
      }
    });

    await data.create({
      name: 'Commercial A',
      intro: 'intro',
      avatar: '/avatar.png',
      tags: ['agent'],
      type: AppTypeEnum.workflow,
      isActive: true,
      workflow: { nodes: [], edges: [] }
    });

    expect(capturedRepos).toEqual([AppTemplateRepoToken, S3TtlRepoToken]);
    expect(appTemplateRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: expect.stringMatching(/^commercial-/),
        tx: session
      })
    );
    expect(mocks.refreshAvatar).toHaveBeenCalledTimes(1);
    expect(mocks.cacheRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not refresh cache when transaction throws and rolls back', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    const { session, flushAfterCommit } = createMockSession();
    mocks.refreshAvatar.mockRejectedValueOnce(new Error('s3 fail'));

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn) => {
        try {
          await fn(session);
        } catch (err) {
          throw err;
        }
        await flushAfterCommit();
      }
    });

    await expect(
      data.create({
        name: 'Rollback template',
        intro: '',
        avatar: '/broken.png',
        tags: [],
        type: AppTypeEnum.workflow,
        workflow: { nodes: [], edges: [] }
      })
    ).rejects.toThrow('s3 fail');
    expect(mocks.cacheRefresh).not.toHaveBeenCalled();
  });

  it('logs warning instead of failing save when afterCommit cache refresh throws', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    const { session, flushAfterCommit } = createMockSession();
    mocks.cacheRefresh.mockRejectedValueOnce(new Error('redis down'));

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn) => {
        await fn(session);
        await flushAfterCommit();
      }
    });

    await expect(data.delete('commercial-1')).resolves.toEqual({ name: undefined });
    expect(appTemplateRepo.deleteByTemplateId).toHaveBeenCalledWith({
      templateId: 'commercial-1',
      tx: session
    });
    expect(mocks.loggerWarn).toHaveBeenCalledTimes(1);
  });

  it('registers afterCommit on outer tx without opening an inner transaction', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    const runTx =
      vi.fn<
        (fn: (tx: DbSession) => Promise<void>, repos: readonly RepoToken<object>[]) => Promise<void>
      >();
    const { session, flushAfterCommit, callbackCount } = createMockSession();

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx
    });

    await data.deleteType('category-a', session);

    expect(runTx).not.toHaveBeenCalled();
    expect(appTemplateTypeRepo.deleteByTypeId).toHaveBeenCalledWith({
      typeId: 'category-a',
      tx: session
    });
    expect(appTemplateRepo.deleteByTag).toHaveBeenCalledWith({
      tag: 'category-a',
      tx: session,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(callbackCount()).toBe(1);
    expect(mocks.cacheRefresh).not.toHaveBeenCalled();
    await flushAfterCommit();
    expect(mocks.cacheRefresh).toHaveBeenCalledTimes(1);
  });

  it('passes both AppTemplateTypeRepoToken and AppTemplateRepoToken in deleteType self-managed tx', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    let capturedRepos: readonly RepoToken<object>[] = [];
    const { session, flushAfterCommit } = createMockSession();

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn, repos) => {
        capturedRepos = repos;
        await fn(session);
        await flushAfterCommit();
      }
    });

    await data.deleteType('category-b');

    expect(capturedRepos).toEqual([AppTemplateTypeRepoToken, AppTemplateRepoToken]);
    expect(appTemplateTypeRepo.deleteByTypeId).toHaveBeenCalledWith({
      typeId: 'category-b',
      tx: session
    });
    expect(appTemplateRepo.deleteByTag).toHaveBeenCalledWith({
      tag: 'category-b',
      tx: session,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
  });

  it('allows deleteType at the exact affected-row boundary and refreshes cache after commit', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    vi.mocked(appTemplateRepo.countByTag).mockResolvedValueOnce({
      templateCount: Math.floor(MAX_SYNC_DELETE_AFFECTED_ROWS / 2),
      tagCount: Math.ceil(MAX_SYNC_DELETE_AFFECTED_ROWS / 2)
    });
    const { session, flushAfterCommit } = createMockSession();

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn) => {
        await fn(session);
        await flushAfterCommit();
      }
    });

    await data.deleteType('category-boundary');

    expect(appTemplateRepo.countByTag).toHaveBeenCalledWith({
      tag: 'category-boundary',
      tx: session
    });
    expect(appTemplateTypeRepo.deleteByTypeId).toHaveBeenCalledWith({
      typeId: 'category-boundary',
      tx: session
    });
    expect(appTemplateRepo.deleteByTag).toHaveBeenCalledWith({
      tag: 'category-boundary',
      tx: session,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(mocks.cacheRefresh).toHaveBeenCalledTimes(1);
  });

  it('rejects over-limit deleteType before writes when tx is provided', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    vi.mocked(appTemplateRepo.countByTag).mockResolvedValueOnce({
      templateCount: 501,
      tagCount: 501
    });
    const runTx =
      vi.fn<
        (fn: (tx: DbSession) => Promise<void>, repos: readonly RepoToken<object>[]) => Promise<void>
      >();
    const { session, callbackCount } = createMockSession();

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx
    });

    const error = await data.deleteType('category-over-limit', session).catch((err) => err);
    expect(error).toBeInstanceOf(SyncDeleteLimitExceededError);
    expect(error).toMatchObject({
      actualRows: 1002,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(error.message).toMatch(/exceeding the limit of 1000/);

    expect(appTemplateRepo.countByTag).toHaveBeenCalledWith({
      tag: 'category-over-limit',
      tx: session
    });
    expect(appTemplateTypeRepo.deleteByTypeId).not.toHaveBeenCalled();
    expect(appTemplateRepo.deleteByTag).not.toHaveBeenCalled();
    expect(runTx).not.toHaveBeenCalled();
    expect(callbackCount()).toBe(0);
    expect(mocks.cacheRefresh).not.toHaveBeenCalled();
  });

  it('rejects over-limit deleteType in self-managed tx without writes or cache refresh', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    vi.mocked(appTemplateRepo.countByTag).mockResolvedValueOnce({
      templateCount: 500,
      tagCount: 501
    });
    const { session, callbackCount } = createMockSession();
    const runTx = vi.fn(async (fn: (tx: DbSession) => Promise<void>) => {
      await fn(session);
    });

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx
    });

    await expect(data.deleteType('category-self-tx-over-limit')).rejects.toThrow(
      SyncDeleteLimitExceededError
    );

    expect(runTx).toHaveBeenCalledTimes(1);
    expect(appTemplateTypeRepo.deleteByTypeId).not.toHaveBeenCalled();
    expect(appTemplateRepo.deleteByTag).not.toHaveBeenCalled();
    expect(callbackCount()).toBe(0);
    expect(mocks.cacheRefresh).not.toHaveBeenCalled();
  });

  it('maps repository delete budget overflow during deleteByTag to SyncDeleteLimitExceededError without cache refresh', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    vi.mocked(appTemplateRepo.deleteByTag).mockRejectedValueOnce(
      new DbBoundedDeleteBudgetError({
        table: 'app_templates',
        maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS,
        actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1
      })
    );
    const { session, callbackCount } = createMockSession();

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn) => {
        await fn(session);
      }
    });

    const error = await data.deleteType('category-race-over-limit').catch((err) => err);
    expect(error).toBeInstanceOf(SyncDeleteLimitExceededError);
    expect(error).toMatchObject({
      operation: 'appTemplate.deleteType',
      actualRows: MAX_SYNC_DELETE_AFFECTED_ROWS + 1,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(appTemplateRepo.deleteByTag).toHaveBeenCalledWith({
      tag: 'category-race-over-limit',
      tx: session,
      maxRows: MAX_SYNC_DELETE_AFFECTED_ROWS
    });
    expect(callbackCount()).toBe(0);
    expect(mocks.cacheRefresh).not.toHaveBeenCalled();
  });

  it('separates community operational updates from commercial full updates and manages S3 avatar TTL on update/delete', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    const capturedSessions: DbSession[] = [];
    const capturedReposList: Array<readonly RepoToken<object>[]> = [];

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn, repos) => {
        capturedReposList.push(repos);
        const { session, flushAfterCommit } = createMockSession();
        capturedSessions.push(session);
        await fn(session);
        await flushAfterCommit();
      }
    });

    const communityRes = await data.update({
      templateId: 'community-github',
      name: 'Should strip',
      avatar: '/ignored.png',
      isActive: false,
      recommendText: 'Hot'
    });
    expect(communityRes).toEqual({ name: undefined });
    expect(appTemplateRepo.upsertByTemplateId).toHaveBeenCalledWith({
      templateId: 'community-github',
      isActive: false,
      recommendText: 'Hot',
      unsetFields: ['name', 'intro', 'avatar', 'author', 'tags', 'type', 'userGuide', 'workflow'],
      tx: capturedSessions[0]
    });
    expect(mocks.refreshAvatar).not.toHaveBeenCalled();

    const commercialRes = await data.update({
      templateId: 'commercial-abc',
      name: 'Commercial Updated',
      avatar: ''
    });
    expect(commercialRes).toEqual({ name: 'Commercial Updated' });
    expect(appTemplateRepo.upsertByTemplateId).toHaveBeenLastCalledWith({
      templateId: 'commercial-abc',
      name: 'Commercial Updated',
      avatar: '',
      tx: capturedSessions[1]
    });
    expect(mocks.refreshAvatar).toHaveBeenCalledWith(null, '/old-avatar.png', capturedSessions[1]);

    const renameOnlyRes = await data.update({
      templateId: 'commercial-abc',
      intro: 'Only intro changed'
    });
    expect(renameOnlyRes).toEqual({ name: 'Previous Name' });
    expect(mocks.refreshAvatar).toHaveBeenCalledTimes(1);

    await data.delete('commercial-abc');
    expect(mocks.deleteAvatar).toHaveBeenCalledWith('/old-avatar.png', capturedSessions[3]);
    await data.delete('community-github');
    expect(mocks.deleteAvatar).toHaveBeenCalledTimes(1);
    expect(capturedReposList).toEqual([
      [AppTemplateRepoToken, S3TtlRepoToken],
      [AppTemplateRepoToken, S3TtlRepoToken],
      [AppTemplateRepoToken, S3TtlRepoToken],
      [AppTemplateRepoToken, S3TtlRepoToken],
      [AppTemplateRepoToken, S3TtlRepoToken]
    ]);
  });

  it('passes community unsetFields in updateOrder and updateQuickTemplates', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    const capturedSessions: DbSession[] = [];
    vi.mocked(appTemplateRepo.listTemplateIds).mockResolvedValue(['commercial-1', 'community-old']);

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async (fn) => {
        const { session, flushAfterCommit } = createMockSession();
        capturedSessions.push(session);
        await fn(session);
        await flushAfterCommit();
      }
    });

    await data.updateOrder([]);
    expect(appTemplateRepo.updateOrders).not.toHaveBeenCalled();

    await data.updateOrder([{ templateId: 'community-a' }, { templateId: 'commercial-1' }]);
    expect(appTemplateRepo.updateOrders).toHaveBeenCalledWith({
      items: [
        {
          templateId: 'community-a',
          order: 0,
          unsetFields: [
            'name',
            'intro',
            'avatar',
            'author',
            'tags',
            'type',
            'userGuide',
            'workflow'
          ]
        },
        {
          templateId: 'commercial-1',
          order: 1
        }
      ],
      tx: capturedSessions[0]
    });

    await data.updateQuickTemplates(['community-new', 'commercial-1']);
    expect(appTemplateRepo.updateQuickTemplateFlags).toHaveBeenCalledWith({
      updates: [
        {
          templateId: 'commercial-1',
          isQuickTemplate: true,
          upsert: false
        },
        {
          templateId: 'community-old',
          isQuickTemplate: false,
          upsert: true,
          unsetFields: [
            'name',
            'intro',
            'avatar',
            'author',
            'tags',
            'type',
            'userGuide',
            'workflow'
          ]
        },
        {
          templateId: 'community-new',
          isQuickTemplate: true,
          upsert: true,
          unsetFields: [
            'name',
            'intro',
            'avatar',
            'author',
            'tags',
            'type',
            'userGuide',
            'workflow'
          ]
        }
      ],
      tx: capturedSessions[1]
    });
  });

  it('normalizes unknown template type, userGuide.type, and tags from plugin and DB records without breaking the list', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    mocks.listWorkflows.mockResolvedValueOnce([
      {
        templateId: 'valid',
        name: 'Valid Community',
        intro: 'valid',
        avatar: '/v.png',
        tags: ['agent'],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: { nodes: [], edges: [] }
      },
      {
        templateId: 'future',
        name: 'Future Community',
        intro: 'future',
        avatar: '/f.png',
        tags: ['agent'],
        type: 'future_app_type',
        isActive: true,
        promoteTags: ['wecom', 'future_tag'],
        hideTags: ['future_hide'],
        userGuide: { type: 'video', link: 'https://example.com/video' },
        workflow: { nodes: [], edges: [] }
      }
    ]);
    vi.mocked(appTemplateRepo.listAll).mockResolvedValueOnce([
      {
        _id: '000000000000000000000010',
        templateId: 'commercial-future',
        name: 'Future Commercial',
        intro: 'commercial future',
        avatar: '/c.png',
        tags: ['agent'],
        type: 'future_commercial_type',
        isActive: true,
        userGuide: { type: UNKNOWN_ENUM_VALUE, content: '# Future Guide' },
        workflow: { nodes: [], edges: [] }
      }
    ]);

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async () => undefined
    });

    const templates = await data.get();
    expect(templates.map((item) => item.templateId)).toEqual([
      'community-valid',
      'community-future',
      'commercial-future'
    ]);
    expect(templates.find((item) => item.templateId === 'community-future')).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      promoteTags: ['wecom'],
      hideTags: [],
      userGuide: { type: UNKNOWN_ENUM_VALUE, link: 'https://example.com/video' }
    });
    expect(templates.find((item) => item.templateId === 'commercial-future')).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      userGuide: { type: UNKNOWN_ENUM_VALUE, content: '# Future Guide' }
    });
  });

  it('migrates mixed template batches with valid and future TTS modes without aborting the batch or synthesizing defaults', async () => {
    const { appTemplateRepo, appTemplateTypeRepo } = createRepoStubs();
    mocks.listWorkflows.mockResolvedValueOnce([
      {
        templateId: 'tts-none',
        name: 'TTS None',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: { nodes: [], edges: [], chatConfig: { ttsConfig: { type: 'none' } } }
      },
      {
        templateId: 'tts-web',
        name: 'TTS Web',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: { nodes: [], edges: [], chatConfig: { ttsConfig: { type: 'web' } } }
      },
      {
        templateId: 'tts-model',
        name: 'TTS Model',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.simple,
        isActive: true,
        workflow: { chatConfig: { ttsConfig: { type: 'model', model: 'tts-1', voice: 'alloy' } } }
      },
      {
        templateId: 'tts-future-workflow',
        name: 'TTS Future Workflow',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: {
          nodes: [],
          edges: [],
          chatConfig: { ttsConfig: { type: 'future', model: 'future-tts' } }
        }
      },
      {
        templateId: 'tts-future-simple',
        name: 'TTS Future Simple',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.simple,
        isActive: true,
        workflow: {
          chatConfig: { ttsConfig: { type: 'future', voice: 'nova' } }
        }
      },
      {
        templateId: 'tts-omitted',
        name: 'TTS Omitted',
        intro: '',
        avatar: '',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: { nodes: [], edges: [], chatConfig: {} }
      }
    ]);

    const data = new AppTemplateData({
      appTemplateRepo,
      appTemplateTypeRepo,
      runTx: async () => undefined
    });

    const templates = await data.get();
    expect(templates).toHaveLength(6);
    expect(
      templates.find((item) => item.templateId === 'community-tts-none')?.workflow?.chatConfig
        ?.ttsConfig
    ).toEqual({ type: 'none' });
    expect(
      templates.find((item) => item.templateId === 'community-tts-web')?.workflow?.chatConfig
        ?.ttsConfig
    ).toEqual({ type: 'web' });
    expect(
      templates.find((item) => item.templateId === 'community-tts-model')?.workflow?.chatConfig
        ?.ttsConfig
    ).toEqual({ type: 'model', model: 'tts-1', voice: 'alloy' });
    expect(
      templates.find((item) => item.templateId === 'community-tts-future-workflow')?.workflow
        ?.chatConfig?.ttsConfig
    ).toEqual({ type: 'none', model: 'future-tts' });
    expect(
      templates.find((item) => item.templateId === 'community-tts-future-simple')?.workflow
        ?.chatConfig?.ttsConfig
    ).toEqual({ type: 'none', voice: 'nova' });
    expect(
      templates.find((item) => item.templateId === 'community-tts-omitted')?.workflow?.chatConfig
        ?.ttsConfig
    ).toBeUndefined();
  });
});
