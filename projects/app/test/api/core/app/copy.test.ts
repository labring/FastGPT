import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import * as copyapi from '@/pages/api/core/app/copy';
import * as createapi from '@/pages/api/core/app/create';
import * as disconnectapi from '@/pages/api/core/app/mcpTools/oauth/disconnect';
import * as resetapi from '@/pages/api/core/app/mcpTools/oauth/client/reset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { configureAgentQuota } from './quotaTestUtils';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type {
  CopyAppBodyType,
  CopyAppResponseType,
  CreateAppBodyType,
  CreateAppResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import {
  PerResourceTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { encryptSecretValue } from '@fastgpt/service/common/secret/utils';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getAppDraftVersion } from '@fastgpt/service/core/app/version/controller';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { getResourceOwnedClbs } from '@fastgpt/service/support/permission/controller';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import {
  countResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import * as sessionRunModule from '@fastgpt/service/common/mongo/sessionRun';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import { getFakeUsers } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { describe, expect, it, vi } from 'vitest';

describe('Copy', () => {
  it('should return success', async () => {
    const users = await getFakeUsers(2);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: users.members[0].teamId,
      resourceId: null,
      tmbId: users.members[0].tmbId,
      permission: TeamAppCreatePermissionVal
    });

    const res = await Call<CreateAppBodyType, Record<string, never>, CreateAppResponseType>(
      createapi.default,
      {
        auth: users.members[0],
        body: {
          nodes: [],
          name: 'testfolder',
          type: AppTypeEnum.folder
        }
      }
    );
    expect(res.error).toBeUndefined();
    expect(res.code).toBe(200);
    const folderId = res.data as string;

    const res2 = await Call<CreateAppBodyType, Record<string, never>, CreateAppResponseType>(
      createapi.default,
      {
        auth: users.members[0],
        body: {
          nodes: [],
          parentId: folderId,
          name: 'simple app',
          type: AppTypeEnum.simple
        }
      }
    );
    expect(res2.error).toBeUndefined();
    expect(res2.code).toBe(200);
    const appId = res2.data as string;
    const referenceSnapshots: NonNullable<AppVersionSchemaType['referenceSnapshots']> = [
      {
        reference: ['deleted-node', 'output'],
        sourceLabel: 'Deleted node'
      }
    ];
    const validEdge = {
      source: 'autosave-chat-node',
      target: 'consumer',
      sourceHandle: 'source',
      targetHandle: 'target'
    };
    await MongoApp.updateOne({ _id: appId }, { type: AppTypeEnum.workflow });
    const [readableDataset, privateDataset] = await MongoDataset.create([
      {
        name: 'readable-dataset',
        teamId: users.members[0].teamId,
        tmbId: users.members[0].tmbId,
        vectorModel: 'text-embedding-3-small',
        agentModel: 'gpt-4o-mini'
      },
      {
        name: 'private-dataset',
        teamId: users.members[0].teamId,
        tmbId: users.members[0].tmbId,
        vectorModel: 'text-embedding-3-small',
        agentModel: 'gpt-4o-mini'
      }
    ]);
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: users.members[0].teamId,
      resourceId: String(readableDataset._id),
      tmbId: users.members[1].tmbId,
      permission: ReadPermissionVal
    });
    await MongoAppVersion.updateOne(
      { appId, isPublish: true },
      {
        $set: {
          nodes: [
            {
              nodeId: 'chat-node',
              flowNodeType: FlowNodeTypeEnum.chatNode,
              name: 'Chat',
              inputs: [
                {
                  key: NodeInputKeyEnum.aiModel,
                  value: 'disabled-copy-model',
                  selectedType: FlowNodeInputTypeEnum.selectLLMModel,
                  renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
                }
              ],
              outputs: []
            },
            {
              nodeId: 'dataset-node',
              flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
              name: 'Dataset Search',
              inputs: [
                {
                  key: NodeInputKeyEnum.datasetSelectList,
                  renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
                  value: [
                    { datasetId: String(readableDataset._id) },
                    { datasetId: String(privateDataset._id) }
                  ]
                }
              ],
              outputs: []
            }
          ],
          referenceSnapshots
        }
      }
    );
    await MongoAppVersion.create({
      appId,
      tmbId: users.members[0].tmbId,
      nodes: [
        {
          nodeId: 'autosave-chat-node',
          flowNodeType: FlowNodeTypeEnum.chatNode,
          name: 'AutoSave Chat',
          inputs: [
            {
              key: NodeInputKeyEnum.aiModel,
              value: 'autosave-copy-model',
              selectedType: FlowNodeInputTypeEnum.selectLLMModel,
              renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel]
            }
          ],
          outputs: []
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
              value: ['deleted-node', 'output']
            }
          ],
          outputs: []
        }
      ],
      edges: [validEdge, { ...validEdge, source: 'deleted-node' }],
      chatConfig: {},
      referenceSnapshots: [
        ...referenceSnapshots,
        { reference: ['unused-node', 'output'], sourceLabel: 'Unused node' }
      ],
      isAutoSave: true
    });

    const res3 = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
      copyapi.default,
      {
        auth: users.members[1],
        body: {
          appId
        }
      }
    );
    expect(res3.error).toBe(AppErrEnum.unAuthApp);
    expect(res3.code).toBe(500);

    await mongoSessionRun(async (session) => {
      const folder = await MongoApp.findById(folderId).lean();
      if (!folder) throw new Error('Test folder was not created');

      const oldCollaborators = await getResourceOwnedClbs({
        resourceType: 'app',
        teamId: String(folder.teamId),
        resourceId: folderId,
        session
      });

      await resourcePermissionService.updateResourceCollaborators({
        resource: folder,
        resourceModel: MongoApp,
        resourceType: PerResourceTypeEnum.app,
        oldCollaborators,
        newCollaborators: [
          ...oldCollaborators,
          { tmbId: String(users.members[1].tmbId), permission: WritePermissionVal }
        ],
        session
      });
    });

    const res4 = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
      copyapi.default,
      {
        auth: users.members[1],
        body: {
          appId
        }
      }
    );
    expect(res4.error).toBeUndefined();
    expect(res4.code).toBe(200);
    const copiedVersion = await getAppDraftVersion(res4.data?.appId);
    expect(copiedVersion?.edges).toEqual([validEdge]);
    const expectedFallbackModelId =
      getModelTestDefaults().llm?.modelId ??
      getCachedSystemModelHandle()
        ?.getActiveModels()
        .find((model) => model.type === ModelTypeEnum.llm)?.modelId;
    expect(copiedVersion?.referenceSnapshots).toEqual(referenceSnapshots);
    expect(copiedVersion?.nodes[0].nodeId).toBe('autosave-chat-node');
    expect(copiedVersion?.nodes[0].inputs).toEqual([
      expect.objectContaining({
        key: NodeInputKeyEnum.aiModelId,
        value: expectedFallbackModelId
      })
    ]);
    expect(copiedVersion?.resources).toEqual([{ type: 'model', id: expectedFallbackModelId }]);
  });

  it('preserves a historical invalid version and prevents copying its parent cycle', async () => {
    const { owner } = await getFakeUsers(0);
    const app = await MongoApp.create({
      name: 'Historical Loop',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const origin = await MongoAppVersion.create({
      appId: app._id,
      tmbId: owner.tmbId,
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
    });
    const result = await Call<CopyAppBodyType>(copyapi.default, {
      auth: owner,
      body: { appId: String(app._id) }
    });
    expect(result.error).toMatchObject({
      name: 'UserConfigError',
      message: 'Circular workflow parent: loop'
    });
    expect(await MongoApp.countDocuments({ teamId: owner.teamId })).toBe(1);
    expect((await MongoAppVersion.findById(origin._id).lean())?.nodes[0].parentNodeId).toBe('loop');
  });

  it.each([AppTypeEnum.simple, AppTypeEnum.chatAgent, AppTypeEnum.workflow])(
    'allows the tenth Agent and rejects further copies of %s without writing resources',
    async (type) => {
      configureAgentQuota();
      const { owner } = await getFakeUsers(0);
      const created = await Call<CreateAppBodyType, Record<string, never>, CreateAppResponseType>(
        createapi.default,
        { auth: owner, body: { name: 'source', type, nodes: [] } }
      );
      expect(created.code).toBe(200);
      await MongoApp.insertMany(
        Array.from({ length: 8 }, () => ({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'existing Agent',
          type
        }))
      );

      const copy = () =>
        Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(copyapi.default, {
          auth: owner,
          body: { appId: created.data }
        });
      expect((await copy()).code).toBe(200);
      const countResources = () =>
        Promise.all([
          MongoApp.countDocuments({ teamId: owner.teamId }),
          MongoAppVersion.countDocuments(),
          countResourcePermissionDocs()
        ]);
      const before = await countResources();
      const denied = await copy();
      expect(denied.error).toBe(TeamErrEnum.appAmountNotEnough);
      expect(await countResources()).toEqual(before);
      expect(before[0]).toBe(10);

      // 同一份限额也约束普通创建；历史上已超额的团队继续被拒绝。
      const createDenied = await Call<CreateAppBodyType>(createapi.default, {
        auth: owner,
        body: { name: 'eleventh', type, nodes: [] }
      });
      expect(createDenied.error).toBe(TeamErrEnum.appAmountNotEnough);
      await MongoApp.create({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'legacy excess',
        type
      });
      expect((await copy()).error).toBe(TeamErrEnum.appAmountNotEnough);
    }
  );

  it.each([AppTypeEnum.workflowTool, AppTypeEnum.mcpToolSet, AppTypeEnum.httpToolSet])(
    'uses the tool quota when copying %s even when the Agent quota is full',
    async (type) => {
      configureAgentQuota();
      const { owner } = await getFakeUsers(0);
      await MongoApp.insertMany(
        Array.from({ length: 10 }, () => ({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'Agent',
          type: AppTypeEnum.chatAgent
        }))
      );
      const inputSchema = {
        type: 'object',
        properties: { query: { type: 'string' } }
      };
      const nodes = (() => {
        if (type === AppTypeEnum.mcpToolSet) {
          return [
            getMCPToolSetRuntimeNode({
              url: 'https://mcp.example.com',
              toolList: [{ name: 'search', description: 'Search', inputSchema }]
            })
          ];
        }
        if (type === AppTypeEnum.httpToolSet) {
          return [
            getHTTPToolSetRuntimeNode({
              baseUrl: 'https://api.example.com',
              apiSchemaStr: '{"openapi":"3.0.0"}',
              toolList: [
                {
                  name: 'search',
                  description: 'Search',
                  path: '/search',
                  method: 'GET',
                  inputSchema
                }
              ]
            })
          ];
        }
        return [];
      })();
      const sourceId = await createapi.onCreateApp({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'tool',
        type,
        nodes
      });
      const copy = () =>
        Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(copyapi.default, {
          auth: owner,
          body: { appId: sourceId }
        });
      const copied = await copy();
      expect(copied.code).toBe(200);
      if (type === AppTypeEnum.mcpToolSet || type === AppTypeEnum.httpToolSet) {
        const copiedVersion = await MongoAppVersion.findOne({
          appId: copied.data?.appId,
          isPublish: true
        }).lean();
        const toolSet =
          type === AppTypeEnum.mcpToolSet
            ? copiedVersion?.nodes[0].toolConfig?.mcpToolSet
            : copiedVersion?.nodes[0].toolConfig?.httpToolSet;
        expect(toolSet?.toolList?.[0]).toMatchObject({
          name: 'search',
          description: 'Search',
          inputSchema: JSON.stringify(inputSchema)
        });
      }
      await MongoApp.insertMany(
        Array.from({ length: 998 }, () => ({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'existing tool',
          type
        }))
      );
      expect((await copy()).error).toBe(TeamErrEnum.pluginAmountNotEnough);
      expect(await MongoApp.countDocuments({ teamId: owner.teamId, type })).toBe(1000);
    }
  );

  it('retains OAuth credentials for a same-team MCP toolset copy', async () => {
    const { owner } = await getFakeUsers(1);
    const tokenSecret = {
      access_token: encryptSecretValue({ value: 'copy-access-token' }),
      refresh_token: encryptSecretValue({ value: 'copy-refresh-token' })
    };
    const clientSecret = encryptSecretValue({ value: 'copy-client-secret' });
    const sourceId = await createapi.onCreateApp({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'oauth toolset',
      type: AppTypeEnum.mcpToolSet,
      nodes: [
        getMCPToolSetRuntimeNode({
          url: 'https://mcp.example.com',
          toolList: [],
          authMode: 'oauth',
          oauth: {
            schemaVersion: 1,
            clientMode: 'auto',
            clientSource: 'dcr',
            credentialSeq: 4,
            authorizationSeq: 0,
            resource: 'https://mcp.example.com',
            server: {
              issuer: 'https://as.example.com',
              authorizationEndpoint: 'https://as.example.com/authorize',
              tokenEndpoint: 'https://as.example.com/token',
              source: 'discovered',
              fetchedAt: 1
            },
            token: { secret: tokenSecret, expiresAt: 0, obtainedAt: 1 },
            client: {
              clientId: 'client-id',
              tokenEndpointAuthMethod: 'client_secret_post',
              clientSecret
            }
          }
        })
      ]
    });

    const copied = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
      copyapi.default,
      { auth: owner, body: { appId: sourceId } }
    );
    expect(copied.code).toBe(200);

    const copiedAgain = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
      copyapi.default,
      { auth: owner, body: { appId: copied.data?.appId } }
    );
    expect(copiedAgain.code).toBe(200);
    const copiedAgainVersion = await MongoAppVersion.findOne({
      appId: copiedAgain.data?.appId,
      isPublish: true
    }).lean();
    const copiedAgainToolSet = copiedAgainVersion?.nodes[0].toolConfig?.mcpToolSet;
    if (!copiedAgainToolSet || !('oauth' in copiedAgainToolSet)) throw new Error('Missing MCP OAuth');
    expect(copiedAgainToolSet.oauth).toMatchObject({
      credentialOwner: {
        appId: sourceId,
        nodeId: expect.any(String),
        resource: 'https://mcp.example.com'
      }
    });

    const copiedVersion = await MongoAppVersion.findOne({
      appId: copied.data?.appId,
      isPublish: true
    }).lean();
    const copiedMcpToolSet = copiedVersion?.nodes[0].toolConfig?.mcpToolSet;
    if (!copiedMcpToolSet || !('oauth' in copiedMcpToolSet)) throw new Error('Missing MCP OAuth');
    expect(copiedMcpToolSet.oauth).toMatchObject({
      schemaVersion: 1,
      resource: 'https://mcp.example.com',
      credentialOwner: {
        appId: sourceId,
        nodeId: expect.any(String),
        resource: 'https://mcp.example.com'
      }
    });
    expect(copiedMcpToolSet.oauth).not.toHaveProperty('token');
    expect(copiedMcpToolSet.oauth).not.toHaveProperty('client');

    const copiedNodeId = copiedVersion?.nodes[0].nodeId;
    expect(copiedNodeId).toEqual(expect.any(String));
    const disconnect = await Call(disconnectapi.default, {
      auth: owner,
      body: { appId: copied.data?.appId, nodeId: copiedNodeId, confirm: true }
    });
    expect(disconnect.code).toBe(200);

    const reset = await Call(resetapi.default, {
      auth: owner,
      body: { appId: copied.data?.appId, nodeId: copiedNodeId, confirm: true }
    });
    expect(reset.code).toBe(200);

    const sourceVersionAfterCopyActions = await MongoAppVersion.findOne({
      appId: sourceId,
      isPublish: true
    }).lean();
    const sourceMcpToolSet = sourceVersionAfterCopyActions?.nodes[0].toolConfig?.mcpToolSet;
    if (!sourceMcpToolSet || !('oauth' in sourceMcpToolSet)) throw new Error('Missing MCP OAuth');
    expect(sourceMcpToolSet.oauth).toMatchObject({
      token: { secret: tokenSecret },
      client: { clientId: 'client-id', clientSecret },
      resource: 'https://mcp.example.com'
    });
  });

  it.each([AppTypeEnum.folder, AppTypeEnum.toolFolder])(
    'uses the folder quota when copying %s even when the Agent quota is full',
    async (type) => {
      configureAgentQuota();
      const { owner } = await getFakeUsers(0);
      await MongoApp.insertMany(
        Array.from({ length: 10 }, () => ({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'Agent',
          type: AppTypeEnum.chatAgent
        }))
      );
      const sourceId = await createapi.onCreateApp({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'folder',
        type
      });
      const copy = () =>
        Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(copyapi.default, {
          auth: owner,
          body: { appId: sourceId }
        });
      expect((await copy()).code).toBe(200);
      await MongoApp.insertMany(
        Array.from({ length: getTestInstanceConfig().resource.appFolderMaxAmount - 2 }, () => ({
          teamId: owner.teamId,
          tmbId: owner.tmbId,
          name: 'existing folder',
          type
        }))
      );
      expect((await copy()).error).toBe(TeamErrEnum.appFolderAmountNotEnough);
      expect(await MongoApp.countDocuments({ teamId: owner.teamId, type })).toBe(
        getTestInstanceConfig().resource.appFolderMaxAmount
      );
    }
  );

  it('rolls back legacy Mongo avatar copy on quota rejection or transaction failure and commits it on success', async () => {
    configureAgentQuota();
    const { owner } = await getFakeUsers(0);
    const imageRepo = injectRepo(ImageRepoToken);
    const sourceImage = await imageRepo.create({
      data: {
        teamId: owner.teamId,
        binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        metadata: { mime: 'image/jpeg' }
      }
    });
    const legacyAvatarUrl = `${imageBaseUrl}${sourceImage._id}.jpeg`;
    const sourceId = await createapi.onCreateApp({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name: 'legacy-avatar-source',
      avatar: legacyAvatarUrl,
      type: AppTypeEnum.simple,
      nodes: []
    });

    // 1. 事务提交前失租回滚：使用真实 Mongo 事务验证旧版 Mongo 图片副本随事务一起回滚，不留孤儿记录。
    const actualSessionRun = await vi.importActual<typeof sessionRunModule>(
      '@fastgpt/service/common/mongo/sessionRun'
    );
    const sessionRunSpy = vi
      .spyOn(sessionRunModule, 'mongoSessionRun')
      .mockImplementation(actualSessionRun.mongoSessionRun);
    let leaseAssertCalled = false;
    const leaseLostSpy = vi
      .spyOn(teamLimit, 'withTeamResourceQuotaLock')
      .mockImplementationOnce(async (_opts, fn) =>
        fn({
          signal: new AbortController().signal,
          assertValid: () => {
            leaseAssertCalled = true;
            throw new Error('lease lost during legacy avatar copy');
          }
        })
      );
    try {
      const txFailRes = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
        copyapi.default,
        { auth: owner, body: { appId: sourceId } }
      );
      expect(leaseAssertCalled).toBe(true);
      expect(txFailRes.code).toBe(500);
      expect(txFailRes.error).toBeInstanceOf(Error);
      expect((txFailRes.error as Error).message).toBe('lease lost during legacy avatar copy');
      expect(await MongoApp.countDocuments({ teamId: owner.teamId })).toBe(1);
    } finally {
      sessionRunSpy.mockRestore();
      leaseLostSpy.mockRestore();
    }

    // 2. 配额拒绝：未进入落库事务，不复制旧版 Mongo 图片。
    await MongoApp.insertMany(
      Array.from({ length: 9 }, () => ({
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'existing-agent',
        type: AppTypeEnum.chatAgent
      }))
    );
    const quotaFailRes = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
      copyapi.default,
      { auth: owner, body: { appId: sourceId } }
    );
    expect(quotaFailRes.error).toBe(TeamErrEnum.appAmountNotEnough);

    // 腾出 1 个配额后复制成功，校验最终仅有「原图 + 成功副本」2 条图片记录（前两次失败均产生 0 条孤儿）。
    await MongoApp.deleteOne({ teamId: owner.teamId, name: 'existing-agent' });
    const successRes = await Call<CopyAppBodyType, Record<string, never>, CopyAppResponseType>(
      copyapi.default,
      { auth: owner, body: { appId: sourceId } }
    );
    expect(successRes.code).toBe(200);
    const copiedApp = await MongoApp.findById(successRes.data.appId).lean();
    expect(copiedApp?.avatar).toContain(imageBaseUrl);
    expect(copiedApp?.avatar).not.toBe(legacyAvatarUrl);
    expect(await imageRepo.deleteByTeam({ teamId: owner.teamId })).toBe(2);
  });
});
