import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';

import * as createapi from '@/pages/api/core/app/create';
import * as folderCreateApi from '@/pages/api/core/app/folder/create';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { configureAgentQuota } from './quotaTestUtils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { CreateAppBodyType } from '@fastgpt/global/openapi/core/app/common/api';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoAppTemplate } from '@fastgpt/service/core/app/templates/templateSchema';
import { migrateAppTemplateWorkflowToCurrent } from '@fastgpt/service/core/app/templates/utils';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { getFakeUsers } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { Call } from '@test/utils/request';
import { describe, expect, it, vi } from 'vitest';

type EmptyRequestParams = Record<string, never>;

describe('create api', () => {
  it('should return 200 when create app success', async () => {
    const users = await getFakeUsers(2);
    await MongoResourcePermission.findOneAndUpdate(
      {
        resourceType: 'team',
        teamId: users.members[0].teamId,
        resourceId: null,
        tmbId: users.members[0].tmbId
      },
      {
        permission: TeamAppCreatePermissionVal
      },
      { upsert: true }
    );

    const res = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: users.members[0],
      body: {
        nodes: [],
        name: 'testfolder',
        type: AppTypeEnum.folder
      }
    });
    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const folderId = res.data as string;

    const res2 = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: users.members[0],
      body: {
        nodes: [],
        name: 'testapp',
        type: AppTypeEnum.simple,
        parentId: String(folderId)
      }
    });
    expect(res2.error).toBeUndefined();
    expect(res2.code).toBe(200);
    expect(res2.data).toBeDefined();

    const res3 = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: users.members[1],
      body: {
        nodes: [],
        name: 'testapp',
        type: AppTypeEnum.simple,
        parentId: String(folderId)
      }
    });
    expect(res3.error).toBe(AppErrEnum.unAuthApp);
    expect(res3.code).toBe(500);

    await MongoResourcePermission.findOneAndUpdate(
      {
        resourceType: 'app',
        teamId: users.members[1].teamId,
        resourceId: String(folderId),
        tmbId: users.members[1].tmbId
      },
      {
        permission: WritePermissionVal
      },
      { upsert: true }
    );

    const res4 = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: users.members[1],
      body: {
        nodes: [],
        name: 'testapp',
        type: AppTypeEnum.simple,
        parentId: String(folderId)
      }
    });
    expect(res4.error).toBeUndefined();
    expect(res4.code).toBe(200);
    expect(res4.data).toBeDefined();
  });

  const workflowStart = {
    nodeId: 'start',
    flowNodeType: FlowNodeTypeEnum.workflowStart,
    name: 'Start',
    inputs: [],
    outputs: []
  };

  it.each([
    {
      message: 'Circular workflow parent: loop',
      nodes: [
        {
          nodeId: 'loop',
          parentNodeId: 'loop',
          flowNodeType: FlowNodeTypeEnum.loopRun,
          name: 'Loop',
          inputs: [],
          outputs: []
        }
      ]
    },
    { message: 'Duplicate workflow node id: start', nodes: [workflowStart, workflowStart] },
    {
      message: 'Workflow edge references a missing node: start -> removed',
      nodes: [workflowStart],
      edges: [
        {
          source: 'start',
          target: 'removed',
          sourceHandle: 'start-source-right',
          targetHandle: 'removed-target-left'
        }
      ]
    }
  ])('rejects unopenable workflows before writing: $message', async ({ message, nodes, edges }) => {
    const { owner } = await getFakeUsers(0);
    const name = 'Unopenable workflow';
    const result = await Call<CreateAppBodyType>(createapi.default, {
      auth: owner,
      body: { name, nodes, edges, type: AppTypeEnum.workflow }
    });
    expect(result.error).toMatchObject({ name: 'UserConfigError', message });
    expect(await MongoApp.exists({ name, teamId: owner.teamId })).toBeNull();
  });

  it('creates an app from a legacy template with dangling edges', async () => {
    const { owner } = await getFakeUsers(0);
    const validEdge = {
      source: 'start',
      target: 'answer',
      sourceHandle: 'start-source-right',
      targetHandle: 'answer-target-left'
    };
    const template = migrateAppTemplateWorkflowToCurrent({
      templateId: 'legacy-workflow',
      name: 'Legacy workflow',
      type: AppTypeEnum.workflow,
      avatar: '',
      intro: '',
      tags: [],
      workflow: {
        nodes: [
          workflowStart,
          { ...workflowStart, nodeId: 'answer', flowNodeType: FlowNodeTypeEnum.answerNode }
        ],
        edges: [
          validEdge,
          { ...validEdge, target: 'removed', targetHandle: 'removed-target-left' }
        ],
        chatConfig: {}
      }
    });
    const result = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: owner,
      body: { ...template.workflow, name: template.name, type: AppTypeEnum.workflow }
    });
    expect(result.code).toBe(200);
    const version = await MongoAppVersion.findOne({ appId: result.data }).lean();
    expect(version?.edges).toEqual([validEdge]);
  });

  it('keeps the snapshot of a removed Loop output despite a stale stored output', async () => {
    const [user] = (await getFakeUsers(1)).members;
    await MongoResourcePermission.findOneAndUpdate(
      {
        resourceType: 'team',
        teamId: user.teamId,
        resourceId: null,
        tmbId: user.tmbId
      },
      {
        permission: TeamAppCreatePermissionVal
      },
      { upsert: true }
    );

    const referenceSnapshots: NonNullable<AppVersionSchemaType['referenceSnapshots']> = [
      {
        reference: ['loop', 'sample'],
        sourceLabel: 'Removed Loop result'
      }
    ];
    const result = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: user,
      body: {
        name: 'snapshot workflow',
        type: AppTypeEnum.workflow,
        nodes: [
          {
            nodeId: 'loop',
            name: 'Loop',
            flowNodeType: FlowNodeTypeEnum.loopRun,
            inputs: [],
            outputs: [{ id: 'sample', key: 'sample', type: FlowNodeOutputTypeEnum.dynamic }]
          },
          {
            nodeId: 'consumer',
            name: 'Consumer',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            inputs: [
              {
                key: NodeInputKeyEnum.answerText,
                label: 'Answer',
                renderTypeList: [FlowNodeInputTypeEnum.reference],
                selectedType: FlowNodeInputTypeEnum.reference,
                value: ['loop', 'sample']
              }
            ],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: {},
        referenceSnapshots: [
          ...referenceSnapshots,
          { reference: ['unused-node', 'output'], sourceLabel: 'Unused node' }
        ]
      }
    });

    expect(result.error).toBeUndefined();
    expect(result.code).toBe(200);
    const version = await MongoAppVersion.findOne({ appId: result.data }).lean();
    expect(version?.referenceSnapshots).toEqual(referenceSnapshots);
  });

  it('keeps community template avatar from plugin detail when database has stale avatar', async () => {
    const users = await getFakeUsers(1);
    await MongoResourcePermission.findOneAndUpdate(
      {
        resourceType: 'team',
        teamId: users.members[0].teamId,
        resourceId: null,
        tmbId: users.members[0].tmbId
      },
      {
        permission: TeamAppCreatePermissionVal
      },
      { upsert: true }
    );

    const templateId = `${AppToolSourceEnum.community}-githubIssue`;
    await MongoAppTemplate.create({
      templateId,
      avatar: '/stale-db-avatar.png'
    });

    const res = await Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: users.members[0],
      body: {
        nodes: [],
        name: 'community template app',
        avatar: '/plugin-avatar.png',
        type: AppTypeEnum.workflow,
        templateId
      }
    });

    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const app = await MongoApp.findById(res.data).lean();
    expect(app?.avatar).toBe('/plugin-avatar.png');
  });

  it('migrates historical workflow before creating app and initial version', async () => {
    const [user] = (await getFakeUsers(1)).members;
    const legacyInput: AppVersionSchemaType['nodes'][number]['inputs'][number] = {
      key: 'query',
      label: 'Query',
      renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
      value: ['deleted-node', 'output']
    };
    Reflect.set(legacyInput, 'selectedTypeIndex', 1);

    const appId = await createapi.onCreateApp({
      name: 'historical workflow',
      type: AppTypeEnum.workflow,
      teamId: user.teamId,
      tmbId: user.tmbId,
      nodes: [
        {
          nodeId: 'start-1',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          name: 'Start',
          inputs: [legacyInput],
          outputs: []
        }
      ],
      referenceSnapshots: [
        {
          reference: ['deleted-node', 'output'],
          sourceLabel: 'Deleted node'
        }
      ]
    });

    const version = await MongoAppVersion.findOne({ appId }).lean();
    const rawApp = await MongoApp.collection.findOne(
      { _id: new Types.ObjectId(appId) },
      { projection: { modules: 1, edges: 1, chatConfig: 1 } }
    );
    const input = version?.nodes[0]?.inputs[0];

    expect(input?.selectedType).toBe(FlowNodeInputTypeEnum.reference);
    expect(input).not.toHaveProperty('selectedTypeIndex');
    expect(version?.referenceSnapshots).toEqual([
      {
        reference: ['deleted-node', 'output'],
        sourceLabel: 'Deleted node'
      }
    ]);
    expect(rawApp).not.toHaveProperty('modules');
    expect(rawApp).not.toHaveProperty('edges');
    expect(rawApp).not.toHaveProperty('chatConfig');
  });

  it('rejects creating an app under a tool folder and a tool under an app folder', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];

    const appFolder = await MongoApp.create({
      name: 'app-folder',
      type: AppTypeEnum.folder,
      teamId: member.teamId,
      tmbId: member.tmbId
    });
    const toolFolder = await MongoApp.create({
      name: 'tool-folder',
      type: AppTypeEnum.toolFolder,
      teamId: member.teamId,
      tmbId: member.tmbId
    });

    // 普通应用不能放进工具文件夹
    const appIntoToolFolder = await Call<CreateAppBodyType, EmptyRequestParams, string>(
      createapi.default,
      {
        auth: member,
        body: {
          nodes: [],
          name: 'app-in-tool-folder',
          type: AppTypeEnum.simple,
          parentId: String(toolFolder._id)
        }
      }
    );
    expect(appIntoToolFolder.error).toBe(AppErrEnum.parentFolderTypeMismatch);

    // 工具不能放进普通应用文件夹
    const toolIntoAppFolder = await Call<CreateAppBodyType, EmptyRequestParams, string>(
      createapi.default,
      {
        auth: member,
        body: {
          nodes: [],
          name: 'tool-in-app-folder',
          type: AppTypeEnum.workflowTool,
          parentId: String(appFolder._id)
        }
      }
    );
    expect(toolIntoAppFolder.error).toBe(AppErrEnum.parentFolderTypeMismatch);

    // 同树创建仍然正常
    const validCreate = await Call<CreateAppBodyType, EmptyRequestParams, string>(
      createapi.default,
      {
        auth: member,
        body: {
          nodes: [],
          name: 'app-in-app-folder',
          type: AppTypeEnum.simple,
          parentId: String(appFolder._id)
        }
      }
    );
    expect(validCreate.error).toBeUndefined();
  });

  it('filters out unauthorized and non-existent resources from initial version snapshot without blocking app creation', async () => {
    const [creator, otherMember] = (await getFakeUsers(2)).members;
    const [authorizedDataset, unauthorizedDataset] = await MongoDataset.create([
      {
        name: 'authorized-dataset',
        teamId: creator.teamId,
        tmbId: creator.tmbId,
        vectorModel: 'text-embedding-3-small',
        agentModel: 'gpt-4o-mini'
      },
      {
        name: 'unauthorized-dataset',
        teamId: otherMember.teamId,
        tmbId: otherMember.tmbId,
        vectorModel: 'text-embedding-3-small',
        agentModel: 'gpt-4o-mini'
      }
    ]);

    const appId = await createapi.onCreateApp({
      name: 'imported-workflow',
      type: AppTypeEnum.workflow,
      teamId: creator.teamId,
      tmbId: creator.tmbId,
      nodes: [
        {
          nodeId: 'dataset-search-node',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          name: 'Dataset Search',
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: 'Dataset Select',
              renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
              value: [
                { datasetId: String(authorizedDataset._id) },
                { datasetId: String(unauthorizedDataset._id) },
                { datasetId: String(new Types.ObjectId()) }
              ]
            }
          ],
          outputs: []
        }
      ]
    });

    const version = await MongoAppVersion.findOne({ appId }).lean();
    expect(version?.nodes).toHaveLength(1);
    expect(version?.resources).toEqual([{ type: 'dataset', id: String(authorizedDataset._id) }]);
  });
});

describe('app creation inheritPermission', () => {
  /** 父 folder + read 协作者：子应用 ACL 可直接对比是否合并了父级快照。 */
  const setupParentFolder = async () => {
    const users = await getFakeUsers(2);
    const [owner, collaborator] = users.members;
    const teamId = users.owner.teamId;
    await MongoResourcePermission.findOneAndUpdate(
      { resourceType: 'team', teamId, resourceId: null, tmbId: owner.tmbId },
      { permission: TeamAppCreatePermissionVal },
      { upsert: true }
    );
    const parent = await MongoApp.create({
      name: 'permission-parent-folder',
      type: AppTypeEnum.folder,
      teamId,
      tmbId: owner.tmbId
    });
    await MongoResourcePermission.create([
      {
        resourceType: PerResourceTypeEnum.app,
        teamId,
        resourceId: String(parent._id),
        tmbId: owner.tmbId,
        permission: OwnerRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.app,
        teamId,
        resourceId: String(parent._id),
        tmbId: collaborator.tmbId,
        permission: ReadRoleVal
      }
    ]);
    return { owner, collaborator, teamId, parent };
  };

  const appPermissions = async ({ teamId, appId }: { teamId: string; appId: string }) => {
    const rows = await MongoResourcePermission.find(
      { resourceType: PerResourceTypeEnum.app, teamId, resourceId: appId },
      'tmbId permission'
    ).lean();
    return rows.map((row) => `${String(row.tmbId)}:${row.permission}`).sort();
  };

  const createChild = async ({
    owner,
    parentId,
    inheritPermission
  }: {
    owner: parseHeaderCertRet;
    parentId: string;
    inheritPermission?: boolean;
  }) =>
    Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
      auth: owner,
      body: {
        nodes: [],
        name: 'permission-child',
        type: AppTypeEnum.simple,
        parentId,
        inheritPermission
      }
    });

  it('inherits the parent snapshot when inheritPermission is omitted', async () => {
    const { owner, collaborator, teamId, parent } = await setupParentFolder();

    const res = await createChild({ owner, parentId: String(parent._id) });

    expect(res.code).toBe(200);
    const app = await MongoApp.findById(res.data).lean();
    expect(app?.inheritPermission).toBe(true);
    await expect(appPermissions({ teamId, appId: String(app._id) })).resolves.toEqual(
      [
        `${String(owner.tmbId)}:${OwnerRoleVal}`,
        `${String(collaborator.tmbId)}:${ReadRoleVal}`
      ].sort()
    );
  });

  it('writes only the owner snapshot for an independent app', async () => {
    const { owner, teamId, parent } = await setupParentFolder();

    const res = await createChild({
      owner,
      parentId: String(parent._id),
      inheritPermission: false
    });

    expect(res.code).toBe(200);
    const app = await MongoApp.findById(res.data).lean();
    expect(app?.inheritPermission).toBe(false);
    await expect(appPermissions({ teamId, appId: String(app._id) })).resolves.toEqual([
      `${String(owner.tmbId)}:${OwnerRoleVal}`
    ]);
  });
});

describe('generic app creation folder depth', () => {
  it('validates a parent created in the same transaction', async () => {
    const { owner } = await getFakeUsers(1);
    const { mongoSessionRun } = await vi.importActual<
      typeof import('@fastgpt/service/common/mongo/sessionRun')
    >('@fastgpt/service/common/mongo/sessionRun');
    const props = { teamId: owner.teamId, tmbId: owner.tmbId, type: AppTypeEnum.folder };
    const childId = await mongoSessionRun(async (session) => {
      const parentId = await createapi.onCreateApp({ ...props, name: 'parent', session });
      return createapi.onCreateApp({ ...props, name: 'child', parentId, session });
    });
    expect((await MongoApp.findById(childId).lean())?.ancestorIds).toHaveLength(1);
  });

  it.each([AppTypeEnum.folder, AppTypeEnum.toolFolder])(
    'enforces the depth boundary for %s and still permits leaves',
    async (type) => {
      const { owner } = await getFakeUsers(1);
      const ids: string[] = [];
      for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth - 1; i++) {
        const folder = await MongoApp.create({
          name: `level-${i}`,
          type,
          parentId: ids.at(-1) ?? null,
          teamId: owner.teamId,
          tmbId: owner.tmbId
        });
        ids.push(String(folder._id));
      }
      const lastFolder = await Call(createapi.default, {
        auth: owner,
        body: { name: 'last-folder', type, parentId: ids.at(-1) }
      });
      expect(lastFolder.code).toBe(200);
      expect((await MongoApp.findById(lastFolder.data).lean())?.ancestorIds.map(String)).toEqual(
        ids
      );
      const overflow = await Call(createapi.default, {
        auth: owner,
        body: { name: 'overflow', type, parentId: lastFolder.data }
      });
      expect(overflow.error).toBe(CommonErrEnum.folderDepthLimit);
      expect(await MongoApp.countDocuments({ name: 'overflow' })).toBe(0);
      const leaf = await Call(createapi.default, {
        auth: owner,
        body: {
          name: 'leaf',
          type: type === AppTypeEnum.folder ? AppTypeEnum.simple : AppTypeEnum.workflowTool,
          parentId: lastFolder.data
        }
      });
      expect(leaf.code).toBe(200);
      const historical = await MongoApp.create({
        name: 'historical-deep-folder',
        type,
        parentId: lastFolder.data,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      });
      const deepLeaf = await Call(createapi.default, {
        auth: owner,
        body: {
          name: 'invalid-deep-leaf',
          type: type === AppTypeEnum.folder ? AppTypeEnum.simple : AppTypeEnum.workflowTool,
          parentId: String(historical._id)
        }
      });
      expect(deepLeaf.error).toBe(CommonErrEnum.folderDepthLimit);
      expect(await MongoApp.countDocuments({ name: 'invalid-deep-leaf' })).toBe(0);
    }
  );

  it('serializes concurrent app creations at maxAppAmount boundary', async () => {
    configureAgentQuota();
    const { owner } = await getFakeUsers(0);
    await MongoApp.insertMany(
      Array.from({ length: 9 }, (_, index) => ({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: `existing-${index}`,
        type: AppTypeEnum.simple
      }))
    );

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
          auth: owner,
          body: { name: `concurrent-app-${index}`, type: AppTypeEnum.simple, nodes: [] }
        })
      )
    );

    expect(results.filter((res) => res.code === 200)).toHaveLength(1);
    expect(results.filter((res) => res.error === TeamErrEnum.appAmountNotEnough)).toHaveLength(3);
    expect(await MongoApp.countDocuments({ teamId: owner.teamId, type: AppTypeEnum.simple })).toBe(
      10
    );
  });

  it('serializes concurrent folder creations across create and folder/create at appFolderMaxAmount', async () => {
    const { owner } = await getFakeUsers(0);
    const previousMax = getTestInstanceConfig().resource.appFolderMaxAmount;
    getTestInstanceConfig().resource.appFolderMaxAmount = 2;
    try {
      await MongoApp.create({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'existing-folder',
        type: AppTypeEnum.folder
      });

      const results = await Promise.all([
        Call<CreateAppBodyType, EmptyRequestParams, string>(createapi.default, {
          auth: owner,
          body: { name: 'via-create', type: AppTypeEnum.folder, nodes: [] }
        }),
        Call(folderCreateApi.default, {
          auth: owner,
          body: { name: 'via-folder-create', type: AppTypeEnum.folder }
        })
      ]);

      expect(results.filter((res) => res.code === 200)).toHaveLength(1);
      expect(
        results.filter((res) => res.error === TeamErrEnum.appFolderAmountNotEnough)
      ).toHaveLength(1);
      expect(
        await MongoApp.countDocuments({ teamId: owner.teamId, type: AppTypeEnum.folder })
      ).toBe(2);
    } finally {
      getTestInstanceConfig().resource.appFolderMaxAmount = previousMax;
    }
  });
});
