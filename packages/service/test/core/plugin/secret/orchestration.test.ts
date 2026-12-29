import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  decryptSystemToolSecrets,
  encryptSystemToolSecrets
} from '@fastgpt/service/core/app/tool/systemTool/secrets';
import { PluginToolSecretService } from '@fastgpt/service/core/plugin/secret/service';
import type { LoadTeamMemberMapFn } from '@fastgpt/service/core/plugin/secret/orchestration';
import { setTestProLicense } from '../../../utils/instanceConfig';
import { createMockPluginToolSecretRepo } from './testHelpers';

const mocks = vi.hoisted(() => ({
  getSystemToolDetail: vi.fn(),
  getSharedToolSecretIds: vi.fn(),
  getResourceOwnedClbs: vi.fn(),
  getResourceOwnedClbsByResourceIds: vi.fn(),
  getClbsInfo: vi.fn(),
  replaceResource: vi.fn(),
  deleteByResource: vi.fn(),
  listIdsByTeamAndIds: vi.fn(),
  withTeamLock: vi.fn(),
  runInTransaction: vi.fn(),
  assertTeamPluginSourceAccess: vi.fn(),
  addAuditLog: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: mocks.withTeamLock,
  withUserLock: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolDetail: mocks.getSystemToolDetail
    })
  }
}));
vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mocks.addAuditLog
}));
vi.mock('@fastgpt/service/support/permission/toolSecret/auth', async () => {
  const actual = await vi.importActual<
    typeof import('@fastgpt/service/support/permission/toolSecret/auth')
  >('@fastgpt/service/support/permission/toolSecret/auth');
  return {
    ...actual,
    getSharedToolSecretIds: mocks.getSharedToolSecretIds
  };
});
vi.mock('@fastgpt/service/support/permission/controller', () => ({
  getResourceOwnedClbs: mocks.getResourceOwnedClbs,
  getResourceOwnedClbsByResourceIds: mocks.getResourceOwnedClbsByResourceIds,
  getClbsInfo: mocks.getClbsInfo
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token.name === 'ResourcePermissionRepository') {
        return {
          replaceResource: mocks.replaceResource,
          deleteByResource: mocks.deleteByResource
        };
      }
      if (token.name === 'TeamMemberRepository') {
        return {
          listIdsByTeamAndIds: mocks.listIdsByTeamAndIds
        };
      }
      return actual.injectRepo(token);
    }
  };
});
vi.mock('@fastgpt/dal/db/transaction', () => ({
  runInTransaction: mocks.runInTransaction
}));
vi.mock('@fastgpt/service/core/plugin/teamPluginPolicy', async () => {
  const actual = await vi.importActual<
    typeof import('@fastgpt/service/core/plugin/teamPluginPolicy')
  >('@fastgpt/service/core/plugin/teamPluginPolicy');
  return {
    ...actual,
    assertTeamPluginSourceAccess: mocks.assertTeamPluginSourceAccess
  };
});

import {
  createPluginToolSecret,
  deletePluginToolSecret,
  getPluginToolSecretDetail,
  listPluginToolSecrets,
  updatePluginToolSecret
} from '@fastgpt/service/core/plugin/secret/orchestration';

const sampleSecretSchema = {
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
    },
    optionalToken: {
      type: 'string',
      title: 'Optional Token',
      isSecret: true
    }
  }
};

describe('PluginToolSecret orchestration', () => {
  const teamId = createEntityId();
  const ownerA = createEntityId();
  const memberB = createEntityId();
  const group1 = createEntityId();

  const loadTeamMemberMap: LoadTeamMemberMapFn = vi.fn(async () => {
    return new Map([
      [ownerA, { name: 'Alice', avatar: '/avatar/a.png' }],
      [memberB, { name: 'Bob', avatar: '/avatar/b.png' }]
    ]);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    setTestProLicense(true);
    mocks.getSystemToolDetail.mockResolvedValue({
      secretSchema: sampleSecretSchema
    });
    mocks.getSharedToolSecretIds.mockResolvedValue([]);
    mocks.getResourceOwnedClbs.mockResolvedValue([]);
    mocks.getResourceOwnedClbsByResourceIds.mockResolvedValue([]);
    mocks.getClbsInfo.mockResolvedValue([]);
    mocks.replaceResource.mockResolvedValue(undefined);
    mocks.deleteByResource.mockResolvedValue(1);
    mocks.listIdsByTeamAndIds.mockResolvedValue([]);
    mocks.withTeamLock.mockImplementation(async (_teamId, fn) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );
    mocks.runInTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ dialect: 'mongo' })
    );
  });

  afterEach(() => {
    setTestProLicense(false);
  });

  it('creates encrypted secret with deduped read-only collaborators, rejects missing required fields and name conflicts', async () => {
    const createdId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const repo = createMockPluginToolSecretRepo({
      create: vi.fn().mockImplementation(async ({ data }) => ({
        _id: createdId,
        teamId: data.teamId,
        tmbId: data.tmbId,
        pluginId: data.pluginId,
        source: data.source,
        name: data.name,
        description: data.description,
        secretsVal: data.secretsVal,
        createTime: now,
        updateTime: now
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    const created = await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-dalle3/generate',
      source: 'system',
      name: '生产 Key',
      collaborators: [
        { tmbId: ownerA },
        { tmbId: memberB },
        { tmbId: memberB },
        { groupId: group1 }
      ],
      secretsVal: {
        apiKey: 'sk-plain-123',
        baseUrl: 'https://api.example.com'
      },
      secretService,
      loadTeamMemberMap
    });

    expect(created.id).toBe(createdId);
    expect(created.isOwner).toBe(true);
    expect(created.isShared).toBe(true);
    expect(created.available).toBe(true);
    expect(created.owner).toEqual({ tmbId: ownerA, name: 'Alice', avatar: '/avatar/a.png' });

    // 验证存储已加密且归属父级 pluginId
    const createCallArg = repo.create.mock.calls[0][0].data;
    expect(createCallArg.pluginId).toBe('dalle3');
    expect(createCallArg.secretsVal?.apiKey).toEqual({ secret: expect.any(String) });
    expect(decryptSystemToolSecrets(createCallArg.secretsVal)).toEqual({
      apiKey: 'sk-plain-123',
      baseUrl: 'https://api.example.com'
    });

    // 验证协作者去重、排除创建者本人且仅授予 ReadRoleVal
    expect(mocks.replaceResource).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        resourceType: PerResourceTypeEnum.toolSecret,
        resourceId: createdId,
        collaborators: [
          { tmbId: memberB, permission: ReadRoleVal },
          { groupId: group1, permission: ReadRoleVal }
        ]
      })
    );

    // 缺必填字段应拒绝
    await expect(
      createPluginToolSecret({
        teamId,
        tmbId: ownerA,
        toolId: 'systemTool-dalle3',
        name: '缺必填',
        collaborators: [],
        secretsVal: { baseUrl: 'https://api.example.com' },
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toThrow(/apiKey/);

    // 名称唯一冲突映射为 UserError
    repo.create.mockRejectedValueOnce(new DbUniqueConflictError({ table: 'plugin_tool_secrets' }));
    await expect(
      createPluginToolSecret({
        teamId,
        tmbId: ownerA,
        toolId: 'systemTool-dalle3',
        name: '生产 Key',
        collaborators: [],
        secretsVal: { apiKey: 'sk-1' },
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toThrow(/same name/i);

    // 跨成员 debug 来源拒绝
    await expect(
      createPluginToolSecret({
        teamId,
        tmbId: memberB,
        toolId: 'systemTool-dalle3',
        source: `debug:tmbId:${ownerA}`,
        name: '越权调试',
        collaborators: [],
        secretsVal: { apiKey: 'sk-1' },
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toThrow(/No permission/i);
  });

  it('enforces owner-only detail access and masks secret fields', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const stored: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: '我的密钥',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-secret-999', baseUrl: 'https://api.example.com' },
        secretKeys: new Set(['apiKey', 'optionalToken'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(stored)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    // 非创建者（哪怕是团队管理员）禁止读取编辑详情
    await expect(
      getPluginToolSecretDetail({
        teamId,
        tmbId: memberB,
        id: secretId,
        secretService
      })
    ).rejects.toThrow(/No permission/i);

    mocks.getResourceOwnedClbs.mockResolvedValueOnce([{ tmbId: memberB, permission: ReadRoleVal }]);
    mocks.getClbsInfo.mockResolvedValueOnce([
      { tmbId: memberB, name: 'Bob', avatar: '/avatar/b.png' }
    ]);

    const detail = await getPluginToolSecretDetail({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretService
    });
    expect(detail.secretsVal).toEqual({
      apiKey: SystemToolSecretMaskedValue,
      baseUrl: 'https://api.example.com'
    });
    expect(detail.isShared).toBe(true);
    expect(detail.collaborators).toEqual([
      { tmbId: memberB, name: 'Bob', avatar: '/avatar/b.png' }
    ]);
  });

  it('supports owner-only incremental secret update (preserves masked fields, clears empty optional fields, updates collaborators)', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const existing: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: '旧名称',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: {
          apiKey: 'sk-keep-me',
          baseUrl: 'https://old.example.com',
          optionalToken: 'opt-old'
        },
        secretKeys: new Set(['apiKey', 'optionalToken'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(existing),
      updateByOwner: vi.fn().mockImplementation(async ({ data }) => ({
        ...existing,
        ...data,
        updateTime: new Date('2026-12-02T11:00:00.000Z')
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    // 非创建者拒绝修改
    await expect(
      updatePluginToolSecret({
        teamId,
        tmbId: memberB,
        id: secretId,
        name: '篡改',
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toThrow(/No permission/i);

    const updated = await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      name: '新名称',
      collaborators: [],
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        baseUrl: null,
        optionalToken: ''
      },
      secretService,
      loadTeamMemberMap
    });

    expect(updated.name).toBe('新名称');
    expect(updated.isShared).toBe(false);
    const savedSecretsVal = repo.updateByOwner.mock.calls[0][0].data.secretsVal;
    expect(decryptSystemToolSecrets(savedSecretsVal)).toEqual({
      apiKey: 'sk-keep-me'
    });
    expect(mocks.replaceResource).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: secretId,
        collaborators: []
      })
    );
  });

  it('lists mySecrets and teamSecrets and guards private selectedSecretStatus with app-binding authorization', async () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const ownSecret: PluginToolSecretDomainDTO = {
      _id: createEntityId(),
      teamId,
      tmbId: memberB,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Bob 的密钥',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-b' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const sharedFromA: PluginToolSecretDomainDTO = {
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Alice 共享密钥',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { baseUrl: 'https://missing-key.example.com' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const privateFromA: PluginToolSecretDomainDTO = {
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Alice 私有密钥',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-private-a' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };

    const repo = createMockPluginToolSecretRepo({
      listAccessibleByTool: vi.fn().mockResolvedValue([ownSecret, sharedFromA]),
      findById: vi.fn().mockResolvedValue(privateFromA)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    // 未通过应用绑定校验（或未传 canInspectSelectedSecret）：禁止探测他人私有密钥元数据且不查库
    mocks.getSharedToolSecretIds.mockResolvedValueOnce([sharedFromA._id]);
    mocks.getResourceOwnedClbsByResourceIds.mockResolvedValueOnce([
      { resourceId: sharedFromA._id, permission: ReadRoleVal }
    ]);
    const unverifiedRes = await listPluginToolSecrets({
      teamId,
      tmbId: memberB,
      toolId: 'systemTool-dalle3',
      selectedSecretId: privateFromA._id,
      secretService,
      loadTeamMemberMap
    });
    expect(unverifiedRes.selectedSecretStatus).toEqual({
      id: privateFromA._id,
      exists: false,
      available: false,
      missingRequiredKeys: []
    });
    expect(repo.findById).not.toHaveBeenCalled();

    // 通过应用绑定校验（协作者查看绑定了他人私有密钥的应用节点）：返回脱敏展示状态
    mocks.getSharedToolSecretIds.mockResolvedValueOnce([sharedFromA._id]);
    mocks.getResourceOwnedClbsByResourceIds.mockResolvedValueOnce([
      { resourceId: sharedFromA._id, permission: ReadRoleVal }
    ]);
    const res = await listPluginToolSecrets({
      teamId,
      tmbId: memberB,
      toolId: 'systemTool-dalle3',
      selectedSecretId: privateFromA._id,
      canInspectSelectedSecret: async () => true,
      secretService,
      loadTeamMemberMap
    });

    expect(res.mySecrets).toHaveLength(1);
    expect(res.mySecrets[0]).toMatchObject({
      id: ownSecret._id,
      isOwner: true,
      isShared: false,
      available: true
    });
    expect(res.teamSecrets).toHaveLength(1);
    expect(res.teamSecrets[0]).toMatchObject({
      id: sharedFromA._id,
      isOwner: false,
      isShared: true,
      available: false,
      missingRequiredKeys: ['apiKey']
    });
    expect(res.selectedSecretStatus).toEqual({
      id: privateFromA._id,
      exists: true,
      available: true,
      missingRequiredKeys: [],
      name: 'Alice 私有密钥',
      isShared: false,
      isOwner: false,
      owner: { tmbId: ownerA, name: 'Alice', avatar: '/avatar/a.png' }
    });

    // 已删除的 selectedSecretId 回退为 exists: false
    repo.findById.mockResolvedValueOnce(null);
    const deletedId = createEntityId();
    const resDeleted = await listPluginToolSecrets({
      teamId,
      tmbId: memberB,
      toolId: 'systemTool-dalle3',
      selectedSecretId: deletedId,
      canInspectSelectedSecret: async () => true,
      secretService,
      loadTeamMemberMap
    });
    expect(resDeleted.selectedSecretStatus).toEqual({
      id: deletedId,
      exists: false,
      available: false,
      missingRequiredKeys: []
    });
  });

  it('enforces owner-only delete and cleans up collaborator permissions', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const existing: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: '待删除',
      secretsVal: {},
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(existing),
      deleteByOwner: vi.fn().mockResolvedValue(true)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    await expect(
      deletePluginToolSecret({ teamId, tmbId: memberB, id: secretId, secretService })
    ).rejects.toThrow(/No permission/i);

    await expect(
      deletePluginToolSecret({ teamId, tmbId: ownerA, id: secretId, secretService })
    ).resolves.toBeUndefined();
    expect(repo.deleteByOwner).toHaveBeenCalledWith(
      expect.objectContaining({ id: secretId, teamId, tmbId: ownerA })
    );
    expect(mocks.deleteByResource).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        resourceType: PerResourceTypeEnum.toolSecret,
        resourceId: secretId
      })
    );
  });

  it('still masks ciphertext in getPluginToolSecretDetail when secretSchema fails to load or drops a field', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const stored: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: '降级脱敏密钥',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-top-secret', baseUrl: 'https://api.example.com' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(stored)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    // 模拟工具 schema 加载失败（secretKeys 为空）
    mocks.getSystemToolDetail.mockRejectedValueOnce(new Error('plugin service unavailable'));
    mocks.getResourceOwnedClbs.mockResolvedValueOnce([]);
    mocks.getClbsInfo.mockResolvedValueOnce([]);

    const detail = await getPluginToolSecretDetail({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretService
    });

    expect(detail.secretsVal).toEqual({
      apiKey: SystemToolSecretMaskedValue,
      baseUrl: 'https://api.example.com'
    });
    expect(typeof detail.secretsVal.apiKey).toBe('string');
  });

  it('rejects non-scalar nested objects in Create/Update OpenAPI schemas at input validation boundary', async () => {
    const { CreatePluginToolSecretBodySchema, UpdatePluginToolSecretBodySchema } =
      await import('@fastgpt/global/openapi/core/plugin/team/secret/api');

    const createBad = CreatePluginToolSecretBodySchema.safeParse({
      toolId: 'systemTool-dalle3',
      name: 'Invalid Secret',
      secretsVal: {
        apiKey: { nested: 'object' }
      }
    });
    expect(createBad.success).toBe(false);

    const updateBad = UpdatePluginToolSecretBodySchema.safeParse({
      id: createEntityId(),
      secretsVal: {
        apiKey: ['not', 'a', 'scalar']
      }
    });
    expect(updateBad.success).toBe(false);

    const updateValidClear = UpdatePluginToolSecretBodySchema.safeParse({
      id: createEntityId(),
      secretsVal: {
        apiKey: 'sk-ok',
        optionalUrl: null,
        timeout: 30,
        useProxy: false
      }
    });
    expect(updateValidClear.success).toBe(true);
  });

  it('strips undeclared extra keys from secretsVal on create so they are never persisted unencrypted', async () => {
    const repo = createMockPluginToolSecretRepo({
      create: vi.fn().mockImplementation(async ({ data }) => ({
        _id: createEntityId(),
        teamId: data.teamId,
        tmbId: data.tmbId,
        pluginId: 'dalle3',
        source: data.source,
        name: data.name,
        secretsVal: data.secretsVal,
        createTime: new Date('2026-12-02T10:00:00.000Z'),
        updateTime: new Date('2026-12-02T10:00:00.000Z')
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-dalle3',
      name: '过滤未知字段密钥',
      collaborators: [],
      secretsVal: {
        apiKey: 'sk-valid',
        undeclaredExtra: 'should-be-stripped'
      },
      secretService,
      loadTeamMemberMap
    });

    const savedSecretsVal = repo.create.mock.calls[0][0].data.secretsVal;
    expect(savedSecretsVal).not.toHaveProperty('undeclaredExtra');
    expect(decryptSystemToolSecrets(savedSecretsVal)).toEqual({ apiKey: 'sk-valid' });
  });

  it('parses valid and malformed collaborator targets via parseCollaboratorTarget', async () => {
    const { parseCollaboratorTarget } = await import('@fastgpt/global/core/plugin/secret/utils');

    expect(parseCollaboratorTarget({ tmbId: 'tmb-1' })).toEqual({
      kind: 'tmbId',
      id: 'tmb-1',
      key: 'tmb:tmb-1',
      target: { tmbId: 'tmb-1' }
    });
    expect(parseCollaboratorTarget({ groupId: 'grp-1' })).toEqual({
      kind: 'groupId',
      id: 'grp-1',
      key: 'group:grp-1',
      target: { groupId: 'grp-1' }
    });
    expect(parseCollaboratorTarget({ orgId: 'org-1' })).toEqual({
      kind: 'orgId',
      id: 'org-1',
      key: 'org:org-1',
      target: { orgId: 'org-1' }
    });
    expect(parseCollaboratorTarget({})).toBeNull();
    expect(parseCollaboratorTarget({ tmbId: '' })).toBeNull();
  });

  it('keeps write OpenAPI schemas length-bounded while read response schemas accept legacy overlong fields', async () => {
    const {
      CreatePluginToolSecretBodySchema,
      UpdatePluginToolSecretBodySchema,
      PluginToolSecretListItemSchema,
      SelectedPluginToolSecretStatusSchema,
      GetPluginToolSecretDetailResponseSchema
    } = await import('@fastgpt/global/openapi/core/plugin/team/secret/api');

    const overlongName = 'N'.repeat(80);
    const overlongDescription = 'D'.repeat(300);
    const id = createEntityId();

    expect(
      CreatePluginToolSecretBodySchema.safeParse({
        toolId: 'systemTool-dalle3',
        name: overlongName,
        description: overlongDescription,
        secretsVal: { apiKey: 'sk-1' }
      }).success
    ).toBe(false);

    expect(
      UpdatePluginToolSecretBodySchema.safeParse({
        id,
        name: overlongName,
        description: overlongDescription
      }).success
    ).toBe(false);

    const now = new Date('2026-12-02T10:00:00.000Z').toISOString();
    const listItem = PluginToolSecretListItemSchema.safeParse({
      id,
      name: overlongName,
      description: overlongDescription,
      isOwner: true,
      isShared: false,
      owner: { tmbId: ownerA, name: 'Alice' },
      available: true,
      missingRequiredKeys: [],
      createTime: now,
      updateTime: now
    });
    expect(listItem.success).toBe(true);

    const detail = GetPluginToolSecretDetailResponseSchema.safeParse({
      id,
      pluginId: 'dalle3',
      source: 'system',
      name: overlongName,
      description: overlongDescription,
      isShared: false,
      secretsVal: {},
      collaborators: [],
      createTime: now,
      updateTime: now
    });
    expect(detail.success).toBe(true);

    const selectedStatus = SelectedPluginToolSecretStatusSchema.safeParse({
      id,
      exists: true,
      available: true,
      missingRequiredKeys: [],
      name: overlongName
    });
    expect(selectedStatus.success).toBe(true);
  });

  it('preserves existing encrypted required key when partial update omits unchanged keys', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const existing: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Partial Key',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-preserve', baseUrl: 'https://old.example.com' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      findById: vi.fn().mockResolvedValue(existing),
      updateByOwner: vi.fn().mockImplementation(async ({ data }) => ({
        ...existing,
        ...data,
        updateTime: new Date('2026-12-02T11:00:00.000Z')
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretsVal: { baseUrl: null },
      secretService,
      loadTeamMemberMap
    });

    const savedSecretsVal = repo.updateByOwner.mock.calls[0][0].data.secretsVal;
    expect(decryptSystemToolSecrets(savedSecretsVal)).toEqual({
      apiKey: 'sk-preserve'
    });
    expect(mocks.replaceResource).not.toHaveBeenCalled();
  });

  it('normalizes uppercase 24-hex selectedSecretId when resolving selectedSecretStatus', async () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const ownSecret: PluginToolSecretDomainDTO = {
      _id: '68ad85a7463006c963799a10',
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Alice Key',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-a' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      listAccessibleByTool: vi.fn().mockResolvedValue([ownSecret])
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    const res = await listPluginToolSecrets({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-dalle3',
      selectedSecretId: ownSecret._id.toUpperCase(),
      secretService,
      loadTeamMemberMap
    });

    expect(res.selectedSecretStatus).toMatchObject({
      id: ownSecret._id,
      exists: true,
      available: true,
      name: 'Alice Key'
    });
  });

  it('supports hyphenated tool IDs across create, list (including canInspectSelectedSecret), detail, and update', async () => {
    const prefixedId = 'systemTool-qa-pr8787-hyph-sec';
    const unprefixedId = 'qa-pr8787-hyph-sec';
    const childId = 'systemTool-qa-pr8787-hyph-sec/web-search';
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');

    const storedSecret: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: unprefixedId,
      source: 'system',
      name: 'Hyphen Secret',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-hyph-1', baseUrl: 'https://hyph.example.com' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };

    const repo = createMockPluginToolSecretRepo({
      create: vi.fn().mockImplementation(async ({ data }) => ({
        ...storedSecret,
        pluginId: data.pluginId,
        source: data.source,
        name: data.name,
        secretsVal: data.secretsVal
      })),
      listAccessibleByTool: vi.fn().mockResolvedValue([]),
      findById: vi.fn().mockResolvedValue(storedSecret),
      updateByOwner: vi.fn().mockImplementation(async ({ data }) => ({
        ...storedSecret,
        ...data,
        updateTime: new Date('2026-12-02T11:00:00.000Z')
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    // 1. 带前缀和无前缀均能创建，且查询 SystemToolRepo 时统一补全 systemTool- 前缀
    await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: prefixedId,
      source: 'system',
      name: 'Hyphen Secret',
      collaborators: [],
      secretsVal: { apiKey: 'sk-hyph-1' },
      secretService,
      loadTeamMemberMap
    });
    await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: unprefixedId,
      source: 'system',
      name: 'Hyphen Secret 2',
      collaborators: [],
      secretsVal: { apiKey: 'sk-hyph-2' },
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.getSystemToolDetail).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ pluginId: prefixedId, source: 'system' })
    );
    expect(mocks.getSystemToolDetail).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ pluginId: prefixedId, source: 'system' })
    );

    // 2. list 在带前缀/无前缀/子工具路径以及 canInspectSelectedSecret 场景下均正常，不因二次归一化报错
    const { hasTeamSecretBindingInNodes } =
      await import('@fastgpt/service/core/plugin/secret/nodeGuard');
    const listRes = await listPluginToolSecrets({
      teamId,
      tmbId: memberB,
      toolId: childId,
      source: 'system',
      selectedSecretId: secretId,
      canInspectSelectedSecret: async ({ secretId: sId, pluginId: pId, source: src }) =>
        hasTeamSecretBindingInNodes({
          nodes: [
            {
              nodeId: 'n-hyph',
              flowNodeType: FlowNodeTypeEnum.tool,
              pluginId: childId,
              toolConfig: { systemTool: { toolId: childId, source: 'system' } },
              inputs: [
                {
                  key: 'system_input_config',
                  value: { type: 'team', secretId: sId }
                }
              ]
            }
          ],
          secretId: sId,
          pluginId: pId,
          source: src
        }),
      secretService,
      loadTeamMemberMap
    });
    expect(repo.listAccessibleByTool).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: unprefixedId, source: 'system' })
    );
    expect(listRes.selectedSecretStatus).toMatchObject({
      id: secretId,
      exists: true,
      available: true,
      name: 'Hyphen Secret'
    });

    // 3. detail 与 update 将 DB 无前缀 pluginId 传入 SystemToolRepo 前会自动补全前缀
    mocks.getSystemToolDetail.mockClear();
    const detail = await getPluginToolSecretDetail({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretService
    });
    expect(detail.secretsVal.apiKey).toBe(SystemToolSecretMaskedValue);
    expect(mocks.getSystemToolDetail).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: prefixedId, source: 'system' })
    );

    await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretsVal: { apiKey: 'sk-hyph-updated' },
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.getSystemToolDetail).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: prefixedId, source: 'system' })
    );
  });

  it('supports http-prefixed system toolId (systemTool-http-search) without stripping http- as combine prefix', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const storedSecret: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'http-search',
      source: 'system',
      name: 'HTTP Search Secret',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-http-1' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      create: vi.fn().mockImplementation(async ({ data }) => ({
        ...storedSecret,
        pluginId: data.pluginId,
        source: data.source,
        name: data.name,
        secretsVal: data.secretsVal
      })),
      findById: vi.fn().mockResolvedValue(storedSecret),
      updateByOwner: vi.fn().mockImplementation(async ({ data }) => ({
        ...storedSecret,
        ...data,
        updateTime: new Date('2026-12-02T11:00:00.000Z')
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-http-search/web',
      source: 'system',
      name: 'HTTP Search Secret',
      collaborators: [],
      secretsVal: { apiKey: 'sk-http-1' },
      secretService,
      loadTeamMemberMap
    });
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pluginId: 'http-search', source: 'system' })
      })
    );

    mocks.getSystemToolDetail.mockClear();
    await getPluginToolSecretDetail({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretService
    });
    expect(mocks.getSystemToolDetail).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: 'systemTool-http-search', source: 'system' })
    );

    await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretsVal: { apiKey: 'sk-http-2' },
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.getSystemToolDetail).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginId: 'systemTool-http-search', source: 'system' })
    );
  });

  it('re-reads latest secret inside update transaction so concurrent field updates do not overwrite each other', async () => {
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const preTxSnapshot: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Concurrent Secret',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-initial', baseUrl: 'https://initial.example.com' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const latestCommittedSnapshot: PluginToolSecretDomainDTO = {
      ...preTxSnapshot,
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-concurrent-winner', baseUrl: 'https://initial.example.com' },
        secretKeys: new Set(['apiKey'])
      })!
    };

    const repo = createMockPluginToolSecretRepo({
      findById: vi
        .fn()
        .mockImplementation(async ({ tx }) => (tx ? latestCommittedSnapshot : preTxSnapshot)),
      updateByOwner: vi.fn().mockImplementation(async ({ data }) => ({
        ...latestCommittedSnapshot,
        ...data,
        updateTime: new Date('2026-12-02T11:00:00.000Z')
      }))
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        baseUrl: 'https://new.example.com'
      },
      secretService,
      loadTeamMemberMap
    });

    const savedSecrets = repo.updateByOwner.mock.calls[0][0].data.secretsVal;
    expect(decryptSystemToolSecrets(savedSecrets)).toEqual({
      apiKey: 'sk-concurrent-winner',
      baseUrl: 'https://new.example.com'
    });
  });

  it('disables team sharing and hides collaborators when not in Pro version', async () => {
    setTestProLicense(false);
    const secretId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const ownSecret: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Community Secret',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-community' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      create: vi.fn().mockResolvedValue(ownSecret),
      findById: vi.fn().mockResolvedValue(ownSecret),
      listAccessibleByTool: vi.fn().mockResolvedValue([ownSecret]),
      updateByOwner: vi.fn().mockResolvedValue(ownSecret)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    const created = await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-dalle3',
      name: 'Community Secret',
      collaborators: [{ tmbId: memberB }],
      secretsVal: { apiKey: 'sk-community' },
      secretService,
      loadTeamMemberMap
    });
    expect(created.isShared).toBe(false);
    expect(mocks.replaceResource).not.toHaveBeenCalled();

    const listRes = await listPluginToolSecrets({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-dalle3',
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.getSharedToolSecretIds).not.toHaveBeenCalled();
    expect(mocks.getResourceOwnedClbsByResourceIds).not.toHaveBeenCalled();
    expect(listRes.mySecrets[0].isShared).toBe(false);
    expect(listRes.teamSecrets).toEqual([]);

    const detail = await getPluginToolSecretDetail({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretService
    });
    expect(mocks.getResourceOwnedClbs).not.toHaveBeenCalled();
    expect(detail.isShared).toBe(false);
    expect(detail.collaborators).toEqual([]);

    const updated = await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      name: 'Updated Name',
      collaborators: [{ tmbId: memberB }],
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.replaceResource).not.toHaveBeenCalled();
    expect(updated.isShared).toBe(false);
  });

  it('records team audit logs after commit without secret values, skips failures/rollbacks, and deduplicates transaction retries', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const memberB = createEntityId();
    const secretId = createEntityId();
    const secretPlaintext = 'sk-audit-never-leak-123';

    mocks.getSystemToolDetail.mockResolvedValue({
      secretSchema: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', isSecret: true },
          baseUrl: { type: 'string' }
        },
        required: ['apiKey']
      }
    });
    const repo = createMockPluginToolSecretRepo();
    const now = new Date();
    const encryptedInitial =
      encryptSystemToolSecrets({
        secretsVal: { apiKey: secretPlaintext, baseUrl: 'https://v1.example.com' },
        secretKeys: new Set(['apiKey'])
      }) ?? {};
    const storedDoc: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Audit Key',
      secretsVal: encryptedInitial,
      createTime: now,
      updateTime: now
    };
    repo.create.mockResolvedValue(storedDoc);
    repo.findById.mockResolvedValue(storedDoc);
    repo.updateByOwner.mockResolvedValue({ ...storedDoc, name: 'Audit Key v2' });
    repo.deleteByOwner.mockResolvedValue(true);
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });
    const loadTeamMemberMap: LoadTeamMemberMapFn = async () =>
      new Map([[ownerA, { name: 'Owner A', avatar: '' }]]);

    // 1. 事务重试 2 次最终提交：审计只记录 1 次且不含凭据明文
    let attempts = 0;
    mocks.runInTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => {
      attempts += 1;
      await fn({});
      attempts += 1;
      return fn({});
    });
    await createPluginToolSecret({
      teamId,
      tmbId: ownerA,
      toolId: 'systemTool-dalle3',
      name: 'Audit Key',
      collaborators: [{ tmbId: memberB }],
      secretsVal: { apiKey: secretPlaintext },
      secretService,
      loadTeamMemberMap
    });
    expect(attempts).toBe(2);
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLog).toHaveBeenLastCalledWith({
      tmbId: ownerA,
      teamId,
      event: AuditEventEnum.CREATE_TOOL_SECRET,
      params: {
        secretId,
        secretName: 'Audit Key',
        pluginId: 'dalle3',
        source: 'system',
        sharedCount: 1,
        tmbList: [memberB]
      }
    });
    expect(JSON.stringify(mocks.addAuditLog.mock.calls)).not.toContain(secretPlaintext);

    // 2a. 仅改普通字段 + 回传密钥掩码：rotatedSecret 必须为 false
    mocks.addAuditLog.mockClear();
    await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        baseUrl: 'https://v2.example.com'
      },
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.addAuditLog).toHaveBeenLastCalledWith({
      tmbId: ownerA,
      teamId,
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      params: {
        secretId,
        secretName: 'Audit Key v2',
        pluginId: 'dalle3',
        source: 'system',
        rotatedSecret: false,
        collaboratorsUpdated: false
      }
    });

    // 2b. 真正轮换密钥 + 撤销分享：rotatedSecret 为 true 且记录清空分享
    mocks.addAuditLog.mockClear();
    await updatePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      name: 'Audit Key v2',
      collaborators: [],
      secretsVal: { apiKey: 'sk-rotated-never-leak' },
      secretService,
      loadTeamMemberMap
    });
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLog).toHaveBeenLastCalledWith({
      tmbId: ownerA,
      teamId,
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      params: {
        secretId,
        secretName: 'Audit Key v2',
        pluginId: 'dalle3',
        source: 'system',
        rotatedSecret: true,
        collaboratorsUpdated: true,
        sharedCount: 0
      }
    });
    expect(JSON.stringify(mocks.addAuditLog.mock.calls)).not.toContain('sk-rotated-never-leak');

    // 3. 删除记录 DELETE_TOOL_SECRET（使用事务内最新名称，避免并发改名后记旧名）
    mocks.addAuditLog.mockClear();
    repo.findById.mockImplementationOnce(async ({ tx }) =>
      tx ? { ...storedDoc, name: 'Audit Key Renamed In Tx' } : storedDoc
    );
    await deletePluginToolSecret({
      teamId,
      tmbId: ownerA,
      id: secretId,
      secretService
    });
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLog).toHaveBeenLastCalledWith({
      tmbId: ownerA,
      teamId,
      event: AuditEventEnum.DELETE_TOOL_SECRET,
      params: {
        secretId,
        secretName: 'Audit Key Renamed In Tx',
        pluginId: 'dalle3',
        source: 'system'
      }
    });

    // 4. 拒绝（非创建者删除）与事务回滚（重名冲突）均不记录成功审计事件
    mocks.addAuditLog.mockClear();
    await expect(
      deletePluginToolSecret({
        teamId,
        tmbId: memberB,
        id: secretId,
        secretService
      })
    ).rejects.toThrow(/No permission/i);
    repo.create.mockRejectedValueOnce(new DbUniqueConflictError({ message: 'duplicate' }));
    await expect(
      createPluginToolSecret({
        teamId,
        tmbId: ownerA,
        toolId: 'systemTool-dalle3',
        name: 'Audit Key',
        collaborators: [],
        secretsVal: { apiKey: secretPlaintext },
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toThrow(/already exists/i);
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });

  it('rejects writing shared tool secret personal collaborator ACL for leave members inside team lock and tx', async () => {
    const secretId = createEntityId();
    const leftMemberId = createEntityId();
    const now = new Date('2026-12-02T10:00:00.000Z');
    const storedDoc: PluginToolSecretDomainDTO = {
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system',
      name: 'Shared Key',
      secretsVal: encryptSystemToolSecrets({
        secretsVal: { apiKey: 'sk-leave-guard' },
        secretKeys: new Set(['apiKey'])
      })!,
      createTime: now,
      updateTime: now
    };
    const repo = createMockPluginToolSecretRepo({
      create: vi.fn().mockResolvedValue(storedDoc),
      findById: vi.fn().mockResolvedValue(storedDoc),
      updateByOwner: vi.fn().mockResolvedValue(storedDoc)
    });
    const secretService = new PluginToolSecretService({ pluginToolSecretRepo: repo });

    mocks.listIdsByTeamAndIds.mockResolvedValueOnce([leftMemberId]);
    await expect(
      createPluginToolSecret({
        teamId,
        tmbId: ownerA,
        toolId: 'systemTool-dalle3/generate',
        source: 'system',
        name: 'Shared Key',
        collaborators: [{ tmbId: leftMemberId }],
        secretsVal: { apiKey: 'sk-leave-guard' },
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    expect(mocks.withTeamLock).toHaveBeenCalledWith(
      { teamId, waitTimeoutMs: 5000, conflictAsHttp409: true },
      expect.any(Function)
    );
    expect(mocks.replaceResource).not.toHaveBeenCalled();

    mocks.withTeamLock.mockClear();
    mocks.listIdsByTeamAndIds.mockResolvedValueOnce([leftMemberId]);
    await expect(
      updatePluginToolSecret({
        teamId,
        tmbId: ownerA,
        id: secretId,
        collaborators: [{ tmbId: leftMemberId }],
        secretService,
        loadTeamMemberMap
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    expect(mocks.withTeamLock).toHaveBeenCalledWith(
      { teamId, waitTimeoutMs: 5000, conflictAsHttp409: true },
      expect.any(Function)
    );
    expect(mocks.replaceResource).not.toHaveBeenCalled();
  });
});
