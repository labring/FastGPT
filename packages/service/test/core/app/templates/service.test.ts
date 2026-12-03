import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { connectionMongo, type ClientSession } from '@fastgpt/service/common/mongo';

const mocks = vi.hoisted(() => ({
  listWorkflows: vi.fn(),
  findTemplates: vi.fn(),
  findOneAndUpdate: vi.fn(),
  findOneAndDelete: vi.fn(),
  refreshAvatar: vi.fn(),
  deleteAvatar: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: {
    listWorkflows: mocks.listWorkflows
  }
}));

vi.mock('@fastgpt/service/core/app/templates/templateSchema', () => ({
  MongoAppTemplate: {
    find: mocks.findTemplates,
    findOneAndUpdate: mocks.findOneAndUpdate,
    findOneAndDelete: mocks.findOneAndDelete
  }
}));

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
    mocks.findTemplates.mockReturnValue({
      read: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([])
    });

    const [template] = await getAppTemplateData().get();

    expect(mocks.findTemplates.mock.results[0].value.read).toHaveBeenCalledWith('primary');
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
    mocks.findTemplates.mockReturnValue({
      read: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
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
        }
      ])
    });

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
    mocks.findTemplates.mockReturnValue({
      read: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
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
        }
      ])
    });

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
    mocks.findTemplates.mockReturnValue({
      read: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([])
    });

    const templates = await getAppTemplateData().get();

    expect(templates).toHaveLength(1);
    expect(templates[0]?.workflow).toHaveProperty('referenceSnapshots', [
      { reference: ['deleted', 'output'], sourceLabel: 'Source' }
    ]);
  });

  it('migrates legacy workflow fields before returning templates', async () => {
    mocks.listWorkflows.mockResolvedValue([]);
    mocks.findTemplates.mockReturnValue({
      read: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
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
        }
      ])
    });

    const [template] = await getAppTemplateData().get();

    expect(template?.workflow.nodes).toHaveLength(1);
    expect(template?.workflow.nodes[0].inputs[0]).not.toHaveProperty('llmModelType');
    expect(template?.workflow.chatConfig).not.toHaveProperty('_id');
  });

  it('cleans legacy chat config fields in simple templates', async () => {
    mocks.listWorkflows.mockResolvedValue([]);
    mocks.findTemplates.mockReturnValue({
      read: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([
        {
          templateId: `${AppToolSourceEnum.commercial}-legacy-simple`,
          name: 'Legacy simple app',
          intro: 'intro',
          avatar: 'avatar',
          tags: [],
          type: AppTypeEnum.simple,
          workflow: {
            chatConfig: { _id: 'legacy-chat-config' }
          }
        }
      ])
    });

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
  const withRealSession = async (run: (session: ClientSession) => Promise<void>) => {
    const session = await connectionMongo.startSession();
    try {
      await run(session);
    } finally {
      await session.endSession();
    }
  };

  it('passes previous avatar to refreshAvatar on commercial template update and preserves name fallback', async () => {
    const oldAvatar = '/api/system/img/avatar/team-1/old.png';
    const newAvatar = '/api/system/img/avatar/team-1/new.png';
    mocks.findOneAndUpdate.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        name: 'Existing Template',
        avatar: oldAvatar
      })
    });
    mocks.refreshAvatar.mockResolvedValue(undefined);

    await withRealSession(async (session) => {
      const result = await getAppTemplateData().update(
        {
          templateId: `${AppToolSourceEnum.commercial}-tpl-1`,
          avatar: newAvatar
        },
        session
      );

      expect(result).toEqual({ name: 'Existing Template' });
      expect(mocks.refreshAvatar).toHaveBeenCalledTimes(1);
      expect(mocks.refreshAvatar).toHaveBeenCalledWith(newAvatar, oldAvatar, session);
    });
  });

  it('converts explicit empty-string avatar clear to null so refreshAvatar schedules old avatar deletion', async () => {
    const oldAvatar = '/api/system/img/avatar/team-1/cleared.png';
    mocks.findOneAndUpdate.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        name: 'Clearable Template',
        avatar: oldAvatar
      })
    });
    mocks.refreshAvatar.mockResolvedValue(undefined);

    await withRealSession(async (session) => {
      await getAppTemplateData().update(
        {
          templateId: `${AppToolSourceEnum.commercial}-tpl-clear`,
          avatar: ''
        },
        session
      );

      expect(mocks.refreshAvatar).toHaveBeenCalledTimes(1);
      expect(mocks.refreshAvatar).toHaveBeenCalledWith(null, oldAvatar, session);
    });
  });

  it('preserves incremental update semantics and skips refreshAvatar when avatar is omitted', async () => {
    const oldAvatar = '/api/system/img/avatar/team-1/keep.png';
    mocks.findOneAndUpdate.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        name: 'Keep Template',
        avatar: oldAvatar
      })
    });

    await withRealSession(async (session) => {
      await getAppTemplateData().update(
        {
          templateId: `${AppToolSourceEnum.commercial}-tpl-keep`,
          name: 'Renamed Template'
        },
        session
      );

      expect(mocks.refreshAvatar).not.toHaveBeenCalled();
    });
  });

  it('schedules avatar deletion via deleteAvatar in the same session when deleting a commercial template', async () => {
    const oldAvatar = '/api/system/img/avatar/team-1/drop.png';
    mocks.findOneAndDelete.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ avatar: oldAvatar })
    });
    mocks.deleteAvatar.mockResolvedValue(undefined);

    await withRealSession(async (session) => {
      await getAppTemplateData().delete(`${AppToolSourceEnum.commercial}-tpl-1`, session);

      expect(mocks.deleteAvatar).toHaveBeenCalledTimes(1);
      expect(mocks.deleteAvatar).toHaveBeenCalledWith(oldAvatar, session);
    });
  });

  it('skips avatar deletion when deleting a community template', async () => {
    mocks.findOneAndDelete.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ avatar: '/api/system/img/avatar/team-1/shared.png' })
    });

    await withRealSession(async (session) => {
      await getAppTemplateData().delete(`${AppToolSourceEnum.community}-tpl-1`, session);

      expect(mocks.deleteAvatar).not.toHaveBeenCalled();
    });
  });
});
