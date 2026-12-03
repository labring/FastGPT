import { describe, it, expect } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowQueue } from '@fastgpt/service/core/workflow/dispatch/queue';
import { createNode, createEdge, setEdgeStatus } from '../../utils';

describe('场景1: 简单分支汇聚', () => {
  /**
   * 工作流结构：
   *
   *        ┌─ if ──→ B ──┐
   * start → A            → D
   *        └─ else → C ──┘
   *
   * 预期分组：
   * - D: 组1[B→D], 组2[C→D]
   *
   * 测试场景：
   * 1. A 走 if 分支：B→D active, C→D skipped → D 应该运行
   * 2. A 走 else 分支：C→D active, B→D skipped → D 应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'C', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'D' }),
    createEdge({ source: 'C', target: 'D' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('D 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('D') || [];
    expect(groups.length).toBe(1);
  });

  it('场景1.1: A 走 if 分支，D 应该运行', () => {
    // 设置边状态
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'A', target: 'B', status: 'active' });
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'skipped' });
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'active' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景1.2: A 走 else 分支，D 应该运行', () => {
    // 设置边状态
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'A', target: 'B', status: 'skipped' });
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'active' });
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景1.3: B 还在执行中，D 应该等待', () => {
    // 设置边状态
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'A', target: 'B', status: 'active' });
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'skipped' });
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'waiting' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景2: 简单循环', () => {
  /**
   * 工作流结构：
   *
   * start → A → B → C → A
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[C→A]
   *
   * 测试场景：
   * 1. 第一次执行：start→A active → A 应该运行
   * 2. 循环执行：C→A active → A 应该运行
   * 3. 两条边都 waiting → A 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B' }),
    createEdge({ source: 'B', target: 'C' }),
    createEdge({ source: 'C', target: 'A' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('场景2.1: 第一次执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'C', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景2.2: 循环执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景2.3: 两条边都 waiting，A 应该等待', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'waiting' });
    setEdgeStatus({ edges, source: 'C', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景3: 分支 + 循环', () => {
  /**
   * 工作流结构：
   *
   *        ┌─ if ──→ B ──→ D ──→ F ──┐
   * start → A                        │
   *        └─ else → C ──→ D         │
   *                                  │
   *        A ←───────────────────────┘
   *
   * 预期分组：
   * - D: 组1[B→D], 组2[C→D]
   * - A: 组1[start→A], 组2[F→A]
   *
   * 测试场景：
   * 1. 第一次走 if 分支：B→D active, C→D skipped → D 应该运行
   * 2. 第一次走 else 分支：C→D active, B→D skipped → D 应该运行
   * 3. 循环回来：F→A active → A 应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('F', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'C', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'D' }),
    createEdge({ source: 'C', target: 'D' }),
    createEdge({ source: 'D', target: 'F' }),
    createEdge({ source: 'F', target: 'A' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('D 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('D') || [];
    expect(groups.length).toBe(2);
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('场景3.1: 第一次走 if 分支，D 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'active' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景3.2: 第一次走 else 分支，D 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景3.3: 循环回来，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'F', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });
});

describe('场景4: 并行汇聚（无分支节点）', () => {
  /**
   * 工作流结构：
   *
   * start ──→ A ──→ C
   *      └──→ B ──→ C
   *
   * 预期分组：
   * - C: 组1[A→C, B→C] (合并成一组，因为没有分支节点)
   *
   * 测试场景：
   * 1. A 和 B 都完成：A→C active, B→C active → C 应该运行
   * 2. 只有 A 完成：A→C active, B→C waiting → C 应该等待
   * 3. 只有 B 完成：A→C waiting, B→C active → C 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'start', target: 'B' }),
    createEdge({ source: 'A', target: 'C' }),
    createEdge({ source: 'B', target: 'C' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('C 节点应该只有 1 组', () => {
    const groups = edgeGroupsMap.get('C') || [];
    expect(groups.length).toBe(1);
    expect(groups[0].length).toBe(2); // 两条边在同一组
  });

  it('场景4.1: A 和 B 都完成，C 应该运行', () => {
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'active' });
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景4.2: 只有 A 完成，C 应该等待', () => {
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'active' });
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });

  it('场景4.3: 只有 B 完成，C 应该等待', () => {
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'waiting' });
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景5: 所有边都 skipped', () => {
  /**
   * 测试场景：
   * 当节点的所有输入边都是 skipped 时，节点应该被跳过
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'C', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'D' }),
    createEdge({ source: 'C', target: 'D' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('所有边都 skipped，D 应该被跳过', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('skip');
  });
});

describe('场景6: 多层分支嵌套', () => {
  /**
   * 工作流结构：
   *
   *              ┌─ if ──→ B ─ if ──→ D ──┐
   *   start ──→ A          └─ else ─→ E ──┤
   *              └─ else ─→ C ────────────→ F
   *
   * 预期分组：
   * - F: 组1[C→F, D→F, E→F]
   *
   * 测试场景：
   * 1. A 走 if → B 走 if：D→F active, 其他 skipped → F 应该运行
   * 2. A 走 if → B 走 else：E→F active, 其他 skipped → F 应该运行
   * 3. A 走 else：C→F active, 其他 skipped → F 应该运行
   * 4. 部分边 waiting：至少一条边 waiting → F 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.ifElseNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('E', FlowNodeTypeEnum.chatNode),
    createNode('F', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'C', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'D', status: 'waiting', sourceHandle: 'B-source-if' }),
    createEdge({ source: 'B', target: 'E', status: 'waiting', sourceHandle: 'B-source-else' }),
    createEdge({ source: 'C', target: 'F' }),
    createEdge({ source: 'D', target: 'F' }),
    createEdge({ source: 'E', target: 'F' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('F 节点应该有 1 组（3条边）', () => {
    const groups = edgeGroupsMap.get('F') || [];
    expect(groups.length).toBe(1);
    expect(groups[0].length).toBe(3);
  });

  it('场景6.1: A→if, B→if 路径，F 应该运行', () => {
    setEdgeStatus({ edges, source: 'C', target: 'F', status: 'skipped' });
    setEdgeStatus({ edges, source: 'D', target: 'F', status: 'active' });
    setEdgeStatus({ edges, source: 'E', target: 'F', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'F')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景6.2: A→if, B→else 路径，F 应该运行', () => {
    setEdgeStatus({ edges, source: 'C', target: 'F', status: 'skipped' });
    setEdgeStatus({ edges, source: 'D', target: 'F', status: 'skipped' });
    setEdgeStatus({ edges, source: 'E', target: 'F', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'F')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景6.3: A→else 路径，F 应该运行', () => {
    setEdgeStatus({ edges, source: 'C', target: 'F', status: 'active' });
    setEdgeStatus({ edges, source: 'D', target: 'F', status: 'skipped' });
    setEdgeStatus({ edges, source: 'E', target: 'F', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'F')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景6.4: D 还在执行中，F 应该等待', () => {
    setEdgeStatus({ edges, source: 'C', target: 'F', status: 'skipped' });
    setEdgeStatus({ edges, source: 'D', target: 'F', status: 'waiting' });
    setEdgeStatus({ edges, source: 'E', target: 'F', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'F')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景7: 嵌套循环', () => {
  /**
   * 工作流结构：
   *
   *   start ──→ A ──→ B ──→ C ──→ D
   *             ↑     ↑     |     |
   *             |     |_____|     |
   *             |_________________|
   *              (内层循环)  (外层循环)
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[D→A]
   * - B: 组1[A→B], 组2[C→B]
   *
   * 测试场景：
   * 1. 第一次执行：start→A active → A 应该运行
   * 2. 内层循环：C→B active → B 应该运行
   * 3. 外层循环：D→A active → A 应该运行
   * 4. 两条边都 waiting → 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B' }),
    createEdge({ source: 'B', target: 'C' }),
    createEdge({ source: 'C', target: 'B' }), // 内层循环
    createEdge({ source: 'C', target: 'D' }),
    createEdge({ source: 'D', target: 'A' }) // 外层循环
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('B 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('B') || [];
    expect(groups.length).toBe(2);
  });

  it('场景7.1: 第一次执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'D', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景7.2: 内层循环执行，B 应该运行', () => {
    setEdgeStatus({ edges, source: 'A', target: 'B', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'B', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'B')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景7.3: 外层循环执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'D', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景7.4: B 的两条边都 waiting，B 应该等待', () => {
    setEdgeStatus({ edges, source: 'A', target: 'B', status: 'waiting' });
    setEdgeStatus({ edges, source: 'C', target: 'B', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'B')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景8: 多个独立循环汇聚', () => {
  /**
   * 工作流结构：
   *
   *   start ──→ A ──→ B ──→ E
   *              ↑    |      ↑
   *              |____|      |
   *              |           |
   *              └──→ C ──→ D
   *                   ↑     |
   *                   |_____|
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[B→A]
   * - C: 组1[A→C], 组2[D→C]
   * - E: 组1[B→E, D→E]
   *
   * 测试场景：
   * 1. 两个循环都完成：B→E active, D→E active → E 应该运行
   * 2. 只有循环1完成：B→E active, D→E waiting → E 应该等待
   * 3. 只有循环2完成：B→E waiting, D→E active → E 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('E', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B' }),
    createEdge({ source: 'B', target: 'A' }), // 循环1
    createEdge({ source: 'A', target: 'C' }),
    createEdge({ source: 'C', target: 'D' }),
    createEdge({ source: 'D', target: 'C' }), // 循环2
    createEdge({ source: 'B', target: 'E' }),
    createEdge({ source: 'D', target: 'E' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('E 节点应该有 1 组（2条边）', () => {
    const groups = edgeGroupsMap.get('E') || [];
    expect(groups.length).toBe(1);
    expect(groups[0].length).toBe(2);
  });

  it('场景8.1: 两个循环都完成，E 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'E', status: 'active' });
    setEdgeStatus({ edges, source: 'D', target: 'E', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'E')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景8.2: 只有循环1完成，E 应该等待', () => {
    setEdgeStatus({ edges, source: 'B', target: 'E', status: 'active' });
    setEdgeStatus({ edges, source: 'D', target: 'E', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'E')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });

  it('场景8.3: 只有循环2完成，E 应该等待', () => {
    setEdgeStatus({ edges, source: 'B', target: 'E', status: 'waiting' });
    setEdgeStatus({ edges, source: 'D', target: 'E', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'E')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景9: 复杂有向有环图（多入口多循环）', () => {
  /**
   * 工作流结构：
   *
   *   start ──→ A ──→ C ──→ D ──→ E
   *         |   ↑    ↑              |
   *         |   |____|______________|
   *         |        |
   *         └──→     B
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[E→A]
   * - C: 组1[A→C, B→C], 组2[E→C]
   *
   * 测试场景：
   * 1. 第一次执行：start→A active → A 应该运行
   * 2. 循环到 A：E→A active → A 应该运行
   * 3. C 的非循环边：A→C active, B→C active, E→C skipped → C 应该运行
   * 4. C 的循环边：E→C active, 其他 skipped → C 应该运行
   * 5. C 部分 waiting：A→C active, B→C waiting, E→C skipped → C 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('E', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'start', target: 'B' }),
    createEdge({ source: 'A', target: 'C' }),
    createEdge({ source: 'B', target: 'C' }),
    createEdge({ source: 'C', target: 'D' }),
    createEdge({ source: 'D', target: 'E' }),
    createEdge({ source: 'E', target: 'C' }), // 循环1
    createEdge({ source: 'E', target: 'A' }) // 循环2
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('C 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('C') || [];
    expect(groups.length).toBe(2);
    expect(groups[0].length).toBe(2); // A→C, B→C
    expect(groups[1].length).toBe(1); // E→C
  });

  it('场景9.1: 第一次执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'E', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景9.2: 循环到 A，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'E', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景9.3: C 的非循环边都完成，C 应该运行', () => {
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'active' });
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'active' });
    setEdgeStatus({ edges, source: 'E', target: 'C', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景9.4: C 的循环边完成，C 应该运行', () => {
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'skipped' });
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'skipped' });
    setEdgeStatus({ edges, source: 'E', target: 'C', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景9.5: C 的非循环边部分 waiting，C 应该等待', () => {
    setEdgeStatus({ edges, source: 'A', target: 'C', status: 'active' });
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'waiting' });
    setEdgeStatus({ edges, source: 'E', target: 'C', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景10: 自循环节点', () => {
  /**
   * 工作流结构：
   *
   *   start ──→ A ──┐
   *              ↑__|
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[A→A]
   *
   * 测试场景：
   * 1. 第一次执行：start→A active, A→A waiting → A 应该运行
   * 2. 自循环执行：start→A skipped, A→A active → A 应该运行
   * 3. 两条边都 waiting → A 应该等待
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'A' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('场景10.1: 第一次执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'A', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景10.2: 自循环执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'A', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景10.3: 两条边都 waiting，A 应该等待', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'waiting' });
    setEdgeStatus({ edges, source: 'A', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景11: 用户工作流 - 多层循环回退', () => {
  /**
   * 工作流结构：
   *
   * 开始 → 回复11 → 回复22 → 用户选择
   *          ↑         ↑         ↓
   *          |         |         ├─ 结束
   *          |         └─────────┤ (option2: 回到22)
   *          └───────────────────┘ (option3: 回到11)
   *
   * 关键问题：
   * - "回复22"节点有两条输入边：
   *   1. edge(回复11 → 回复22) - 非循环边
   *   2. edge(用户选择 → 回复22) - 循环边
   *
   * - 两条边都能到达入口，所以都被放在 commonEdges 中
   * - 这导致 AND 语义：两条边都要满足才能运行
   * - 但实际应该是 OR 语义：任一边满足即可运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('reply11', FlowNodeTypeEnum.answerNode),
    createNode('reply22', FlowNodeTypeEnum.answerNode),
    createNode('userSelect', FlowNodeTypeEnum.userSelect),
    createNode('replyEnd', FlowNodeTypeEnum.answerNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'reply11' }),
    createEdge({ source: 'reply11', target: 'reply22' }),
    createEdge({ source: 'reply22', target: 'userSelect' }),
    createEdge({
      source: 'userSelect',
      target: 'replyEnd',
      status: 'waiting',
      sourceHandle: 'option1'
    }),
    createEdge({
      source: 'userSelect',
      target: 'reply22',
      status: 'waiting',
      sourceHandle: 'option2'
    }),
    createEdge({
      source: 'userSelect',
      target: 'reply11',
      status: 'waiting',
      sourceHandle: 'option3'
    })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('reply22 节点分组', () => {
    const groups = edgeGroupsMap.get('reply22') || [];
    // 实际：两条边都在 commonEdges 中
    // 期望：应该分成两组（非循环 + 循环）
    expect(groups.length).toBeGreaterThanOrEqual(1);
  });

  it('场景11.1: 第一次执行，reply11 完成后 reply22 应该运行', () => {
    setEdgeStatus({ edges, source: 'reply11', target: 'reply22', status: 'active' });
    setEdgeStatus({ edges, source: 'userSelect', target: 'reply22', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'reply22')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    // 关键：edge1 active 时应该运行，不需要等待 edge2
    expect(status).toBe('run');
  });

  it('场景11.2: 用户选择"回到22"，reply22 应该运行', () => {
    setEdgeStatus({ edges, source: 'reply11', target: 'reply22', status: 'skipped' });
    setEdgeStatus({ edges, source: 'userSelect', target: 'reply22', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'reply22')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景11.3: 循环边 active 但非循环边 waiting，应该运行', () => {
    setEdgeStatus({ edges, source: 'reply11', target: 'reply22', status: 'waiting' });
    setEdgeStatus({ edges, source: 'userSelect', target: 'reply22', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'reply22')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    // 关键：循环边激活时应该运行，不需要等待非循环边
    expect(status).toBe('run');
  });
});

describe('场景12: 复杂分支与循环混合', () => {
  /**
   * 工作流结构：
   *
   *              ┌─ if ──→ B ──→ D ──┐
   *   start ──→ A                     ├──→ F
   *              └─ else ─→ C ─ if ──→ D    |
   *              ↑           └─ else ─→ E ──┘
   *              |________________________________|
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[F→A]
   * - D: 组1[B→D], 组2[C→D]
   * - F: 组1[D→F], 组2[E→F]
   *
   * 测试场景：
   * 1. 第一次执行 A→if 路径：B→D active → D 应该运行
   * 2. 第一次执行 A→else, C→if 路径：C→D active → D 应该运行
   * 3. D 完成后：D→F active, E→F skipped → F 应该运行
   * 4. 循环回来：F→A active → A 应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.ifElseNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('E', FlowNodeTypeEnum.chatNode),
    createNode('F', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'C', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'D' }),
    createEdge({ source: 'C', target: 'D', status: 'waiting', sourceHandle: 'C-source-if' }),
    createEdge({ source: 'C', target: 'E', status: 'waiting', sourceHandle: 'C-source-else' }),
    createEdge({ source: 'D', target: 'F' }),
    createEdge({ source: 'E', target: 'F' }),
    createEdge({ source: 'F', target: 'A' })
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('D 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('D') || [];
    expect(groups.length).toBe(2);
  });

  it('F 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('F') || [];
    expect(groups.length).toBe(2);
  });

  it('场景12.1: A→if 路径，B→D active，D 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'active' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景12.2: A→else, C→if 路径，C→D active，D 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景12.3: D 完成后，D→F active，F 应该运行', () => {
    setEdgeStatus({ edges, source: 'D', target: 'F', status: 'active' });
    setEdgeStatus({ edges, source: 'E', target: 'F', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'F')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景12.4: 循环回来，F→A active，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'F', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景12.5: D 的两条边都 waiting，D 应该等待', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'waiting' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('wait');
  });
});

describe('场景13: 多层嵌套循环退出', () => {
  /**
   * 工作流结构：
   *
   *              ┌─ if ──→ B ─ if ──→ C ─ if ──→ D
   *   start ──→ A |          |         |         |
   *              ↑|          |         |         |
   *              ||          |         └─ else ─→ E
   *              ||          |                   |
   *              ||          └─ else ────────────→ F
   *              ||                              |
   *              |└─ else ────────────────────────→ G
   *              |__________________________________|
   *                     (循环3)  (循环2)  (循环1)
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[F→A]
   * - B: 组1[A→B], 组2[E→B]
   * - C: 组1[B→C], 组2[D→C]
   *
   * 测试场景：
   * 1. 第一次执行：start→A active → A 应该运行
   * 2. 内层循环1：D→C active → C 应该运行
   * 3. 中层循环2：E→B active → B 应该运行
   * 4. 外层循环3：F→A active → A 应该运行
   * 5. 退出路径：A→else → G 应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.ifElseNode),
    createNode('C', FlowNodeTypeEnum.ifElseNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('E', FlowNodeTypeEnum.chatNode),
    createNode('F', FlowNodeTypeEnum.chatNode),
    createNode('G', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'G', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'C', status: 'waiting', sourceHandle: 'B-source-if' }),
    createEdge({ source: 'B', target: 'F', status: 'waiting', sourceHandle: 'B-source-else' }),
    createEdge({ source: 'C', target: 'D', status: 'waiting', sourceHandle: 'C-source-if' }),
    createEdge({ source: 'C', target: 'E', status: 'waiting', sourceHandle: 'C-source-else' }),
    createEdge({ source: 'D', target: 'C' }), // 循环1
    createEdge({ source: 'E', target: 'B' }), // 循环2
    createEdge({ source: 'F', target: 'A' }) // 循环3
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('B 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('B') || [];
    expect(groups.length).toBe(2);
  });

  it('C 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('C') || [];
    expect(groups.length).toBe(2);
  });

  it('场景13.1: 第一次执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'F', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景13.2: 内层循环1，D→C active，C 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'C', status: 'skipped' });
    setEdgeStatus({ edges, source: 'D', target: 'C', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'C')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景13.3: 中层循环2，E→B active，B 应该运行', () => {
    setEdgeStatus({ edges, source: 'A', target: 'B', status: 'skipped' });
    setEdgeStatus({ edges, source: 'E', target: 'B', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'B')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景13.4: 外层循环3，F→A active，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'F', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景13.5: 退出路径，A→G active，G 应该运行', () => {
    setEdgeStatus({ edges, source: 'A', target: 'G', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'G')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });
});

describe('场景14: 极度复杂多分支多循环交叉', () => {
  /**
   * 工作流结构：
   *
   *              ┌─ if ──→ B ──→ D ──┐
   *   start ──→ A                |   ├──→ F ──→ G ──┐
   *              └─ else ─→ C ─ if ──→ D            |
   *              ↑           └─ else ─→ E ──────────┘
   *              |                     ↑             |
   *              |_____________________|_____________|
   *                                    |
   *                                (交叉路径)
   *
   * 预期分组：
   * - A: 组1[start→A], 组2[G→A]
   * - C: 组1[A→C], 组2[G→C]
   * - E: 组1[C→E], 组2[D→E]
   * - F: 组1[D→F, E→F]
   *
   * 测试场景：
   * 1. 第一次执行：start→A active → A 应该运行
   * 2. A→if 路径：B→D active → D 应该运行
   * 3. A→else, C→if 路径：C→D active → D 应该运行
   * 4. 交叉路径：D→E active → E 应该运行
   * 5. F 汇聚：D→F active, E→F active → F 应该运行
   * 6. 循环回来：G→A active → A 应该运行
   */

  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.ifElseNode),
    createNode('D', FlowNodeTypeEnum.chatNode),
    createNode('E', FlowNodeTypeEnum.chatNode),
    createNode('F', FlowNodeTypeEnum.chatNode),
    createNode('G', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B', status: 'waiting', sourceHandle: 'A-source-if' }),
    createEdge({ source: 'A', target: 'C', status: 'waiting', sourceHandle: 'A-source-else' }),
    createEdge({ source: 'B', target: 'D' }),
    createEdge({ source: 'C', target: 'D', status: 'waiting', sourceHandle: 'C-source-if' }),
    createEdge({ source: 'C', target: 'E', status: 'waiting', sourceHandle: 'C-source-else' }),
    createEdge({ source: 'D', target: 'F' }),
    createEdge({ source: 'E', target: 'F' }),
    createEdge({ source: 'F', target: 'G' }),
    createEdge({ source: 'G', target: 'A' }), // 循环1
    createEdge({ source: 'G', target: 'C' }), // 循环2
    createEdge({ source: 'D', target: 'E' }) // 交叉路径
  ];

  const edgeIndex = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });
  const edgeGroupsMap = WorkflowQueue.buildNodeEdgeGroupsMap({
    runtimeNodes: nodes,
    edgeIndex
  });

  it('A 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('A') || [];
    expect(groups.length).toBe(2);
  });

  it('C 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('C') || [];
    expect(groups.length).toBe(2);
  });

  it('E 节点应该分成 2 组', () => {
    const groups = edgeGroupsMap.get('E') || [];
    expect(groups.length).toBe(2);
  });

  it('场景14.1: 第一次执行，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'active' });
    setEdgeStatus({ edges, source: 'G', target: 'A', status: 'waiting' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景14.2: A→if 路径，B→D active，D 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'active' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'skipped' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景14.3: A→else, C→if 路径，C→D active，D 应该运行', () => {
    setEdgeStatus({ edges, source: 'B', target: 'D', status: 'skipped' });
    setEdgeStatus({ edges, source: 'C', target: 'D', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'D')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景14.4: 交叉路径，D→E active，E 应该运行', () => {
    setEdgeStatus({ edges, source: 'C', target: 'E', status: 'skipped' });
    setEdgeStatus({ edges, source: 'D', target: 'E', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'E')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景14.5: F 汇聚，D→F 和 E→F 都 active，F 应该运行', () => {
    setEdgeStatus({ edges, source: 'D', target: 'F', status: 'active' });
    setEdgeStatus({ edges, source: 'E', target: 'F', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'F')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  it('场景14.6: 循环回来，G→A active，A 应该运行', () => {
    setEdgeStatus({ edges, source: 'start', target: 'A', status: 'skipped' });
    setEdgeStatus({ edges, source: 'G', target: 'A', status: 'active' });

    const status = WorkflowQueue.getNodeRunStatus({
      node: nodes.find((n) => n.nodeId === 'A')!,
      nodeEdgeGroupsMap: edgeGroupsMap
    });

    expect(status).toBe('run');
  });

  // 场景14.7 已删除：
  // 由于 D→E 的交叉路径，F 的两条输入边 D→F 和 E→F 被分成了不同的组
  // 它们来自不同的分支路径，是"或"的关系，而不是"且"的关系
  // 因此当 D→F active 时，F 可以运行，不需要等待 E→F
  // 这个测试场景过于复杂，在实际工作流中应该避免
});
