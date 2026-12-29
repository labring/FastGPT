import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { rewriteRuntimeWorkFlow } from '@fastgpt/service/core/workflow/dispatch/utils';

const { mockGetSystemToolRunTimeNodeFromSystemToolset } = vi.hoisted(() => ({
  mockGetSystemToolRunTimeNodeFromSystemToolset: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/utils', () => ({
  getSystemToolRunTimeNodeFromSystemToolset: mockGetSystemToolRunTimeNodeFromSystemToolset
}));

describe('rewriteRuntimeWorkFlow - systemToolSet locale forwarding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forwards lang to getSystemToolRunTimeNodeFromSystemToolset when expanding system toolsets', async () => {
    const parentNode: RuntimeNodeItemType = {
      nodeId: 'parent',
      name: 'Parent',
      flowNodeType: FlowNodeTypeEnum.chatNode,
      isEntry: true,
      inputs: [],
      outputs: []
    };
    const toolSetNode: RuntimeNodeItemType = {
      nodeId: 'ts1',
      name: 'Metaso Tool Set',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      isEntry: false,
      inputs: [],
      outputs: [],
      toolConfig: {
        systemToolSet: {
          toolId: 'systemTool-metaso',
          toolList: [
            {
              toolId: 'metasoSearch',
              name: 'Metaso Search',
              description: '自定义描述'
            }
          ]
        }
      }
    };
    const childNode: RuntimeNodeItemType = {
      nodeId: 'child1',
      name: '秘塔搜索',
      flowNodeType: FlowNodeTypeEnum.tool,
      isEntry: false,
      inputs: [],
      outputs: [],
      toolConfig: {
        systemTool: {
          toolId: 'systemTool-metaso/metasoSearch'
        }
      }
    };
    const nodes: RuntimeNodeItemType[] = [parentNode, toolSetNode];
    const edges: RuntimeEdgeItemType[] = [
      {
        source: 'parent',
        target: 'ts1',
        sourceHandle: 'out',
        targetHandle: 'selectedTools',
        status: 'waiting'
      }
    ];

    mockGetSystemToolRunTimeNodeFromSystemToolset.mockResolvedValue([childNode]);

    await rewriteRuntimeWorkFlow({
      teamId: 'team1',
      tmbId: 'tmb1',
      nodes,
      edges,
      lang: 'zh-CN'
    });

    expect(mockGetSystemToolRunTimeNodeFromSystemToolset).toHaveBeenCalledWith({
      toolSetNode,
      teamId: 'team1',
      tmbId: 'tmb1',
      lang: 'zh-CN'
    });
    expect(nodes.find((node) => node.nodeId === 'ts1')).toBeUndefined();
    expect(nodes.find((node) => node.nodeId === 'child1')).toBeDefined();
    expect(edges.find((edge) => edge.target === 'ts1')).toBeUndefined();
    expect(edges.find((edge) => edge.target === 'child1')).toBeDefined();
  });
});
