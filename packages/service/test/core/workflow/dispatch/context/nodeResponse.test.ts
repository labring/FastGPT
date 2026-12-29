import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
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
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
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
  flush: vi.fn(async () => {}),
  getFailedFlushCount: vi.fn(() => 0),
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
        writer,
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
                inputTokens: 7
              },
              emit: itemEmit,
              record
            }
          ])
      );
      expect(send).toHaveBeenCalledTimes(sends);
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
      writer,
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
      writer,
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

    // 子作用域使用同一个 writer，必须向队列传递刷盘故障。
    writer.getFailedFlushCount.mockReturnValue(1);
    await child.flush();
    expect(writer.flush).toHaveBeenCalledOnce();
    expect(entry.getFailedFlushCount()).toBe(1);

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
      guardParentChat: false,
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
    await expect(sink.close()).rejects.toBe(unknownErr);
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
          writer,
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
    const rawSink = createWorkflowEntryNodeResponseSink({ writer });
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

  it('V2 原样推送和保存指定回复，父响应可只入库不发布', async () => {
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
          writer,
          apiVersion: 'v2',
          responseAllData: true,
          responseDetail: true
        });
        const child = {
          id: 'child',
          nodeId: 'child-node',
          moduleName: 'Child',
          moduleType: FlowNodeTypeEnum.answerNode,
          textOutput: '示例格式 Bearer test / Basic dGVzdA=='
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
    const sink = createWorkflowEntryNodeResponseSink({ writer });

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
          writer,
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
          writer,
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

        const w = createWorkflowNodeResponseWriter({
          teamId: '654a4107c32f3bf5f998452f',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: '67e0d5535c02d1d5cdede721',
          chatId: 'c1',
          chatItemDataId: 'i1',
          persistToDb: false
        });
        const emitOutLink = (
          opts: { isPlugin: boolean; responseAllData: boolean },
          item: ChatHistoryItemResType
        ) => {
          createWorkflowEntryNodeResponseSink({
            writer: w,
            apiVersion: 'v2',
            responseDetail: false,
            isOutLink: true,
            ...opts
          }).emitOnly([item]);
          return workflowStreamResponse.mock.calls.at(-1)?.[0]?.data;
        };
        const base = { id: 'r1', nodeId: 'n1', moduleName: 'M', runningTime: 1 };
        const pItem = { ...base, moduleType: FlowNodeTypeEnum.pluginModule };
        expect(
          emitOutLink(
            { isPlugin: true, responseAllData: false },
            { ...pItem, pluginOutput: { a: 1 }, httpResult: { s: 1 }, errorText: 'secret' }
          )
        ).toEqual({ ...pItem, pluginOutput: { a: 1 }, errorText: PUBLIC_OUTLINK_ERROR_TEXT });
        const dItem = { ...base, moduleType: FlowNodeTypeEnum.datasetSearchNode };
        expect(
          emitOutLink(
            { isPlugin: false, responseAllData: true },
            { ...dItem, toolInput: { s: 1 }, errorText: 'secret' }
          )
        ).toEqual({ ...dItem, errorText: PUBLIC_OUTLINK_ERROR_TEXT });
      }
    );
  });

  it('普通分享 v2 实时帧在 showFullText 未显式开启时绝不提前下发 quoteList/retrievalResults；显式开启全文时也剥离内部指纹与任意外部 metadata', async () => {
    const externalQuote = {
      id: 'ext-1',
      datasetId: 'ds-ext',
      collectionId: 'external:ds-ext:doc-1',
      sourceName: 'Remote.md',
      q: 'secret snippet',
      a: '',
      chunkIndex: 0,
      score: [],
      isExternalDataset: true,
      sourceUrl: 'https://internal.example.org/doc',
      externalTargetFingerprint: 'v1:deadbeef',
      metadata: { remoteChunkId: 'rc-1', internalSecret: 'hidden' }
    };
    const datasetResponse = {
      id: 'ds-live-1',
      nodeId: 'dataset-node',
      moduleName: 'Dataset Search',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      runningTime: 0.4,
      quoteList: [externalQuote],
      retrievalResults: [{ ...externalQuote, id: 'ext-cand' }]
    } as ChatHistoryItemResType;

    // 1. 普通分享 showCite=true, showFullText=false 与 showFullText=undefined（fail-closed）均不得提前下发 quoteList / retrievalResults
    for (const showFullText of [false, undefined] as const) {
      const workflowStreamResponse = vi.fn();
      await runWithTestWorkflowContext(
        {
          checkIsStopping: () => false,
          mcpClientMemory: {},
          fileContext: await createTestWorkflowFileContext(),
          workflowStreamResponse
        },
        async () => {
          const sink = createWorkflowEntryNodeResponseSink({
            writer: createWriter(),
            apiVersion: 'v2',
            responseAllData: false,
            responseDetail: true,
            showFullText,
            isPublicShare: true
          });
          await sink.publish([{ response: datasetResponse }]);
        }
      );

      expect(workflowStreamResponse).toHaveBeenCalledTimes(1);
      const emitted = workflowStreamResponse.mock.calls[0]?.[0]?.data;
      expect(emitted).toEqual({
        id: 'ds-live-1',
        nodeId: 'dataset-node',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runningTime: 0.4
      });
      expect(emitted).not.toHaveProperty('quoteList');
      expect(emitted).not.toHaveProperty('retrievalResults');
    }

    // 2. 普通分享显式 showFullText=true：允许随帧返回白名单引用，但必须剥离内部指纹与非 remoteChunkId 的外部 metadata
    const fullTextStream = vi.fn();
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: fullTextStream
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: createWriter(),
          apiVersion: 'v2',
          responseAllData: false,
          responseDetail: true,
          showFullText: true,
          isPublicShare: true
        });
        await sink.publish([{ response: datasetResponse }]);
      }
    );
    const fullTextEmitted = fullTextStream.mock.calls[0]?.[0]?.data;
    expect(fullTextEmitted.quoteList?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(fullTextEmitted.quoteList?.[0]?.metadata).toEqual({ remoteChunkId: 'rc-1' });

    // 3. 工具分享（isOutLink=true, isPlugin=true, isPublicShare=true, responseAllData=false）：命中工具外链出口，保留工具输出字段，但 showFullText=false 时不提前泄露引用与候选、并剥离审核记录
    const toolStream = vi.fn();
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: toolStream
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: createWriter(),
          apiVersion: 'v2',
          responseAllData: false,
          responseDetail: true,
          showFullText: false,
          isOutLink: true,
          isPlugin: true,
          isPublicShare: true
        });
        await sink.publish([
          {
            response: {
              ...datasetResponse,
              pluginOutput: { answer: 'tool-ok' },
              moderationRecords: [
                {
                  stage: ModerationStageEnum.output,
                  verdict: 'pass',
                  actionTaken: ModerationActionEnum.pass,
                  hits: []
                }
              ]
            }
          }
        ]);
      }
    );
    const toolEmitted = toolStream.mock.calls[0]?.[0]?.data;
    expect(toolEmitted.pluginOutput).toEqual({ answer: 'tool-ok' });
    expect(toolEmitted).not.toHaveProperty('quoteList');
    expect(toolEmitted).not.toHaveProperty('retrievalResults');
    expect(toolEmitted).not.toHaveProperty('moderationRecords');

    // 4. 内部有权限完整详情（responseAllData=true, isPublicShare=false）：保留引用但必须剥离内部 externalTargetFingerprint
    const internalStream = vi.fn();
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: internalStream
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: createWriter(),
          apiVersion: 'v2',
          responseAllData: true,
          responseDetail: true,
          isPublicShare: false
        });
        await sink.publish([{ response: datasetResponse }]);
      }
    );
    const internalEmitted = internalStream.mock.calls[0]?.[0]?.data;
    expect(internalEmitted.quoteList?.[0]?.id).toBe('ext-1');
    expect(internalEmitted.quoteList?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(internalEmitted.retrievalResults?.[0]).not.toHaveProperty('externalTargetFingerprint');
  });

  it('emitOnly 跨代备忘回放复用与 publish 相同的出站投影，剥离内部指纹并遵守公开分享与 showFullText 门禁', async () => {
    const externalQuote = {
      id: 'ext-replay-1',
      datasetId: 'ds-1',
      collectionId: 'external:ds-1:doc-1',
      sourceName: 'Replay Guide.md',
      q: 'Sensitive replay chunk',
      a: '',
      chunkIndex: 0,
      score: [],
      isExternalDataset: true,
      remoteDocumentId: 'doc-remote-1',
      canReadExternalSource: true,
      sourceUrl: 'https://internal.example.org/replay-doc',
      externalTargetFingerprint: 'v1:replay-fp',
      metadata: { remoteChunkId: 'rc-replay-1', internalSecret: 'hidden' }
    };
    const preloadedDatasetResponse = {
      id: 'ds-replay-1',
      nodeId: 'dataset-node',
      moduleName: 'Dataset Search',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      runningTime: 0.4,
      pluginOutput: { answer: 'tool-replay' },
      quoteList: [externalQuote],
      retrievalResults: [{ ...externalQuote, id: 'ext-replay-cand' }],
      moderationRecords: [
        {
          stage: ModerationStageEnum.output,
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass,
          hits: []
        }
      ]
    } as ChatHistoryItemResType;

    // 1. 公开普通分享 showCite=true, showFullText=false / undefined：emitOnly 不得提前泄露 quoteList / retrievalResults
    for (const showFullText of [false, undefined] as const) {
      const stream = vi.fn();
      await runWithTestWorkflowContext(
        {
          checkIsStopping: () => false,
          mcpClientMemory: {},
          fileContext: await createTestWorkflowFileContext(),
          workflowStreamResponse: stream
        },
        async () => {
          const sink = createWorkflowEntryNodeResponseSink({
            writer: createWriter(),
            apiVersion: 'v2',
            responseAllData: false,
            responseDetail: true,
            showFullText,
            isPublicShare: true
          });
          sink.emitOnly([preloadedDatasetResponse]);
        }
      );

      expect(stream).toHaveBeenCalledTimes(1);
      const emitted = stream.mock.calls[0]?.[0]?.data;
      expect(emitted).not.toHaveProperty('quoteList');
      expect(emitted).not.toHaveProperty('retrievalResults');
      expect(emitted).not.toHaveProperty('moderationRecords');
    }

    // 2. 公开普通分享 showFullText=true：允许回放白名单引用，但剥离 externalTargetFingerprint 与非白名单 metadata
    const fullTextStream = vi.fn();
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: fullTextStream
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: createWriter(),
          apiVersion: 'v2',
          responseAllData: false,
          responseDetail: true,
          showFullText: true,
          isPublicShare: true
        });
        sink.emitOnly([preloadedDatasetResponse]);
      }
    );
    const fullTextEmitted = fullTextStream.mock.calls[0]?.[0]?.data;
    expect(fullTextEmitted.quoteList?.[0]?.id).toBe('ext-replay-1');
    expect(fullTextEmitted.quoteList?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(fullTextEmitted.quoteList?.[0]?.metadata).toEqual({ remoteChunkId: 'rc-replay-1' });

    // 3. 公开 workflowTool 分享（isOutLink=true, isPlugin=true, isPublicShare=true, responseAllData=false, showFullText=false）：命中工具外链分支，剥离引用、候选、指纹与审核记录
    const publicToolStream = vi.fn();
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: publicToolStream
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: createWriter(),
          apiVersion: 'v2',
          responseAllData: false,
          responseDetail: true,
          showFullText: false,
          isOutLink: true,
          isPlugin: true,
          isPublicShare: true
        });
        sink.emitOnly([preloadedDatasetResponse]);
      }
    );
    const publicToolEmitted = publicToolStream.mock.calls[0]?.[0]?.data;
    expect(publicToolEmitted.pluginOutput).toEqual({ answer: 'tool-replay' });
    expect(publicToolEmitted).not.toHaveProperty('quoteList');
    expect(publicToolEmitted).not.toHaveProperty('retrievalResults');
    expect(publicToolEmitted).not.toHaveProperty('moderationRecords');

    // 4. 已鉴权内部跨代恢复（responseAllData=true, isPublicShare=false）：保留引用但剥离 externalTargetFingerprint
    const internalStream = vi.fn();
    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        workflowStreamResponse: internalStream
      },
      async () => {
        const sink = createWorkflowEntryNodeResponseSink({
          writer: createWriter(),
          apiVersion: 'v2',
          responseAllData: true,
          responseDetail: true,
          isPublicShare: false
        });
        sink.emitOnly([preloadedDatasetResponse]);
      }
    );
    const internalEmitted = internalStream.mock.calls[0]?.[0]?.data;
    expect(internalEmitted.quoteList?.[0]?.id).toBe('ext-replay-1');
    expect(internalEmitted.quoteList?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(internalEmitted.retrievalResults?.[0]).not.toHaveProperty('externalTargetFingerprint');
  });
});
