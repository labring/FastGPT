import { describe, it, expect } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowQueue } from '@fastgpt/service/core/workflow/dispatch/queue';
import { createNode, createEdge, setEdgeStatus } from '../../utils';

describe('场景15: 工具调用 - 单工具场景', () => {
  /**
   * 工作流结构：
   *
   * start → Agent ──selectedTools──→ Tool1 ──→ End
   *           │
   *           └──────────────────────────────→ End
   *
   * 预期分组：
   * - Tool1: 组1[Agent→Tool1 (selectedTools handle)]
   * - End: 组1[Agent→End], 组2[Tool1→End]
   *
   * 测试场景：
   * 1. Agent调用Tool1: selectedTools边active, Tool1执行 → Tool1应该运行
   * 2. Agent不调用工具: selectedTools边skipped, 直接到End → End应该运行
   * 3. Tool1执行完成: Tool1→End active, Agent→End active → End应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Agent', FlowNodeTypeEnum.toolCall),
    createNode('Tool1', FlowNodeTypeEnum.httpRequest468),
    createNode('End', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Agent' }),
    createEdge({
      source: 'Agent',
      target: 'Tool1',
      status: 'waiting',
      sourceHandle: 'Agent-source-selectedTools',
      targetHandle: 'Tool1-target-left'
    }),
    createEdge({
      source: 'Agent',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'Agent-source-right',
      targetHandle: 'End-target-left'
    }),
    createEdge({ source: 'Tool1', target: 'End' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('Agent调用Tool1: Tool1应该运行', () => {
    // Agent决定调用Tool1
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'waiting' });

    // 验证Tool1节点状态
    const statusTool1 = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'Tool1')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusTool1).toBe('run');

    // 验证End节点状态（还在等待）
    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('wait');
  });

  it('Agent不调用工具: End应该运行', () => {
    // Agent决定不调用工具
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'skipped' });

    // 验证Tool1节点状态（被跳过）
    const statusTool1 = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'Tool1')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusTool1).toBe('skip');

    // 验证End节点状态
    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('run');
  });

  it('Tool1执行完成: End应该运行', () => {
    // Agent调用Tool1，Tool1执行完成
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'active' });

    // 验证End节点状态
    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('run');
  });
});

describe('场景16: 工具调用 - 多工具并行场景', () => {
  /**
   * 工作流结构：
   *
   *                ┌──selectedTools──→ Tool1 ──┐
   * start → Agent ─┼──selectedTools──→ Tool2 ──┼──→ End
   *                └──selectedTools──→ Tool3 ──┘
   *                │
   *                └────────────────────────────────→ End
   *
   * 预期分组：
   * - Tool1: 组1[Agent→Tool1 (selectedTools)]
   * - Tool2: 组1[Agent→Tool2 (selectedTools)]
   * - Tool3: 组1[Agent→Tool3 (selectedTools)]
   * - End: 组1[Agent→End], 组2[Tool1→End], 组3[Tool2→End], 组4[Tool3→End]
   *
   * 测试场景：
   * 1. Agent调用所有工具: 所有selectedTools边active → 所有Tool都应该运行
   * 2. Agent只调用Tool1和Tool3: Tool1和Tool3的边active, Tool2的边skipped → Tool1和Tool3运行，Tool2跳过
   * 3. 所有工具执行完成: 所有Tool→End边active, Agent→End边active → End应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Agent', FlowNodeTypeEnum.toolCall),
    createNode('Tool1', FlowNodeTypeEnum.httpRequest468),
    createNode('Tool2', FlowNodeTypeEnum.httpRequest468),
    createNode('Tool3', FlowNodeTypeEnum.httpRequest468),
    createNode('End', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Agent' }),
    createEdge({
      source: 'Agent',
      target: 'Tool1',
      status: 'waiting',
      sourceHandle: 'Agent-source-selectedTools',
      targetHandle: 'Tool1-target-left'
    }),
    createEdge({
      source: 'Agent',
      target: 'Tool2',
      status: 'waiting',
      sourceHandle: 'Agent-source-selectedTools',
      targetHandle: 'Tool2-target-left'
    }),
    createEdge({
      source: 'Agent',
      target: 'Tool3',
      status: 'waiting',
      sourceHandle: 'Agent-source-selectedTools',
      targetHandle: 'Tool3-target-left'
    }),
    createEdge({
      source: 'Agent',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'Agent-source-right',
      targetHandle: 'End-target-left'
    }),
    createEdge({ source: 'Tool1', target: 'End' }),
    createEdge({ source: 'Tool2', target: 'End' }),
    createEdge({ source: 'Tool3', target: 'End' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('Agent调用所有工具: 所有Tool都应该运行', () => {
    // Agent决定调用所有工具
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool3', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'End', status: 'waiting' });

    // 验证所有Tool节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Tool1')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Tool2')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Tool3')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');

    // 验证End节点状态（还在等待）
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('wait');
  });

  it('Agent只调用Tool1和Tool3: Tool1和Tool3运行，Tool2跳过', () => {
    // Agent只调用Tool1和Tool3
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool2', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool3', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Tool2', target: 'End', status: 'skipped' });

    // 验证Tool节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Tool1')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Tool2')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('skip');
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Tool3')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });

  it('所有工具执行完成: End应该运行', () => {
    // 所有工具执行完成
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool3', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool2', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool3', target: 'End', status: 'active' });

    // 验证End节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });
});

describe('场景17: 工具调用 - 嵌套工具调用场景', () => {
  /**
   * 工作流结构：
   *
   *                                    ┌──selectedTools──→ SubTool1 ──┐
   * start → Agent1 ──selectedTools──→ Agent2                          ├──→ End
   *           │                         └──────────────────────────────┘
   *           └────────────────────────────────────────────────────────────→ End
   *
   * 预期分组：
   * - Agent2: 组1[Agent1→Agent2 (selectedTools)]
   * - SubTool1: 组1[Agent2→SubTool1 (selectedTools)]
   * - End: 组1[Agent1→End], 组2[Agent2→End], 组3[SubTool1→End]
   *
   * 测试场景：
   * 1. Agent1调用Agent2: Agent1→Agent2边active → Agent2应该运行
   * 2. Agent2调用SubTool1: Agent2→SubTool1边active → SubTool1应该运行
   * 3. Agent2不调用SubTool1: Agent2→SubTool1边skipped, Agent2→End边active → End应该运行
   * 4. 所有工具执行完成: 所有边active → End应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Agent1', FlowNodeTypeEnum.toolCall),
    createNode('Agent2', FlowNodeTypeEnum.toolCall),
    createNode('SubTool1', FlowNodeTypeEnum.httpRequest468),
    createNode('End', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Agent1' }),
    createEdge({
      source: 'Agent1',
      target: 'Agent2',
      status: 'waiting',
      sourceHandle: 'Agent1-source-selectedTools',
      targetHandle: 'Agent2-target-left'
    }),
    createEdge({
      source: 'Agent1',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'Agent1-source-right',
      targetHandle: 'End-target-left'
    }),
    createEdge({
      source: 'Agent2',
      target: 'SubTool1',
      status: 'waiting',
      sourceHandle: 'Agent2-source-selectedTools',
      targetHandle: 'SubTool1-target-left'
    }),
    createEdge({
      source: 'Agent2',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'Agent2-source-right',
      targetHandle: 'End-target-left'
    }),
    createEdge({ source: 'SubTool1', target: 'End' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('Agent1调用Agent2: Agent2应该运行', () => {
    // Agent1调用Agent2
    setEdgeStatus({ edges, source: 'Agent1', target: 'Agent2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'waiting' });

    // 验证Agent2节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'Agent2')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });

  it('Agent2调用SubTool1: SubTool1应该运行', () => {
    // Agent1调用Agent2，Agent2调用SubTool1
    setEdgeStatus({ edges, source: 'Agent1', target: 'Agent2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'SubTool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'waiting' });

    // 验证SubTool1节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'SubTool1')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });

  it('Agent2不调用SubTool1: End应该运行', () => {
    // Agent1调用Agent2，Agent2不调用SubTool1
    setEdgeStatus({ edges, source: 'Agent1', target: 'Agent2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'SubTool1', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'SubTool1', target: 'End', status: 'skipped' });

    // 验证End节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });

  it('所有工具执行完成: End应该运行', () => {
    // 所有工具执行完成
    setEdgeStatus({ edges, source: 'Agent1', target: 'Agent2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'SubTool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'SubTool1', target: 'End', status: 'active' });

    // 验证End节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });
});

describe('场景18: 工具调用 - 工具与分支结合场景', () => {
  /**
   * 工作流结构：
   *
   *                ┌──selectedTools──→ Tool1 ──┐
   * start → Agent ─┤                            ├──→ IfElse ──if──→ End1
   *                └──────────────────────────→ ┘         │
   *                                                        └─else─→ End2
   *
   * 预期分组：
   * - Tool1: 组1[Agent→Tool1 (selectedTools)]
   * - IfElse: 组1[Agent→IfElse], 组2[Tool1→IfElse]
   * - End1: 组1[IfElse→End1 (if handle)]
   * - End2: 组1[IfElse→End2 (else handle)]
   *
   * 测试场景：
   * 1. Agent调用Tool1，Tool1执行完成，IfElse走if分支 → End1应该运行
   * 2. Agent不调用Tool1，IfElse走else分支 → End2应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Agent', FlowNodeTypeEnum.toolCall),
    createNode('Tool1', FlowNodeTypeEnum.httpRequest468),
    createNode('IfElse', FlowNodeTypeEnum.ifElseNode),
    createNode('End1', FlowNodeTypeEnum.chatNode),
    createNode('End2', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Agent' }),
    createEdge({
      source: 'Agent',
      target: 'Tool1',
      status: 'waiting',
      sourceHandle: 'Agent-source-selectedTools',
      targetHandle: 'Tool1-target-left'
    }),
    createEdge({
      source: 'Agent',
      target: 'IfElse',
      status: 'waiting',
      sourceHandle: 'Agent-source-right',
      targetHandle: 'IfElse-target-left'
    }),
    createEdge({ source: 'Tool1', target: 'IfElse' }),
    createEdge({
      source: 'IfElse',
      target: 'End1',
      status: 'waiting',
      sourceHandle: 'IfElse-source-if',
      targetHandle: 'End1-target-left'
    }),
    createEdge({
      source: 'IfElse',
      target: 'End2',
      status: 'waiting',
      sourceHandle: 'IfElse-source-else',
      targetHandle: 'End2-target-left'
    })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('Agent调用Tool1，IfElse走if分支: End1应该运行', () => {
    // Agent调用Tool1，Tool1执行完成
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'IfElse', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'IfElse', status: 'active' });

    // IfElse走if分支
    setEdgeStatus({ edges, source: 'IfElse', target: 'End1', status: 'active' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'End2', status: 'skipped' });

    // 验证End1节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End1')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');

    // 验证End2节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End2')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('skip');
  });

  it('Agent不调用Tool1，IfElse走else分支: End2应该运行', () => {
    // Agent不调用Tool1
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent', target: 'IfElse', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'IfElse', status: 'skipped' });

    // IfElse走else分支
    setEdgeStatus({ edges, source: 'IfElse', target: 'End1', status: 'skipped' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'End2', status: 'active' });

    // 验证End1节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End1')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('skip');

    // 验证End2节点状态
    expect(
      WorkflowQueue.getNodeRunStatus({
        node: nodes.find((n) => n.nodeId === 'End2')!,
        nodeEdgeGroupsMap: edgeGroupsMap
      })
    ).toBe('run');
  });
});

describe('场景19: 工具调用 - 工具调用与循环结合', () => {
  /**
   * 工作流结构：
   *
   *                ┌──selectedTools──→ Tool1 ──┐
   * start → Agent ─┤                            ├──→ IfElse ──if──→ End
   *                └──────────────────────────→ ┘         │
   *                                                        └─else─→ Agent (循环)
   *
   * 预期分组：
   * - Agent: 组1[start→Agent], 组2[IfElse→Agent (循环边)]
   * - Tool1: 组1[Agent→Tool1 (selectedTools)]
   * - IfElse: 组1[Agent→IfElse], 组2[Tool1→IfElse]
   * - End: 组1[IfElse→End (if handle)]
   *
   * 测试场景：
   * 1. 第一次执行：Agent 调用 Tool1 → Tool1 应该运行
   * 2. 循环执行：IfElse 走 else 分支回到 Agent → Agent 应该运行
   * 3. 循环中再次调用工具：验证 Tool1 可以再次运行
   * 4. 循环中不调用工具：直接走到 IfElse
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Agent', FlowNodeTypeEnum.toolCall),
    createNode('Tool1', FlowNodeTypeEnum.httpRequest468),
    createNode('IfElse', FlowNodeTypeEnum.ifElseNode),
    createNode('End', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Agent' }),
    createEdge({
      source: 'Agent',
      target: 'Tool1',
      status: 'waiting',
      sourceHandle: 'Agent-source-selectedTools',
      targetHandle: 'Tool1-target-left'
    }),
    createEdge({
      source: 'Agent',
      target: 'IfElse',
      status: 'waiting',
      sourceHandle: 'Agent-source-right',
      targetHandle: 'IfElse-target-left'
    }),
    createEdge({ source: 'Tool1', target: 'IfElse' }),
    createEdge({
      source: 'IfElse',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'IfElse-source-if',
      targetHandle: 'End-target-left'
    }),
    createEdge({
      source: 'IfElse',
      target: 'Agent',
      status: 'waiting',
      sourceHandle: 'IfElse-source-else',
      targetHandle: 'Agent-target-left'
    })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('Agent 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('Agent') || [];
    expect(groups.length).toBe(2);
  });

  it('第一次执行：Agent 调用 Tool1，Tool1 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'Agent', status: 'active' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'Agent', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'IfElse', status: 'waiting' });

    const statusTool1 = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'Tool1')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusTool1).toBe('run');
  });

  it('循环执行：IfElse 走 else 分支回到 Agent，Agent 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'Agent', status: 'skipped' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'Agent', status: 'active' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'End', status: 'skipped' });

    const statusAgent = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'Agent')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusAgent).toBe('run');
  });

  it('循环中再次调用工具：Tool1 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'Agent', status: 'skipped' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'Agent', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'IfElse', status: 'waiting' });

    const statusTool1 = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'Tool1')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusTool1).toBe('run');
  });

  it('循环中不调用工具：IfElse 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'Agent', status: 'skipped' });
    setEdgeStatus({ edges, source: 'IfElse', target: 'Agent', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent', target: 'Tool1', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent', target: 'IfElse', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'IfElse', status: 'skipped' });

    const statusIfElse = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'IfElse')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusIfElse).toBe('run');
  });
});

describe('场景20: 工具调用 - 多 Agent 并行调用工具后汇聚', () => {
  /**
   * 工作流结构：
   *
   *       ┌──→ Agent1 ──selectedTools──→ Tool1 ──┐
   * start ┤                                       ├──→ End
   *       └──→ Agent2 ──selectedTools──→ Tool2 ──┘
   *
   * 预期分组：
   * - Agent1: 组1[start→Agent1]
   * - Agent2: 组1[start→Agent2]
   * - Tool1: 组1[Agent1→Tool1 (selectedTools)]
   * - Tool2: 组1[Agent2→Tool2 (selectedTools)]
   * - End: 组1[Agent1→End, Tool1→End, Agent2→End, Tool2→End] (并行汇聚，所有边在同一组)
   *
   * 测试场景：
   * 1. 两个 Agent 都调用工具：End 应该等待所有工具完成
   * 2. Agent1 调用工具，Agent2 不调用：End 应该等待 Tool1 完成
   * 3. 都不调用工具：End 应该直接运行
   * 4. 所有工具执行完成：End 应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('Agent1', FlowNodeTypeEnum.toolCall),
    createNode('Agent2', FlowNodeTypeEnum.toolCall),
    createNode('Tool1', FlowNodeTypeEnum.httpRequest468),
    createNode('Tool2', FlowNodeTypeEnum.httpRequest468),
    createNode('End', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'Agent1' }),
    createEdge({ source: 'start', target: 'Agent2' }),
    createEdge({
      source: 'Agent1',
      target: 'Tool1',
      status: 'waiting',
      sourceHandle: 'Agent1-source-selectedTools',
      targetHandle: 'Tool1-target-left'
    }),
    createEdge({
      source: 'Agent1',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'Agent1-source-right',
      targetHandle: 'End-target-left'
    }),
    createEdge({
      source: 'Agent2',
      target: 'Tool2',
      status: 'waiting',
      sourceHandle: 'Agent2-source-selectedTools',
      targetHandle: 'Tool2-target-left'
    }),
    createEdge({
      source: 'Agent2',
      target: 'End',
      status: 'waiting',
      sourceHandle: 'Agent2-source-right',
      targetHandle: 'End-target-left'
    }),
    createEdge({ source: 'Tool1', target: 'End' }),
    createEdge({ source: 'Tool2', target: 'End' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('End 节点应该只有 1 组（并行汇聚）', () => {
    const groups = edgeGroupsMap.get('End') || [];
    expect(groups.length).toBe(1);
  });

  it('两个 Agent 都调用工具：End 应该等待', () => {
    setEdgeStatus({ edges, source: 'Agent1', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'Tool2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Tool2', target: 'End', status: 'waiting' });

    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('wait');
  });

  it('Agent1 调用工具，Agent2 不调用：End 应该等待 Tool1', () => {
    setEdgeStatus({ edges, source: 'Agent1', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'Tool2', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'waiting' });
    setEdgeStatus({ edges, source: 'Tool2', target: 'End', status: 'skipped' });

    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('wait');
  });

  it('都不调用工具：End 应该运行', () => {
    setEdgeStatus({ edges, source: 'Agent1', target: 'Tool1', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'Tool2', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'skipped' });
    setEdgeStatus({ edges, source: 'Tool2', target: 'End', status: 'skipped' });

    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('run');
  });

  it('所有工具执行完成：End 应该运行', () => {
    setEdgeStatus({ edges, source: 'Agent1', target: 'Tool1', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent1', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'Tool2', status: 'active' });
    setEdgeStatus({ edges, source: 'Agent2', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool1', target: 'End', status: 'active' });
    setEdgeStatus({ edges, source: 'Tool2', target: 'End', status: 'active' });

    const statusEnd = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'End')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });
    expect(statusEnd).toBe('run');
  });
});
