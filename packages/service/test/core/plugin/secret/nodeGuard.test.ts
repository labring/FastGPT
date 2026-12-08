import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { createMockPluginToolSecretRepo } from './testHelpers';

const mocks = vi.hoisted(() => ({
  getGroupsByTmbId: vi.fn(),
  getOrgIdSetWithParentByTmbId: vi.fn(),
  getTmbPermissionMap: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/memberGroup/controllers', () => ({
  getGroupsByTmbId: mocks.getGroupsByTmbId
}));
vi.mock('@fastgpt/service/support/permission/org/controllers', () => ({
  getOrgIdSetWithParentByTmbId: mocks.getOrgIdSetWithParentByTmbId
}));
vi.mock('@fastgpt/service/support/permission/controller', () => ({
  getTmbPermissionMap: mocks.getTmbPermissionMap
}));

import {
  assertNodesTeamSecretAccess,
  assertSelectedToolsTeamSecretAccess,
  hasTeamSecretBindingInNodes,
  hasTeamSecretBindingInSelectedTools,
  stripUnauthorizedTeamSecretsFromNodes
} from '@fastgpt/service/core/plugin/secret/nodeGuard';

const makeToolNode = ({
  nodeId = 'tool-1',
  toolId = 'systemTool-dalle3',
  source = 'system',
  secretId
}: {
  nodeId?: string;
  toolId?: string;
  source?: string;
  secretId: string;
}): StoreNodeItemType => ({
  nodeId,
  name: 'Dalle3',
  flowNodeType: FlowNodeTypeEnum.tool,
  position: { x: 0, y: 0 },
  toolConfig: {
    systemTool: {
      toolId,
      source
    }
  },
  inputs: [
    {
      key: NodeInputKeyEnum.systemInputConfig,
      label: 'Secret',
      renderTypeList: [],
      value: {
        type: SystemToolSecretInputTypeEnum.team,
        secretId
      }
    }
  ],
  outputs: []
});

const makeAgentNode = ({
  nodeId = 'agent-1',
  toolId = 'systemTool-github/createIssue',
  source = 'system',
  secretId
}: {
  nodeId?: string;
  toolId?: string;
  source?: string;
  secretId: string;
}): StoreNodeItemType => ({
  nodeId,
  name: 'Agent',
  flowNodeType: FlowNodeTypeEnum.agent,
  position: { x: 0, y: 0 },
  inputs: [
    {
      key: NodeInputKeyEnum.selectedTools,
      label: 'Tools',
      renderTypeList: [],
      value: [
        {
          id: toolId,
          source,
          config: {
            [NodeInputKeyEnum.systemInputConfig]: {
              type: SystemToolSecretInputTypeEnum.team,
              secretId
            }
          }
        }
      ]
    }
  ],
  outputs: []
});

const makeSecret = (
  overrides: Partial<PluginToolSecretDomainDTO> & { _id: string; teamId: string; tmbId: string }
): PluginToolSecretDomainDTO => {
  const now = new Date('2026-12-02T10:00:00.000Z');
  return {
    pluginId: 'dalle3',
    source: 'system',
    name: 'Secret',
    secretsVal: {},
    createTime: now,
    updateTime: now,
    ...overrides
  };
};

describe('nodeGuard (save anti-privilege-escalation & app copy filtering)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getGroupsByTmbId.mockResolvedValue([]);
    mocks.getOrgIdSetWithParentByTmbId.mockResolvedValue(new Set());
    mocks.getTmbPermissionMap.mockResolvedValue(new Map());
  });

  it('allows collaborator to save unchanged secretId without querying DB, but blocks newly binding another user private secret', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const collaboratorB = createEntityId();
    const secretA = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3'
    });

    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([secretA])
    });

    // 协作者未修改原有 secretId：直接放行且不查库
    await expect(
      assertNodesTeamSecretAccess({
        nodes: [makeToolNode({ secretId: secretA._id })],
        previousNodes: [makeToolNode({ secretId: secretA._id })],
        teamId,
        tmbId: collaboratorB,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();
    expect(repo.findByIds).not.toHaveBeenCalled();

    // 协作者尝试新绑定 A 的私有密钥：拒绝
    await expect(
      assertNodesTeamSecretAccess({
        nodes: [makeToolNode({ secretId: secretA._id })],
        previousNodes: [],
        teamId,
        tmbId: collaboratorB,
        secretRepo: repo
      })
    ).rejects.toThrow(/No permission/i);

    // 授予协作者 B 对 secretA 的 read 权限后：允许绑定
    mocks.getTmbPermissionMap.mockResolvedValueOnce(new Map([[secretA._id, ReadRoleVal]]));
    await expect(
      assertNodesTeamSecretAccess({
        nodes: [makeToolNode({ secretId: secretA._id })],
        previousNodes: [],
        teamId,
        tmbId: collaboratorB,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();
  });

  it('strips unauthorized private secrets on app copy while keeping authorized ones for both tool and agent nodes', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const copierB = createEntityId();

    const privateSecretA = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3'
    });
    const sharedSecretA = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'github'
    });

    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([privateSecretA, sharedSecretA])
    });
    // 仅 sharedSecretA 对 copierB 有使用权
    mocks.getTmbPermissionMap.mockResolvedValueOnce(new Map([[sharedSecretA._id, ReadRoleVal]]));

    const toolNode = makeToolNode({ secretId: privateSecretA._id });
    const agentNode = makeAgentNode({ secretId: sharedSecretA._id });

    await stripUnauthorizedTeamSecretsFromNodes({
      nodes: [toolNode, agentNode],
      teamId,
      tmbId: copierB,
      secretRepo: repo
    });

    // 无权限的私有密钥被清空回退为未激活态
    expect(toolNode.inputs[0].value).toBeUndefined();
    // 有权限的共享密钥被保留
    expect(
      (agentNode.inputs[0].value as Array<{ config: Record<string, unknown> }>)[0].config[
        NodeInputKeyEnum.systemInputConfig
      ]
    ).toEqual({
      type: SystemToolSecretInputTypeEnum.team,
      secretId: sharedSecretA._id
    });
  });

  it('guards changed team secretId in selectedTools (chatHome setting update)', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const adminB = createEntityId();
    const secretA = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3'
    });
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([secretA])
    });

    // 未变更原绑定：放行
    await expect(
      assertSelectedToolsTeamSecretAccess({
        tools: [
          {
            pluginId: 'systemTool-dalle3',
            source: 'system',
            inputs: {
              [NodeInputKeyEnum.systemInputConfig]: {
                type: SystemToolSecretInputTypeEnum.team,
                secretId: secretA._id
              }
            }
          }
        ],
        previousTools: [
          {
            pluginId: 'systemTool-dalle3',
            source: 'system',
            inputs: {
              [NodeInputKeyEnum.systemInputConfig]: {
                type: SystemToolSecretInputTypeEnum.team,
                secretId: secretA._id
              }
            }
          }
        ],
        teamId,
        tmbId: adminB,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();

    // 管理员 B 新绑定 A 的私有密钥：拒绝
    await expect(
      assertSelectedToolsTeamSecretAccess({
        tools: [
          {
            pluginId: 'systemTool-dalle3',
            source: 'system',
            inputs: {
              [NodeInputKeyEnum.systemInputConfig]: {
                type: SystemToolSecretInputTypeEnum.team,
                secretId: secretA._id
              }
            }
          }
        ],
        previousTools: [],
        teamId,
        tmbId: adminB,
        secretRepo: repo
      })
    ).rejects.toThrow(/No permission/i);
  });

  it('checks whether a specific (pluginId, source, secretId) is bound in persisted workflow nodes', () => {
    const toolSecretId = createEntityId();
    const agentSecretId = createEntityId();
    const nodes = [
      makeToolNode({ toolId: 'systemTool-dalle3', source: 'system', secretId: toolSecretId }),
      makeAgentNode({
        toolId: 'systemTool-github/createIssue',
        source: 'teamId:t1',
        secretId: agentSecretId
      })
    ];

    expect(
      hasTeamSecretBindingInNodes({
        nodes,
        pluginId: 'dalle3',
        source: 'system',
        secretId: toolSecretId
      })
    ).toBe(true);
    expect(
      hasTeamSecretBindingInNodes({
        nodes,
        pluginId: 'github',
        source: 'teamId:t1',
        secretId: agentSecretId
      })
    ).toBe(true);
    expect(
      hasTeamSecretBindingInNodes({
        nodes,
        pluginId: 'dalle3',
        source: 'teamId:t1',
        secretId: toolSecretId
      })
    ).toBe(false);
    expect(
      hasTeamSecretBindingInNodes({
        nodes,
        pluginId: 'dalle3',
        source: 'system',
        secretId: agentSecretId
      })
    ).toBe(false);

    const selectedTools = [
      {
        pluginId: 'systemTool-dalle3',
        source: 'system',
        inputs: {
          [NodeInputKeyEnum.systemInputConfig]: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: toolSecretId
          }
        }
      }
    ];
    expect(
      hasTeamSecretBindingInSelectedTools({
        tools: selectedTools,
        pluginId: 'dalle3',
        source: 'system',
        secretId: toolSecretId
      })
    ).toBe(true);
    expect(
      hasTeamSecretBindingInSelectedTools({
        tools: selectedTools,
        pluginId: 'dalle3',
        source: 'teamId:t1',
        secretId: toolSecretId
      })
    ).toBe(false);
  });
});
