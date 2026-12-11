import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import {
  SystemToolSecretInputTypeEnum,
  SystemToolSecretMaskedValue
} from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import {
  TeamAppCreateRoleVal,
  TeamManageRoleVal
} from '@fastgpt/global/support/permission/user/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import {
  assertHomeChatNodesTeamSecretAccess,
  assertSelectedToolsTeamSecretAccess
} from '@fastgpt/service/core/plugin/secret/nodeGuard';
import { resolveSystemToolInputConfig } from '@fastgpt/service/core/plugin/secret/service';
import { OrgRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { getUser } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTestProLicense } from '../../../../packages/service/test/utils/instanceConfig';

// 恢复真实 MongoDB session，验证工具密钥 CRUD 与应用保存/复制走真实事务。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

import appCopyHandler from '@/pages/api/core/app/copy';
import appCreateHandler from '@/pages/api/core/app/create';
import transitionWorkflowHandler from '@/pages/api/core/app/transitionWorkflow';
import appPublishHandler from '@/pages/api/core/app/version/publish';
import secretCreateHandler from '@/pages/api/core/plugin/team/secret/create';
import secretDeleteHandler from '@/pages/api/core/plugin/team/secret/delete';
import secretDetailHandler from '@/pages/api/core/plugin/team/secret/detail';
import secretListHandler from '@/pages/api/core/plugin/team/secret/list';
import secretUpdateHandler from '@/pages/api/core/plugin/team/secret/update';
import workflowDebugHandler from '@/pages/api/core/workflow/debug';

const SEARXNG_V1_SCHEMA = {
  type: 'object',
  required: ['apiKey'],
  properties: {
    apiKey: {
      type: 'string',
      title: 'API Key',
      isSecret: true
    },
    baseUrl: {
      type: 'string',
      title: 'Base URL'
    }
  }
} as const;

const SEARXNG_V2_SCHEMA = {
  type: 'object',
  required: ['apiKey', 'extraToken'],
  properties: {
    apiKey: {
      type: 'string',
      title: 'API Key',
      isSecret: true
    },
    extraToken: {
      type: 'string',
      title: 'Extra Token',
      isSecret: true
    },
    baseUrl: {
      type: 'string',
      title: 'Base URL'
    }
  }
} as const;

const WEATHER_V1_SCHEMA = {
  type: 'object',
  required: ['apiKey'],
  properties: {
    apiKey: {
      type: 'string',
      title: 'Weather API Key',
      isSecret: true
    }
  }
} as const;

const buildWorkflowNodes = ({
  toolSecretConfig,
  agentToolSecretConfig,
  toolId = 'systemTool-searxng/search',
  source = 'system',
  toolName = 'Searxng Search'
}: {
  toolSecretConfig?: Record<string, unknown>;
  agentToolSecretConfig?: Record<string, unknown>;
  toolId?: string;
  source?: string;
  toolName?: string;
}): StoreNodeItemType[] => {
  const nodes: StoreNodeItemType[] = [
    {
      nodeId: 'start-1',
      flowNodeType: FlowNodeTypeEnum.workflowStart,
      name: 'Start',
      inputs: [],
      outputs: []
    }
  ];

  if (toolSecretConfig !== undefined) {
    nodes.push({
      nodeId: 'tool-1',
      flowNodeType: FlowNodeTypeEnum.tool,
      name: toolName,
      pluginId: toolId,
      toolConfig: {
        systemTool: {
          toolId,
          source
        }
      },
      inputs: [
        {
          key: NodeInputKeyEnum.systemInputConfig,
          label: 'System Input Config',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: toolSecretConfig
        }
      ],
      outputs: []
    });
  }

  if (agentToolSecretConfig !== undefined) {
    nodes.push({
      nodeId: 'agent-1',
      flowNodeType: FlowNodeTypeEnum.agent,
      name: 'Agent',
      inputs: [
        {
          key: NodeInputKeyEnum.selectedTools,
          label: 'Selected tools',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: [
            {
              id: toolId,
              toolConfig: {
                systemTool: {
                  toolId,
                  source
                }
              },
              config: {
                [NodeInputKeyEnum.systemInputConfig]: agentToolSecretConfig
              }
            }
          ]
        }
      ],
      outputs: []
    });
  }

  return nodes;
};

const grantTeamRole = async (user: parseHeaderCertRet, role: number) => {
  await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
    resourceType: PerResourceTypeEnum.team,
    teamId: user.teamId,
    collaborator: { tmbId: user.tmbId },
    permission: role
  });
};

const grantAppRole = async ({
  teamId,
  appId,
  tmbId,
  role
}: {
  teamId: string;
  appId: string;
  tmbId: string;
  role: number;
}) => {
  await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
    resourceType: PerResourceTypeEnum.app,
    teamId,
    resourceId: appId,
    collaborator: { tmbId },
    permission: role
  });
};

describe('Team tool secret end-to-end integration', () => {
  let teamOwner: parseHeaderCertRet;
  let memberA: parseHeaderCertRet;
  let memberB: parseHeaderCertRet;
  let memberC: parseHeaderCertRet;
  let memberD: parseHeaderCertRet;
  let memberE: parseHeaderCertRet;

  beforeEach(async () => {
    setTestProLicense(true);
    const suffix = new Types.ObjectId().toString().slice(-6);
    teamOwner = await getUser(`secret-owner-${suffix}`);
    memberA = await getUser(`secret-a-${suffix}`, teamOwner.teamId);
    memberB = await getUser(`secret-b-${suffix}`, teamOwner.teamId);
    memberC = await getUser(`secret-c-${suffix}`, teamOwner.teamId);
    memberD = await getUser(`secret-d-${suffix}`, teamOwner.teamId);
    memberE = await getUser(`secret-e-${suffix}`, teamOwner.teamId);

    await Promise.all([
      grantTeamRole(memberA, TeamAppCreateRoleVal),
      grantTeamRole(memberB, TeamAppCreateRoleVal)
    ]);

    // 仅 mock 外部工具元数据仓储边界，其余权限/事务/加解密/API handler 全部走真实实现。
    vi.spyOn(SystemToolRepo.getInstance(), 'getSystemToolDetail').mockImplementation(
      async ({ pluginId, version }) => {
        const normalizedId = String(pluginId);
        if (normalizedId.includes('weather')) {
          return {
            secretSchema: WEATHER_V1_SCHEMA
          } as any;
        }
        if (version === 'v2') {
          return {
            secretSchema: SEARXNG_V2_SCHEMA
          } as any;
        }
        return {
          secretSchema: SEARXNG_V1_SCHEMA
        } as any;
      }
    );
  });

  afterEach(() => {
    setTestProLicense(false);
    vi.restoreAllMocks();
  });

  describe('CRUD, write-only encryption, fine-grained sharing, and owner-only isolation', () => {
    it('normalizes parent toolId, encrypts secrets at rest, preserves masked values on incremental edit, resolves member/group/org sharing, enforces creator-only management, and cleans ACLs on delete', async () => {
      // 1. 创建私有密钥（通过工具集子工具 ID 创建，应归一到父工具 pluginId）
      const createRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: '生产密钥 A',
          description: '初始描述',
          collaborators: [],
          secretsVal: {
            apiKey: 'sk-live-alpha-001',
            baseUrl: 'https://search.example.com'
          }
        }
      });

      expect(createRes.code).toBe(200);
      const secretId = createRes.data.id;
      expect(createRes.data).toMatchObject({
        name: '生产密钥 A',
        description: '初始描述',
        isOwner: true,
        isShared: false,
        available: true,
        missingRequiredKeys: []
      });

      // 校验 MongoDB 落库：pluginId 归一到父工具，密文字段以加密对象存储且不落明文
      const rawDoc = await connectionMongo.connection.db
        ?.collection('plugin_tool_secrets')
        .findOne({ _id: new Types.ObjectId(secretId) });
      expect(rawDoc).toBeTruthy();
      expect(rawDoc?.pluginId).toBe('searxng');
      expect(rawDoc?.source).toBe('system');
      expect(rawDoc?.secretsVal?.baseUrl).toBe('https://search.example.com');
      expect(rawDoc?.secretsVal?.apiKey).toEqual({
        secret: expect.any(String)
      });
      expect(rawDoc?.secretsVal?.apiKey?.secret).not.toBe('');
      expect(JSON.stringify(rawDoc)).not.toContain('sk-live-alpha-001');

      // 2. 同名冲突与缺必填字段校验、跨成员 debug source 隔离
      const duplicateRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng',
          source: 'system',
          version: 'v1',
          name: '生产密钥 A',
          collaborators: [],
          secretsVal: { apiKey: 'sk-dup' }
        }
      });
      expect(duplicateRes.code).toBe(500);
      expect(String(duplicateRes.error?.message || duplicateRes.error)).toContain(
        'same name already exists'
      );

      const missingRequiredRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng',
          source: 'system',
          version: 'v1',
          name: '缺必填字段',
          collaborators: [],
          secretsVal: { baseUrl: 'https://only-url.example.com' }
        }
      });
      expect(missingRequiredRes.code).toBe(500);
      expect(String(missingRequiredRes.error?.message || missingRequiredRes.error)).toContain(
        'Missing required'
      );

      const crossDebugRes = await Call(secretCreateHandler, {
        auth: memberB,
        body: {
          toolId: 'systemTool-searxng',
          source: `debug:tmbId:${memberA.tmbId}`,
          version: 'v1',
          name: '他人调试工具密钥',
          collaborators: [],
          secretsVal: { apiKey: 'sk-debug' }
        }
      });
      expect(crossDebugRes.code).toBe(500);
      expect(String(crossDebugRes.error?.message || crossDebugRes.error)).toContain(
        'debug tool secrets of another member'
      );

      // 3. 创建者读取脱敏详情（密文字段返回固定占位符，明文字段原样返回）
      const detailRes = await Call(secretDetailHandler, {
        auth: memberA,
        query: { id: secretId, version: 'v1' }
      });
      expect(detailRes.code).toBe(200);
      expect(detailRes.data).toMatchObject({
        id: secretId,
        pluginId: 'searxng',
        source: 'system',
        isShared: false,
        collaborators: [],
        secretsVal: {
          apiKey: SystemToolSecretMaskedValue,
          baseUrl: 'https://search.example.com'
        }
      });

      // 4. 创建群组（包含 memberC）与两级组织（parentOrg -> childOrg，memberD 在 childOrg）
      const group = await injectRepo(MemberGroupRepoToken).create({
        data: {
          teamId: teamOwner.teamId,
          name: '研发组'
        }
      });
      await injectRepo(GroupMemberRepoToken).create({
        data: {
          groupId: group._id,
          tmbId: memberC.tmbId
        }
      });

      const orgRepo = injectRepo(OrgRepoToken);
      const parentOrg = await orgRepo.create({
        data: {
          teamId: teamOwner.teamId,
          name: '技术部',
          pathId: 'tech',
          path: ''
        }
      });
      const childOrg = await orgRepo.create({
        data: {
          teamId: teamOwner.teamId,
          name: '平台组',
          pathId: 'platform',
          path: '/tech'
        }
      });
      await injectRepo(OrgMemberRepoToken).createMany({
        items: [
          {
            teamId: teamOwner.teamId,
            orgId: childOrg._id,
            tmbId: memberD.tmbId
          }
        ]
      });

      // 5. 增量编辑：传占位符保留原密文 + 修改非密文字段 + 细粒度共享给 memberB / group / parentOrg（含重复项与创建者自身去重）
      const updateRes = await Call(secretUpdateHandler, {
        auth: memberA,
        body: {
          id: secretId,
          version: 'v1',
          name: '生产密钥 A-已更新',
          description: '团队共享',
          collaborators: [
            { tmbId: memberA.tmbId },
            { tmbId: memberB.tmbId },
            { tmbId: memberB.tmbId },
            { groupId: String(group._id) },
            { orgId: String(parentOrg._id) }
          ],
          secretsVal: {
            apiKey: SystemToolSecretMaskedValue,
            baseUrl: 'https://search-v2.example.com'
          }
        }
      });
      expect(updateRes.code).toBe(200);
      expect(updateRes.data).toMatchObject({
        id: secretId,
        name: '生产密钥 A-已更新',
        isOwner: true,
        isShared: true,
        available: true
      });

      // 验证 ResourcePermission 中仅写入 3 条 ReadRoleVal 记录，排除创建者自身与重复项
      const aclRows = await injectRepo(ResourcePermissionRepoToken).findByResource({
        teamId: teamOwner.teamId,
        resourceType: PerResourceTypeEnum.toolSecret,
        resourceId: secretId
      });
      expect(aclRows).toHaveLength(3);
      expect(aclRows.every((row) => row.permission === ReadRoleVal)).toBe(true);
      expect(aclRows.some((row) => String(row.tmbId) === memberA.tmbId)).toBe(false);

      // 验证占位符未覆盖真实密文：运行时仍解密出原始 sk-live-alpha-001，同时 baseUrl 已更新
      const resolvedAfterEdit = await resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId
        },
        teamId: teamOwner.teamId,
        toolId: 'systemTool-searxng/search',
        runtimeToolSource: 'system',
        inputList: jsonSchema2SecretInput({ jsonSchema: SEARXNG_V1_SCHEMA as any })
      });
      expect(resolvedAfterEdit).toEqual({
        useSystemKey: false,
        inputConfigParams: {
          apiKey: 'sk-live-alpha-001',
          baseUrl: 'https://search-v2.example.com'
        }
      });

      // 6. 可见性矩阵：memberB（直授）/ memberC（群组）/ memberD（子部门继承父部门）均在 teamSecrets 可见；
      // 未授权成员 memberE 与团队所有者 teamOwner 均不可见！
      for (const viewer of [memberB, memberC, memberD]) {
        const listRes = await Call(secretListHandler, {
          auth: viewer,
          query: { pluginId: 'systemTool-searxng/search', source: 'system', version: 'v1' }
        });
        expect(listRes.code).toBe(200);
        expect(listRes.data.mySecrets).toHaveLength(0);
        expect(listRes.data.teamSecrets).toHaveLength(1);
        expect(listRes.data.teamSecrets[0]).toMatchObject({
          id: secretId,
          name: '生产密钥 A-已更新',
          isOwner: false,
          isShared: true,
          available: true
        });
      }

      for (const unauthorized of [memberE, teamOwner]) {
        const listRes = await Call(secretListHandler, {
          auth: unauthorized,
          query: { pluginId: 'systemTool-searxng/search', source: 'system', version: 'v1' }
        });
        expect(listRes.code).toBe(200);
        expect(listRes.data.mySecrets).toHaveLength(0);
        expect(listRes.data.teamSecrets).toHaveLength(0);
      }

      // 7. 严格创建者隔离：已共享协作者 memberB 与团队所有者 teamOwner 均无权 detail / update / delete
      for (const actor of [memberB, teamOwner]) {
        const deniedDetail = await Call(secretDetailHandler, {
          auth: actor,
          query: { id: secretId }
        });
        expect(deniedDetail.code).toBe(500);
        expect(String(deniedDetail.error?.message || deniedDetail.error)).toContain(
          'No permission to access'
        );

        const deniedUpdate = await Call(secretUpdateHandler, {
          auth: actor,
          body: { id: secretId, name: '越权篡改' }
        });
        expect(deniedUpdate.code).toBe(500);
        expect(String(deniedUpdate.error?.message || deniedUpdate.error)).toContain(
          'No permission to update'
        );

        const deniedDelete = await Call(secretDeleteHandler, {
          auth: actor,
          query: { id: secretId }
        });
        expect(deniedDelete.code).toBe(500);
        expect(String(deniedDelete.error?.message || deniedDelete.error)).toContain(
          'No permission to delete'
        );
      }

      // 8. 创建者删除密钥：同步事务级清理主表与 ResourcePermission
      const deleteRes = await Call(secretDeleteHandler, {
        auth: memberA,
        query: { id: secretId }
      });
      expect(deleteRes.code).toBe(200);

      const docAfterDelete = await connectionMongo.connection.db
        ?.collection('plugin_tool_secrets')
        .findOne({ _id: new Types.ObjectId(secretId) });
      expect(docAfterDelete).toBeNull();

      const aclAfterDelete = await injectRepo(ResourcePermissionRepoToken).findByResource({
        teamId: teamOwner.teamId,
        resourceType: PerResourceTypeEnum.toolSecret,
        resourceId: secretId
      });
      expect(aclAfterDelete).toHaveLength(0);
    });
  });

  describe('App/Workflow binding, collaborator edit preservation, and tampering guards', () => {
    it('stores pure team bindings on create, allows collaborators to inspect/preserve existing private bindings, and blocks unauthorized secret injection or team-plugin system secrets', async () => {
      const privRes1 = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: 'A 私有密钥 1',
          collaborators: [],
          secretsVal: { apiKey: 'sk-priv-1', baseUrl: 'https://priv1.example.com' }
        }
      });
      const privRes2 = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: 'A 私有密钥 2',
          collaborators: [],
          secretsVal: { apiKey: 'sk-priv-2' }
        }
      });
      const sharedRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: 'A 共享密钥',
          collaborators: [{ tmbId: memberB.tmbId }],
          secretsVal: { apiKey: 'sk-shared-1', baseUrl: 'https://shared.example.com' }
        }
      });
      const weatherRes = await Call(secretCreateHandler, {
        auth: memberB,
        body: {
          toolId: 'systemTool-weather',
          source: 'system',
          version: 'v1',
          name: 'B 天气密钥',
          collaborators: [],
          secretsVal: { apiKey: 'sk-weather-1' }
        }
      });

      const privSecretId1 = privRes1.data.id;
      const privSecretId2 = privRes2.data.id;
      const sharedSecretId = sharedRes.data.id;
      const weatherSecretId = weatherRes.data.id;

      // 1. memberA 创建工作流应用：独立工具节点绑定私有密钥，Agent 子工具绑定共享密钥
      const createAppRes = await Call(appCreateHandler, {
        auth: memberA,
        body: {
          name: 'Secret Guard Workflow',
          type: AppTypeEnum.workflow,
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId1
            },
            agentToolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: sharedSecretId
            }
          }),
          edges: []
        }
      });
      expect(createAppRes.code).toBe(200);
      const appId = createAppRes.data;

      // 校验数据库落库的 AppVersion：仅保留纯洁的 { type, secretId }，不泄露任何明文或密文 value
      const appVersionRepo = injectRepo(AppVersionRepoToken);
      const initialVersion = await appVersionRepo.findLatestByAppId({ appId });
      expect(initialVersion).toBeTruthy();
      const initialNodes = (initialVersion?.nodes ?? []) as StoreNodeItemType[];
      const toolNode = initialNodes.find((n) => n.nodeId === 'tool-1');
      const agentNode = initialNodes.find((n) => n.nodeId === 'agent-1');
      const toolSecretInput = toolNode?.inputs.find(
        (i) => i.key === NodeInputKeyEnum.systemInputConfig
      );
      const agentSelectedTools = agentNode?.inputs.find(
        (i) => i.key === NodeInputKeyEnum.selectedTools
      )?.value as any[];

      expect(toolSecretInput?.value).toEqual({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: privSecretId1
      });
      expect(agentSelectedTools[0]?.config?.[NodeInputKeyEnum.systemInputConfig]).toEqual({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: sharedSecretId
      });
      expect(JSON.stringify(initialVersion)).not.toContain('sk-priv-1');
      expect(JSON.stringify(initialVersion)).not.toContain('sk-shared-1');

      // 2. 授予 memberB 该应用的写权限，校验 list?appId=...&selectedSecretId=... 脱敏回显与防枚举边界
      await grantAppRole({
        teamId: teamOwner.teamId,
        appId,
        tmbId: memberB.tmbId,
        role: WriteRoleVal
      });

      const inspectWithAppRes = await Call(secretListHandler, {
        auth: memberB,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          appId,
          selectedSecretId: privSecretId1
        }
      });
      expect(inspectWithAppRes.code).toBe(200);
      expect(inspectWithAppRes.data.teamSecrets.map((s: { id: string }) => s.id)).toEqual([
        sharedSecretId
      ]);
      expect(inspectWithAppRes.data.selectedSecretStatus).toMatchObject({
        id: privSecretId1,
        exists: true,
        available: true,
        isOwner: false,
        isShared: false,
        name: 'A 私有密钥 1'
      });

      // 未传 appId（普通成员无 TeamManagePermissionVal）尝试探测他人私有 secretId 应返回 exists: false
      const probeWithoutAppRes = await Call(secretListHandler, {
        auth: memberB,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          selectedSecretId: privSecretId1
        }
      });
      expect(probeWithoutAppRes.code).toBe(200);
      expect(probeWithoutAppRes.data.selectedSecretStatus).toMatchObject({
        id: privSecretId1,
        exists: false,
        available: false
      });

      // 3. memberB 修改无关节点名称并发布，未变更 secretId -> 放行并保留原有绑定
      const preservedPublishRes = await Call(appPublishHandler, {
        auth: memberB,
        query: { appId },
        body: {
          nodes: buildWorkflowNodes({
            toolName: 'Searxng Search Renamed',
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId1
            },
            agentToolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: sharedSecretId
            }
          }),
          edges: [],
          isPublish: true,
          versionName: 'collab-edit'
        }
      });
      expect(preservedPublishRes.code).toBe(200);

      const latestVersion = await appVersionRepo.findLatestByAppId({ appId });
      expect(latestVersion?.versionName).toBe('collab-edit');
      const latestNodes = (latestVersion?.nodes ?? []) as StoreNodeItemType[];
      const preservedToolInput = latestNodes
        .find((n) => n.nodeId === 'tool-1')
        ?.inputs.find((i) => i.key === NodeInputKeyEnum.systemInputConfig);
      expect(preservedToolInput?.value).toEqual({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: privSecretId1
      });

      // 4. memberB 篡改绑定为 memberA 另一条未共享私有密钥 privSecretId2 -> 拦截
      const tamperPublishRes = await Call(appPublishHandler, {
        auth: memberB,
        query: { appId },
        body: {
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId2
            }
          }),
          edges: [],
          isPublish: false
        }
      });
      expect(tamperPublishRes.code).toBe(500);
      expect(String(tamperPublishRes.error?.message || tamperPublishRes.error)).toContain(
        'No permission to use the selected tool secret'
      );

      // 5. memberB 绑定工具不匹配的密钥（weather 密钥绑到 searxng 节点）-> 拦截
      const mismatchPublishRes = await Call(appPublishHandler, {
        auth: memberB,
        query: { appId },
        body: {
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: weatherSecretId
            }
          }),
          edges: [],
          isPublish: false
        }
      });
      expect(mismatchPublishRes.code).toBe(500);
      expect(String(mismatchPublishRes.error?.message || mismatchPublishRes.error)).toContain(
        'does not match this tool'
      );

      // 6. 团队自安装插件禁止绑定 system 密钥（create & publish 双拦截）
      const teamPluginSource = `teamId:${teamOwner.teamId}`;
      const teamPluginCreateRes = await Call(appCreateHandler, {
        auth: memberB,
        body: {
          name: 'Team Plugin System Secret Blocked',
          type: AppTypeEnum.workflow,
          nodes: buildWorkflowNodes({
            toolId: 'systemTool-team-custom',
            source: teamPluginSource,
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.system
            }
          }),
          edges: []
        }
      });
      expect(teamPluginCreateRes.code).toBe(500);
      expect(String(teamPluginCreateRes.error?.message || teamPluginCreateRes.error)).toContain(
        'Team plugins do not support system secrets'
      );

      const teamPluginPublishRes = await Call(appPublishHandler, {
        auth: memberB,
        query: { appId },
        body: {
          nodes: buildWorkflowNodes({
            toolId: 'systemTool-team-custom',
            source: teamPluginSource,
            agentToolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.system
            }
          }),
          edges: [],
          isPublish: false
        }
      });
      expect(teamPluginPublishRes.code).toBe(500);
      expect(String(teamPluginPublishRes.error?.message || teamPluginPublishRes.error)).toContain(
        'Team plugins do not support system secrets'
      );

      // 7. workflow/debug 守卫：memberB 篡改草稿传入未授权 privSecretId2 -> 执行前拦截
      const debugTamperRes = await Call(workflowDebugHandler, {
        auth: memberB,
        body: {
          appId,
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId2
            }
          }),
          edges: []
        }
      });
      expect(debugTamperRes.code).toBe(500);
      expect(String(debugTamperRes.error?.message || debugTamperRes.error)).toContain(
        'No permission to use the selected tool secret'
      );
    });
  });

  describe('App copy, workflow transition, share revocation, and runtime resolution', () => {
    it('strips unauthorized secrets on app/copy & transitionWorkflow, preserves already-bound apps after share revocation while revoking new binding/copy access, and enforces version & deletion checks at runtime', async () => {
      const privRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: 'A 私有密钥',
          collaborators: [],
          secretsVal: { apiKey: 'sk-owner-priv', baseUrl: 'https://owner-priv.example.com' }
        }
      });
      const sharedRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: 'A 临时共享密钥',
          collaborators: [{ tmbId: memberB.tmbId }],
          secretsVal: { apiKey: 'sk-team-shared', baseUrl: 'https://team-shared.example.com' }
        }
      });
      const privSecretId = privRes.data.id;
      const sharedSecretId = sharedRes.data.id;

      // memberA 创建同时含私有密钥（tool-1）与共享密钥（agent-1）的应用
      const createAppRes = await Call(appCreateHandler, {
        auth: memberA,
        body: {
          name: 'Source App For Copy',
          type: AppTypeEnum.workflow,
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId
            },
            agentToolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: sharedSecretId
            }
          }),
          edges: []
        }
      });
      expect(createAppRes.code).toBe(200);
      const sourceAppId = createAppRes.data;

      await grantAppRole({
        teamId: teamOwner.teamId,
        appId: sourceAppId,
        tmbId: memberB.tmbId,
        role: WriteRoleVal
      });

      // 1. memberB 复制应用：无权的 privSecretId 自动剥离，有权的 sharedSecretId 保持纯洁绑定保留
      const copyRes = await Call(appCopyHandler, {
        auth: memberB,
        body: { appId: sourceAppId }
      });
      expect(copyRes.code).toBe(200);
      const copiedAppId = copyRes.data.appId;

      const appVersionRepo = injectRepo(AppVersionRepoToken);
      const copiedVersion = await appVersionRepo.findLatestByAppId({ appId: copiedAppId });
      const copiedNodes = (copiedVersion?.nodes ?? []) as StoreNodeItemType[];
      const copiedToolInput = copiedNodes
        .find((n) => n.nodeId === 'tool-1')
        ?.inputs.find((i) => i.key === NodeInputKeyEnum.systemInputConfig);
      const copiedAgentTools = copiedNodes
        .find((n) => n.nodeId === 'agent-1')
        ?.inputs.find((i) => i.key === NodeInputKeyEnum.selectedTools)?.value as any[];

      expect(copiedToolInput?.value).toEqual({
        type: SystemToolSecretInputTypeEnum.manual,
        value: {},
        unconfigured: true
      });
      expect(copiedAgentTools[0]?.config?.[NodeInputKeyEnum.systemInputConfig]).toEqual({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: sharedSecretId
      });

      // 2. transitionWorkflow (createNew=true)：当应用所有者转为新工作流时，无权的他人私有密钥同样会被剥离
      await grantTeamRole(teamOwner, TeamManageRoleVal);
      const simpleAppRes = await Call(appCreateHandler, {
        auth: memberB,
        body: {
          name: 'Simple App For Transition',
          type: AppTypeEnum.simple,
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: sharedSecretId
            }
          }),
          edges: []
        }
      });
      expect(simpleAppRes.code).toBe(200);
      const simpleAppId = simpleAppRes.data;

      // memberA 协作编辑该应用，将 agent-1 绑定为 memberA 的私有密钥 privSecretId
      await grantAppRole({
        teamId: teamOwner.teamId,
        appId: simpleAppId,
        tmbId: memberA.tmbId,
        role: WriteRoleVal
      });
      const collabBindRes = await Call(appPublishHandler, {
        auth: memberA,
        query: { appId: simpleAppId },
        body: {
          nodes: buildWorkflowNodes({
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: sharedSecretId
            },
            agentToolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId
            }
          }),
          edges: [],
          isPublish: true,
          versionName: 'v-with-priv'
        }
      });
      expect(collabBindRes.code).toBe(200);

      // memberB 作为应用所有者以 createNew=true 转为新工作流：保留 sharedSecretId，剥离 privSecretId
      const transitionRes = await Call(transitionWorkflowHandler, {
        auth: memberB,
        body: { appId: simpleAppId, createNew: true }
      });
      expect(transitionRes.code).toBe(200);
      const transitionedAppId = transitionRes.data.id;
      const transitionedVersion = await appVersionRepo.findLatestByAppId({
        appId: transitionedAppId
      });
      const transitionedNodes = (transitionedVersion?.nodes ?? []) as StoreNodeItemType[];
      expect(
        transitionedNodes
          .find((n) => n.nodeId === 'tool-1')
          ?.inputs.find((i) => i.key === NodeInputKeyEnum.systemInputConfig)?.value
      ).toEqual({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: sharedSecretId
      });
      const transitionedAgentTools = transitionedNodes
        .find((n) => n.nodeId === 'agent-1')
        ?.inputs.find((i) => i.key === NodeInputKeyEnum.selectedTools)?.value as any[];
      expect(transitionedAgentTools[0]?.config?.[NodeInputKeyEnum.systemInputConfig]).toEqual({
        type: SystemToolSecretInputTypeEnum.manual,
        value: {},
        unconfigured: true
      });

      // 3. 撤回共享前：memberB 副本应用在 list 与运行时均可用
      const v1InputList = jsonSchema2SecretInput({ jsonSchema: SEARXNG_V1_SCHEMA as any });
      const v2InputList = jsonSchema2SecretInput({ jsonSchema: SEARXNG_V2_SCHEMA as any });

      const statusBeforeRevoke = await Call(secretListHandler, {
        auth: memberB,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          appId: copiedAppId,
          selectedSecretId: sharedSecretId
        }
      });
      expect(statusBeforeRevoke.code).toBe(200);
      expect(statusBeforeRevoke.data.selectedSecretStatus).toMatchObject({
        id: sharedSecretId,
        exists: true,
        available: true
      });

      const runBeforeRevoke = await resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: sharedSecretId
        },
        teamId: teamOwner.teamId,
        toolId: 'systemTool-searxng/search',
        runtimeToolSource: 'system',
        inputList: v1InputList
      });
      expect(runBeforeRevoke).toEqual({
        useSystemKey: false,
        inputConfigParams: {
          apiKey: 'sk-team-shared',
          baseUrl: 'https://team-shared.example.com'
        }
      });

      // 4. memberA 撤回团队共享（collaborators: []）
      const revokeRes = await Call(secretUpdateHandler, {
        auth: memberA,
        body: {
          id: sharedSecretId,
          collaborators: []
        }
      });
      expect(revokeRes.code).toBe(200);
      expect(revokeRes.data.isShared).toBe(false);

      // 撤回后：memberB 的团队密钥列表中不再可见，且再次复制应用时该密钥会被剥离；
      // 但已绑进 copiedAppId 的节点保持可用（随应用生效，彻底停用由创建者删除密钥触发）
      const statusAfterRevoke = await Call(secretListHandler, {
        auth: memberB,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          appId: copiedAppId,
          selectedSecretId: sharedSecretId
        }
      });
      expect(statusAfterRevoke.code).toBe(200);
      expect(statusAfterRevoke.data.teamSecrets).toHaveLength(0);
      expect(statusAfterRevoke.data.selectedSecretStatus).toMatchObject({
        id: sharedSecretId,
        exists: true,
        available: true,
        isShared: false
      });

      const copyAfterRevokeRes = await Call(appCopyHandler, {
        auth: memberB,
        body: { appId: copiedAppId }
      });
      expect(copyAfterRevokeRes.code).toBe(200);
      const copiedAfterRevokeVersion = await appVersionRepo.findLatestByAppId({
        appId: copyAfterRevokeRes.data.appId
      });
      const copiedAfterRevokeNodes = (copiedAfterRevokeVersion?.nodes ?? []) as StoreNodeItemType[];
      const copiedAfterRevokeAgentTools = copiedAfterRevokeNodes
        .find((n) => n.nodeId === 'agent-1')
        ?.inputs.find((i) => i.key === NodeInputKeyEnum.selectedTools)?.value as any[];
      expect(copiedAfterRevokeAgentTools[0]?.config?.[NodeInputKeyEnum.systemInputConfig]).toEqual({
        type: SystemToolSecretInputTypeEnum.manual,
        value: {},
        unconfigured: true
      });

      const runAfterRevoke = await resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: sharedSecretId
        },
        teamId: teamOwner.teamId,
        toolId: 'systemTool-searxng/search',
        runtimeToolSource: 'system',
        inputList: v1InputList
      });
      expect(runAfterRevoke.inputConfigParams.apiKey).toBe('sk-team-shared');
      expect(runAfterRevoke.useSystemKey).toBe(false);

      const ownerPrivateRun = await resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: privSecretId
        },
        teamId: teamOwner.teamId,
        toolId: 'systemTool-searxng/search',
        runtimeToolSource: 'system',
        inputList: v1InputList
      });
      expect(ownerPrivateRun.inputConfigParams.apiKey).toBe('sk-owner-priv');

      // 5. 工具升级到 v2（新增必填字段 extraToken）：列表标红不可用，运行时报错，补填后恢复
      const v2ListRes = await Call(secretListHandler, {
        auth: memberA,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v2'
        }
      });
      expect(v2ListRes.code).toBe(200);
      const privItemV2 = v2ListRes.data.mySecrets.find(
        (s: { id: string }) => s.id === privSecretId
      );
      expect(privItemV2).toMatchObject({
        available: false,
        missingRequiredKeys: ['extraToken']
      });

      await expect(
        resolveSystemToolInputConfig({
          systemInputConfig: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: privSecretId
          },
          teamId: teamOwner.teamId,
          toolId: 'systemTool-searxng/search',
          runtimeToolSource: 'system',
          inputList: v2InputList
        })
      ).rejects.toThrow('missing required fields for this tool version: extraToken');

      // 增量补填 extraToken（同时保留 apiKey 占位符），升级后恢复可用
      const upgradeUpdateRes = await Call(secretUpdateHandler, {
        auth: memberA,
        body: {
          id: privSecretId,
          version: 'v2',
          secretsVal: {
            apiKey: SystemToolSecretMaskedValue,
            extraToken: 'tok-v2-secret',
            baseUrl: 'https://owner-priv.example.com'
          }
        }
      });
      expect(upgradeUpdateRes.code).toBe(200);
      expect(upgradeUpdateRes.data).toMatchObject({
        available: true,
        missingRequiredKeys: []
      });

      const runV2Resolved = await resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: privSecretId
        },
        teamId: teamOwner.teamId,
        toolId: 'systemTool-searxng/search',
        runtimeToolSource: 'system',
        inputList: v2InputList
      });
      expect(runV2Resolved).toEqual({
        useSystemKey: false,
        inputConfigParams: {
          apiKey: 'sk-owner-priv',
          extraToken: 'tok-v2-secret',
          baseUrl: 'https://owner-priv.example.com'
        }
      });

      // 6. 删除密钥后运行时报错 + 团队插件运行时拒绝 system 密钥
      const deletePrivRes = await Call(secretDeleteHandler, {
        auth: memberA,
        query: { id: privSecretId }
      });
      expect(deletePrivRes.code).toBe(200);

      await expect(
        resolveSystemToolInputConfig({
          systemInputConfig: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: privSecretId
          },
          teamId: teamOwner.teamId,
          toolId: 'systemTool-searxng/search',
          runtimeToolSource: 'system',
          inputList: v2InputList
        })
      ).rejects.toThrow('does not exist or has been deleted');

      await expect(
        resolveSystemToolInputConfig({
          systemInputConfig: {
            type: SystemToolSecretInputTypeEnum.system
          },
          teamId: teamOwner.teamId,
          toolId: 'systemTool-team-custom',
          runtimeToolSource: `teamId:${teamOwner.teamId}`,
          inputList: v1InputList
        })
      ).rejects.toThrow('Team plugins do not support system secrets');
    });
  });

  describe('Team chat home settings inspection and node guards', () => {
    it('allows team admins to inspect ChatSetting-bound secrets without appId, preserves persisted bindings after share revocation, and guards selectedTools/chatHome saves', async () => {
      await grantTeamRole(teamOwner, TeamManageRoleVal);

      const privRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: '首页私有密钥',
          collaborators: [],
          secretsVal: { apiKey: 'sk-home-priv' }
        }
      });
      const sharedRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          name: '首页共享密钥',
          collaborators: [{ tmbId: memberB.tmbId }],
          secretsVal: { apiKey: 'sk-home-shared' }
        }
      });
      const privSecretId = privRes.data.id;
      const sharedSecretId = sharedRes.data.id;

      const homeAppRes = await Call(appCreateHandler, {
        auth: teamOwner,
        body: {
          name: 'Team Home App',
          type: AppTypeEnum.workflow,
          nodes: buildWorkflowNodes({}),
          edges: []
        }
      });
      expect(homeAppRes.code).toBe(200);
      const homeAppId = homeAppRes.data;

      await injectRepo(ChatSettingRepoToken).create({
        data: {
          teamId: teamOwner.teamId,
          appId: homeAppId,
          selectedTools: [
            {
              pluginId: 'systemTool-searxng/search',
              source: 'system',
              inputs: {
                [NodeInputKeyEnum.systemInputConfig]: {
                  type: SystemToolSecretInputTypeEnum.team,
                  secretId: privSecretId
                }
              }
            },
            {
              pluginId: 'systemTool-searxng',
              source: 'system',
              inputs: {
                [NodeInputKeyEnum.systemInputConfig]: {
                  type: SystemToolSecretInputTypeEnum.team,
                  secretId: sharedSecretId
                }
              }
            }
          ]
        }
      });

      // 团队管理员无 appId 时可查看已绑定到 ChatSetting 的他人私有密钥脱敏状态
      const adminInspectPriv = await Call(secretListHandler, {
        auth: teamOwner,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          selectedSecretId: privSecretId
        }
      });
      expect(adminInspectPriv.code).toBe(200);
      expect(adminInspectPriv.data.selectedSecretStatus).toMatchObject({
        id: privSecretId,
        exists: true,
        available: true,
        isOwner: false,
        name: '首页私有密钥'
      });

      // 普通成员即使知道 secretId 也无法绕过 TeamManagePermissionVal 探测 ChatSetting 绑定密钥
      const memberInspectPriv = await Call(secretListHandler, {
        auth: memberB,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          selectedSecretId: privSecretId
        }
      });
      expect(memberInspectPriv.code).toBe(200);
      expect(memberInspectPriv.data.selectedSecretStatus).toMatchObject({
        id: privSecretId,
        exists: false,
        available: false
      });

      // 撤回 memberB 对 sharedSecretId 的共享后，已绑进 ChatSetting 的配置继续可查看（彻底停用由创建者删除密钥触发）
      await Call(secretUpdateHandler, {
        auth: memberA,
        body: { id: sharedSecretId, collaborators: [] }
      });
      const adminInspectRevoked = await Call(secretListHandler, {
        auth: teamOwner,
        query: {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          version: 'v1',
          selectedSecretId: sharedSecretId
        }
      });
      expect(adminInspectRevoked.code).toBe(200);
      expect(adminInspectRevoked.data.selectedSecretStatus).toMatchObject({
        id: sharedSecretId,
        exists: true,
        available: true,
        isShared: false
      });

      // assertSelectedToolsTeamSecretAccess：未变更原有 privSecretId 放行；新绑定无权密钥或团队插件用 system 拦截
      const preservedSelectedTools = [
        {
          pluginId: 'systemTool-searxng/search',
          source: 'system',
          inputs: {
            [NodeInputKeyEnum.systemInputConfig]: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: privSecretId
            }
          }
        }
      ];
      await assertSelectedToolsTeamSecretAccess({
        tools: preservedSelectedTools,
        previousTools: [
          {
            pluginId: 'systemTool-searxng/search',
            source: 'system',
            inputs: {
              [NodeInputKeyEnum.systemInputConfig]: {
                type: SystemToolSecretInputTypeEnum.team,
                secretId: privSecretId
              }
            }
          }
        ],
        teamId: teamOwner.teamId,
        tmbId: teamOwner.tmbId
      });
      expect(preservedSelectedTools[0].inputs[NodeInputKeyEnum.systemInputConfig]).toEqual({
        type: SystemToolSecretInputTypeEnum.team,
        secretId: privSecretId
      });

      await expect(
        assertSelectedToolsTeamSecretAccess({
          tools: [
            {
              pluginId: 'systemTool-searxng/search',
              source: 'system',
              inputs: {
                [NodeInputKeyEnum.systemInputConfig]: {
                  type: SystemToolSecretInputTypeEnum.team,
                  secretId: sharedSecretId
                }
              }
            }
          ],
          previousTools: [],
          teamId: teamOwner.teamId,
          tmbId: teamOwner.tmbId
        })
      ).rejects.toThrow('No permission to use the selected tool secret');

      await expect(
        assertHomeChatNodesTeamSecretAccess({
          nodes: buildWorkflowNodes({
            toolId: 'systemTool-team-custom',
            source: `teamId:${teamOwner.teamId}`,
            toolSecretConfig: { type: SystemToolSecretInputTypeEnum.system }
          }),
          loadConfiguredTools: async () => [],
          teamId: teamOwner.teamId,
          tmbId: teamOwner.tmbId
        })
      ).rejects.toThrow('Team plugins do not support system secrets');
    });
  });

  describe('Hyphenated pluginId normalization end-to-end', () => {
    it('handles hyphenated pluginId across create, list (with/without appId), detail, update, and runtime resolution', async () => {
      const prefixedId = 'systemTool-bocha-search';
      const unprefixedId = 'bocha-search';
      const getDetailSpy = vi.mocked(SystemToolRepo.getInstance().getSystemToolDetail);

      // 1. 带前缀与无前缀均可创建成功，且传入 SystemToolRepo 的 pluginId 统一带有 systemTool- 前缀
      const createPrefixedRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: prefixedId,
          source: 'system',
          version: 'v1',
          name: 'Bocha Key Prefixed',
          collaborators: [{ tmbId: memberB.tmbId }],
          secretsVal: { apiKey: 'sk-bocha-1', baseUrl: 'https://bocha.example.com' }
        }
      });
      expect(createPrefixedRes.code).toBe(200);
      const secretId1 = createPrefixedRes.data.id;

      const createUnprefixedRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: unprefixedId,
          source: 'system',
          version: 'v1',
          name: 'Bocha Key Unprefixed',
          collaborators: [],
          secretsVal: { apiKey: 'sk-bocha-2' }
        }
      });
      expect(createUnprefixedRes.code).toBe(200);
      const secretId2 = createUnprefixedRes.data.id;

      expect(getDetailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ pluginId: prefixedId, source: 'system' })
      );

      // 2. list 在带前缀与无前缀查询下均可正常返回，不报 Invalid tool id
      const listPrefixed = await Call(secretListHandler, {
        auth: memberA,
        query: { pluginId: prefixedId, source: 'system', version: 'v1' }
      });
      expect(listPrefixed.code).toBe(200);
      expect(listPrefixed.data.mySecrets.map((item: { id: string }) => item.id)).toEqual(
        expect.arrayContaining([secretId1, secretId2])
      );

      const listUnprefixed = await Call(secretListHandler, {
        auth: memberB,
        query: { pluginId: unprefixedId, source: 'system', version: 'v1' }
      });
      expect(listUnprefixed.code).toBe(200);
      expect(listUnprefixed.data.teamSecrets.map((item: { id: string }) => item.id)).toEqual([
        secretId1
      ]);

      // 3. 绑定私有密钥到应用后，协作者带 appId + selectedSecretId 查询 list（触发 canInspectSelectedSecret -> nodeGuard 二次归一化）正常返回
      const appRes = await Call(appCreateHandler, {
        auth: memberA,
        body: {
          name: 'Hyphenated Tool App',
          type: AppTypeEnum.workflow,
          nodes: buildWorkflowNodes({
            toolId: prefixedId,
            toolSecretConfig: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId: secretId2
            }
          }),
          edges: []
        }
      });
      expect(appRes.code).toBe(200);
      const appId = appRes.data;

      await grantAppRole({
        teamId: teamOwner.teamId,
        appId,
        tmbId: memberB.tmbId,
        role: WriteRoleVal
      });

      const inspectRes = await Call(secretListHandler, {
        auth: memberB,
        query: {
          pluginId: prefixedId,
          source: 'system',
          version: 'v1',
          appId,
          selectedSecretId: secretId2
        }
      });
      expect(inspectRes.code).toBe(200);
      expect(inspectRes.data.selectedSecretStatus).toMatchObject({
        id: secretId2,
        exists: true,
        available: true,
        name: 'Bocha Key Unprefixed'
      });

      // 4. detail 与 update（传入 secretsVal）自动补全前缀后正常加载 schema 并更新
      getDetailSpy.mockClear();
      const detailRes = await Call(secretDetailHandler, {
        auth: memberA,
        query: { id: secretId2, version: 'v1' }
      });
      expect(detailRes.code).toBe(200);
      expect(detailRes.data.secretsVal.apiKey).toBe(SystemToolSecretMaskedValue);
      expect(getDetailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ pluginId: prefixedId, source: 'system' })
      );

      getDetailSpy.mockClear();
      const updateRes = await Call(secretUpdateHandler, {
        auth: memberA,
        body: {
          id: secretId2,
          version: 'v1',
          secretsVal: {
            apiKey: 'sk-bocha-2-updated',
            baseUrl: 'https://bocha-v2.example.com'
          }
        }
      });
      expect(updateRes.code).toBe(200);
      expect(getDetailSpy).toHaveBeenCalledWith(
        expect.objectContaining({ pluginId: prefixedId, source: 'system' })
      );

      const resolved = await resolveSystemToolInputConfig({
        systemInputConfig: {
          type: SystemToolSecretInputTypeEnum.team,
          secretId: secretId2
        },
        teamId: teamOwner.teamId,
        toolId: prefixedId,
        runtimeToolSource: 'system',
        inputList: jsonSchema2SecretInput({ jsonSchema: SEARXNG_V1_SCHEMA as any })
      });
      expect(resolved).toEqual({
        useSystemKey: false,
        inputConfigParams: {
          apiKey: 'sk-bocha-2-updated',
          baseUrl: 'https://bocha-v2.example.com'
        }
      });

      // 5. http- 前缀系统工具（systemTool-http-search）创建/列表/详情/更新与社区版隔离校验
      setTestProLicense(false);
      const httpCreateRes = await Call(secretCreateHandler, {
        auth: memberA,
        body: {
          toolId: 'systemTool-http-search/web',
          source: 'system',
          version: 'v1',
          name: 'HTTP Search Key',
          collaborators: [{ tmbId: memberB.tmbId }],
          secretsVal: { apiKey: 'sk-http-search-1' }
        }
      });
      expect(httpCreateRes.code).toBe(200);
      expect(httpCreateRes.data.isShared).toBe(false);
      const httpSecretId = httpCreateRes.data.id;

      const memberBListCommunity = await Call(secretListHandler, {
        auth: memberB,
        query: { pluginId: 'systemTool-http-search/web', source: 'system', version: 'v1' }
      });
      expect(memberBListCommunity.code).toBe(200);
      expect(memberBListCommunity.data.teamSecrets).toEqual([]);

      const httpDetailRes = await Call(secretDetailHandler, {
        auth: memberA,
        query: { id: httpSecretId, version: 'v1' }
      });
      expect(httpDetailRes.code).toBe(200);
      expect(httpDetailRes.data.pluginId).toBe('http-search');
      expect(httpDetailRes.data.isShared).toBe(false);
      expect(httpDetailRes.data.collaborators).toEqual([]);
    });
  });
});
