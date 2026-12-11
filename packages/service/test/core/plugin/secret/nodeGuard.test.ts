import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { SystemToolInputConfigParamSchema } from '@fastgpt/global/core/plugin/secret/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { computedSystemToolUsage } from '@fastgpt/service/core/app/tool/runtime/utils';
import { resolveSystemToolInputConfig } from '@fastgpt/service/core/plugin/secret/service';
import { setTestProLicense } from '../../../utils/instanceConfig';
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
  assertHomeChatNodesTeamSecretAccess,
  assertNodesTeamSecretAccess,
  assertSelectedToolsTeamSecretAccess,
  hasTeamSecretBindingInNodes,
  hasTeamSecretBindingInSelectedTools,
  stripUnauthorizedTeamSecretsFromNodes,
  type TeamSecretInspectableNode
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
    setTestProLicense(true);
    mocks.getGroupsByTmbId.mockResolvedValue([]);
    mocks.getOrgIdSetWithParentByTmbId.mockResolvedValue(new Set());
    mocks.getTmbPermissionMap.mockResolvedValue(new Map());
  });

  afterEach(() => {
    setTestProLicense(false);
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

    // 无权限的私有密钥被清空回退为显式未激活态
    expect(toolNode.inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {},
      unconfigured: true
    });
    // 有权限的共享密钥被保留
    const agentSelectedTools = agentNode.inputs[0].value;
    expect(Array.isArray(agentSelectedTools)).toBe(true);
    const firstAgentTool = Array.isArray(agentSelectedTools) ? agentSelectedTools[0] : undefined;
    expect(firstAgentTool?.config?.[NodeInputKeyEnum.systemInputConfig]).toEqual({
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

  it('guards legacy pluginModule nodes and rejects team secret bindings with missing pluginId', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const memberB = createEntityId();
    const secretA = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system'
    });
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([secretA])
    });

    const pluginModuleNode: StoreNodeItemType = {
      nodeId: 'legacy-plugin-1',
      name: 'Legacy System Tool',
      flowNodeType: FlowNodeTypeEnum.pluginModule,
      pluginId: 'systemTool-dalle3',
      inputs: [
        {
          key: NodeInputKeyEnum.systemInputConfig,
          label: 'Authorization',
          renderTypeList: [],
          value: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: secretA._id
          }
        }
      ],
      outputs: []
    };

    // 非授权成员在 pluginModule 节点注入他人私有密钥：必须拦截
    await expect(
      assertNodesTeamSecretAccess({
        nodes: [pluginModuleNode],
        previousNodes: [],
        teamId,
        tmbId: memberB,
        secretRepo: repo
      })
    ).rejects.toThrow(/No permission/i);

    expect(
      hasTeamSecretBindingInNodes({
        nodes: [pluginModuleNode],
        pluginId: 'dalle3',
        source: 'system',
        secretId: secretA._id
      })
    ).toBe(true);

    // 缺少 pluginId 的伪造绑定：即使本人拥有该密钥，也不得放行/匹配/保留
    const missingPluginIdNode: StoreNodeItemType = {
      nodeId: 'missing-plugin-id',
      name: 'Broken Tool',
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [
        {
          key: NodeInputKeyEnum.systemInputConfig,
          label: 'Authorization',
          renderTypeList: [],
          value: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: secretA._id
          }
        }
      ],
      outputs: []
    };

    await expect(
      assertNodesTeamSecretAccess({
        nodes: [missingPluginIdNode],
        previousNodes: [],
        teamId,
        tmbId: ownerA,
        secretRepo: repo
      })
    ).rejects.toThrow(/does not match/i);

    expect(
      hasTeamSecretBindingInNodes({
        nodes: [missingPluginIdNode],
        pluginId: 'dalle3',
        source: 'system',
        secretId: secretA._id
      })
    ).toBe(false);

    const copyNodes = [structuredClone(pluginModuleNode), structuredClone(missingPluginIdNode)];
    await stripUnauthorizedTeamSecretsFromNodes({
      nodes: copyNodes,
      teamId,
      tmbId: memberB,
      secretRepo: repo
    });
    expect(copyNodes[0].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {},
      unconfigured: true
    });
    expect(copyNodes[1].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {},
      unconfigured: true
    });
  });

  it('assertHomeChatNodesTeamSecretAccess allows persisted home setting bindings and rejects unauthorized injected bindings', async () => {
    const teamId = createEntityId();
    const adminA = createEntityId();
    const memberB = createEntityId();
    const configuredSecret = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: adminA,
      pluginId: 'dalle3',
      source: 'system'
    });
    const unconfiguredPrivateSecret = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: adminA,
      pluginId: 'search',
      source: 'system'
    });
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([configuredSecret, unconfiguredPrivateSecret])
    });

    const loadConfiguredTools = vi.fn().mockResolvedValue([
      {
        pluginId: 'systemTool-dalle3',
        source: 'system',
        inputs: {
          [NodeInputKeyEnum.systemInputConfig]: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: configuredSecret._id
          }
        }
      }
    ]);

    // 1. 节点中不含团队托管密钥时，不触发任何数据库加载
    await expect(
      assertHomeChatNodesTeamSecretAccess({
        nodes: [],
        loadConfiguredTools,
        teamId,
        tmbId: memberB,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();
    expect(loadConfiguredTools).not.toHaveBeenCalled();

    // 2. 团队首页已持久化绑定的管理员私有密钥，普通成员 B 在首页对话中允许运行
    await expect(
      assertHomeChatNodesTeamSecretAccess({
        nodes: [makeToolNode({ toolId: 'systemTool-dalle3', secretId: configuredSecret._id })],
        loadConfiguredTools,
        teamId,
        tmbId: memberB,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();
    expect(loadConfiguredTools).toHaveBeenCalledTimes(1);

    // 3. 普通成员 B 在请求体中越权注入未配置在首页的管理员私有密钥，直接拦截
    await expect(
      assertHomeChatNodesTeamSecretAccess({
        nodes: [
          makeToolNode({ toolId: 'systemTool-search', secretId: unconfiguredPrivateSecret._id })
        ],
        loadConfiguredTools,
        teamId,
        tmbId: memberB,
        secretRepo: repo
      })
    ).rejects.toThrow(/No permission/i);
  });
  it('normalizes uppercase 24-hex secretId consistently across node and selectedTools guards', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const secretId = '68ad85a7463006c963799a10';
    const upperSecretId = secretId.toUpperCase();
    const ownedSecret = makeSecret({
      _id: secretId,
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3',
      source: 'system'
    });
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([ownedSecret])
    });

    const upperNode = makeToolNode({ toolId: 'systemTool-dalle3', secretId: upperSecretId });

    await expect(
      assertNodesTeamSecretAccess({
        nodes: [upperNode],
        previousNodes: [],
        teamId,
        tmbId: ownerA,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();
    expect(repo.findByIds).toHaveBeenCalledWith({ ids: [secretId], teamId });

    expect(
      hasTeamSecretBindingInNodes({
        nodes: [upperNode],
        pluginId: 'dalle3',
        source: 'system',
        secretId
      })
    ).toBe(true);

    const copyNodes = [structuredClone(upperNode)];
    await stripUnauthorizedTeamSecretsFromNodes({
      nodes: copyNodes,
      teamId,
      tmbId: ownerA,
      secretRepo: repo
    });
    expect(copyNodes[0].inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.team,
      secretId: upperSecretId
    });

    const selectedTools = [
      {
        pluginId: 'systemTool-dalle3',
        source: 'system',
        inputs: {
          [NodeInputKeyEnum.systemInputConfig]: {
            type: SystemToolSecretInputTypeEnum.team,
            secretId: upperSecretId
          }
        }
      }
    ];
    await expect(
      assertSelectedToolsTeamSecretAccess({
        tools: selectedTools,
        previousTools: [],
        teamId,
        tmbId: ownerA,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();

    expect(
      hasTeamSecretBindingInSelectedTools({
        tools: selectedTools,
        pluginId: 'dalle3',
        source: 'system',
        secretId
      })
    ).toBe(true);
  });

  it('rejects system secret type on team-installed plugins across nodes, selectedTools, and chatHome', async () => {
    const teamId = createEntityId();
    const memberA = createEntityId();
    const teamSource = `teamId:${teamId}`;

    const teamPluginSystemNode: TeamSecretInspectableNode = {
      nodeId: 'node-team-plugin',
      flowNodeType: FlowNodeTypeEnum.tool,
      toolConfig: {
        systemTool: {
          toolId: 'systemTool-myTeamPlugin',
          source: teamSource
        }
      },
      inputs: [
        {
          key: NodeInputKeyEnum.systemInputConfig,
          value: { type: SystemToolSecretInputTypeEnum.system }
        }
      ]
    };

    await expect(
      assertNodesTeamSecretAccess({
        nodes: [teamPluginSystemNode],
        teamId,
        tmbId: memberA
      })
    ).rejects.toThrow(/Team plugins do not support system secrets/i);

    const agentWithTeamPluginSystem: TeamSecretInspectableNode = {
      nodeId: 'agent-team-plugin',
      flowNodeType: FlowNodeTypeEnum.agent,
      inputs: [
        {
          key: NodeInputKeyEnum.selectedTools,
          value: [
            {
              id: 'systemTool-myTeamPlugin',
              toolConfig: {
                systemTool: {
                  toolId: 'systemTool-myTeamPlugin',
                  source: teamSource
                }
              },
              config: {
                [NodeInputKeyEnum.systemInputConfig]: {
                  type: SystemToolSecretInputTypeEnum.system
                }
              }
            }
          ]
        }
      ]
    };

    await expect(
      assertNodesTeamSecretAccess({
        nodes: [agentWithTeamPluginSystem],
        teamId,
        tmbId: memberA
      })
    ).rejects.toThrow(/Team plugins do not support system secrets/i);

    await expect(
      assertSelectedToolsTeamSecretAccess({
        tools: [
          {
            pluginId: 'systemTool-myTeamPlugin',
            source: teamSource,
            inputs: {
              [NodeInputKeyEnum.systemInputConfig]: {
                type: SystemToolSecretInputTypeEnum.system
              }
            }
          }
        ],
        teamId,
        tmbId: memberA
      })
    ).rejects.toThrow(/Team plugins do not support system secrets/i);

    await expect(
      assertHomeChatNodesTeamSecretAccess({
        nodes: [teamPluginSystemNode],
        loadConfiguredTools: vi.fn().mockResolvedValue([]),
        teamId,
        tmbId: memberA
      })
    ).rejects.toThrow(/Team plugins do not support system secrets/i);
  });

  it('skips loadPreviousNodes when nodes contain no team secret bindings and invokes it lazily when needed', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const memberB = createEntityId();
    const loadPreviousNodes = vi.fn().mockResolvedValue([]);

    await assertNodesTeamSecretAccess({
      nodes: [],
      loadPreviousNodes,
      teamId,
      tmbId: memberB
    });
    expect(loadPreviousNodes).not.toHaveBeenCalled();

    const sharedSecret = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3'
    });
    const prevNode = makeToolNode({ secretId: sharedSecret._id });
    loadPreviousNodes.mockResolvedValueOnce([prevNode]);

    const nextNode = makeToolNode({ secretId: sharedSecret._id });
    const repo = createMockPluginToolSecretRepo();

    await assertNodesTeamSecretAccess({
      nodes: [nextNode],
      loadPreviousNodes,
      teamId,
      tmbId: memberB,
      secretRepo: repo
    });

    expect(loadPreviousNodes).toHaveBeenCalledTimes(1);
    expect(repo.findByIds).not.toHaveBeenCalled();
    expect(nextNode.inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.team,
      secretId: sharedSecret._id
    });
  });

  it('matches hyphenated pluginId regardless of systemTool- prefix in binding checks', () => {
    const secretId = createEntityId();
    const nodes = [
      makeToolNode({
        toolId: 'systemTool-qa-pr8787-hyph-sec/sub',
        secretId
      })
    ];

    expect(
      hasTeamSecretBindingInNodes({
        nodes,
        secretId,
        pluginId: 'qa-pr8787-hyph-sec',
        source: 'system'
      })
    ).toBe(true);

    expect(
      hasTeamSecretBindingInSelectedTools({
        tools: [
          {
            pluginId: 'systemTool-qa-pr8787-hyph-sec/sub',
            source: 'system',
            inputs: {
              [NodeInputKeyEnum.systemInputConfig]: {
                type: SystemToolSecretInputTypeEnum.team,
                secretId
              }
            }
          }
        ],
        secretId,
        pluginId: 'qa-pr8787-hyph-sec',
        source: 'system'
      })
    ).toBe(true);
  });

  it('denies shared non-owner secrets in nodeGuard when not in Pro version', async () => {
    setTestProLicense(false);
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const memberB = createEntityId();
    const sharedSecret = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'dalle3'
    });
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([sharedSecret])
    });
    mocks.getTmbPermissionMap.mockResolvedValue(new Map([[sharedSecret._id, ReadRoleVal]]));

    await expect(
      assertNodesTeamSecretAccess({
        nodes: [makeToolNode({ secretId: sharedSecret._id })],
        previousNodes: [],
        teamId,
        tmbId: memberB,
        secretRepo: repo
      })
    ).rejects.toThrow(/No permission/i);
    expect(mocks.getTmbPermissionMap).not.toHaveBeenCalled();

    const node = makeToolNode({ secretId: sharedSecret._id });
    await stripUnauthorizedTeamSecretsFromNodes({
      nodes: [node],
      teamId,
      tmbId: memberB,
      secretRepo: repo
    });
    expect(node.inputs[0].value).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {},
      unconfigured: true
    });
  });

  it('supports http-prefixed system pluginId in nodeGuard bindings without stripping http-', async () => {
    const teamId = createEntityId();
    const ownerA = createEntityId();
    const secret = makeSecret({
      _id: createEntityId(),
      teamId,
      tmbId: ownerA,
      pluginId: 'http-search',
      source: 'system'
    });
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([secret])
    });
    const node = makeToolNode({
      toolId: 'systemTool-http-search/web',
      source: 'system',
      secretId: secret._id
    });

    await expect(
      assertNodesTeamSecretAccess({
        nodes: [node],
        previousNodes: [],
        teamId,
        tmbId: ownerA,
        secretRepo: repo
      })
    ).resolves.toBeUndefined();

    expect(
      hasTeamSecretBindingInNodes({
        nodes: [node],
        secretId: secret._id,
        pluginId: 'http-search',
        source: 'system'
      })
    ).toBe(true);
  });

  it('keeps stripped team secrets unconfigured across serialization, resolution, and billing', async () => {
    const teamId = createEntityId();
    const copierB = createEntityId();
    const missingSecretId = createEntityId();
    const repo = createMockPluginToolSecretRepo({
      findByIds: vi.fn().mockResolvedValue([])
    });
    const toolNode = makeToolNode({ secretId: missingSecretId });
    const agentNode = makeAgentNode({ secretId: missingSecretId });

    await stripUnauthorizedTeamSecretsFromNodes({
      nodes: [toolNode, agentNode],
      teamId,
      tmbId: copierB,
      secretRepo: repo
    });

    const serializedPayload: unknown = JSON.parse(JSON.stringify([toolNode, agentNode]));
    const serializedNodes = z
      .tuple([
        z.object({
          inputs: z.array(
            z.object({
              value: SystemToolInputConfigParamSchema
            })
          )
        }),
        z.object({
          inputs: z.array(
            z.object({
              value: z.array(
                z.object({
                  config: z.record(z.string(), SystemToolInputConfigParamSchema).optional()
                })
              )
            })
          )
        })
      ])
      .parse(serializedPayload);
    const strippedToolConfig = serializedNodes[0].inputs[0].value;
    const strippedAgentConfig =
      serializedNodes[1].inputs[0].value[0]?.config?.[NodeInputKeyEnum.systemInputConfig];

    expect(strippedToolConfig).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {},
      unconfigured: true
    });
    expect(strippedAgentConfig).toEqual({
      type: SystemToolSecretInputTypeEnum.manual,
      value: {},
      unconfigured: true
    });

    const toolPricing = { currentCost: 1, systemKeyCost: 5 };
    // 含必填字段时直接阻断，不再偷偷回退启用平台密钥与系统密钥费用
    await expect(
      resolveSystemToolInputConfig({
        systemInputConfig: strippedToolConfig,
        teamId,
        toolId: 'systemTool-dalle3',
        runtimeToolSource: 'system',
        toolSecretsVal: { apiKey: 'platform-secret' },
        inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: true }]
      })
    ).rejects.toThrow(/not configured/i);

    // 仅可选字段时也不启用平台系统密钥，仅收工具基础费 1 而非 6
    const optionalResult = await resolveSystemToolInputConfig({
      systemInputConfig: strippedAgentConfig,
      teamId,
      toolId: 'systemTool-github',
      runtimeToolSource: 'system',
      toolSecretsVal: { apiKey: 'platform-secret' },
      inputList: [{ key: 'apiKey', label: 'API Key', inputType: 'secret', required: false }]
    });
    expect(optionalResult).toEqual({ inputConfigParams: {}, useSystemKey: false });
    expect(
      computedSystemToolUsage({ tool: toolPricing, useSystemKey: optionalResult.useSystemKey })
    ).toBe(1);
  });
});
