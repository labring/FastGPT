import { it } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createNode, createEdge } from '../../utils';
import { exercise } from './exercise';

it('死循环避免 > 场景DA-1: 两节点互等死锁（基础互锁）', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'B' }),
    createEdge({ source: 'B', target: 'A' }) // 回边，构成循环
  ];

  exercise({ nodes, edges, routes: { B: ['-'] }, expected: ['A', 'B'] });
});

it('场景DA-2: 外部入口未到齐时不进入循环', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('X', FlowNodeTypeEnum.chatNode),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('B', FlowNodeTypeEnum.chatNode)
  ];

  // start 和 X 都连到 A，B→A 是回边
  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'X', target: 'A' }),
    createEdge({ source: 'A', target: 'B' }),
    createEdge({ source: 'B', target: 'A' }) // 回边
  ];

  exercise({ nodes, edges, routes: {}, expected: [], blocked: ['A', 'B'] });
});

it('场景DA-3: 三节点环形互等（全等待不触发）', () => {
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
    createEdge({ source: 'C', target: 'A' }) // 回边
  ];

  exercise({ nodes, edges, routes: { C: ['-'] }, expected: ['A', 'B', 'C'] });
});

it('场景DA-4: 分支节点在循环中 - 错误分支不触发循环', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('ifElse', FlowNodeTypeEnum.ifElseNode),
    createNode('loopBody', FlowNodeTypeEnum.chatNode),
    createNode('exit', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'ifElse' }),
    createEdge({
      source: 'ifElse',
      target: 'loopBody',
      status: 'waiting',
      sourceHandle: 'ifElse-source-if'
    }),
    createEdge({
      source: 'ifElse',
      target: 'exit',
      status: 'waiting',
      sourceHandle: 'ifElse-source-else'
    }),
    createEdge({ source: 'loopBody', target: 'ifElse' }) // 回边
  ];

  exercise({
    nodes,
    edges,
    routes: { ifElse: ['if', 'else'] },
    expected: ['ifElse', 'loopBody', 'ifElse', 'exit']
  });
});

it('场景DA-5: 多个独立回边（来自不同分支）- 同轮回连只开启一次下一轮', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode),
    createNode('ifElse', FlowNodeTypeEnum.ifElseNode),
    createNode('B', FlowNodeTypeEnum.chatNode),
    createNode('C', FlowNodeTypeEnum.chatNode)
  ];

  // A→ifElse→B→A（if 分支回路）和 A→ifElse→C→A（else 分支回路）
  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'ifElse' }),
    createEdge({
      source: 'ifElse',
      target: 'B',
      status: 'waiting',
      sourceHandle: 'ifElse-source-if'
    }),
    createEdge({
      source: 'ifElse',
      target: 'C',
      status: 'waiting',
      sourceHandle: 'ifElse-source-else'
    }),
    createEdge({ source: 'B', target: 'A' }), // if 分支回边
    createEdge({ source: 'C', target: 'A' }) // else 分支回边
  ];

  exercise({
    nodes,
    edges,
    routes: { ifElse: ['if', 'else', '-'] },
    expected: ['A', 'ifElse', 'B', 'A', 'ifElse', 'C', 'A', 'ifElse']
  });
});

it('场景DA-6: 自循环节点不假触发', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'A' }) // 自循���
  ];

  exercise({ nodes, edges, routes: { A: ['-'] }, expected: ['A'] });
});

it('场景DA-7: 循环入边重置后不重复触发', () => {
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
    createEdge({ source: 'C', target: 'A' }) // 回边
  ];

  exercise({
    nodes,
    edges,
    routes: { C: ['right', '-'] },
    expected: ['A', 'B', 'C', 'A', 'B', 'C']
  });
});
