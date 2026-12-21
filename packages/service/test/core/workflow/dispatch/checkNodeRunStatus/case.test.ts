import { it } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createNode, createEdge } from '../../utils';
import { exercise } from './exercise';

it('1: 医疗记录工作流 - 非对称分支汇聚 + 中间节点循环', () => {
  const nodes = [
    createNode('start', FlowNodeTypeEnum.workflowStart),
    createNode('ifElse1', FlowNodeTypeEnum.ifElseNode),
    createNode('code', FlowNodeTypeEnum.code),
    createNode('newArr', FlowNodeTypeEnum.variableUpdate),
    createNode('getFirst', FlowNodeTypeEnum.code),
    createNode('updateArr', FlowNodeTypeEnum.variableUpdate),
    createNode('updateCur1', FlowNodeTypeEnum.variableUpdate),
    createNode('AI', FlowNodeTypeEnum.chatNode),
    createNode('updateCur2', FlowNodeTypeEnum.variableUpdate),
    createNode('ifElse2', FlowNodeTypeEnum.ifElseNode),
    createNode('updateHistory', FlowNodeTypeEnum.variableUpdate),
    createNode('reply', FlowNodeTypeEnum.answerNode)
  ];

  const edges = [
    createEdge({ source: 'start', target: 'ifElse1' }),
    // IF 分支（长链路）
    createEdge({
      source: 'ifElse1',
      target: 'code',
      status: 'waiting',
      sourceHandle: 'ifElse1-source-IF'
    }),
    createEdge({ source: 'code', target: 'newArr' }),
    createEdge({ source: 'newArr', target: 'getFirst' }),
    createEdge({ source: 'getFirst', target: 'updateArr' }),
    createEdge({ source: 'updateArr', target: 'updateCur1' }),
    createEdge({ source: 'updateCur1', target: 'AI' }),
    // ELSE 分支（短链路）
    createEdge({
      source: 'ifElse1',
      target: 'updateCur2',
      status: 'waiting',
      sourceHandle: 'ifElse1-source-ELSE'
    }),
    createEdge({ source: 'updateCur2', target: 'AI' }),
    // AI 后续
    createEdge({ source: 'AI', target: 'ifElse2' }),
    // 循环路径（IF 分支）：更新历史后回到 getFirst
    createEdge({
      source: 'ifElse2',
      target: 'updateHistory',
      status: 'waiting',
      sourceHandle: 'ifElse2-source-IF'
    }),
    createEdge({ source: 'updateHistory', target: 'getFirst' }),
    // 退出路径（ELSE 分支）
    createEdge({
      source: 'ifElse2',
      target: 'reply',
      status: 'waiting',
      sourceHandle: 'ifElse2-source-ELSE'
    })
  ];

  exercise({
    nodes,
    edges,
    routes: { ifElse1: ['ELSE'], ifElse2: ['IF', 'ELSE'] },
    expected: [
      'ifElse1',
      'updateCur2',
      'AI',
      'ifElse2',
      'updateHistory',
      'getFirst',
      'updateArr',
      'updateCur1',
      'AI',
      'ifElse2',
      'reply'
    ]
  });
});
