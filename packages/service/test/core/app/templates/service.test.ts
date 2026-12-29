import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppTemplateRecord,
  AppTemplateRepository
} from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import { AppTemplateReadSchema } from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const TEST_OBJECT_ID = '000000000000000000000001';
const toAppTemplateRecord = (raw: Record<string, unknown>): AppTemplateRecord =>
  AppTemplateReadSchema.parse({ _id: TEST_OBJECT_ID, ...raw });

const { mocks, appTemplateRepoOverrides } = vi.hoisted(() => {
  const listAllTemplates = vi.fn<AppTemplateRepository['listAll']>();
  const upsertByTemplateId = vi.fn<AppTemplateRepository['upsertByTemplateId']>();
  const deleteByTemplateId = vi.fn<AppTemplateRepository['deleteByTemplateId']>();
  return {
    mocks: {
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

import { getAppTemplateData } from '@fastgpt/service/core/app/templates/service';

beforeEach(() => {
  vi.clearAllMocks();
  resetDalRepoOverrides(appTemplateRepoOverrides);
  appTemplateRepoOverrides.listAll = mocks.listAllTemplates;
  appTemplateRepoOverrides.upsertByTemplateId = mocks.upsertByTemplateId;
  appTemplateRepoOverrides.deleteByTemplateId = mocks.deleteByTemplateId;
  global.appTemplateData = undefined;
});

describe('getAppTemplateData', () => {
  it('does not expose retired community overrides even if they still have content', async () => {
    mocks.listAllTemplates.mockResolvedValue([
      toAppTemplateRecord({
        templateId: 'community-githubIssue',
        name: 'Legacy',
        isActive: true,
        workflow: { nodes: [], edges: [] }
      })
    ]);
    expect(await getAppTemplateData().get()).toEqual([]);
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

  it('keeps valid database templates when a snapshot is malformed', async () => {
    mocks.listAllTemplates.mockResolvedValue([
      toAppTemplateRecord({
        templateId: 'commercial-valid',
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
      })
    ]);

    const templates = await getAppTemplateData().get();

    expect(templates).toHaveLength(1);
    expect(templates[0]?.workflow).toHaveProperty('referenceSnapshots', [
      { reference: ['deleted', 'output'], sourceLabel: 'Source' }
    ]);
  });

  it('migrates legacy workflow fields before returning templates', async () => {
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

describe('appTemplateData avatar lifecycle', () => {
  const oldAvatar = '/api/system/img/avatar/team-1/old.png';
  const commercialId = `${AppToolSourceEnum.commercial}-tpl-1`;

  const withRealTx = async (run: (tx: DbSession) => Promise<void>) => {
    await runInTransaction((tx) => run(tx), { dialect: 'mongo' });
  };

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

    await withRealTx(async (tx) => {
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
        expect(mocks.refreshAvatar).toHaveBeenCalledWith(...refreshArgs, tx);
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

      await withRealTx(async (tx) => {
        await getAppTemplateData().delete(templateId, tx);

        expect(mocks.deleteByTemplateId).toHaveBeenCalledWith({ templateId, tx });
        if (scheduled) {
          expect(mocks.deleteAvatar).toHaveBeenCalledTimes(1);
          expect(mocks.deleteAvatar).toHaveBeenCalledWith(oldAvatar, tx);
        } else {
          expect(mocks.deleteAvatar).not.toHaveBeenCalled();
        }
      });
    }
  );
});
