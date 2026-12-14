import { describe, expect, it, vi } from 'vitest';
import {
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import type { RunWorkflowProps } from '@fastgpt/service/core/workflow/dispatch/type';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import {
  graphNode,
  graphEdge,
  graphReference,
  graphValues,
  runGraph
} from './testUtils/workflowGraph';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';

vi.mock('@fastgpt/service/common/string/tiktoken/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/string/tiktoken/index')>()),
  countPromptTokensBatch: async (texts: string[]) => texts.map((text) => text.length)
}));

vi.mock('@fastgpt/service/core/ai/functions/queryExtension', () => ({
  queryExtension: vi.fn(async () => ({
    extensionQueries: ['expanded'],
    inputTokens: 1,
    outputTokens: 1,
    embeddingTokens: 1
  }))
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getTeamModelHandle: async () => ({
    getDefaultModelData: () => ({ modelId: 'embedding', config: {} })
  })
}));
vi.mock('@fastgpt/service/core/workflow/resource/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/resource/service')>()),
  loadWorkflowModelResource: async () => ({ modelId: 'model', name: 'model', config: {} })
}));
vi.mock('@fastgpt/service/support/wallet/usage/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/wallet/usage/utils')>()),
  formatModelChars2Points: () => ({ totalPoints: 0 })
}));

type DataCase = {
  type: keyof typeof callbackMap;
  params?: Record<string, unknown>;
  expectedData: Record<string, unknown>;
  handle?: string;
  prepare?: (props: Partial<RunWorkflowProps>) => void;
};

const cases: DataCase[] = [
  {
    type: FlowNodeTypeEnum.workflowStart,
    params: { userChatInput: 'question' },
    expectedData: { userChatInput: 'question', userFiles: [] }
  },
  {
    type: FlowNodeTypeEnum.pluginInput,
    params: { value: { nested: [0, false, ''] } },
    expectedData: { value: { nested: [0, false, ''] }, userFiles: [] }
  },
  { type: FlowNodeTypeEnum.pluginOutput, params: { result: 'finished' }, expectedData: {} },
  { type: FlowNodeTypeEnum.stopTool, expectedData: {} },
  {
    type: FlowNodeTypeEnum.toolParams,
    params: {
      zero: 0,
      flag: false,
      empty: '',
      array: [],
      object: { value: 'ok' },
      error: 'business output'
    },
    expectedData: {
      zero: 0,
      flag: false,
      empty: '',
      array: [],
      object: { value: 'ok' },
      error: 'business output'
    }
  },
  {
    type: FlowNodeTypeEnum.answerNode,
    params: { text: 'answer' },
    expectedData: { answerText: '\nanswer' }
  },
  {
    type: FlowNodeTypeEnum.datasetConcatNode,
    params: { first: [], second: [] },
    expectedData: { quoteQA: [] }
  },
  {
    type: FlowNodeTypeEnum.ifElseNode,
    handle: 'ELSE',
    params: { ifElseList: [] },
    expectedData: { ifElseResult: 'ELSE' }
  },
  { type: FlowNodeTypeEnum.variableUpdate, params: { updateList: [] }, expectedData: {} },
  {
    type: FlowNodeTypeEnum.textEditor,
    params: { [NodeInputKeyEnum.textareaInput]: 'text' },
    expectedData: { [NodeOutputKeyEnum.text]: 'text' }
  },
  {
    type: FlowNodeTypeEnum.customFeedback,
    params: { [NodeInputKeyEnum.textareaInput]: 'feedback' },
    expectedData: {}
  },
  {
    type: FlowNodeTypeEnum.userSelect,
    params: { userSelectOptions: [{ key: 'yes', value: 'yes' }] },
    expectedData: { selectResult: 'yes' },
    prepare: (props) => {
      props.query = [{ text: { content: 'yes' } }];
      const interrupt = {
        interruptId: 'int_source_select',
        scopePath: 'root/source',
        rootEntryNodeId: 'source',
        sourceNodeId: 'source',
        priority: 1 as const,
        continuationMode: 'submit' as const,
        prompt: {
          type: 'userSelect' as const,
          params: { description: '', userSelectOptions: [{ key: 'yes', value: 'yes' }] }
        }
      };
      props.checkpointContext = createWorkflowCheckpointContext({
        checkpoint: { scopes: {}, pendingInterrupts: [interrupt] },
        answeringInterrupt: interrupt
      });
    }
  },
  {
    type: FlowNodeTypeEnum.formInput,
    params: { userInputForms: [] },
    expectedData: {
      value: 0,
      flag: false,
      [NodeOutputKeyEnum.formInputResult]: { value: 0, flag: false }
    },
    prepare: (props) => {
      props.query = [{ text: { content: '{"value":0,"flag":false}' } }];
      const interrupt = {
        interruptId: 'int_source_form',
        scopePath: 'root/source',
        rootEntryNodeId: 'source',
        sourceNodeId: 'source',
        priority: 1 as const,
        continuationMode: 'submit' as const,
        prompt: {
          type: 'userInput' as const,
          params: { description: '', inputForm: [] }
        }
      };
      props.checkpointContext = createWorkflowCheckpointContext({
        checkpoint: { scopes: {}, pendingInterrupts: [interrupt] },
        answeringInterrupt: interrupt
      });
    }
  },
  {
    type: FlowNodeTypeEnum.nestedStart,
    params: {
      [NodeInputKeyEnum.nestedStartInput]: { value: 'item' },
      [NodeInputKeyEnum.nestedStartIndex]: 0
    },
    expectedData: {
      [NodeOutputKeyEnum.nestedStartInput]: { value: 'item' },
      [NodeOutputKeyEnum.nestedStartIndex]: 0
    }
  },
  {
    type: FlowNodeTypeEnum.nestedEnd,
    params: { [NodeInputKeyEnum.nestedEndInput]: 'finished' },
    expectedData: {}
  },
  {
    type: FlowNodeTypeEnum.loopRunStart,
    params: {
      [NodeInputKeyEnum.loopRunMode]: LoopRunModeEnum.array,
      [NodeInputKeyEnum.nestedStartInput]: { value: 'item' },
      [NodeInputKeyEnum.nestedStartIndex]: 0
    },
    expectedData: {
      [NodeOutputKeyEnum.currentIndex]: 0,
      [NodeOutputKeyEnum.currentItem]: { value: 'item' }
    }
  },
  { type: FlowNodeTypeEnum.loopRunBreak, expectedData: {} },
  {
    type: FlowNodeTypeEnum.loop,
    params: { loopInputArray: [], childrenNodeIdList: [] },
    expectedData: { [NodeOutputKeyEnum.nestedArrayResult]: [] }
  },
  {
    type: FlowNodeTypeEnum.queryExtension,
    params: { userChatInput: 'original' },
    expectedData: { [NodeOutputKeyEnum.text]: '["original","expanded"]' }
  }
];

describe('registered node data transfer', () => {
  it('treats stale optional references as empty while preserving valid values and literals', async () => {
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: { value: 0 },
      outputs: [
        {
          id: 'value',
          key: 'value',
          label: 'Value',
          type: FlowNodeOutputTypeEnum.static,
          valueType: WorkflowIOValueTypeEnum.number
        }
      ],
      isEntry: true
    });
    const sibling = graphNode({
      id: 'sibling',
      type: FlowNodeTypeEnum.toolParams,
      params: { value: 'sibling' },
      outputs: ['value']
    });
    sibling.outputs[0].value = 'sibling';

    const target = graphNode({
      id: 'target',
      type: FlowNodeTypeEnum.toolParams,
      params: { literal: ['removed', 'value'] },
      inputs: [
        graphReference({ key: 'missing', from: ['removed', 'value'] }),
        graphReference({ key: 'unreachable', from: ['sibling', 'value'] }),
        graphReference({
          key: 'wrongType',
          from: ['source', 'value'],
          valueType: WorkflowIOValueTypeEnum.string
        }),
        graphReference({
          key: 'mixed',
          from: [
            ['removed', 'value'],
            ['source', 'value']
          ],
          valueType: WorkflowIOValueTypeEnum.arrayNumber
        })
      ],
      outputs: ['missing', 'unreachable', 'wrongType', 'mixed', 'literal']
    });

    await runGraph({
      nodes: [source, sibling, target],
      edges: [
        graphEdge({ source: 'source', target: 'sibling' }),
        graphEdge({ source: 'source', target: 'target' })
      ]
    });

    expect(graphValues(target)).toEqual({
      missing: undefined,
      unreachable: undefined,
      wrongType: undefined,
      mixed: [0],
      literal: ['removed', 'value']
    });
    expect(target.inputs.find((input) => input.key === 'missing')?.value).toEqual([
      'removed',
      'value'
    ]);
  });

  it.each([false, true])(
    'passes upstream references to attached tools on the catch path=%s',
    async (error) => {
      const source = graphNode({
        id: 'source',
        type: FlowNodeTypeEnum.toolParams,
        catchError: true,
        outputs: [
          'value',
          { id: 'error', key: 'error', type: FlowNodeOutputTypeEnum.error, value: 'caught error' }
        ]
      });
      const caller = graphNode({
        id: 'caller',
        type: FlowNodeTypeEnum.toolCall,
        outputs: ['value']
      });
      source.outputs[0].value = 'upstream';
      caller.outputs[0].value = 'caller result';
      const tool = graphNode({
        id: 'tool',
        type: FlowNodeTypeEnum.toolParams,
        isEntry: true,
        inputs: [
          graphReference({ key: 'upstream', from: ['source', 'value'] }),
          graphReference({ key: 'upstreamError', from: ['source', 'error'] }),
          graphReference({ key: 'callerResult', from: ['caller', 'value'] })
        ],
        outputs: ['upstream', 'upstreamError', 'callerResult']
      });
      const attachment = {
        ...graphEdge({ source: 'caller', target: 'tool' }),
        sourceHandle: NodeOutputKeyEnum.selectedTools,
        targetHandle: NodeOutputKeyEnum.selectedTools
      };
      await runGraph({
        nodes: [source, caller, tool],
        edges: [graphEdge({ source: 'source', target: 'caller', error }), attachment],
        overrides: { isToolCall: true }
      });

      expect(graphValues(tool)).toEqual({
        upstream: 'upstream',
        upstreamError: error ? 'caught error' : undefined,
        callerResult: undefined
      });
    }
  );

  it('accounts for every registered dispatcher and checks editor placeholders', async () => {
    // 这些节点的真实成功/失败返回值由各自的外部依赖 fixture 测试验证，并共用相同下游断言。
    const dedicatedNodeTypes = [
      FlowNodeTypeEnum.appModule,
      FlowNodeTypeEnum.pluginModule,
      FlowNodeTypeEnum.agent,
      FlowNodeTypeEnum.chatNode,
      FlowNodeTypeEnum.datasetSearchNode,
      FlowNodeTypeEnum.classifyQuestion,
      FlowNodeTypeEnum.contentExtract,
      FlowNodeTypeEnum.toolCall,
      FlowNodeTypeEnum.httpRequest468,
      FlowNodeTypeEnum.code,
      FlowNodeTypeEnum.readFiles,
      FlowNodeTypeEnum.parallelRun,
      FlowNodeTypeEnum.loopRun,
      FlowNodeTypeEnum.tool,
      FlowNodeTypeEnum.runApp
    ];
    const placeholders = [
      FlowNodeTypeEnum.emptyNode,
      FlowNodeTypeEnum.globalVariable,
      FlowNodeTypeEnum.comment,
      FlowNodeTypeEnum.toolSet
    ];
    const covered = [...cases.map((item) => item.type), ...dedicatedNodeTypes, ...placeholders];
    expect([...new Set(covered)].sort()).toEqual(Object.keys(callbackMap).sort());
    expect(covered.length).toBe(Object.keys(callbackMap).length);
    for (const type of placeholders) expect(await callbackMap[type]()).toBeUndefined();
  });

  it.each(cases)(
    '$type: actual node output is readable by a downstream node',
    async ({ type, params = {}, expectedData, prepare, handle }) => {
      const keys = Object.keys(expectedData);
      const source = graphNode({
        id: 'source',
        type: type as FlowNodeTypeEnum,
        params,
        outputs: keys,
        isEntry: true
      });
      const target = graphNode({
        id: 'target',
        type: FlowNodeTypeEnum.toolParams,
        inputs: keys.map((key) => graphReference({ key, from: ['source', key] })),
        outputs: keys
      });
      const overrides: Partial<RunWorkflowProps> = {};
      prepare?.(overrides);
      const { result: workflow, responses } = await runGraph({
        nodes: [source, target],
        edges: [graphEdge({ source: 'source', target: 'target', handle })],
        overrides
      });
      expect(graphValues(target)).toEqual(expectedData);
      expect(responses.some((response) => response.nodeId === 'target')).toBe(true);
      expect(workflow.workflowRuntimeSummary.errorCount).toBe(0);
      if (type === FlowNodeTypeEnum.pluginOutput)
        expect(workflow.workflowRuntimeSummary.pluginOutput).toEqual(params);
      if (type === FlowNodeTypeEnum.nestedEnd)
        expect(workflow.workflowRuntimeSummary.nestedEndOutput).toBe('finished');
      if (type === FlowNodeTypeEnum.stopTool)
        expect(workflow.workflowRuntimeSummary.hasToolStop).toBe(true);
      if (type === FlowNodeTypeEnum.customFeedback)
        expect(workflow.customFeedbacks).toEqual(['feedback']);
      if (type === FlowNodeTypeEnum.loopRunBreak)
        expect(workflow.workflowRuntimeSummary.hasLoopRunBreak).toBe(true);
    }
  );
});
