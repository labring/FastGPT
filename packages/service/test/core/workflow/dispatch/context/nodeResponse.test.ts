import { RuntimeSecretRegistry } from '@fastgpt/service/core/workflow/dispatch/context/logSanitizer';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  runWithTestWorkflowContext,
  createTestWorkflowFileContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import {
  getWorkflowContext,
  runWithContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import { describe, expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { createWorkflowNodeResponseWriter } from '@fastgpt/service/core/chat/nodeResponseStorage';
import {
  createWorkflowEntryNodeResponseSink,
  createWorkflowNodeResponseActivity
} from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';

const createWriter = () => ({
  record: vi.fn(async (responses: ChatHistoryItemResType[]) => responses),
  close: vi.fn(),
  getFlatNodeResponses: vi.fn(() => [])
});

const errRes = (id: string, extra?: Partial<ChatHistoryItemResType>): ChatHistoryItemResType => ({
  id,
  nodeId: id,
  moduleName: id,
  moduleType: FlowNodeTypeEnum.agent,
  errorText: 'err',
  ...extra
});

describe('createWorkflowEntryNodeResponseSink', () => {
  it('剔除循环子节点，保留当前节点的详情和摘要且只交付一次', async () => {
    const send = vi.fn();
    const sink = createWorkflowEntryNodeResponseSink({
      apiVersion: 'v2',
      teamId: '654a4107c32f3bf5f998452f',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '67e0d5535c02d1d5cdede721',
      chatId: 'c1',
      chatItemDataId: 'i1',
      nodeResponseWriteConfig: { persistToDb: false, retainInMemory: true }
    });
    const child = errRes('child', { totalPoints: 3 });
    child.childrenResponses = [child];
    await runWithTestWorkflowContext(
      {
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        checkIsStopping: () => false,
        workflowStreamResponse: send,
        nodeResponseSink: sink
      },
      async () => {
        const [row] = await sink.publish([{ response: child }]);
        expect(row.childrenResponses).toBeUndefined();
        expect(sink.getFlatNodeResponses()).toHaveLength(1);
        expect(send).toHaveBeenCalledOnce();
        expect(sink.workflowRuntimeSummary).toMatchObject({ errorText: 'err', totalPoints: 3 });
        expect(child.childrenResponses?.[0]).toBe(child);
      }
    );
  });

  it('只对日志副本递归脱敏，保留摘要、节点标识和计费', async () => {
    const secretRegistry = new RuntimeSecretRegistry();
    secretRegistry.register({
      values: ['inputTokens', 'abc', 'abcd', 'abcdef', '🔒abc', '🔒abc🐱']
    });
    secretRegistry.registerHeaders({ Authorization: 'Bearer raw-token' });
    secretRegistry.registerToolSecrets({ url: 'https://example.com', key: 'xy.z+' });
    const sink = createWorkflowEntryNodeResponseSink({
      secretRegistry,
      teamId: '654a4107c32f3bf5f998452f',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '67e0d5535c02d1d5cdede721',
      chatId: 'c1',
      chatItemDataId: 'i1',
      nodeResponseWriteConfig: { persistToDb: false, retainInMemory: true }
    });
    const errorText = '401 Bearer abcdef, Basic YWJjZA== raw-token abc abcd abcdef 🔒abc 🔒abc🐱';
    const payload: Record<string, unknown> = {
      status: 401,
      id: 'abcdef',
      text: 'xy.z+ https://example.com',
      nested: [{ 'key-abcdef': 'value', 'Bearer demo': 1 }]
    };
    payload.self = payload;
    let deep: unknown = 'unreachable';
    for (let i = 0; i < 100; i++) deep = [deep];
    payload.deep = deep;
    const response = errRes('abcdef', {
      errorText,
      inputTokens: 7,
      totalPoints: 11,
      compressTextAgent: { inputTokens: 3, outputTokens: 2, totalPoints: 1 },
      llmRequestIds: ['abcdef'],
      httpResult: { 'key-abcdef': 2, 'Bearer first': 1, 'Basic second': 2, safe: 'ok' },
      httpErrorResult: payload,
      childrenResponses: [
        errRes('child', {
          errorText: undefined,
          pluginDetail: [
            errRes('leaf', { errorText: undefined, customOutputs: { list: ['abcdef'] } })
          ]
        })
      ]
    });
    const [row] = await sink.publish([{ response }]);
    expect(row).toMatchObject({
      id: 'abcdef',
      nodeId: 'abcdef',
      inputTokens: 7,
      totalPoints: 11,
      compressTextAgent: { inputTokens: 3, outputTokens: 2, totalPoints: 1 },
      errorText: '401 ***, *** r***n abc *** a***f *** 🔒***🐱',
      httpErrorResult: { status: 401, id: 'a***f', text: 'x***+ https://example.com' },
      childrenResponses: [
        {
          parentId: 'abcdef',
          pluginDetail: [{ parentId: 'child', customOutputs: { list: ['a***f'] } }]
        }
      ]
    });
    expect(JSON.parse(JSON.stringify(row.httpResult))).toEqual({ 'key-a***f': 2, safe: 'ok' });
    expect(row.httpErrorResult?.nested).toEqual([{ 'key-a***f': 'value', '***': 1 }]);
    expect(payload.nested).toEqual([{ 'key-abcdef': 'value', 'Bearer demo': 1 }]);
    expect(row.llmRequestIds).toEqual(['abcdef']);
    expect(row.httpErrorResult?.self).toBeUndefined();
    expect(JSON.stringify(row.httpErrorResult)).not.toContain('unreachable');
    expect(sink.workflowRuntimeSummary.errorText).toBe(errorText);
    expect(response.httpErrorResult?.id).toBe('abcdef');
    expect(sink.getFlatNodeResponses()[0].errorText).toBe(row.errorText);
    const [plugin, parallel] = await sink.publish([
      {
        response: errRes('plugin', {
          moduleType: FlowNodeTypeEnum.pluginOutput,
          pluginOutput: { value: 'abcdef' },
          errorText: undefined
        })
      },
      {
        response: errRes('task', {
          moduleType: FlowNodeTypeEnum.nestedEnd,
          loopOutputValue: 'abcdef',
          errorText: undefined
        })
      }
    ]);
    expect(plugin.pluginOutput).toEqual({ value: 'a***f' });
    expect(parallel.loopOutputValue).toBe('a***f');
    expect(sink.workflowRuntimeSummary).toMatchObject({
      pluginOutput: { value: 'abcdef' },
      nestedEndOutput: 'abcdef'
    });
  });

  it.each([
    { scopeEmit: true, itemEmit: true, channel: true, record: true, sends: 1 },
    { scopeEmit: false, itemEmit: true, channel: true, record: true, sends: 0 },
    { scopeEmit: true, itemEmit: false, channel: true, record: true, sends: 0 },
    { scopeEmit: true, itemEmit: true, channel: false, record: true, sends: 0 },
    { scopeEmit: true, itemEmit: true, channel: true, record: false, sends: 1 },
    {
      apiVersion: 'v1' as const,
      scopeEmit: true,
      itemEmit: true,
      channel: true,
      record: true,
      sends: 0
    }
  ])(
    '协议版本、emit 和当前 writer 联合控制 SSE，record 独立控制保存：%j',
    async ({ apiVersion = 'v2' as const, scopeEmit, itemEmit, channel, record, sends }) => {
      const writer = createWriter();
      const send = vi.fn();
      const sink = createWorkflowEntryNodeResponseSink({
        writer: writer as any,
        apiVersion
      }).getChildContext({ emit: scopeEmit });
      await runWithTestWorkflowContext(
        {
          fileContext: await createTestWorkflowFileContext(),
          mcpClientMemory: {},
          checkIsStopping: () => false,
          workflowStreamResponse: channel ? send : undefined,
          nodeResponseSink: sink
        },
        () =>
          sink.publish([
            {
              response: {
                id: 'result',
                nodeId: 'node',
                moduleName: 'Node',
                moduleType: FlowNodeTypeEnum.textEditor,
                headers: { Authorization: 'Bearer sample' },
                inputTokens: 7
              },
              emit: itemEmit,
              record
            }
          ])
      );
      expect(send).toHaveBeenCalledTimes(sends);
      if (sends) expect(send.mock.calls[0][0].data.headers.Authorization).toBe('***');
      if (record) expect(writer.record.mock.calls[0][0][0].headers?.Authorization).toBe('***');
      expect(writer.record).toHaveBeenCalledTimes(record ? 1 : 0);
      expect(sink.workflowRuntimeSummary.llmInputTokens).toBe(7);
    }
  );

  it('并发子作用域独立统计和选择通道，显式禁流不回退父级', async () => {
    const writer = createWriter();
    const releases = new Map<string, () => void>();
    writer.record.mockImplementation(
      (responses) =>
        new Promise((resolve) => {
          releases.set(responses[0].id!, () => resolve(responses));
        })
    );
    const rootWriter = vi.fn();
    const siblingWriter = vi.fn();
    const rootSink = createWorkflowEntryNodeResponseSink({
      writer: writer as any,
      apiVersion: 'v2'
    });
    await runWithTestWorkflowContext(
      {
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        checkIsStopping: () => false,
        workflowStreamResponse: rootWriter,
        nodeResponseSink: rootSink
      },
      async (parent) => {
        const activities = [
          createWorkflowNodeResponseActivity(),
          createWorkflowNodeResponseActivity()
        ];
        const children = [undefined, siblingWriter].map((workflowStreamResponse, index) =>
          parent.getChildContext({
            workflowStreamResponse,
            nodeResponseSink: rootSink.getChildContext({
              workflowRuntimeSummary: createWorkflowRuntimeSummary(),
              activity: activities[index]
            })
          })
        );
        const tasks = children.map((child, index) =>
          runWithContext(child, () =>
            child.nodeResponseSink.publish([
              {
                response: {
                  id: String(index),
                  nodeId: String(index),
                  moduleName: 'Node',
                  moduleType: FlowNodeTypeEnum.textEditor,
                  inputTokens: index + 1,
                  ...(index === 0 ? { errorText: 'node 0 failed' } : {})
                }
              }
            ])
          )
        );
        releases.get('1')!();
        await tasks[1];
        expect(activities.map((a) => a.hasPublishedErrorResponse)).toEqual([false, false]);
        releases.get('0')!();
        await tasks[0];
        expect(activities.map((a) => a.hasPublishedErrorResponse)).toEqual([true, false]);
        expect(getWorkflowContext()).toBe(parent);
        expect(rootWriter).not.toHaveBeenCalled();
        expect(siblingWriter).toHaveBeenCalledOnce();
        expect(siblingWriter.mock.calls[0][0].data.id).toBe('1');
        expect(
          children.map((child) => child.nodeResponseSink.workflowRuntimeSummary.llmInputTokens)
        ).toEqual([1, 2]);
        expect(rootSink.workflowRuntimeSummary.llmInputTokens).toBe(0);
      }
    );
    expect(writer.record).toHaveBeenCalledTimes(2);
  });

  it('派生策略和 activity 视图共享当前 summary，新流程显式替换 summary，子 Scope 无关闭权限', async () => {
    const writer = createWriter();
    const entry = createWorkflowEntryNodeResponseSink({
      writer: writer as any,
      defaultParentId: 'parent'
    });
    const activity = createWorkflowNodeResponseActivity();
    const view = entry.getChildContext({ activity, record: false });
    expect(view.workflowRuntimeSummary).toBe(entry.workflowRuntimeSummary);
    const summary = createWorkflowRuntimeSummary();
    const child = view.getChildContext({ workflowRuntimeSummary: summary, record: true });
    expect(child.workflowRuntimeSummary).toBe(summary);
    expect(child).not.toHaveProperty('close');
    expect(child).not.toHaveProperty('getFlatNodeResponses');
    await child.publish([
      {
        response: {
          id: 'child',
          nodeId: 'node',
          moduleName: 'Node',
          moduleType: FlowNodeTypeEnum.textEditor,
          inputTokens: 3,
          errorText: 'child workflow error'
        }
      }
    ]);
    expect(summary.llmInputTokens).toBe(3);
    expect(entry.workflowRuntimeSummary.llmInputTokens).toBe(0);
    expect(writer.record).not.toHaveBeenCalled();
    expect(activity.hasPublishedErrorResponse).toBe(false);
    expect(writer.close).not.toHaveBeenCalled();

    await view.publish([{ response: errRes('same-err') }]);
    expect(activity.hasPublishedErrorResponse).toBe(true);

    // Child 无权关闭共享 writer，只有入口可以读取结果并执行收尾。
    expect(entry.getFlatNodeResponses()).toEqual([]);
    expect(writer.getFlatNodeResponses).toHaveBeenCalledOnce();
    await entry.close();
    expect(writer.close).toHaveBeenCalledOnce();
  });

  it('summary-only 清空 parentId/activity 后仍统计响应，空发布和收尾安全', async () => {
    const activity = createWorkflowNodeResponseActivity();
    const entry = createWorkflowEntryNodeResponseSink({ defaultParentId: 'parent', activity });
    const child = entry.getChildContext({ defaultParentId: undefined, activity: undefined });
    const response = {
      id: 'unparented',
      nodeId: 'node',
      moduleName: 'Node',
      moduleType: FlowNodeTypeEnum.textEditor,
      inputTokens: 3,
      errorText: 'detached error'
    };
    expect(entry.hasOutput).toBe(false);
    expect(child.hasOutput).toBe(false);
    expect(await child.publish([])).toEqual([]);
    expect(entry.workflowRuntimeSummary.llmInputTokens).toBe(0);
    expect(await child.publish([{ response }])).toEqual([response]);
    expect(activity.hasPublishedErrorResponse).toBe(false);
    await entry.publish([{ response: errRes('summary-err') }]);
    expect(activity.hasPublishedErrorResponse).toBe(true);
    expect(child.workflowRuntimeSummary).toBe(entry.workflowRuntimeSummary);
    expect(entry.workflowRuntimeSummary.llmInputTokens).toBe(3);
    expect(entry.getFlatNodeResponses()).toEqual([]);
    await expect(entry.close()).resolves.toBeUndefined();
  });

  it('无 output 的策略保持无输出，最小 publish Adapter 可派生 activity 和隐藏策略', async () => {
    const activity = createWorkflowNodeResponseActivity();
    expect(createWorkflowEntryNodeResponseSink({ activity }).hasOutput).toBe(false);
    expect(createWorkflowEntryNodeResponseSink({ record: false }).hasOutput).toBe(false);
    const output = {
      publish: vi.fn(async (inputs: any[]) => inputs.map((input) => input.response))
    };
    const activeSink = createWorkflowEntryNodeResponseSink({ output }).getChildContext({
      activity
    });
    const response = {
      id: 'activity',
      nodeId: 'node',
      moduleName: 'Node',
      moduleType: FlowNodeTypeEnum.textEditor
    };
    await activeSink.publish([{ response }]);
    expect(activity.hasPublishedErrorResponse).toBe(false);
    await activeSink.publish([{ response: { ...response, id: 'err', errorText: 'boom' } }]);
    expect(activity.hasPublishedErrorResponse).toBe(true);
    expect(output.publish).toHaveBeenCalledTimes(2);

    const hiddenSink = createWorkflowEntryNodeResponseSink({ output }).getChildContext({
      record: false,
      emit: false
    });
    await hiddenSink.publish([{ response }]);
    expect(hiddenSink.hasOutput).toBe(false);
    expect(output.publish).toHaveBeenCalledTimes(2);
  });

  it('hasPublishedErrorResponse 过滤规则、自定义 output 拒绝与内置 batch=5 DbTransactionOutcomeUnknownError 语义', async () => {
    const a0 = createWorkflowNodeResponseActivity();
    const s0 = createWorkflowEntryNodeResponseSink({ defaultParentId: 'outer', activity: a0 });
    await s0.publish([
      { response: errRes('t1', { moduleType: FlowNodeTypeEnum.tool }) },
      { response: errRes('t2', { moduleType: FlowNodeTypeEnum.datasetSearchNode, toolRes: 'e' }) },
      { response: errRes('nested'), parentId: 'agent-wrapper-id' },
      { response: errRes('hidden'), record: false, emit: false }
    ]);
    const sub = s0.getChildContext({ workflowRuntimeSummary: createWorkflowRuntimeSummary() });
    await sub.publish([{ response: errRes('sub', { moduleType: FlowNodeTypeEnum.chatNode }) }]);
    expect(a0.hasPublishedErrorResponse).toBe(false);
    await s0.getChildContext({ emit: false }).publish([{ response: errRes('master') }]);
    expect(a0.hasPublishedErrorResponse).toBe(true);

    const unknownErr = new DbTransactionOutcomeUnknownError(new Error('ack timeout'));
    for (const err of [new Error('sink failed'), unknownErr]) {
      const a = createWorkflowNodeResponseActivity();
      const out = { publish: vi.fn().mockRejectedValue(err) };
      const s = createWorkflowEntryNodeResponseSink({ activity: a, output: out });
      await expect(s.publish([{ response: errRes('e1') }])).rejects.toBe(err);
      const sum = s.workflowRuntimeSummary;
      expect([a.hasPublishedErrorResponse, sum.errorCount]).toEqual([false, 0]);
    }

    const createMany = vi.fn().mockRejectedValue(unknownErr);
    const sse = vi.fn();
    const act = createWorkflowNodeResponseActivity();
    const writer = createWorkflowNodeResponseWriter({
      teamId: '654a4107c32f3bf5f998452f',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '67e0d5535c02d1d5cdede721',
      chatId: 'c1',
      chatItemDataId: 'i1',
      repo: { createMany }
    });
    const sinkOpts = { writer, apiVersion: 'v2' as const, activity: act, defaultParentId: 'p1' };
    const sink = createWorkflowEntryNodeResponseSink(sinkOpts);
    const ctx = {
      fileContext: await createTestWorkflowFileContext(),
      mcpClientMemory: {},
      checkIsStopping: () => false,
      workflowStreamResponse: sse
    };
    await runWithTestWorkflowContext(ctx, async () => {
      const ok = { errorText: undefined };
      await sink.publish([1, 2, 3, 4].map((i) => ({ response: errRes(`ok-${i}`, ok) })));
      await expect(sink.publish([{ response: errRes('err-5') }])).rejects.toBe(unknownErr);
      const child = sink.getChildContext({ defaultParentId: undefined, record: false });
      const p = errRes('p1', { ...ok, childrenResponses: [errRes('err-5')] });
      expect((await child.publish([{ response: p }]))[0].childrenResponses).toBeUndefined();
    });
    await sink.close();
    expect([createMany.mock.calls.length, act.hasPublishedErrorResponse]).toEqual([1, true]);
    expect(sink.workflowRuntimeSummary).toMatchObject({ errorCount: 1, errorText: 'err' });
    const errIds = sse.mock.calls.flatMap(([e]) => (e.data?.errorText ? [e.data.id] : []));
    expect(errIds).toEqual(['err-5']);
  });

  it('隐藏策略跨多层 child scope 继承，child summary 仍独立更新', async () => {
    const writer = createWriter();
    const workflowStreamResponse = vi.fn();
    return runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse
      },
      async () => {
        const rawSink = createWorkflowEntryNodeResponseSink({
          writer: writer as any,
          apiVersion: 'v2'
        });
        const parentSummary = createWorkflowRuntimeSummary();
        const childSummary = createWorkflowRuntimeSummary();
        const grandchildSummary = createWorkflowRuntimeSummary();
        const parentSink = rawSink.getChildContext({
          workflowRuntimeSummary: parentSummary
        });
        const hiddenParentSink = parentSink.getChildContext({
          record: false,
          emit: false
        });
        const childSink = hiddenParentSink.getChildContext({
          workflowRuntimeSummary: childSummary
        });
        const grandchildSink = childSink.getChildContext({
          workflowRuntimeSummary: grandchildSummary,
          record: true,
          emit: true
        });

        expect(hiddenParentSink?.hasOutput).toBe(false);
        expect(childSink.hasOutput).toBe(false);
        expect(grandchildSink.hasOutput).toBe(false);

        await grandchildSink.publish([
          {
            response: {
              id: 'hidden-child',
              nodeId: 'child-node',
              moduleType: FlowNodeTypeEnum.textEditor,
              inputTokens: 7,
              outputTokens: 4
            } as any
          }
        ]);

        expect(writer.record).not.toHaveBeenCalled();
        expect(workflowStreamResponse).not.toHaveBeenCalled();
        expect(parentSummary.llmInputTokens).toBe(0);
        expect(childSummary.llmInputTokens).toBe(0);
        expect(grandchildSummary).toMatchObject({ llmInputTokens: 7, llmOutputTokens: 4 });
      }
    );
  });

  it('child workflow scope 给缺少 parentId 的 response 补默认父级', async () => {
    const writer = createWriter();
    const rawSink = createWorkflowEntryNodeResponseSink({ writer: writer as any });
    const childSink = rawSink.getChildContext({
      workflowRuntimeSummary: createWorkflowRuntimeSummary(),
      defaultParentId: 'tool-response'
    });

    await childSink.publish([
      {
        response: {
          id: 'agent-response',
          nodeId: 'agent-node',
          moduleType: FlowNodeTypeEnum.agent
        } as ChatHistoryItemResType
      },
      {
        response: {
          id: 'tool-response-detail',
          parentId: 'agent-response',
          nodeId: 'tool-node',
          moduleType: FlowNodeTypeEnum.tool
        } as ChatHistoryItemResType
      }
    ]);

    expect(writer.record).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'agent-response', parentId: 'tool-response' }),
      expect.objectContaining({ id: 'tool-response-detail', parentId: 'agent-response' })
    ]);
  });

  it('V2 按输入顺序逐条发布，并允许父响应只入库不发布', async () => {
    const writer = createWriter();
    const workflowStreamResponse = vi.fn();
    return runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: writer as any,
          apiVersion: 'v2',
          responseAllData: true,
          responseDetail: true
        });
        const child = {
          id: 'child',
          nodeId: 'child-node',
          moduleName: 'Child',
          moduleType: FlowNodeTypeEnum.agent
        };
        const parent = {
          id: 'parent',
          nodeId: 'parent-node',
          moduleName: 'Parent',
          moduleType: FlowNodeTypeEnum.agent
        };

        await sink.publish([
          { response: child, parentId: 'parent' },
          { response: parent, emit: false }
        ]);

        expect(writer.record).toHaveBeenCalledWith([{ ...child, parentId: 'parent' }, parent]);
        expect(workflowStreamResponse).toHaveBeenCalledTimes(1);
        expect(workflowStreamResponse).toHaveBeenCalledWith({
          event: SseResponseEventEnum.flowNodeResponse,
          data: { ...child, parentId: 'parent' }
        });
      }
    );
  });

  it('按 child id 和 parentId 共同去重，保留不同父节点下的同 id child', async () => {
    const writer = createWriter();
    const sink = createWorkflowEntryNodeResponseSink({ writer: writer as any });

    await sink.publish([
      {
        response: {
          id: 'shared-child',
          parentId: 'parent-1',
          nodeId: 'child-node',
          moduleType: FlowNodeTypeEnum.agent
        } as ChatHistoryItemResType
      }
    ]);

    await sink.publish([
      {
        response: {
          id: 'parent-2',
          nodeId: 'parent-node',
          moduleType: FlowNodeTypeEnum.agent,
          childrenResponses: [
            {
              id: 'shared-child',
              nodeId: 'child-node',
              moduleType: FlowNodeTypeEnum.agent
            }
          ]
        } as ChatHistoryItemResType
      }
    ]);

    await sink.publish([
      {
        response: {
          id: 'parent-1',
          nodeId: 'parent-node',
          moduleType: FlowNodeTypeEnum.agent,
          childrenResponses: [
            {
              id: 'shared-child',
              nodeId: 'child-node',
              moduleType: FlowNodeTypeEnum.agent
            }
          ]
        } as ChatHistoryItemResType
      }
    ]);

    expect(writer.record.mock.calls[1][0][0].childrenResponses).toEqual([
      expect.objectContaining({ id: 'shared-child', parentId: 'parent-2' })
    ]);
    expect(writer.record.mock.calls[2][0][0].childrenResponses).toBeUndefined();
  });

  it('工具失败 response 正常写入并发布，但不提升为 workflow 错误', async () => {
    const writer = createWriter();
    const workflowStreamResponse = vi.fn();
    return runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse
      },
      async () => {
        const workflowRuntimeSummary = createWorkflowRuntimeSummary();
        const rawSink = createWorkflowEntryNodeResponseSink({
          writer: writer as any,
          apiVersion: 'v2'
        });
        const sink = rawSink.getChildContext({ workflowRuntimeSummary });
        const response = {
          id: 'failed-response',
          nodeId: 'failed-node',
          moduleName: 'Failed node',
          moduleType: FlowNodeTypeEnum.tool,
          inputTokens: 11,
          outputTokens: 4,
          error: 'tool failed'
        } as ChatHistoryItemResType;

        await sink.publish([{ response }]);

        expect(workflowRuntimeSummary).toMatchObject({
          errorCount: 0,
          llmInputTokens: 11,
          llmOutputTokens: 4
        });
        expect(workflowRuntimeSummary.errorText).toBeUndefined();
        expect(writer.record).toHaveBeenCalledWith([response]);
        expect(workflowStreamResponse).toHaveBeenCalledWith({
          event: SseResponseEventEnum.flowNodeResponse,
          data: response
        });
      }
    );
  });

  it('Share 模式保留 id/parentId，但按详情配置过滤引用和私有字段', async () => {
    const writer = createWriter();
    const workflowStreamResponse = vi.fn();
    return runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: writer as any,
          apiVersion: 'v2',
          responseAllData: false,
          responseDetail: false
        });

        await sink.publish([
          {
            response: {
              id: 'dataset-search',
              parentId: 'agent',
              nodeId: 'dataset-node',
              moduleName: 'Dataset Search',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              runningTime: 1,
              quoteList: [
                {
                  id: 'quote',
                  datasetId: 'dataset',
                  collectionId: 'collection',
                  sourceName: 'source',
                  chunkIndex: 0,
                  score: []
                }
              ],
              toolInput: { secret: true }
            } as ChatHistoryItemResType
          }
        ]);

        expect(writer.record.mock.calls[0][0][0]).toMatchObject({
          quoteList: [{ id: 'quote' }],
          toolInput: { secret: true }
        });
        expect(workflowStreamResponse).toHaveBeenCalledWith({
          event: SseResponseEventEnum.flowNodeResponse,
          data: {
            id: 'dataset-search',
            parentId: 'agent',
            nodeId: 'dataset-node',
            moduleName: 'Dataset Search',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            runningTime: 1
          }
        });
      }
    );
  });
});
