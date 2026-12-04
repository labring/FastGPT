import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type {
  AppTemplateRecord,
  AppTemplateRepository
} from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import { AppTemplateReadSchema } from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { connectionMongo, type ClientSession } from '@fastgpt/service/common/mongo';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

// `test/mocks/common/mongo.ts` 默认将 mongoSessionRun 降级为无事务执行；此处解除 mock 以实测真实副本集活跃事务桥接。
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const TEST_OBJECT_ID = '000000000000000000000001';
const toAppTemplateRecord = (raw: Record<string, unknown>): AppTemplateRecord =>
  AppTemplateReadSchema.parse({ _id: TEST_OBJECT_ID, ...raw });

const { mocks, appTemplateRepoOverrides } = vi.hoisted(() => {
  const listAllTemplates = vi.fn<AppTemplateRepository['listAll']>();
  const upsertByTemplateId = vi.fn<AppTemplateRepository['upsertByTemplateId']>();
  const deleteByTemplateId = vi.fn<AppTemplateRepository['deleteByTemplateId']>();
  return {
    mocks: {
      listWorkflows: vi.fn(),
      listAllTemplates,
      upsertByTemplateId,
      deleteByTemplateId,
      refreshAvatar: vi.fn(),
      deleteAvatar: vi.fn()
    },
    appTemplateRepoOverrides: {
      listAll: listAllTemplates,
      upsertByTemplateId,
      deleteByTemplateId
    } satisfies Partial<AppTemplateRepository>
  };
});

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: {
    listWorkflows: mocks.listWorkflows
  }
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppTemplateRepository',
    overrides: appTemplateRepoOverrides
  });
});

vi.mock('@fastgpt/service/common/s3/sources/avatar', () => ({
  getS3AvatarSource: () => ({
    refreshAvatar: mocks.refreshAvatar,
    deleteAvatar: mocks.deleteAvatar
  })
}));

import {
  getAppTemplateData,
  pickPluginSystemTemplateDbConfig
} from '@fastgpt/service/core/app/templates/service';

beforeEach(() => {
  vi.clearAllMocks();
  resetDalRepoOverrides(appTemplateRepoOverrides);
  appTemplateRepoOverrides.listAll = mocks.listAllTemplates;
  appTemplateRepoOverrides.upsertByTemplateId = mocks.upsertByTemplateId;
  appTemplateRepoOverrides.deleteByTemplateId = mocks.deleteByTemplateId;
  global.appTemplateData = undefined;
});

describe('getAppTemplateData', () => {
  it('passes through plugin avatar URL unchanged', async () => {
    mocks.listWorkflows.mockResolvedValue([
      {
        templateId: 'question-classify',
        name: 'Question classify',
        intro: 'intro',
        avatar:
          'http://localhost:9000/fastgpt-public/system/plugin/workflow/templates/question-classify/logo',
        tags: [],
        type: AppTypeEnum.workflow,
        workflow: {
          nodes: [],
          edges: []
        }
      }
    ]);
    mocks.listAllTemplates.mockResolvedValue([]);

    const [template] = await getAppTemplateData().get();

    expect(mocks.listAllTemplates).toHaveBeenCalledTimes(1);
    expect(template?.avatar).toBe(
      'http://localhost:9000/fastgpt-public/system/plugin/workflow/templates/question-classify/logo'
    );
  });

  it('keeps plugin workflow fields authoritative while applying editable database config', async () => {
    const pluginWorkflow = {
      nodes: [
        {
          nodeId: 'plugin-start',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          name: 'Plugin start',
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {
        welcomeText: 'plugin welcome'
      }
    };
    const staleDbWorkflow = {
      nodes: [
        {
          nodeId: 'stale-db-node',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          name: 'Stale DB node',
          inputs: [
            {
              key: 'questionGuide',
              valueType: 'hidden',
              renderTypeList: ['hidden'],
              label: 'core.app.Question Guide'
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {
        welcomeText: 'stale db welcome'
      }
    };

    mocks.listWorkflows.mockResolvedValue([
      {
        templateId: 'githubIssue',
        name: 'Plugin name',
        intro: 'Plugin intro',
        avatar: 'core/app/templates/githubIssue',
        tags: ['plugin-tag'],
        type: AppTypeEnum.workflow,
        author: 'plugin author',
        userGuide: {
          type: 'link',
          content: 'https://plugin.example.com'
        },
        workflow: pluginWorkflow,
        order: 10
      }
    ]);
    mocks.listAllTemplates.mockResolvedValue([
      toAppTemplateRecord({
        templateId: `${AppToolSourceEnum.community}-githubIssue`,
        name: 'DB name',
        intro: 'DB intro',
        avatar: 'db-avatar',
        tags: ['db-tag'],
        type: AppTypeEnum.simple,
        isActive: false,
        isPromoted: true,
        recommendText: 'DB recommend',
        userGuide: {
          type: 'link',
          content: 'https://db.example.com'
        },
        workflow: staleDbWorkflow,
        order: 1
      })
    ]);

    const [template] = await getAppTemplateData().get();

    expect(template).toMatchObject({
      templateId: `${AppToolSourceEnum.community}-githubIssue`,
      name: 'Plugin name',
      intro: 'Plugin intro',
      avatar: '/core/app/templates/githubIssue',
      tags: ['plugin-tag'],
      type: AppTypeEnum.workflow,
      isActive: false,
      isPromoted: true,
      recommendText: 'DB recommend',
      order: 1
    });
    expect(template?.workflow).toMatchObject({
      nodes: pluginWorkflow.nodes,
      edges: pluginWorkflow.edges,
      chatConfig: {
        welcomeText: 'plugin welcome'
      }
    });
    expect(template?.workflow.nodes[0].nodeId).not.toBe('stale-db-node');
    expect(template?.userGuide).toEqual({
      type: 'link',
      content: 'https://plugin.example.com'
    });
  });

  it('keeps deleted reference snapshots from a database template workflow', async () => {
    const referenceSnapshots = [
      {
        reference: ['deleted', 'output'],
        sourceLabel: 'Deleted source',
        outputLabel: 'Output',
        icon: 'deleted-avatar'
      }
    ];
    mocks.listWorkflows.mockResolvedValue([]);
    mocks.listAllTemplates.mockResolvedValue([
      toAppTemplateRecord({
        templateId: `${AppToolSourceEnum.commercial}-workflow-template`,
        name: 'Workflow template',
        intro: 'intro',
        avatar: 'avatar',
        tags: [],
        type: AppTypeEnum.workflow,
        isActive: true,
        workflow: {
          nodes: [],
          edges: [],
          chatConfig: {},
          referenceSnapshots
        }
      })
    ]);

    const [template] = await getAppTemplateData().get();

    expect(template?.workflow).toHaveProperty('referenceSnapshots', referenceSnapshots);
  });

  it('keeps valid plugin templates when a snapshot is malformed', async () => {
    mocks.listWorkflows.mockResolvedValue([
      {
        templateId: 'valid',
        name: 'Valid',
        intro: 'intro',
        avatar: 'avatar',
        tags: [],
        type: AppTypeEnum.workflow,
        workflow: {
          nodes: [],
          edges: [],
          referenceSnapshots: [null, { reference: ['deleted', 'output'], sourceLabel: 'Source' }]
        }
      }
    ]);
    mocks.listAllTemplates.mockResolvedValue([]);

    const templates = await getAppTemplateData().get();

    expect(templates).toHaveLength(1);
    expect(templates[0]?.workflow).toHaveProperty('referenceSnapshots', [
      { reference: ['deleted', 'output'], sourceLabel: 'Source' }
    ]);
  });

  it('migrates legacy workflow fields before returning templates', async () => {
    mocks.listWorkflows.mockResolvedValue([]);
    mocks.listAllTemplates.mockResolvedValue([
      toAppTemplateRecord({
        templateId: `${AppToolSourceEnum.commercial}-legacy-workflow`,
        name: 'Legacy workflow',
        intro: 'intro',
        avatar: 'avatar',
        tags: [],
        type: AppTypeEnum.workflow,
        workflow: {
          nodes: [
            {
              nodeId: 'start',
              flowNodeType: FlowNodeTypeEnum.workflowStart,
              name: 'Start',
              inputs: [
                {
                  key: 'model',
                  label: 'Model',
                  renderTypeList: ['input'],
                  llmModelType: 'chat'
                }
              ],
              outputs: []
            },
            {
              nodeId: 'legacy-system-config',
              flowNodeType: 'userGuide',
              name: 'Legacy system config',
              inputs: [],
              outputs: []
            }
          ],
          edges: [],
          chatConfig: { _id: 'legacy-chat-config' }
        }
      })
    ]);

    const [template] = await getAppTemplateData().get();

    expect(template?.workflow.nodes).toHaveLength(1);
    expect(template?.workflow.nodes[0].inputs[0]).not.toHaveProperty('llmModelType');
    expect(template?.workflow.chatConfig).not.toHaveProperty('_id');
  });

  it('cleans legacy chat config fields in simple templates', async () => {
    mocks.listWorkflows.mockResolvedValue([]);
    mocks.listAllTemplates.mockResolvedValue([
      toAppTemplateRecord({
        templateId: `${AppToolSourceEnum.commercial}-legacy-simple`,
        name: 'Legacy simple app',
        intro: 'intro',
        avatar: 'avatar',
        tags: [],
        type: AppTypeEnum.simple,
        workflow: {
          chatConfig: { _id: 'legacy-chat-config' }
        }
      })
    ]);

    const [template] = await getAppTemplateData().get();

    expect(template?.workflow.chatConfig).not.toHaveProperty('_id');
  });
});

describe('pickPluginSystemTemplateDbConfig', () => {
  it('keeps experienceUrl when picking editable plugin template config', () => {
    expect(
      pickPluginSystemTemplateDbConfig({
        templateId: `${AppToolSourceEnum.community}-demo`,
        experienceUrl: 'https://demo.example.com'
      })
    ).toEqual({ experienceUrl: 'https://demo.example.com' });
  });
});

describe('appTemplateData avatar lifecycle', () => {
  const oldAvatar = '/api/system/img/avatar/team-1/old.png';
  const commercialId = `${AppToolSourceEnum.commercial}-tpl-1`;

  const withRealSession = async (run: (session: ClientSession, tx: DbSession) => Promise<void>) => {
    await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
      if (!tx) {
        throw new Error('Expected bridged DbSession from mongoSessionRun');
      }
      await run(session, tx);
    });
  };

  it('rejects a bridged non-transactional ClientSession before writing', async () => {
    const plainSession = await connectionMongo.startSession();
    try {
      const tx = bridgeClientSessionToDbSession(plainSession, 'main');
      await expect(
        getAppTemplateData().update({ templateId: commercialId, name: 'Should fail' }, tx)
      ).rejects.toThrow(DbConfigurationError);
      expect(mocks.upsertByTemplateId).not.toHaveBeenCalled();
      expect(mocks.refreshAvatar).not.toHaveBeenCalled();
    } finally {
      await plainSession.endSession();
    }
  });

  it.each([
    {
      title: 'replaces avatar with the previous one scheduled for deletion',
      patch: { avatar: '/api/system/img/avatar/team-1/new.png' },
      refreshArgs: ['/api/system/img/avatar/team-1/new.png', oldAvatar],
      name: 'Existing Template'
    },
    {
      title: 'maps explicit empty-string clear to null',
      patch: { avatar: '' },
      refreshArgs: [null, oldAvatar],
      name: 'Existing Template'
    },
    {
      title: 'skips refreshAvatar when avatar is omitted',
      patch: { name: 'Renamed Template' },
      refreshArgs: undefined,
      name: 'Renamed Template'
    }
  ])('commercial template update $title', async ({ patch, refreshArgs, name }) => {
    mocks.upsertByTemplateId.mockResolvedValue({
      _id: TEST_OBJECT_ID,
      templateId: commercialId,
      name: 'Existing Template',
      avatar: oldAvatar
    });
    mocks.refreshAvatar.mockResolvedValue(undefined);

    await withRealSession(async (session, tx) => {
      const result = await getAppTemplateData().update({ templateId: commercialId, ...patch }, tx);

      expect(result).toEqual({ name });
      expect(mocks.upsertByTemplateId).toHaveBeenCalledWith(
        expect.objectContaining({
          templateId: commercialId,
          tx
        })
      );
      if (refreshArgs) {
        expect(mocks.refreshAvatar).toHaveBeenCalledTimes(1);
        expect(mocks.refreshAvatar).toHaveBeenCalledWith(...refreshArgs, session);
      } else {
        expect(mocks.refreshAvatar).not.toHaveBeenCalled();
      }
    });
  });

  it.each([
    { source: AppToolSourceEnum.commercial, scheduled: true },
    { source: AppToolSourceEnum.community, scheduled: false }
  ])(
    'deleting a $source template schedules avatar deletion: $scheduled',
    async ({ source, scheduled }) => {
      const templateId = `${source}-tpl-1`;
      mocks.deleteByTemplateId.mockResolvedValue({
        _id: TEST_OBJECT_ID,
        templateId,
        avatar: oldAvatar
      });
      mocks.deleteAvatar.mockResolvedValue(undefined);

      await withRealSession(async (session, tx) => {
        await getAppTemplateData().delete(templateId, tx);

        expect(mocks.deleteByTemplateId).toHaveBeenCalledWith({ templateId, tx });
        if (scheduled) {
          expect(mocks.deleteAvatar).toHaveBeenCalledTimes(1);
          expect(mocks.deleteAvatar).toHaveBeenCalledWith(oldAvatar, session);
        } else {
          expect(mocks.deleteAvatar).not.toHaveBeenCalled();
        }
      });
    }
  );
});
