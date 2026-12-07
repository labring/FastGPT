import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  ParallelRunStatusEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum,
  VARIABLE_NODE_ID
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { VariableConditionEnum } from '@fastgpt/global/core/workflow/template/system/ifElse/constant';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { codeSandbox } from '@fastgpt/service/thirdProvider/codeSandbox';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { findFailedResponseNode } from '@fastgpt/global/core/chat/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import * as workflowMetrics from '@fastgpt/service/core/workflow/metrics';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';
import { WorkflowMemoryContext } from '@fastgpt/service/core/workflow/dispatch/context/memory';
import {
  graphNode,
  graphEdge,
  graphReference,
  graphValues,
  runGraph
} from './testUtils/workflowGraph';

const { axiosMock, isInternalAddressMock } = vi.hoisted(() => ({
  axiosMock: vi.fn(),
  isInternalAddressMock: vi.fn()
}));
vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/api/axios')>()),
  axios: axiosMock
}));
vi.mock('@fastgpt/service/common/system/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/system/utils')>()),
  isInternalAddress: isInternalAddressMock
}));
vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/env')>();
  return {
    ...actual,
    serviceEnv: {
      ...actual.serviceEnv,
      WORKFLOW_MAX_LOOP_TIMES: 10
    }
  };
});

vi.mock('@fastgpt/service/common/string/tiktoken/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/string/tiktoken/index')>()),
  countPromptTokensBatch: vi.fn(async (texts: string[]) => texts.map((text) => text.length))
}));

/** 构造真实消费者，输出值直接来自 Queue 解析后的引用参数。 */
const consumer = (id: string, references: Record<string, [string, string]>) =>
  graphNode({
    id,
    type: FlowNodeTypeEnum.toolParams,
    inputs: Object.entries(references).map(([key, from]) => graphReference({ key, from })),
    outputs: Object.keys(references)
  });

beforeEach(() => {
  getTestInstanceConfig().subservice.codeSandbox = {
    enabled: true,
    url: 'http://sandbox.test',
    token: 'test-token'
  };
  axiosMock.mockReset();
  isInternalAddressMock.mockReset();
  isInternalAddressMock.mockResolvedValue(false);
  vi.spyOn(codeSandbox, 'runCode').mockImplementation(async ({ variables }) => ({
    codeReturn: variables,
    log: ''
  }));
});
afterEach(() => vi.restoreAllMocks());

// 首例用受控 callback 验证双分支返回契约；其余场景执行真实节点，只替换外部请求边界。
describe('workflow data transfer through real nodes', () => {
  it.each([false, true])(
    'Queue shares current memory without props and returns the correct snapshot: forked=%s',
    async (forked) => {
      const root = WorkflowMemoryContext.fromRecord({ untouched: { value: 'baseline' } });
      const memoryContext = forked ? root.fork('node:child') : root;
      const visited: string[] = [];
      vi.spyOn(callbackMap, FlowNodeTypeEnum.code).mockImplementation(async (props) => {
        expect(props).not.toHaveProperty('memoryContext');
        expect(getWorkflowContext().memoryContext).toBe(memoryContext);
        visited.push(props.node.nodeId);
        if (props.node.nodeId === 'write') return { system_memories: { progress: { value: 42 } } };
        expect(memoryContext.toRecord().progress).toEqual({ value: 42 });
        return {};
      });
      const { result } = await runGraph({
        nodes: [
          graphNode({ id: 'write', type: FlowNodeTypeEnum.code, isEntry: true }),
          graphNode({ id: 'read', type: FlowNodeTypeEnum.code })
        ],
        edges: [graphEdge({ source: 'write', target: 'read' })],
        overrides: { memoryContext }
      });
      expect(visited).toEqual(['write', 'read']);
      expect(result.system_memories).toEqual(
        forked
          ? { progress: { value: 42 } }
          : { untouched: { value: 'baseline' }, progress: { value: 42 } }
      );
      if (forked) expect(root.toRecord()).toEqual({ untouched: { value: 'baseline' } });
    }
  );

  it('passes both output records through an intentional error branch without logging a fault', async () => {
    const stepObservation = vi.spyOn(workflowMetrics, 'observeWorkflowStep');
    const warn = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH), 'warn');
    warn.mockClear();
    // 同时返回 data/error 只验证 Queue 的合并与路由，不恢复已删除的生产内部节点入口。
    vi.spyOn(callbackMap, FlowNodeTypeEnum.code).mockResolvedValue({
      data: { value: 0, shared: 'normal', nullable: null },
      error: { reason: 'chosen branch', shared: false, message: '' },
      responseData: { codeLog: 'intentional branch' }
    });
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.code,
      isEntry: true,
      catchError: true,
      outputs: ['value', 'shared', 'nullable', 'reason', 'message', 'rawError', 'stack']
    });
    source.outputs[0].id = 'value-output-id';
    source.outputs[3].id = 'reason-output-id';
    const target = consumer('target', {
      value: ['source', 'value-output-id'],
      shared: ['source', 'shared'],
      nullable: ['source', 'nullable'],
      reason: ['source', 'reason-output-id'],
      message: ['source', 'message'],
      rawError: ['source', 'rawError'],
      stack: ['source', 'stack']
    });
    const unused = consumer('unused', { value: ['source', 'value-output-id'] });
    const { result, responses } = await runGraph({
      nodes: [source, target, unused],
      edges: [
        graphEdge({ source: 'source', target: 'target', error: true }),
        graphEdge({ source: 'source', target: 'unused' })
      ]
    });

    expect(graphValues(target)).toEqual({
      value: 0,
      shared: false,
      nullable: null,
      reason: 'chosen branch',
      message: '',
      rawError: undefined,
      stack: undefined
    });
    expect(graphValues(unused).value).toBeUndefined();
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(Object.hasOwn(result, 'rawError')).toBe(false);
    expect(responses.find((response) => response.nodeId === 'source')).toMatchObject({
      codeLog: 'intentional branch'
    });
    expect(responses.find((response) => response.nodeId === 'source')?.errorCaptured).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    const observationIndex = stepObservation.mock.calls.findIndex(
      ([{ attributes }]) => attributes.nodeType === FlowNodeTypeEnum.code
    );
    expect(observationIndex).toBeGreaterThanOrEqual(0);
    const observed = await stepObservation.mock.results[observationIndex].value;
    expect(observed.result.responseData).toBeUndefined();
    expect(stepObservation.mock.calls[observationIndex][0]?.options?.getStatus?.(observed)).toBe(
      'ok'
    );
  });

  it('preserves empty, falsy and structured outputs through multiple hops and fan-out', async () => {
    const values = {
      zero: 0,
      flag: false,
      empty: '',
      nil: null,
      missing: undefined,
      array: [],
      object: {},
      nested: { items: [0, false, '', null], error: 'business value' }
    };
    const keys = Object.keys(values);
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: values,
      outputs: keys,
      isEntry: true
    });
    // 输出 key 决定 data 写入位置，output id 决定引用地址，两者不要求相同。
    source.outputs[0].id = 'zero_output_id';
    const references = (id: string) =>
      Object.fromEntries(
        keys.map((key) => [
          key,
          [id, id === 'source' && key === 'zero' ? 'zero_output_id' : key] as [string, string]
        ])
      );
    const middle = consumer('middle', references('source'));
    const first = consumer('first', references('middle'));
    const second = consumer('second', references('source'));
    const { result, responses } = await runGraph({
      nodes: [source, middle, first, second],
      edges: [
        graphEdge({ source: 'source', target: 'middle' }),
        graphEdge({ source: 'middle', target: 'first' }),
        graphEdge({ source: 'source', target: 'second' })
      ]
    });
    expect(graphValues(first)).toEqual(values);
    expect(graphValues(second)).toEqual(values);
    expect(responses.map((response) => response.nodeId)).toEqual(
      expect.arrayContaining(['source', 'middle', 'first', 'second'])
    );
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(Object.hasOwn(result, 'rawError')).toBe(false);
  });

  it('converts each referenced output using its consumer type', async () => {
    const cases = [
      { key: 'number', value: '42', type: WorkflowIOValueTypeEnum.number, expected: 42 },
      { key: 'string', value: 0, type: WorkflowIOValueTypeEnum.string, expected: '0' },
      { key: 'boolean', value: 'false', type: WorkflowIOValueTypeEnum.boolean, expected: true },
      {
        key: 'object',
        value: '{"nested":[0,false]}',
        type: WorkflowIOValueTypeEnum.object,
        expected: { nested: [0, false] }
      }
    ];
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: Object.fromEntries(cases.map(({ key, value }) => [key, value])),
      outputs: cases.map(({ key }) => key),
      isEntry: true
    });
    const target = graphNode({
      id: 'target',
      type: FlowNodeTypeEnum.toolParams,
      inputs: cases.map(({ key, type }) =>
        graphReference({ key, from: ['source', key], valueType: type })
      ),
      outputs: cases.map(({ key }) => key)
    });
    await runGraph({
      nodes: [source, target],
      edges: [graphEdge({ source: 'source', target: 'target' })]
    });
    expect(graphValues(target)).toEqual(
      Object.fromEntries(cases.map(({ key, expected }) => [key, expected]))
    );
  });

  it('collects reference arrays and interpolates text after a merge', async () => {
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: { first: [0, false], second: [''], unused: undefined },
      outputs: ['first', 'second', 'unused'],
      isEntry: true
    });
    const target = graphNode({
      id: 'merge',
      type: FlowNodeTypeEnum.toolParams,
      inputs: [
        graphReference({
          key: 'values',
          from: [
            ['source', 'first'],
            ['source', 'second'],
            ['source', 'unused']
          ]
        })
      ],
      outputs: ['values']
    });
    const text = graphNode({
      id: 'text',
      type: FlowNodeTypeEnum.textEditor,
      params: { [NodeInputKeyEnum.textareaInput]: 'values={{$merge.values$}}' },
      outputs: [NodeOutputKeyEnum.text]
    });
    await runGraph({
      nodes: [source, target, text],
      edges: [
        graphEdge({ source: 'source', target: 'merge' }),
        graphEdge({ source: 'merge', target: 'text' })
      ]
    });
    expect(graphValues(target).values).toEqual([0, false, '']);
    expect(graphValues(text)[NodeOutputKeyEnum.text]).toContain('0');
    expect(graphValues(text)[NodeOutputKeyEnum.text]).toContain('false');
  });

  it('passes non-empty merged dataset quotes downstream without changing the input lists', async () => {
    const shared = { id: 'shared', q: 'shared question', a: 'shared answer', score: [] };
    const first = [shared, { id: 'first', q: 'first question', a: 'first answer', score: [] }];
    const second = [shared, { id: 'second', q: 'second question', a: 'second answer', score: [] }];
    const before = structuredClone([first, second]);
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: { first, second },
      outputs: ['first', 'second'],
      isEntry: true
    });
    const concat = graphNode({
      id: 'concat',
      type: FlowNodeTypeEnum.datasetConcatNode,
      params: { limit: 1000 },
      inputs: [
        graphReference({ key: 'first', from: ['source', 'first'] }),
        graphReference({ key: 'second', from: ['source', 'second'] })
      ],
      outputs: [NodeOutputKeyEnum.datasetQuoteQA]
    });
    const target = consumer('target', { quotes: ['concat', NodeOutputKeyEnum.datasetQuoteQA] });
    const { result } = await runGraph({
      nodes: [source, concat, target],
      edges: [
        graphEdge({ source: 'source', target: 'concat' }),
        graphEdge({ source: 'concat', target: 'target' })
      ]
    });
    expect(graphValues(target).quotes).toHaveLength(3);
    expect(graphValues(target).quotes).toMatchObject([
      { id: 'shared', q: 'shared question', a: 'shared answer' },
      { id: 'first', q: 'first question', a: 'first answer' },
      { id: 'second', q: 'second question', a: 'second answer' }
    ]);
    expect([first, second]).toEqual(before);
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
  });

  it('updates numeric and boolean node outputs and global variables before the next consumer', async () => {
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: { zero: 1, flag: true },
      outputs: ['zero', 'flag'],
      isEntry: true
    });
    const update = graphNode({
      id: 'update',
      type: FlowNodeTypeEnum.variableUpdate,
      params: {
        updateList: [
          {
            variable: ['source', 'zero'],
            value: ['', 0],
            valueType: 'number',
            renderType: 'input'
          },
          {
            variable: ['source', 'flag'],
            value: ['', false],
            valueType: 'boolean',
            renderType: 'input'
          },
          {
            variable: [VARIABLE_NODE_ID, 'custom'],
            value: ['', 'updated'],
            valueType: 'string',
            renderType: 'input'
          }
        ]
      }
    });
    const target = consumer('target', {
      zero: ['source', 'zero'],
      flag: ['source', 'flag'],
      variable: [VARIABLE_NODE_ID, 'custom']
    });
    await runGraph({
      nodes: [source, update, target],
      edges: [
        graphEdge({ source: 'source', target: 'update' }),
        graphEdge({ source: 'update', target: 'target' })
      ]
    });
    expect(graphValues(target)).toEqual({ zero: 0, flag: false, variable: 'updated' });
  });

  it('checks declared variable types without excluding values created during execution', async () => {
    const update = graphNode({
      id: 'update',
      type: FlowNodeTypeEnum.variableUpdate,
      isEntry: true,
      params: {
        updateList: [
          {
            variable: [VARIABLE_NODE_ID, 'declared'],
            value: ['', true],
            valueType: 'boolean',
            renderType: 'input'
          },
          {
            variable: [VARIABLE_NODE_ID, 'runtime'],
            value: ['', 'runtime value'],
            valueType: 'string',
            renderType: 'input'
          }
        ]
      }
    });
    const target = graphNode({
      id: 'target',
      type: FlowNodeTypeEnum.toolParams,
      inputs: [
        graphReference({
          key: 'text',
          from: [VARIABLE_NODE_ID, 'declared'],
          valueType: WorkflowIOValueTypeEnum.string
        }),
        graphReference({
          key: 'flag',
          from: [VARIABLE_NODE_ID, 'declared'],
          valueType: WorkflowIOValueTypeEnum.boolean
        }),
        graphReference({
          key: 'runtime',
          from: [VARIABLE_NODE_ID, 'runtime'],
          valueType: WorkflowIOValueTypeEnum.string
        })
      ],
      outputs: ['text', 'flag', 'runtime']
    });
    await runGraph({
      nodes: [update, target],
      edges: [graphEdge({ source: 'update', target: 'target' })],
      overrides: {
        chatConfig: {
          variables: [
            {
              key: 'declared',
              label: 'Declared',
              description: '',
              type: VariableInputEnum.switch,
              valueType: WorkflowIOValueTypeEnum.boolean
            }
          ]
        }
      }
    });
    expect(graphValues(target)).toEqual({ text: undefined, flag: true, runtime: 'runtime value' });
  });

  it.each([0, 1])('runs only the selected if/else branch for %s', async (value) => {
    const source = graphNode({
      id: 'source',
      type: FlowNodeTypeEnum.toolParams,
      params: { value },
      outputs: ['value'],
      isEntry: true
    });
    const branch = graphNode({
      id: 'branch',
      type: FlowNodeTypeEnum.ifElseNode,
      params: {
        ifElseList: [
          {
            branchId: 'zero',
            condition: 'AND',
            list: [
              {
                variable: ['source', 'value'],
                condition: VariableConditionEnum.equalTo,
                value: 0,
                valueType: 'input'
              }
            ]
          }
        ]
      },
      outputs: [NodeOutputKeyEnum.ifElseResult]
    });
    const yes = consumer('yes', { value: ['source', 'value'] });
    const no = consumer('no', { value: ['source', 'value'] });
    const { responses } = await runGraph({
      nodes: [source, branch, yes, no],
      edges: [
        graphEdge({ source: 'source', target: 'branch' }),
        graphEdge({ source: 'branch', target: 'yes', handle: 'zero' }),
        graphEdge({ source: 'branch', target: 'no', handle: 'ELSE' })
      ]
    });
    const selected = value === 0 ? yes : no;
    const skipped = value === 0 ? no : yes;
    expect(graphValues(selected).value).toBe(value);
    expect(responses.some((response) => response.nodeId === selected.nodeId)).toBe(true);
    expect(responses.some((response) => response.nodeId === skipped.nodeId)).toBe(false);
  });
});

describe('real code and HTTP node error routes', () => {
  it.each([false, true])(
    'keeps business data.error successful and applies defaults only on success: failure=%s',
    async (fails) => {
      const error = Object.assign(
        new Error('sandbox failed', { cause: new Error('private cause') }),
        { privateErrorField: 'must not leak', error: 'must not overwrite data.error' }
      );
      vi.mocked(codeSandbox.runCode).mockImplementationOnce(async () => {
        if (fails) throw error;
        return { codeReturn: { error: 'business value', zero: 0, flag: false }, log: '' };
      });
      const source = graphNode({
        id: 'code',
        type: FlowNodeTypeEnum.code,
        params: { codeType: 'javascript', code: 'fixture', [NodeInputKeyEnum.addInputParam]: {} },
        isEntry: true,
        catchError: true,
        outputs: [
          'error',
          'zero',
          'flag',
          NodeOutputKeyEnum.errorText,
          'privateErrorField',
          'rawError',
          'cause',
          'stack',
          {
            id: 'default',
            key: 'default',
            label: '',
            type: FlowNodeOutputTypeEnum.static,
            valueType: WorkflowIOValueTypeEnum.string,
            required: true,
            defaultValue: 'success only'
          }
        ]
      });
      const normal = consumer('normal', {
        error: ['code', 'error'],
        zero: ['code', 'zero'],
        flag: ['code', 'flag'],
        default: ['code', 'default']
      });
      const caught = consumer(
        'caught',
        Object.fromEntries(
          [
            NodeOutputKeyEnum.errorText,
            'error',
            'privateErrorField',
            'rawError',
            'cause',
            'stack',
            'default'
          ].map((key) => [key, ['code', key] as [string, string]])
        )
      );
      const { result, responses } = await runGraph({
        nodes: [source, normal, caught],
        edges: [
          graphEdge({ source: 'code', target: 'normal' }),
          graphEdge({ source: 'code', target: 'caught', error: true })
        ]
      });
      expect(responses.some((response) => response.nodeId === (fails ? 'caught' : 'normal'))).toBe(
        true
      );
      expect(responses.some((response) => response.nodeId === (fails ? 'normal' : 'caught'))).toBe(
        false
      );
      if (fails) {
        expect(graphValues(caught)).toEqual({
          system_error_text: 'sandbox failed',
          error: 'sandbox failed',
          privateErrorField: undefined,
          rawError: undefined,
          cause: undefined,
          stack: undefined,
          default: undefined
        });
        expect(JSON.stringify(responses)).not.toContain('private cause');
      } else
        expect(graphValues(normal)).toEqual({
          error: 'business value',
          zero: 0,
          flag: false,
          default: 'success only'
        });
      expect(result.workflowRuntimeSummary.errorCount).toBe(0);
      expect(Object.hasOwn(result, 'rawError')).toBe(false);
    }
  );

  it.each([false, true])(
    'stops both downstream routes without catch: returned error=%s',
    async (asConfig) => {
      const error = asConfig
        ? new UserConfigError('invalid sandbox configuration')
        : new Error('sandbox unavailable');
      vi.mocked(codeSandbox.runCode).mockRejectedValueOnce(error);
      const source = graphNode({
        id: 'code',
        type: FlowNodeTypeEnum.code,
        params: { codeType: 'javascript', code: 'fixture' },
        outputs: [NodeOutputKeyEnum.errorText],
        isEntry: true
      });
      const normal = consumer('normal', { value: ['code', NodeOutputKeyEnum.errorText] });
      const caught = consumer('caught', { value: ['code', NodeOutputKeyEnum.errorText] });
      const warn = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH), 'warn');
      warn.mockClear();
      const { result, responses } = await runGraph({
        nodes: [source, normal, caught],
        edges: [
          graphEdge({ source: 'code', target: 'normal' }),
          graphEdge({ source: 'code', target: 'caught', error: true })
        ]
      });
      expect(Object.hasOwn(result, 'rawError')).toBe(false);
      expect(result.workflowRuntimeSummary.errorCount).toBe(1);
      expect(responses.map((response) => response.nodeId)).toEqual(['code']);
      // mock logger 只验证原始异常的提交，配置错误的降级由 logger 自身测例验证。
      expect(warn).toHaveBeenCalledExactlyOnceWith('Workflow node returned error', { error });
    }
  );

  it('does not retain prior error outputs when the same node succeeds in a new run', async () => {
    const error = new Error('first round failed');
    vi.mocked(codeSandbox.runCode)
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ codeReturn: { value: false }, log: '' });
    const source = graphNode({
      id: 'code',
      type: FlowNodeTypeEnum.code,
      params: { codeType: 'javascript', code: 'fixture' },
      outputs: ['value', NodeOutputKeyEnum.errorText, NodeOutputKeyEnum.error],
      isEntry: true
    });
    const target = consumer('target', {
      value: ['code', 'value'],
      message: ['code', NodeOutputKeyEnum.errorText],
      error: ['code', NodeOutputKeyEnum.error]
    });
    const first = await runGraph({
      nodes: [source, target],
      edges: [graphEdge({ source: 'code', target: 'target' })]
    });
    expect(first.result.workflowRuntimeSummary.errorCount).toBe(1);
    expect(graphValues(source).system_error_text).toBe(error.message);
    source.isEntry = true;
    const second = await runGraph({
      nodes: [source, target],
      edges: [graphEdge({ source: 'code', target: 'target' })]
    });
    expect(graphValues(target)).toEqual({ value: false, message: undefined, error: undefined });
    expect(second.result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(Object.hasOwn(second.result, 'rawError')).toBe(false);
  });

  it('passes selected JSON fields and the raw HTTP response to the next node', async () => {
    const body = {
      zero: 0,
      flag: false,
      empty: '',
      nested: { values: [1, 2] },
      error: 'business error field'
    };
    axiosMock.mockResolvedValueOnce({ data: body });
    const source = graphNode({
      id: 'http',
      type: FlowNodeTypeEnum.httpRequest468,
      params: {
        [NodeInputKeyEnum.httpReqUrl]: 'https://example.com',
        [NodeInputKeyEnum.httpMethod]: 'GET'
      },
      outputs: [
        NodeOutputKeyEnum.httpRawResponse,
        'zero',
        'flag',
        'empty',
        'nested.values',
        'error'
      ],
      isEntry: true
    });
    const target = consumer(
      'target',
      Object.fromEntries(
        source.outputs.map((output) => [output.key, ['http', output.key] as [string, string]])
      )
    );
    const { result } = await runGraph({
      nodes: [source, target],
      edges: [graphEdge({ source: 'http', target: 'target' })]
    });
    expect(graphValues(target)).toEqual({
      [NodeOutputKeyEnum.httpRawResponse]: body,
      zero: 0,
      flag: false,
      empty: '',
      'nested.values': [1, 2],
      error: undefined
    });
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(axiosMock).toHaveBeenCalledOnce();
  });

  it.each(['URL', 'Header', 'Body', 'SSRF', 'response', 'timeout'] as const)(
    'routes an HTTP %s failure as user_error and preserves downstream error references',
    async (kind) => {
      const errorBody = { message: 'sku missing', code: 'INVALID_SKU' };
      const error = Object.assign(
        new Error(kind === 'timeout' ? 'Request timed out' : 'HTTP failure'),
        {
          ...(kind === 'response' ? { response: { status: 422, data: errorBody } } : {}),
          ...(kind === 'timeout' ? { code: 'ECONNABORTED' } : {}),
          privateErrorField: 'private'
        }
      );
      const stepObservation = vi.spyOn(workflowMetrics, 'observeWorkflowStep');
      stepObservation.mockClear();
      axiosMock.mockRejectedValueOnce(error);
      isInternalAddressMock.mockResolvedValue(kind === 'SSRF');
      const source = graphNode({
        id: 'http',
        type: FlowNodeTypeEnum.httpRequest468,
        params: {
          [NodeInputKeyEnum.httpReqUrl]: kind === 'URL' ? '' : 'https://example.com',
          [NodeInputKeyEnum.httpMethod]: 'GET',
          [NodeInputKeyEnum.httpHeaders]: kind === 'Header' ? {} : [],
          [NodeInputKeyEnum.httpJsonBody]: kind === 'Body' ? '{' : ''
        },
        outputs: [
          NodeOutputKeyEnum.errorText,
          NodeOutputKeyEnum.error,
          NodeOutputKeyEnum.httpRawError,
          'privateErrorField'
        ],
        isEntry: true,
        catchError: true
      });
      const target = consumer(
        'target',
        Object.fromEntries(
          source.outputs.map((output) => [output.key, ['http', output.key] as [string, string]])
        )
      );
      const normal = consumer('normal', { error: ['http', NodeOutputKeyEnum.errorText] });
      const { result, responses } = await runGraph({
        nodes: [source, target, normal],
        edges: [
          graphEdge({ source: 'http', target: 'target', error: true }),
          graphEdge({ source: 'http', target: 'normal' })
        ]
      });
      expect(graphValues(target).system_error_text).toBeTruthy();
      expect(responses.some((response) => response.nodeId === 'target')).toBe(true);
      expect(responses.some((response) => response.nodeId === 'normal')).toBe(false);
      expect(responses.find((response) => response.nodeId === 'http')?.errorCaptured).toBe(true);
      expect(graphValues(target).privateErrorField).toBeUndefined();
      if (kind === 'response') {
        expect(graphValues(target).system_error_text).toContain('sku missing');
        expect(graphValues(target).error).toContain('sku missing');
        expect(graphValues(target)[NodeOutputKeyEnum.httpRawError]).toMatchObject({
          data: errorBody
        });
      }
      if (kind === 'timeout') {
        expect(graphValues(target).error).toBe('Request timed out');
        expect(graphValues(target)[NodeOutputKeyEnum.httpRawError]).toMatchObject({
          code: 'ECONNABORTED'
        });
      }
      const observationIndex = stepObservation.mock.calls.findIndex(
        ([{ attributes }]) => attributes.nodeType === FlowNodeTypeEnum.httpRequest468
      );
      expect(observationIndex).toBeGreaterThanOrEqual(0);
      const observed = await stepObservation.mock.results[observationIndex].value;
      expect(stepObservation.mock.calls[observationIndex][0]?.options?.getStatus?.(observed)).toBe(
        'user_error'
      );
      expect(result.workflowRuntimeSummary.errorCount).toBe(0);
      expect(Object.hasOwn(result, 'rawError')).toBe(false);
    }
  );
});

/** 每个容器使用真实子 Queue；沙箱只承担可控的远程成功/失败响应。 */
const containerNodes = (type: FlowNodeTypeEnum) => {
  const isLoopRun = type === FlowNodeTypeEnum.loopRun;
  const itemKey = isLoopRun ? NodeOutputKeyEnum.currentItem : NodeOutputKeyEnum.nestedStartInput;
  const start = graphNode({
    id: 'start',
    type: isLoopRun ? FlowNodeTypeEnum.loopRunStart : FlowNodeTypeEnum.nestedStart,
    params: {
      loopRunMode: LoopRunModeEnum.array,
      [NodeInputKeyEnum.nestedStartInput]: undefined,
      [NodeInputKeyEnum.nestedStartIndex]: 0
    },
    outputs: [itemKey]
  });
  const body = graphNode({
    id: 'body',
    type: FlowNodeTypeEnum.code,
    params: { codeType: 'javascript', code: 'echo' },
    inputs: [
      {
        key: NodeInputKeyEnum.addInputParam,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.addInputParam],
        valueType: WorkflowIOValueTypeEnum.any
      },
      { ...graphReference({ key: 'value', from: ['start', itemKey] }), canEdit: true }
    ],
    outputs: ['value', NodeOutputKeyEnum.errorText]
  });
  const end = graphNode({
    id: 'end',
    type: FlowNodeTypeEnum.nestedEnd,
    inputs: [graphReference({ key: NodeInputKeyEnum.nestedEndInput, from: ['body', 'value'] })]
  });
  return { start, body, end };
};

describe('real container child workflows', () => {
  it.each(['legacy', 'explicit', 'ambiguous', 'parent default'] as const)(
    'resolves an outer reference from a %s loop child scope',
    async (scenario) => {
      const { start, body } = containerNodes(FlowNodeTypeEnum.loopRun);
      const childIds = [start.nodeId, body.nodeId];
      if (scenario === 'explicit') {
        start.parentNodeId = 'loop';
        body.parentNodeId = 'loop';
      }
      body.inputs.push({
        ...graphReference({ key: 'outer', from: ['outer', 'value'] }),
        canEdit: true
      });
      const outer = graphNode({
        id: 'outer',
        type: FlowNodeTypeEnum.toolParams,
        params: { value: 'outer-value' },
        isEntry: true,
        outputs: ['value']
      });
      const loop = graphNode({
        id: 'loop',
        type: FlowNodeTypeEnum.loopRun,
        params: {
          [NodeInputKeyEnum.loopRunInputArray]: [0],
          childrenNodeIdList: childIds
        }
      });
      const inherited = scenario === 'parent default';
      if (inherited) {
        outer.isEntry = false;
        outer.outputs[0].value = 'outer-value';
        loop.isEntry = true;
        loop.inputs.push({
          ...graphReference({ key: 'alias', from: ['outer', 'value'] }),
          value: undefined,
          defaultValue: ['outer', 'value']
        });
      }
      const other = graphNode({
        id: 'other',
        type: FlowNodeTypeEnum.loopRun,
        params: { childrenNodeIdList: childIds }
      });

      await runGraph({
        nodes: [
          outer,
          loop,
          start,
          body,
          ...(scenario === 'explicit' || scenario === 'ambiguous' ? [other] : [])
        ],
        edges: [
          ...(inherited ? [] : [graphEdge({ source: 'outer', target: 'loop' })]),
          graphEdge({ source: start.nodeId, target: body.nodeId })
        ]
      });

      expect(codeSandbox.runCode).toHaveBeenCalledOnce();
      expect(vi.mocked(codeSandbox.runCode).mock.calls[0][0].variables?.outer).toBe(
        scenario === 'ambiguous' ? undefined : 'outer-value'
      );
      expect(body.parentNodeId).toBe(scenario === 'explicit' ? 'loop' : undefined);
    }
  );

  it.each([
    {
      label: 'legacy literal array',
      value: ['first', 'second'] satisfies [string, string],
      expected: ['first', 'second']
    },
    {
      label: 'explicit list with a removed reference',
      value: [['first', 'second']] satisfies [string, string][],
      expected: []
    }
  ])('executes the expected items for $label in the loop input', async ({ value, expected }) => {
    const { start, body } = containerNodes(FlowNodeTypeEnum.loopRun);
    const source = graphNode({
      id: 'container',
      type: FlowNodeTypeEnum.loopRun,
      isEntry: true,
      params: { childrenNodeIdList: ['start', 'body'] },
      inputs: [
        graphReference({
          key: NodeInputKeyEnum.loopRunInputArray,
          from: value,
          valueType: WorkflowIOValueTypeEnum.arrayAny
        })
      ]
    });

    await runGraph({
      nodes: [source, start, body],
      edges: [graphEdge({ source: 'start', target: 'body' })]
    });

    expect(
      vi.mocked(codeSandbox.runCode).mock.calls.map(([args]) => args.variables?.value)
    ).toEqual(expected);
  });

  it('does not return the IDs of a deleted reference as a tool output array', async () => {
    const reference = ['removed-node', 'removed-result'] as [string, string];
    const literal = ['first', 'second'] as [string, string];
    const output = graphNode({
      id: 'tool-output',
      type: FlowNodeTypeEnum.pluginOutput,
      isEntry: true,
      inputs: [
        graphReference({
          key: 'removed',
          from: reference,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }),
        graphReference({
          key: 'literal',
          from: literal,
          valueType: WorkflowIOValueTypeEnum.arrayString
        })
      ]
    });
    const graph = migrateWorkflowToCurrent({
      nodes: [output],
      edges: [],
      referenceSnapshots: [{ reference }]
    });
    const { result } = await runGraph({
      nodes: [{ ...output, inputs: graph.nodes[0].inputs }],
      edges: []
    });
    expect(result.workflowRuntimeSummary.pluginOutput).toEqual({ removed: [], literal });
  });

  it.each([FlowNodeTypeEnum.loop, FlowNodeTypeEnum.parallelRun])(
    '%s passes every falsy result through nestedStart/nestedEnd to downstream',
    async (type) => {
      const { start, body, end } = containerNodes(type);
      const key =
        type === FlowNodeTypeEnum.loop
          ? NodeOutputKeyEnum.nestedArrayResult
          : NodeOutputKeyEnum.parallelSuccessResults;
      const source = graphNode({
        id: 'container',
        type,
        params: {
          loopInputArray: [0, false, ''],
          childrenNodeIdList: ['start', 'body', 'end'],
          parallelRunMaxRetryTimes: 0,
          parallelRunMaxConcurrency: 2
        },
        outputs: [key],
        isEntry: true
      });
      const target = consumer('target', { values: ['container', key] });
      const { result } = await runGraph({
        nodes: [source, start, body, end, target],
        edges: [
          graphEdge({ source: 'container', target: 'target' }),
          graphEdge({ source: 'start', target: 'body' }),
          graphEdge({ source: 'body', target: 'end' })
        ]
      });
      expect(graphValues(target).values).toEqual([0, false, '']);
      expect(Object.hasOwn(result, 'rawError')).toBe(false);
      expect(codeSandbox.runCode).toHaveBeenCalledTimes(3);
    }
  );

  it.each([
    { scenario: 'success', catchError: true },
    { scenario: 'omitted', catchError: true },
    { scenario: 'error', catchError: true },
    { scenario: 'error', catchError: false }
  ] as const)(
    'loopRun forwards the last snapshot after $scenario with catchError=$catchError',
    async ({ scenario, catchError }) => {
      const fails = scenario === 'error';
      const omitted = scenario === 'omitted';
      const { start, body } = containerNodes(FlowNodeTypeEnum.loopRun);
      const failure = new Error('second item failed');
      const warn = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH), 'warn');
      warn.mockClear();
      vi.mocked(codeSandbox.runCode).mockImplementation(async ({ variables }) => {
        if (variables.value === 'fail') throw failure;
        if (variables.value === 'omit') return { codeReturn: {}, log: '' };
        return { codeReturn: variables, log: '' };
      });
      const source = graphNode({
        id: 'container',
        type: FlowNodeTypeEnum.loopRun,
        params: {
          loopRunMode: LoopRunModeEnum.array,
          [NodeInputKeyEnum.loopRunInputArray]: fails
            ? [0, 'fail', 2]
            : omitted
              ? [0, 'omit']
              : [0, false, ''],
          childrenNodeIdList: ['start', 'body']
        },
        inputs: [
          { ...graphReference({ key: 'value', from: ['body', 'value'] }), canEdit: true },
          { ...graphReference({ key: 'missing', from: ['removed', 'result'] }), canEdit: true }
        ],
        outputs: [
          {
            id: 'value',
            key: 'value',
            label: '',
            type: FlowNodeOutputTypeEnum.dynamic,
            valueType: WorkflowIOValueTypeEnum.any
          },
          {
            id: 'missing',
            key: 'missing',
            label: 'Removed source',
            type: FlowNodeOutputTypeEnum.dynamic,
            valueType: WorkflowIOValueTypeEnum.any
          },
          NodeOutputKeyEnum.errorText
        ],
        isEntry: true,
        catchError
      });
      const target = consumer('target', {
        value: ['container', 'value'],
        missing: ['container', 'missing'],
        errorText: ['container', NodeOutputKeyEnum.errorText]
      });
      const { result, responses } = await runGraph({
        nodes: [source, start, body, target],
        edges: [
          graphEdge({ source: 'container', target: 'target', error: fails }),
          graphEdge({ source: 'start', target: 'body' })
        ]
      });
      expect(graphValues(target)).toEqual({
        value: fails || omitted ? undefined : '',
        missing: undefined,
        errorText: fails && catchError ? failure.message : undefined
      });
      const history = responses.find((response) => response.nodeId === 'container')?.loopRunHistory;
      expect(history?.map((item) => item.customOutputs.value)).toEqual(
        fails || omitted ? [0, undefined] : [0, false, '']
      );
      expect(history?.every((item) => item.customOutputs.missing === undefined)).toBe(true);
      expect(codeSandbox.runCode).toHaveBeenCalledTimes(fails || omitted ? 2 : 3);
      expect(result.workflowRuntimeSummary.errorCount).toBe(fails && !catchError ? 1 : 0);
      expect(findFailedResponseNode(responses)?.nodeId).toBe(
        fails && !catchError ? 'container' : undefined
      );
      if (fails) {
        const iteration = responses.find(
          (response) =>
            response.moduleType === FlowNodeTypeEnum.loopRun &&
            response.nodeId !== 'container' &&
            response.errorText === failure.message
        );
        expect(iteration).toMatchObject({ errorCaptured: true });
        expect(responses.find((response) => response.nodeId === 'container')?.errorCaptured).toBe(
          catchError ? true : undefined
        );
      }
      expect(warn).toHaveBeenCalledTimes(fails ? 1 : 0);
      if (fails)
        expect(warn).toHaveBeenCalledWith('Workflow node returned error', { error: failure });
    }
  );

  it('parallelRun forwards mixed results in input order, including failure details', async () => {
    const { start, body, end } = containerNodes(FlowNodeTypeEnum.parallelRun);
    vi.mocked(codeSandbox.runCode).mockImplementation(async ({ variables }) => {
      if (variables.value === 'fail') throw new Error('failed task');
      return { codeReturn: variables, log: '' };
    });
    const keys = [
      NodeOutputKeyEnum.parallelSuccessResults,
      NodeOutputKeyEnum.parallelFullResults,
      NodeOutputKeyEnum.parallelStatus
    ];
    const source = graphNode({
      id: 'container',
      type: FlowNodeTypeEnum.parallelRun,
      params: {
        loopInputArray: [0, 'fail', false],
        childrenNodeIdList: ['start', 'body', 'end'],
        parallelRunMaxRetryTimes: 0,
        parallelRunMaxConcurrency: 2
      },
      outputs: keys,
      isEntry: true
    });
    const target = consumer(
      'target',
      Object.fromEntries(keys.map((key) => [key, ['container', key] as [string, string]]))
    );
    const { result, responses } = await runGraph({
      nodes: [source, start, body, end, target],
      edges: [
        graphEdge({ source: 'container', target: 'target' }),
        graphEdge({ source: 'start', target: 'body' }),
        graphEdge({ source: 'body', target: 'end' })
      ]
    });
    expect(graphValues(target)[NodeOutputKeyEnum.parallelSuccessResults]).toEqual([0, false]);
    expect(graphValues(target)[NodeOutputKeyEnum.parallelFullResults]).toMatchObject([
      { success: true, data: 0 },
      { success: false, data: null, message: 'failed task' },
      { success: true, data: false }
    ]);
    expect(graphValues(target)[NodeOutputKeyEnum.parallelStatus]).not.toBe(
      ParallelRunStatusEnum.success
    );
    expect(Object.hasOwn(result, 'rawError')).toBe(false);
    expect(result.workflowRuntimeSummary.errorCount).toBe(1);
    const failedAttempt = responses.find(
      (response) =>
        response.moduleType === FlowNodeTypeEnum.parallelRun &&
        response.nodeId !== 'container' &&
        response.errorText === 'failed task'
    );
    expect(failedAttempt).toBeDefined();
    expect(failedAttempt?.errorCaptured).toBeUndefined();
  });
  it('loopRunBreak stops later iterations while preserving the current output', async () => {
    const { start, body } = containerNodes(FlowNodeTypeEnum.loopRun);
    const stop = graphNode({ id: 'stop', type: FlowNodeTypeEnum.loopRunBreak });
    const source = graphNode({
      id: 'container',
      type: FlowNodeTypeEnum.loopRun,
      params: {
        loopRunMode: LoopRunModeEnum.array,
        [NodeInputKeyEnum.loopRunInputArray]: [0, 1],
        childrenNodeIdList: ['start', 'body', 'stop']
      },
      inputs: [{ ...graphReference({ key: 'value', from: ['body', 'value'] }), canEdit: true }],
      outputs: [
        {
          id: 'value',
          key: 'value',
          label: '',
          type: FlowNodeOutputTypeEnum.dynamic,
          valueType: WorkflowIOValueTypeEnum.any
        }
      ],
      isEntry: true
    });
    const target = consumer('target', { value: ['container', 'value'] });
    const { responses } = await runGraph({
      nodes: [source, start, body, stop, target],
      edges: [
        graphEdge({ source: 'container', target: 'target' }),
        graphEdge({ source: 'start', target: 'body' }),
        graphEdge({ source: 'body', target: 'stop' })
      ]
    });
    expect(graphValues(target).value).toBe(0);
    expect(codeSandbox.runCode).toHaveBeenCalledOnce();
    expect(
      responses.find((response) => response.nodeId === 'container')?.loopRunHistory
    ).toHaveLength(1);
  });

  it('parallel retries a failed task and forwards only the final successful values', async () => {
    const { start, body, end } = containerNodes(FlowNodeTypeEnum.parallelRun);
    let hasFailed = false;
    vi.mocked(codeSandbox.runCode).mockImplementation(async ({ variables }) => {
      if (!hasFailed && variables.value === 0) {
        hasFailed = true;
        throw new Error('retry once');
      }
      return { codeReturn: variables, log: '' };
    });
    const source = graphNode({
      id: 'container',
      type: FlowNodeTypeEnum.parallelRun,
      params: {
        loopInputArray: [0, false],
        childrenNodeIdList: ['start', 'body', 'end'],
        parallelRunMaxRetryTimes: 1,
        parallelRunMaxConcurrency: 2
      },
      outputs: [NodeOutputKeyEnum.parallelSuccessResults, NodeOutputKeyEnum.parallelStatus],
      isEntry: true
    });
    const target = consumer('target', {
      values: ['container', NodeOutputKeyEnum.parallelSuccessResults],
      status: ['container', NodeOutputKeyEnum.parallelStatus]
    });
    const { result, responses } = await runGraph({
      nodes: [source, start, body, end, target],
      edges: [
        graphEdge({ source: 'container', target: 'target' }),
        graphEdge({ source: 'start', target: 'body' }),
        graphEdge({ source: 'body', target: 'end' })
      ]
    });
    expect(graphValues(target)).toEqual({
      values: [0, false],
      status: ParallelRunStatusEnum.success
    });
    expect(codeSandbox.runCode).toHaveBeenCalledTimes(3);
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(result.workflowRuntimeSummary.errorText).toBeUndefined();
    expect(
      responses.find(
        (response) =>
          response.moduleType === FlowNodeTypeEnum.parallelRun &&
          response.nodeId !== 'container' &&
          response.errorText === 'retry once'
      )
    ).toMatchObject({
      errorCaptured: true
    });
  });
});
