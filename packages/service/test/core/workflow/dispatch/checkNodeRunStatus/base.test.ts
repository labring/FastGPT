import { it } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createNode, createEdge } from '../../utils';
import { exercise } from './exercise';

it('场景1: 简单分支汇聚', () => {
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

  exercise({ nodes, edges, routes: { A: ['if'] }, expected: ['A', 'B', 'D'] });
});

it('场景2: 简单循环', () => {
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

  exercise({ nodes, edges, routes: { C: ['-'] }, expected: ['A', 'B', 'C'] });
});

it('场景3: 分支 + 循环', () => {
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

  exercise({
    nodes,
    edges,
    routes: { A: ['else', 'if'], F: ['right', '-'] },
    expected: ['A', 'C', 'D', 'F', 'A', 'B', 'D', 'F']
  });
});

it('场景4: 并行汇聚（无分支节点）', () => {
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

  exercise({ nodes, edges, routes: {}, expected: ['A', 'B', 'C'] });
});

it('场景5: 所有边都 skipped', () => {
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

  exercise({ nodes, edges, routes: { A: ['-'] }, expected: ['A'] });
});

it('场景6: 多层分支嵌套', () => {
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

  exercise({ nodes, edges, routes: { A: ['if'], B: ['else'] }, expected: ['A', 'B', 'E', 'F'] });
});

it('场景7: 嵌套循环', () => {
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

  exercise({ nodes, edges, routes: { C: ['-'] }, expected: ['A', 'B', 'C'] });
});

it('场景8: 多个独立循环汇聚', () => {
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

  exercise({ nodes, edges, routes: { B: ['-'], D: ['-'] }, expected: ['A', 'B', 'C', 'D'] });
});

it('场景9: 复杂有向有环图（多入口多循环）', () => {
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

  // A、C 均为入口。A 到 C 的同轮回连在下一轮消费，E 两轮都关闭回连。
  exercise({
    nodes,
    edges,
    routes: { E: ['-', '-'] },
    expected: ['A', 'B', 'C', 'D', 'E', 'C', 'D', 'E']
  });
});

it('场景10: 自循环节点', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('A', FlowNodeTypeEnum.chatNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'A' }),
    createEdge({ source: 'A', target: 'A' })
  ];

  exercise({ nodes, edges, routes: { A: ['right', '-'] }, expected: ['A', 'A'] });
});

it('场景11: 用户工作流 - 多层循环回退', () => {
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

  exercise({
    nodes,
    edges,
    routes: { userSelect: ['option2', 'option3', 'option1'] },
    expected: [
      'reply11',
      'reply22',
      'userSelect',
      'reply22',
      'userSelect',
      'reply11',
      'reply22',
      'userSelect',
      'replyEnd'
    ]
  });
});

it('场景12: 复杂分支与循环混合', () => {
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

  exercise({
    nodes,
    edges,
    routes: { A: ['else'], C: ['else'], F: ['-'] },
    expected: ['A', 'C', 'E', 'F']
  });
});

it('场景13: 多层嵌套循环退出', () => {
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

  exercise({
    nodes,
    edges,
    routes: { A: ['if', 'else'], B: ['if', 'else'], C: ['if', 'else'] },
    expected: ['A', 'B', 'C', 'D', 'C', 'E', 'B', 'F', 'A', 'G']
  });
});

it('场景14: 极度复杂多分支多循环交叉', () => {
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

  exercise({
    nodes,
    edges,
    routes: { A: ['if'], G: ['-'] },
    expected: ['A', 'B', 'D', 'E', 'F', 'G']
  });
});
