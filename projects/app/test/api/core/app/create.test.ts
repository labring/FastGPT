import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';

import * as createapi from '@/pages/api/core/app/create';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { answerGraph, startNode } from '#fastgpt/app/test/utils/workflowFixture';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { CreateAppBodyType } from '@fastgpt/global/openapi/core/app/common/api';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { injectRepo } from '@fastgpt/dal/db/container';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import * as deletedModelService from '@fastgpt/service/core/ai/model/deleted';
import {
  countAppDocs,
  findAppById,
  findOneAppDoc,
  getAppCollection,
  insertAppDoc
} from '@test/utils/appFixture';
import { findOneAppVersionDoc } from '@test/utils/appVersionFixture';
import { migrateAppTemplateWorkflowToCurrent } from '@fastgpt/service/core/app/templates/utils';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  findResourcePermissionDocs,
  insertResourcePermissionDocs,
  updateOneResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import * as appController from '@fastgpt/service/core/app/controller';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { getFakeUsers } from '@test/datas/users';
import { addModelTestModel, getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { Call } from '@test/utils/request';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

type EmptyRequestParams = Record<string, never>;

describe('create api', () => {
  it('keeps an incomplete imported workflow editable without granting it a live version', async () => {
    const {
      members: [creator]
    } = await getFakeUsers(1);
    const appId = await createapi.onCreateApp({
      name: 'Incomplete import',
      type: AppTypeEnum.workflow,
      teamId: creator.teamId,
      tmbId: creator.tmbId,
      nodes: [startNode]
    });
    expect((await findAppById(appId))?.publishedVersionId).toBeUndefined();
    expect(await findOneAppVersionDoc({ appId })).toMatchObject({
      isPublish: false,
      nodes: [{ nodeId: 'start' }]
    });
  });

  it('initializes issues for the models in an app’s first published version', async () => {
    const {
      members: [creator]
    } = await getFakeUsers(1);
    const models = getCachedSystemModelHandle()!.getAllModels();
    onTestFinished(() => setModelTestSnapshot({ models }));
    const model = {
      ...getModelTestDefaults().llm!,
      modelId: String(new Types.ObjectId()),
      model: 'app-create-deprecating-model',
      isUpcomingDeprecation: true
    };
    addModelTestModel(model);
    const id = await createapi.onCreateApp({
      name: 'initial-published-model-issue',
      type: AppTypeEnum.workflow,
      teamId: creator.teamId,
      tmbId: creator.tmbId,
      ...answerGraph(),
      chatConfig: { questionGuide: { open: true, modelId: model.modelId } }
    });
    const app = await findAppById(id);
    expect(app?.publishedVersionId).toBeDefined();
    const initial = await findOneAppVersionDoc({ appId: id, _id: app?.publishedVersionId });
    expect(initial?.nodes[0].outputs).toMatchObject([{ key: NodeOutputKeyEnum.userChatInput }]);
    expect(app?.modelIssues).toEqual([{ modelId: model.modelId, status: 'upcoming_deprecation' }]);
  });

  it('should return 200 when create app success', async () => {
    const users = await getFakeUsers(2);
    await updateOneResourcePermissionDoc({
      filter: {
        resourceType: 'team',
        teamId: users.members[0].teamId,
        resourceId: null,
        tmbId: users.members[0].tmbId
      },
      update: {
        permission: TeamAppCreatePermissionVal
      },
      upsert: true
    });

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

    await updateOneResourcePermissionDoc({
      filter: {
        resourceType: 'app',
        teamId: users.members[1].teamId,
        resourceId: String(folderId),
        tmbId: users.members[1].tmbId
      },
      update: {
        permission: WritePermissionVal
      },
      upsert: true
    });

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
    { message: 'Duplicate workflow node id: start', nodes: [startNode, startNode] },
    {
      message: 'Workflow edge references a missing node: start -> removed',
      nodes: [startNode],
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
    expect(await findOneAppDoc({ name, teamId: owner.teamId })).toBeNull();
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
          startNode,
          { ...startNode, nodeId: 'answer', flowNodeType: FlowNodeTypeEnum.answerNode }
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
    const version = await findOneAppVersionDoc({ appId: result.data });
    expect(version?.edges).toEqual([validEdge]);
  });

  it('keeps the snapshot of a removed Loop output despite a stale stored output', async () => {
    const [user] = (await getFakeUsers(1)).members;
    await updateOneResourcePermissionDoc({
      filter: {
        resourceType: 'team',
        teamId: user.teamId,
        resourceId: null,
        tmbId: user.tmbId
      },
      update: {
        permission: TeamAppCreatePermissionVal
      },
      upsert: true
    });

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
    const version = await findOneAppVersionDoc({ appId: result.data });
    expect(version?.referenceSnapshots).toEqual(referenceSnapshots);
  });

  it('keeps community template avatar from plugin detail when database has stale avatar', async () => {
    const users = await getFakeUsers(1);
    await updateOneResourcePermissionDoc({
      filter: {
        resourceType: 'team',
        teamId: users.members[0].teamId,
        resourceId: null,
        tmbId: users.members[0].tmbId
      },
      update: {
        permission: TeamAppCreatePermissionVal
      },
      upsert: true
    });

    const templateId = `${AppToolSourceEnum.community}-githubIssue`;
    await injectRepo(AppTemplateRepoToken).create({
      templateId,
      name: 'Legacy community template',
      tags: [],
      type: AppTypeEnum.workflow,
      avatar: '/stale-db-avatar.png',
      workflow: { nodes: [], edges: [] }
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
    const app = await findAppById(res.data);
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

    const version = await findOneAppVersionDoc({ appId });
    const rawApp = await getAppCollection().findOne(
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

    const appFolder = await insertAppDoc({
      name: 'app-folder',
      type: AppTypeEnum.folder,
      teamId: member.teamId,
      tmbId: member.tmbId
    });
    const toolFolder = await insertAppDoc({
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
    const datasetRepo = injectRepo(DatasetRepoToken);
    const [authorizedDataset, unauthorizedDataset] = await Promise.all([
      datasetRepo.create({
        data: {
          name: 'authorized-dataset',
          teamId: String(creator.teamId),
          tmbId: String(creator.tmbId),
          vectorModel: 'text-embedding-3-small',
          agentModel: 'gpt-4o-mini'
        }
      }),
      datasetRepo.create({
        data: {
          name: 'unauthorized-dataset',
          teamId: String(otherMember.teamId),
          tmbId: String(otherMember.tmbId),
          vectorModel: 'text-embedding-3-small',
          agentModel: 'gpt-4o-mini'
        }
      })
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

    const version = await findOneAppVersionDoc({ appId });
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
    await updateOneResourcePermissionDoc({
      filter: {
        resourceType: 'team',
        teamId,
        resourceId: null,
        tmbId: owner.tmbId
      },
      update: { permission: TeamAppCreatePermissionVal },
      upsert: true
    });
    const parent = await insertAppDoc({
      name: 'permission-parent-folder',
      type: AppTypeEnum.folder,
      teamId,
      tmbId: owner.tmbId
    });
    await insertResourcePermissionDocs([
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
    const rows = await findResourcePermissionDocs({
      resourceType: PerResourceTypeEnum.app,
      teamId,
      resourceId: appId
    });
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
    const app = await findAppById(res.data);
    expect(app?.inheritPermission).toBe(true);
    await expect(appPermissions({ teamId, appId: String(app?._id) })).resolves.toEqual(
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
    const app = await findAppById(res.data);
    expect(app?.inheritPermission).toBe(false);
    await expect(appPermissions({ teamId, appId: String(app?._id) })).resolves.toEqual([
      `${String(owner.tmbId)}:${OwnerRoleVal}`
    ]);
  });
});

describe('generic app creation folder depth', () => {
  it('validates a parent created sequentially and records ancestorIds', async () => {
    const { owner } = await getFakeUsers(1);
    const props = { teamId: owner.teamId, tmbId: owner.tmbId, type: AppTypeEnum.folder };
    const parentId = await createapi.onCreateApp({ ...props, name: 'parent' });
    const childId = await createapi.onCreateApp({ ...props, name: 'child', parentId });
    expect((await findAppById(childId))?.ancestorIds?.map(String)).toEqual([parentId]);
  });

  it('holds the quota lock through transaction commit and skips post-commit side effects when lease is lost', async () => {
    const { owner } = await getFakeUsers(1);
    const parentId = await createapi.onCreateApp({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'parent-folder',
      type: AppTypeEnum.folder
    });
    const origRunInTransaction = dalTransaction.runInTransaction;
    const events: string[] = [];
    let inQuotaLock = false;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(async (fn, options) => {
        const startedInLock = inQuotaLock;
        const result = await origRunInTransaction(fn, options);
        if (startedInLock) {
          events.push('committed');
        }
        return result;
      });
    const updateParentSpy = vi
      .spyOn(appController, 'updateParentFoldersUpdateTime')
      .mockImplementation(async () => {
        events.push('update-parent');
      });
    const auditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockImplementation(async () => {
      events.push('audit-log');
    });
    const lockSpy = vi
      .spyOn(teamLimit, 'withTeamResourceQuotaLock')
      .mockImplementationOnce(async (_opts, fn) => {
        inQuotaLock = true;
        events.push('lock-enter');
        try {
          return await fn({
            signal: new AbortController().signal,
            assertValid: () => {
              events.push('assert-valid');
            }
          });
        } finally {
          inQuotaLock = false;
          events.push('lock-exit');
        }
      })
      .mockImplementationOnce(async (_opts, fn) => {
        inQuotaLock = true;
        try {
          return await fn({
            signal: new AbortController().signal,
            assertValid: () => {
              throw new Error('lease lost before commit');
            }
          });
        } finally {
          inQuotaLock = false;
        }
      });

    try {
      const committedId = await createapi.onCreateApp({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        parentId,
        name: 'committed-app',
        type: AppTypeEnum.simple
      });
      expect(await findAppById(committedId)).not.toBeNull();
      // 锁必须覆盖完整事务提交；父目录时间更新与审计日志只在锁退出（事务提交）后触发。
      expect(events.indexOf('lock-enter')).toBe(0);
      expect(events.indexOf('assert-valid')).toBeGreaterThan(0);
      expect(events.indexOf('committed')).toBeGreaterThan(events.indexOf('assert-valid'));
      expect(events.indexOf('lock-exit')).toBeGreaterThan(events.indexOf('committed'));
      expect(events.indexOf('update-parent')).toBeGreaterThan(events.indexOf('lock-exit'));
      expect(events.indexOf('audit-log')).toBeGreaterThan(events.indexOf('lock-exit'));

      events.length = 0;
      await expect(
        createapi.onCreateApp({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          parentId,
          name: 'aborted-on-lease-loss',
          type: AppTypeEnum.simple
        })
      ).rejects.toThrow('lease lost before commit');
      expect(await countAppDocs({ name: 'aborted-on-lease-loss' })).toBe(0);
      expect(events).toEqual([]);
    } finally {
      txSpy.mockRestore();
      lockSpy.mockRestore();
      updateParentSpy.mockRestore();
      auditSpy.mockRestore();
    }
  });

  it.each([AppTypeEnum.folder, AppTypeEnum.toolFolder])(
    'enforces the depth boundary for %s and still permits leaves',
    async (type) => {
      const { owner } = await getFakeUsers(1);
      const ids: string[] = [];
      for (let i = 0; i < getTestInstanceConfig().resource.maxFolderDepth - 1; i++) {
        const folder = await insertAppDoc({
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
      expect((await findAppById(lastFolder.data))?.ancestorIds?.map(String)).toEqual(ids);
      const overflow = await Call(createapi.default, {
        auth: owner,
        body: { name: 'overflow', type, parentId: lastFolder.data }
      });
      expect(overflow.error).toBe(CommonErrEnum.folderDepthLimit);
      expect(await countAppDocs({ name: 'overflow' })).toBe(0);
      const leaf = await Call(createapi.default, {
        auth: owner,
        body: {
          name: 'leaf',
          type: type === AppTypeEnum.folder ? AppTypeEnum.simple : AppTypeEnum.workflowTool,
          parentId: lastFolder.data
        }
      });
      expect(leaf.code).toBe(200);
      const historical = await insertAppDoc({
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
      expect(await countAppDocs({ name: 'invalid-deep-leaf' })).toBe(0);
    }
  );
});

describe('commercial template app creation avatar lifecycle', () => {
  it('copies commercial template S3 avatar before opening transaction and removes TTL inside transaction', async () => {
    const { owner } = await getFakeUsers(1);
    const templateId = `${AppToolSourceEnum.commercial}-avatar-order-test`;
    const templateAvatar = `/api/system/img/avatar/${owner.teamId}/template-src.png`;
    const copiedAvatar = `/api/system/img/avatar/${owner.teamId}/app-copied.png`;

    await injectRepo(AppTemplateRepoToken).create({
      templateId,
      name: 'Commercial Avatar Template',
      intro: 'template intro',
      avatar: templateAvatar,
      type: AppTypeEnum.simple,
      isActive: true,
      tags: [],
      workflow: { nodes: [], edges: [] }
    });

    const order: string[] = [];
    const baseAvatarSource = getS3AvatarSource();
    const copyAvatarSpy = vi.fn().mockImplementation(async () => {
      order.push('copyAvatar');
      return copiedAvatar;
    });
    const refreshAvatarSpy = vi.fn().mockImplementation(async () => {
      order.push('refreshAvatar');
    });
    vi.spyOn(baseAvatarSource, 'copyAvatar').mockImplementation(copyAvatarSpy);
    vi.spyOn(baseAvatarSource, 'refreshAvatar').mockImplementation(refreshAvatarSpy);
    vi.mocked(getS3AvatarSource).mockReturnValue(baseAvatarSource);
    const origRunInTransaction = dalTransaction.runInTransaction;
    let inQuotaLock = false;
    const lockSpy = vi
      .spyOn(teamLimit, 'withTeamResourceQuotaLock')
      .mockImplementation(async (_opts, fn) => {
        inQuotaLock = true;
        try {
          return await fn({
            signal: new AbortController().signal,
            assertValid: () => undefined
          });
        } finally {
          inQuotaLock = false;
        }
      });
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(async (fn, options) => {
        const startedInLock = inQuotaLock;
        if (startedInLock) order.push('tx:start');
        const result = await origRunInTransaction(fn, options);
        if (startedInLock) order.push('tx:end');
        return result;
      });

    try {
      const appId = await createapi.onCreateApp({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'App From Commercial Template',
        type: AppTypeEnum.simple,
        templateId,
        nodes: []
      });

      const createdApp = await findAppById(appId);
      expect(createdApp?.avatar).toBe(copiedAvatar);
      expect(order).toEqual(['copyAvatar', 'tx:start', 'refreshAvatar', 'tx:end']);
      expect(copyAvatarSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          key: templateAvatar,
          teamId: owner.teamId,
          temporary: true
        })
      );
      expect(refreshAvatarSpy).toHaveBeenCalledWith(copiedAvatar, undefined, expect.anything());
    } finally {
      txSpy.mockRestore();
      lockSpy.mockRestore();
      vi.mocked(baseAvatarSource.copyAvatar).mockRestore();
      vi.mocked(baseAvatarSource.refreshAvatar).mockRestore();
    }
  });

  it('omits AIModelRepoToken when no model IDs are missing and routes missing-model lookup through OceanBase in hybrid mode', async () => {
    const { owner } = await getFakeUsers(1);
    const missingModelId = String(new Types.ObjectId());
    const sourceAvatar = `/api/system/img/avatar/${owner.teamId}/hybrid-src.png`;
    const baseAvatarSource = getS3AvatarSource();
    const copyAvatarSpy = vi.spyOn(baseAvatarSource, 'copyAvatar');
    vi.mocked(getS3AvatarSource).mockReturnValue(baseAvatarSource);
    const deletedSpy = vi.spyOn(deletedModelService, 'findDeletedModelSummaries');
    const origRunInTransaction = dalTransaction.runInTransaction;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(origRunInTransaction);

    try {
      // 1. 空白应用与 httpToolSet 无缺失模型引用：不把 AIModelRepoToken 纳入 repos，也不触发已删模型点查。
      await createapi.onCreateApp({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'Blank App Without Model Lookup',
        type: AppTypeEnum.simple,
        nodes: []
      });
      await createapi.onCreateApp({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'HttpToolSet Without Model Lookup',
        type: AppTypeEnum.httpToolSet,
        nodes: []
      });
      expect(deletedSpy).not.toHaveBeenCalled();
      const appCreateCalls = txSpy.mock.calls.filter((call) =>
        call[1]?.repos?.includes(AppVersionRepoToken)
      );
      expect(appCreateCalls).toHaveLength(2);
      for (const call of appCreateCalls) {
        expect(call[1]?.repos).not.toContain(AIModelRepoToken);
      }

      // 2. 混合模式下携带缺失模型引用（需 AIModelRepoToken）与 S3 copyAvatar：
      // AIModelRepoToken 已适配 OceanBase，头像复制后事务应统一路由至主方言并在 OB 内查询已删模型。
      const { db, queries } = createMockOceanBaseKysely((query) => {
        if (query.sql.includes('from `team_members`')) {
          return { rows: [{ _id: owner.tmbId }] };
        }
        if (query.sql.toLowerCase().includes('count(*)')) {
          return { rows: [{ total: 0 }] };
        }
        return { rows: [], numAffectedRows: 0n };
      });
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
      const formatSpy = vi
        .spyOn(appController, 'beforeUpdateAppFormat')
        .mockResolvedValue(undefined);
      const authParentSpy = vi
        .spyOn(teamLimit, 'withTeamResourceQuotaLock')
        .mockImplementation(async (_opts, fn) =>
          fn({ signal: new AbortController().signal, assertValid: () => undefined })
        );
      const mockModelCatalog = await import('@fastgpt/service/core/ai/model/catalog/service');
      const mockModelAuth = await import('@fastgpt/service/support/permission/model/auth');
      const modelHandleSpy = vi
        .spyOn(mockModelCatalog, 'getTeamModelHandle')
        .mockResolvedValue(getCachedSystemModelHandle()!);
      const authorizedModelIdsSpy = vi
        .spyOn(mockModelAuth, 'getAuthorizedModelIds')
        .mockResolvedValue(new Set());
      const mockResourcePerm = await import('@fastgpt/service/support/permission/app/resource');
      const filterSpy = vi
        .spyOn(mockResourcePerm, 'filterAuthorizedAppResources')
        .mockResolvedValue([{ type: 'model', id: missingModelId }]);

      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => db,
        transactionRunner: async ({ execute }) => execute(db),
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });

      try {
        const hybridCallStart = txSpy.mock.calls.length;
        const appId = await createapi.onCreateApp({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'Hybrid Missing Model Lookup',
          type: AppTypeEnum.workflow,
          avatar: sourceAvatar,
          copyAvatar: true,
          nodes: [startNode]
        });
        expect(typeof appId).toBe('string');
        expect(copyAvatarSpy).toHaveBeenCalledTimes(1);
        expect(deletedSpy).toHaveBeenCalledTimes(1);
        const appCreateCall = txSpy.mock.calls
          .slice(hybridCallStart)
          .find((call) => call[1]?.repos?.includes(AIModelRepoToken));
        expect(appCreateCall).toBeDefined();
        expect(appCreateCall?.[1]?.repos).toEqual([
          TeamMemberRepoToken,
          AppRepoToken,
          ResourcePermissionRepoToken,
          AppVersionRepoToken,
          AIModelRepoToken,
          S3TtlRepoToken
        ]);
        expect(queries.some((query) => query.sql.toLowerCase().includes('from `ai_models`'))).toBe(
          true
        );
      } finally {
        filterSpy.mockRestore();
        authorizedModelIdsSpy.mockRestore();
        modelHandleSpy.mockRestore();
        formatSpy.mockRestore();
        authParentSpy.mockRestore();
        await closeDbRuntime();
        configureDalRuntime({ dialect: 'mongo' });
      }
    } finally {
      txSpy.mockRestore();
      deletedSpy.mockRestore();
      copyAvatarSpy.mockRestore();
    }
  });
});
