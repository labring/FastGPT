import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import {
  SystemMigrationProgressInputSchema,
  type SystemMigrationFailedRecord,
  type SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  CHAT_INTERACTIVE_CHECKPOINTS_MIGRATION_ID,
  migrateChatInteractiveCheckpoints
} from '@/migration/tasks/4190/20261210_migrate_chat_interactive_checkpoints';
import {
  commitChatInteractiveBatch,
  prepareChatInteractiveBatch
} from '@/migration/tasks/4190/20261210_migrate_chat_interactive_checkpoints/service';
import { parseChatItemVersion } from '@/migration/tasks/4190/20261210_migrate_chat_interactive_checkpoints/utils';

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));

const oid = () => new Types.ObjectId();
const chatItemCollection = () => connectionMongo.connection.collection('chatitems');

const createMigrationContext = (
  initialCheckpoint?: Record<string, unknown>,
  initialFailures: SystemMigrationFailedRecord[] = []
) => {
  let checkpoint = initialCheckpoint ? structuredClone(initialCheckpoint) : undefined;
  let failures = structuredClone(initialFailures);
  const controller = new AbortController();

  const context: SystemMigrationContext = {
    migrationId: CHAT_INTERACTIVE_CHECKPOINTS_MIGRATION_ID,
    runId: 'test-run-id',
    signal: controller.signal,
    getCheckpoint: vi.fn(async (schema) => (checkpoint ? schema.parse(checkpoint) : undefined)),
    getFailedRecords: vi.fn(async () => structuredClone(failures)),
    reportFailedRecords: vi.fn(async (records) => {
      failures = structuredClone(records);
    }),
    saveCheckpoint: vi.fn(async (next, tx) => {
      const commit = () => {
        checkpoint = structuredClone(next);
      };
      if (tx) tx.afterCommit(commit);
      else commit();
    }),
    reportProgress: vi.fn(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
    }),
    assertActive: vi.fn(async () => undefined),
    fail: vi.fn(async (error: SystemMigrationFailureInput): Promise<never> => {
      if (error.failedRecords) failures = structuredClone(error.failedRecords);
      throw new Error(error.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };

  return {
    context,
    controller,
    getCheckpoint: () => checkpoint,
    getFailures: () => failures
  };
};

const legacyLayer = (entryNodeId: string, extra: Record<string, unknown> = {}) => ({
  entryNodeIds: [entryNodeId],
  memoryEdges: [
    {
      source: 'start',
      target: entryNodeId,
      sourceHandle: 'start-source-right',
      targetHandle: `${entryNodeId}-target-left`,
      status: 'active'
    }
  ],
  nodeOutputs: [{ nodeId: 'start', key: 'userChatInput', value: 'hello' }],
  skipNodeQueue: [],
  ...extra
});

const askArguments = JSON.stringify({
  reason: 'Pick deploy environment',
  blockerType: 'user_choice',
  questions: [
    {
      question: 'Which env?',
      options: [
        { summary: 'prod', value: 'prod' },
        { summary: 'staging', value: 'staging' }
      ]
    }
  ]
});

const previewArguments = JSON.stringify({
  title: 'Create bot',
  mermaid: 'flowchart TD\nA-->B',
  sections: [{ title: 'Steps', content: 'Handle input' }]
});

const selectCard = (
  nodeId: string,
  opts?: {
    description?: string;
    userSelectedVal?: string;
    extra?: Record<string, unknown>;
  }
) => ({
  ...legacyLayer(nodeId, opts?.extra),
  type: 'userSelect',
  params: {
    description: opts?.description ?? 'Choose',
    userSelectOptions: [{ key: 'a', value: 'Option A' }],
    ...(opts?.userSelectedVal ? { userSelectedVal: opts.userSelectedVal } : {})
  }
});

const inputCard = (nodeId: string, params: Record<string, unknown>) => ({
  ...legacyLayer(nodeId),
  type: 'userInput',
  params
});

const askCard = (nodeId: string, toolCallId: string) => ({
  ...legacyLayer(nodeId),
  type: 'agentAsk',
  params: { toolCallId, arguments: askArguments }
});

const makeItem = (
  base: { teamId: Types.ObjectId; tmbId: Types.ObjectId; appId: Types.ObjectId },
  overrides: Record<string, unknown>
) => {
  const doc: Record<string, unknown> = {
    ...base,
    sourceType: ChatSourceTypeEnum.app,
    obj: ChatRoleEnum.AI,
    deleteTime: null,
    __v: 0,
    ...overrides
  };
  if ('__v' in overrides && overrides.__v === undefined) {
    delete doc.__v;
  }
  return doc;
};

beforeEach(async () => {
  await chatItemCollection().deleteMany({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('20261210_migrate_chat_interactive_checkpoints', () => {
  it('compacts legacy interactive cards (including null-prefixed value arrays), prunes legacy memories without creating chat_checkpoints, and stays idempotent on rerun', async () => {
    const scope = { teamId: oid(), tmbId: oid(), appId: oid() };

    await chatItemCollection().insertMany([
      makeItem(scope, {
        chatId: 'chat-select-unanswered',
        dataId: 'ai-select-unanswered',
        __v: null,
        value: [
          null,
          { text: { content: 'adjacent text slot must stay untouched' } },
          {
            interactive: selectCard('select_1', {
              extra: { interactiveId: 'int-sel-1', usageId: 'usage-sel-1' }
            })
          }
        ],
        memories: {
          'workflow-variable-checkpoint/v1': { foo: 'bar' },
          classify_1: { category: 'keep-me' }
        }
      }),
      makeItem(scope, {
        chatId: 'chat-input-tail',
        dataId: 'ai-input-tail',
        value: [
          {
            interactive: inputCard('input_1', {
              description: 'Fill form',
              submitted: false,
              inputForm: [
                {
                  type: FlowNodeInputTypeEnum.input,
                  key: 'name',
                  label: 'Name',
                  required: true,
                  valueType: 'string',
                  maxLength: '',
                  customPdfParse: true
                }
              ]
            })
          }
        ]
      }),
      makeItem(scope, {
        chatId: 'chat-input-answered-by-next',
        dataId: 'ai-input-old',
        value: [
          {
            interactive: inputCard('input_old', {
              description: 'Old form without submitted flag',
              inputForm: [
                { type: FlowNodeInputTypeEnum.input, key: 'k', label: 'K', required: false }
              ]
            })
          }
        ]
      }),
      makeItem(scope, {
        chatId: 'chat-input-answered-by-next',
        dataId: 'human-next-input',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'follow up' } }]
      }),
      makeItem(scope, {
        chatId: 'chat-agent-ask-tail',
        dataId: 'ai-agent-ask-tail',
        __v: undefined,
        value: [{ interactive: askCard('agent_1', 'ask-call-1') }],
        memories: {
          [`${ChatSourceTypeEnum.app}:${String(scope.appId)}:agent_1`]: [
            { obj: ChatRoleEnum.Human, value: [{ text: { content: 'deploy' } }] },
            { obj: ChatRoleEnum.AI, value: [null] }
          ]
        }
      }),
      makeItem(scope, {
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        chatId: 'chat-builder-replied',
        dataId: 'ai-builder-replied',
        value: [
          {
            interactive: {
              type: 'workflowBuilderPreview',
              params: { toolCallId: 'preview-1', arguments: previewArguments }
            }
          }
        ]
      }),
      makeItem(scope, {
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        chatId: 'chat-builder-replied',
        dataId: 'human-builder-reply',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'confirm' } }]
      }),
      makeItem(scope, {
        chatId: 'chat-wrappers-and-corrupted',
        dataId: 'ai-wrappers',
        value: [
          { text: { content: 'keep sibling text' } },
          { interactive: selectCard('sel_done', { userSelectedVal: 'Option A' }) },
          {
            interactive: {
              ...legacyLayer('tool_parent'),
              type: 'toolChildrenInteractive',
              params: { toolCallId: 'parent-tc-1', childrenResponse: selectCard('child_sel') }
            }
          },
          { interactive: null }
        ],
        memories: { 'agentLoopMemory-n1': { step: 1 }, extract_1: { city: 'SH' } }
      }),
      makeItem(scope, {
        chatId: 'chat-loop',
        dataId: 'ai-loop',
        value: [
          {
            interactive: {
              ...legacyLayer('loop_1'),
              type: 'loopRunInteractive',
              params: { iteration: 1, loopHistory: [], childrenResponse: selectCard('inner_sel') }
            }
          }
        ]
      })
    ]);

    const run1 = createMigrationContext();
    expect(await migrateChatInteractiveCheckpoints(run1.context)).toEqual({
      scannedItems: 9,
      shrunkItems: 7,
      prunedMemoryItems: 3
    });
    expect(run1.getFailures()).toEqual([]);
    expect(run1.context.reportFailedRecords).not.toHaveBeenCalled();
    expect(run1.context.reportProgress).toHaveBeenCalledWith({
      key: 'scan',
      status: SystemMigrationStatusEnum.succeeded,
      current: 9
    });
    for (const [progressCall] of vi.mocked(run1.context.reportProgress).mock.calls) {
      expect(progressCall.key).toBe('scan');
      expect(progressCall.total).toBeUndefined();
    }

    for (const chatId of [
      'chat-select-unanswered',
      'chat-input-tail',
      'chat-agent-ask-tail',
      'chat-loop'
    ]) {
      expect(
        await chatCheckpointService.findByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: String(scope.appId),
          chatId
        })
      ).toBeNull();
    }

    // 含 null 元素的 value 数组保持原始下标：index 0 维持 null，index 1 文本槽无错写，index 2 原位瘦身。
    const selectDoc = await chatItemCollection().findOne({ dataId: 'ai-select-unanswered' });
    expect(selectDoc?.value?.[0]).toBeNull();
    expect(selectDoc?.value?.[1]).toEqual({
      text: { content: 'adjacent text slot must stay untouched' }
    });
    expect(selectDoc?.value?.[2]?.interactive).toEqual({
      type: 'userSelect',
      params: { description: 'Choose', userSelectOptions: [{ key: 'a', value: 'Option A' }] },
      interruptId: 'int-sel-1',
      status: 'expired'
    });
    expect(selectDoc?.memories).toEqual({ classify_1: { category: 'keep-me' } });

    const inputTailDoc = await chatItemCollection().findOne({ dataId: 'ai-input-tail' });
    expect(inputTailDoc?.value?.[0]?.interactive).toEqual({
      type: 'userInput',
      params: {
        description: 'Fill form',
        inputForm: [
          { type: FlowNodeInputTypeEnum.input, key: 'name', label: 'Name', required: true }
        ]
      },
      interruptId: 'legacy:ai-input-tail:0',
      status: 'expired'
    });
    expect(
      (await chatItemCollection().findOne({ dataId: 'ai-input-old' }))?.value?.[0]?.interactive
    ).toMatchObject({ type: 'userInput', status: 'submitted' });

    const agentTailDoc = await chatItemCollection().findOne({ dataId: 'ai-agent-ask-tail' });
    expect(agentTailDoc?.value?.[0]?.interactive).toMatchObject({
      type: 'agentAsk',
      interruptId: 'ask-call-1',
      status: 'expired'
    });
    expect(agentTailDoc?.memories).toBeUndefined();

    expect(
      (await chatItemCollection().findOne({ dataId: 'ai-builder-replied' }))?.value?.[0]
        ?.interactive
    ).toMatchObject({
      type: 'workflowBuilderPreview',
      interruptId: 'preview-1',
      status: 'submitted'
    });

    const wrappersDoc = await chatItemCollection().findOne({ dataId: 'ai-wrappers' });
    expect(wrappersDoc?.value?.[0]).toEqual({ text: { content: 'keep sibling text' } });
    expect(wrappersDoc?.value?.[1]?.interactive).toMatchObject({
      type: 'userSelect',
      status: 'submitted'
    });
    expect(wrappersDoc?.value?.[2]?.interactive).toMatchObject({
      type: 'userSelect',
      status: 'expired',
      parentToolCallId: 'parent-tc-1'
    });
    expect(wrappersDoc?.value?.[3]?.interactive).toBeUndefined();
    expect(wrappersDoc?.memories).toEqual({ extract_1: { city: 'SH' } });

    const loopDoc = await chatItemCollection().findOne({ dataId: 'ai-loop' });
    expect(loopDoc?.value?.[0]?.interactive).toMatchObject({
      type: 'userSelect',
      status: 'expired'
    });
    expect(loopDoc?.value?.[0]?.interactive?.memoryEdges).toBeUndefined();

    const run2 = createMigrationContext();
    expect(await migrateChatInteractiveCheckpoints(run2.context)).toEqual({
      scannedItems: 9,
      shrunkItems: 0,
      prunedMemoryItems: 0
    });
  });

  it('handles empty collection, skips redundant nextVisibleItem lookups, and strictly validates __v versions', async () => {
    expect(parseChatItemVersion(undefined)).toBeNull();
    expect(parseChatItemVersion(null)).toBeNull();
    expect(parseChatItemVersion(0)).toBe(0);
    expect(parseChatItemVersion(3)).toBe(3);
    for (const invalid of ['0', -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(() => parseChatItemVersion(invalid)).toThrow('ChatItem __v is invalid');
    }

    const emptyRun = createMigrationContext();
    expect(await migrateChatInteractiveCheckpoints(emptyRun.context)).toEqual({
      scannedItems: 0,
      shrunkItems: 0,
      prunedMemoryItems: 0
    });

    const scope = { teamId: oid(), tmbId: oid(), appId: oid() };
    await chatItemCollection().insertMany([
      makeItem(scope, {
        chatId: 'c1',
        dataId: 'ai-select-only',
        value: [{ interactive: selectCard('s1') }]
      }),
      makeItem(scope, {
        chatId: 'c2',
        dataId: 'ai-payment-only',
        value: [
          {
            interactive: {
              ...legacyLayer('p1'),
              type: 'paymentPause',
              params: { description: null, continue: false }
            }
          }
        ]
      }),
      makeItem(scope, {
        chatId: 'c3',
        dataId: 'ai-input-submitted',
        value: [
          {
            interactive: inputCard('f1', {
              description: 'Done form',
              submitted: true,
              inputForm: [
                { type: FlowNodeInputTypeEnum.input, key: 'k', label: 'K', required: false }
              ]
            })
          }
        ]
      })
    ]);

    const rawDocs = await chatItemCollection().find({}).sort({ _id: 1 }).toArray();
    const findOneSpy = vi.spyOn(chatItemCollection(), 'findOne');
    const prepared = await prepareChatInteractiveBatch(rawDocs);
    expect(findOneSpy).not.toHaveBeenCalled();
    expect(prepared.cardOps).toHaveLength(3);
    expect(prepared.failures.size).toBe(0);
    // 存量 paymentPause description: null 归一为 '' 保留（不 $unset）；落盘 userInput 不双写 params.submitted
    expect(prepared.cardOps[1].update.$unset).toBeUndefined();
    expect(prepared.cardOps[1].update.$set?.['value.0.interactive']).toMatchObject({
      type: 'paymentPause',
      status: 'expired',
      params: { description: '' }
    });
    const migratedForm = prepared.cardOps[2].update.$set?.['value.0.interactive'];
    expect(migratedForm).toMatchObject({
      status: 'submitted',
      params: { description: 'Done form' }
    });
    expect(migratedForm).not.toHaveProperty('params.submitted');
  });

  it('protects concurrently sealed cards via status CAS, preserves concurrent __v memory writes, and rejects invalid __v on conflict re-read', async () => {
    const scope = { teamId: oid(), tmbId: oid(), appId: oid() };
    const cardRaceId = oid();
    const partialMemId = oid();
    const clearAllMemId = oid();

    await chatItemCollection().insertMany([
      makeItem(scope, {
        _id: cardRaceId,
        chatId: 'chat-race',
        dataId: 'ai-race',
        value: [{ interactive: askCard('agent_race', 'ask-race-1') }],
        memories: { 'workflow-variable-checkpoint/v1': { stale: true }, classify_1: { keep: 'v0' } }
      }),
      makeItem(scope, {
        _id: partialMemId,
        chatId: 'chat-partial-mem',
        dataId: 'ai-partial-mem',
        value: [{ text: { content: 'pending 4.19 item' } }],
        memories: { 'workflow-variable-checkpoint/v1': { old: 1 }, classify_1: { category: 'old' } }
      }),
      makeItem(scope, {
        _id: clearAllMemId,
        chatId: 'chat-clear-mem',
        dataId: 'ai-clear-mem',
        __v: undefined,
        value: [{ text: { content: 'legacy item without __v' } }],
        memories: { 'workflow-variable-checkpoint/v1': { old: 2 } }
      })
    ]);

    const initialDocs = await chatItemCollection().find({}).sort({ _id: 1 }).toArray();
    const prepared = await prepareChatInteractiveBatch(initialDocs);

    // 模拟读批后、提交前并发：卡片被定格为 expired，同时在线续跑递增/初始化 __v 写入新记忆。
    await chatItemCollection().updateOne(
      { _id: cardRaceId },
      {
        $set: {
          'value.0.interactive': {
            type: 'agentAsk',
            params: { toolCallId: 'ask-race-1', arguments: askArguments },
            interruptId: 'ask-race-1',
            status: 'expired'
          }
        }
      }
    );
    await chatItemCollection().insertOne(
      makeItem(scope, {
        chatId: 'chat-race',
        dataId: 'human-after-seal',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'new question' } }]
      })
    );
    await chatItemCollection().updateOne(
      { _id: partialMemId },
      {
        $set: {
          memories: {
            'workflow-variable-checkpoint/v1': { old: 1 },
            classify_1: { category: 'updated' },
            extract_1: { city: 'HZ' }
          }
        },
        $inc: { __v: 1 }
      }
    );
    await chatItemCollection().updateOne(
      { _id: clearAllMemId },
      {
        $set: {
          memories: { 'workflow-variable-checkpoint/v1': { old: 2 }, extract_2: { role: 'admin' } },
          __v: 1
        }
      }
    );

    const run = createMigrationContext();
    expect(
      await commitChatInteractiveBatch({
        context: run.context,
        cardOps: prepared.cardOps,
        memoryOps: prepared.memoryOps,
        buildNextCheckpoint: (stats) => ({ ...stats })
      })
    ).toEqual({ shrunkItems: 0, prunedMemoryItems: 3 });

    expect(
      (await chatItemCollection().findOne({ _id: cardRaceId }))?.value?.[0]?.interactive?.status
    ).toBe('expired');
    expect((await chatItemCollection().findOne({ _id: cardRaceId }))?.memories).toEqual({
      classify_1: { keep: 'v0' }
    });
    expect((await chatItemCollection().findOne({ _id: partialMemId }))?.memories).toEqual({
      classify_1: { category: 'updated' },
      extract_1: { city: 'HZ' }
    });
    expect((await chatItemCollection().findOne({ _id: clearAllMemId }))?.memories).toEqual({
      extract_2: { role: 'admin' }
    });

    // 冲突重读若遇到被外部破坏的非数字 __v，应直接抛出版本错误而不是误判为 DbTransactionConflictError。
    const corruptId = oid();
    await chatItemCollection().insertOne(
      makeItem(scope, {
        _id: corruptId,
        chatId: 'chat-corrupt-reread',
        dataId: 'ai-corrupt-reread',
        memories: { 'workflow-variable-checkpoint/v1': { old: 3 } }
      })
    );
    const corruptPrepared = await prepareChatInteractiveBatch(
      await chatItemCollection().find({ _id: corruptId }).toArray()
    );
    await chatItemCollection().updateOne({ _id: corruptId }, { $set: { __v: '1' } });

    const corruptRun = createMigrationContext();
    let caughtError: unknown;
    try {
      await commitChatInteractiveBatch({
        context: corruptRun.context,
        cardOps: corruptPrepared.cardOps,
        memoryOps: corruptPrepared.memoryOps,
        buildNextCheckpoint: (stats) => ({ ...stats })
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError).not.toBeInstanceOf(DbTransactionConflictError);
    expect(caughtError).toMatchObject({ message: 'ChatItem __v is invalid' });
  });

  it('rolls back card writes and checkpoint when aborted between card and memory writes, and reports exact counts on replay', async () => {
    const scope = { teamId: oid(), tmbId: oid(), appId: oid() };
    const docId = oid();
    await chatItemCollection().insertOne(
      makeItem(scope, {
        _id: docId,
        chatId: 'chat-atomic',
        dataId: 'ai-atomic',
        value: [{ interactive: selectCard('sel_atomic') }],
        memories: { 'workflow-variable-checkpoint/v1': { old: true }, classify_1: { ok: 1 } }
      })
    );

    const run1 = createMigrationContext();
    const col = chatItemCollection();
    const originalBulkWrite = col.bulkWrite.bind(col);
    const updateOneSpy = vi.spyOn(col, 'updateOne');
    vi.spyOn(col, 'bulkWrite').mockImplementationOnce(async (...args) => {
      const res = await originalBulkWrite(...args);
      run1.controller.abort(new Error('aborted mid-batch'));
      return res;
    });

    await expect(migrateChatInteractiveCheckpoints(run1.context)).rejects.toThrow(
      'aborted mid-batch'
    );
    expect(updateOneSpy).not.toHaveBeenCalled();
    expect(run1.getCheckpoint()).toMatchObject({
      scanned: 0,
      shrunkItems: 0,
      prunedMemoryItems: 0
    });
    const rolledBack = await col.findOne({ _id: docId });
    expect(rolledBack?.value?.[0]?.interactive?.status).toBeUndefined();
    expect(rolledBack?.memories).toEqual({
      'workflow-variable-checkpoint/v1': { old: true },
      classify_1: { ok: 1 }
    });

    vi.restoreAllMocks();
    const run2 = createMigrationContext(run1.getCheckpoint(), run1.getFailures());
    expect(await migrateChatInteractiveCheckpoints(run2.context)).toEqual({
      scannedItems: 1,
      shrunkItems: 1,
      prunedMemoryItems: 1
    });
    const finalized = await col.findOne({ _id: docId });
    expect(finalized?.value?.[0]?.interactive?.status).toBe('expired');
    expect(finalized?.memories).toEqual({ classify_1: { ok: 1 } });
  });

  it('isolates invalid chatitems (including non-numeric __v) per document without blocking same-batch healthy records, self-heals on retry, and stops on lease loss', async () => {
    const scope = { teamId: oid(), tmbId: oid(), appId: oid() };
    const badDataIdDocId = oid();
    const badScopeDocId = oid();
    const badVersionDocId = oid();
    const healthyDocId = oid();

    await chatItemCollection().insertMany([
      makeItem(scope, {
        _id: badDataIdDocId,
        chatId: 'chat-bad-dataid',
        dataId: '',
        value: [
          null,
          { text: { content: 'retry adjacent text' } },
          { interactive: selectCard('sel_bad') }
        ]
      }),
      makeItem(scope, {
        _id: badScopeDocId,
        chatId: '',
        dataId: 'ai-bad-chatid',
        value: [{ interactive: askCard('ask_bad', 'ask-bad-1') }]
      }),
      makeItem(scope, {
        _id: badVersionDocId,
        chatId: 'chat-bad-version',
        dataId: 'ai-bad-version',
        __v: '0',
        value: [{ interactive: selectCard('sel_bad_ver') }],
        memories: { 'workflow-variable-checkpoint/v1': { old: true }, classify_1: { keep: 'v' } }
      }),
      makeItem(scope, {
        _id: healthyDocId,
        chatId: 'chat-healthy',
        dataId: 'ai-healthy',
        __v: undefined,
        value: [{ interactive: selectCard('sel_ok') }],
        memories: { 'workflow-variable-checkpoint/v1': { old: true }, classify_1: { ok: true } }
      })
    ]);

    const run1 = createMigrationContext();
    let activeChecks = 0;
    vi.mocked(run1.context.assertActive).mockImplementation(async () => {
      activeChecks += 1;
      if (activeChecks === 3) throw new Error('lease lost');
    });
    await expect(migrateChatInteractiveCheckpoints(run1.context)).rejects.toThrow('lease lost');
    expect(run1.getCheckpoint()).toMatchObject({ scanned: 2, shrunkItems: 0, completed: false });
    expect(run1.getFailures()).toEqual([
      expect.objectContaining({ stageKey: 'scan', data: { id: String(badDataIdDocId) } }),
      expect.objectContaining({ stageKey: 'scan', data: { id: String(badScopeDocId) } })
    ]);
    expect(vi.mocked(run1.context.reportFailedRecords).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(run1.context.saveCheckpoint).mock.invocationCallOrder[1]
    );

    // 第 2 批同时包含 __v: "0" 异常记录与缺省 __v 的健康记录：异常记录单条隔离保持原样，同批健康记录正常提交。
    const run2 = createMigrationContext(run1.getCheckpoint(), run1.getFailures());
    await expect(migrateChatInteractiveCheckpoints(run2.context)).rejects.toThrow(
      'Some chatitems failed during interactive history compaction'
    );
    expect(run2.getCheckpoint()).toMatchObject({
      scanned: 4,
      shrunkItems: 1,
      prunedMemoryItems: 1,
      completed: false
    });
    expect(run2.getFailures()).toEqual([
      expect.objectContaining({ stageKey: 'scan', data: { id: String(badDataIdDocId) } }),
      expect.objectContaining({ stageKey: 'scan', data: { id: String(badScopeDocId) } }),
      expect.objectContaining({
        stageKey: 'scan',
        data: { id: String(badVersionDocId) },
        reason: { message: 'ChatItem __v is invalid' }
      })
    ]);
    const untouchedBadVer = await chatItemCollection().findOne({ _id: badVersionDocId });
    expect(untouchedBadVer?.value?.[0]?.interactive?.status).toBeUndefined();
    expect(untouchedBadVer?.memories).toEqual({
      'workflow-variable-checkpoint/v1': { old: true },
      classify_1: { keep: 'v' }
    });
    const healthyCommitted = await chatItemCollection().findOne({ _id: healthyDocId });
    expect(healthyCommitted?.value?.[0]?.interactive?.status).toBe('expired');
    expect(healthyCommitted?.memories).toEqual({ classify_1: { ok: true } });

    await chatItemCollection().insertOne(
      makeItem(scope, {
        chatId: 'chat-after-end',
        dataId: 'ai-after-end',
        value: [{ text: { content: 'new' } }]
      })
    );
    await chatItemCollection().updateOne(
      { _id: badDataIdDocId },
      { $set: { dataId: 'ai-fixed-dataid' } }
    );
    await chatItemCollection().updateOne(
      { _id: badScopeDocId },
      { $set: { chatId: 'chat-fixed-scope' } }
    );
    await chatItemCollection().updateOne({ _id: badVersionDocId }, { $set: { __v: 0 } });

    const run3 = createMigrationContext(run2.getCheckpoint(), run2.getFailures());
    expect(await migrateChatInteractiveCheckpoints(run3.context)).toEqual({
      scannedItems: 4,
      shrunkItems: 4,
      prunedMemoryItems: 2
    });
    expect(vi.mocked(run3.context.saveCheckpoint).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(run3.context.reportFailedRecords).mock.invocationCallOrder[0]
    );
    expect(run3.getFailures()).toEqual([]);

    const repairedNullDoc = await chatItemCollection().findOne({ _id: badDataIdDocId });
    expect(repairedNullDoc?.value?.[0]).toBeNull();
    expect(repairedNullDoc?.value?.[1]).toEqual({ text: { content: 'retry adjacent text' } });
    expect(repairedNullDoc?.value?.[2]?.interactive?.status).toBe('expired');
    expect(
      (await chatItemCollection().findOne({ _id: badScopeDocId }))?.value?.[0]?.interactive?.status
    ).toBe('expired');
    const repairedVerDoc = await chatItemCollection().findOne({ _id: badVersionDocId });
    expect(repairedVerDoc?.value?.[0]?.interactive?.status).toBe('expired');
    expect(repairedVerDoc?.memories).toEqual({ classify_1: { keep: 'v' } });
  });
});
