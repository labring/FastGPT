import { it } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createNode, createEdge } from '../../utils';
import { exercise } from './exercise';

it('场景15: 工具调用 - 单工具场景', () => {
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

  exercise({ nodes, edges, routes: { Agent: ['right'] }, expected: ['Agent', 'End'] });
});

it('场景16: 工具调用 - 多工具并行场景', () => {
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

  exercise({ nodes, edges, routes: {}, expected: ['Agent', 'Tool1', 'Tool2', 'Tool3', 'End'] });
});

it('场景17: 工具调用 - 嵌套工具调用场景', () => {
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

  exercise({ nodes, edges, routes: {}, expected: ['Agent1', 'Agent2', 'SubTool1', 'End'] });
});

it('场景18: 工具调用 - 工具与分支结合场景', () => {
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

  exercise({
    nodes,
    edges,
    routes: { IfElse: ['else'] },
    expected: ['Agent', 'Tool1', 'IfElse', 'End2']
  });
});

it('场景19: 工具调用 - 工具调用与循环结合', () => {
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

  exercise({
    nodes,
    edges,
    routes: { IfElse: ['else', 'if'] },
    expected: ['Agent', 'Tool1', 'IfElse', 'Agent', 'Tool1', 'IfElse', 'End']
  });
});

it('场景20: 工具调用 - 多 Agent 并行调用工具后汇聚', () => {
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

  exercise({
    nodes,
    edges,
    routes: { Agent1: ['right'] },
    expected: ['Agent1', 'Agent2', 'Tool2', 'End']
  });
});
