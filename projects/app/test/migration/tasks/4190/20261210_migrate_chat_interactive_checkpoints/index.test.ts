import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));

const CHAT_COLLECTION_NAME = 'chats';
const CHAT_ITEM_COLLECTION_NAME = 'chatitems';
const oid = () => new Types.ObjectId();
const chatCollection = () => connectionMongo.connection.collection(CHAT_COLLECTION_NAME);
const chatItemCollection = () => connectionMongo.connection.collection(CHAT_ITEM_COLLECTION_NAME);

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
    saveCheckpoint: vi.fn(async (next) => {
      checkpoint = structuredClone(next);
    }),
    reportProgress: vi.fn(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
    }),
    assertActive: vi.fn(async () => undefined),
    fail: vi.fn(async (error: SystemMigrationFailureInput): Promise<never> => {
      if (error.failedRecords) {
        failures = structuredClone(error.failedRecords);
      }
      throw new Error(error.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };

  return {
    context,
    getCheckpoint: () => checkpoint,
    getFailures: () => failures
  };
};

const createLegacyLayerFields = (entryNodeId: string, extra: Record<string, unknown> = {}) => ({
  entryNodeIds: [entryNodeId],
  memoryEdges: [
    {
      source: 'start',
      target: entryNodeId,
      sourceHandle: 'start-source-right',
      targetHandle: `${entryNodeId}-target-left`,
      status: 'active'
    },
    {
      source: entryNodeId,
      target: 'end',
      sourceHandle: `${entryNodeId}-source-right`,
      targetHandle: 'end-target-left',
      status: 'waiting'
    }
  ],
  nodeOutputs: [{ nodeId: 'start', key: 'userChatInput', value: 'hello' }],
  skipNodeQueue: [],
  ...extra
});

const insertChat = async ({
  teamId,
  tmbId,
  appId,
  chatId,
  sourceType = ChatSourceTypeEnum.app,
  deleteTime = null
}: {
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  appId: Types.ObjectId;
  chatId: string;
  sourceType?: ChatSourceTypeEnum;
  deleteTime?: Date | null;
}) => {
  await chatCollection().insertOne({
    teamId,
    tmbId,
    appId,
    sourceType,
    chatId,
    title: chatId,
    deleteTime,
    createTime: new Date(),
    updateTime: new Date()
  });
};

beforeEach(async () => {
  await chatItemCollection().deleteMany({});
  await chatCollection().deleteMany({});
  await chatCheckpointService.deleteBySource({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: '000000000000000000000000'
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('20261210_migrate_chat_interactive_checkpoints', () => {
  it('migrates active 4.18 tail checkpoints into chat_checkpoints across interactive types and keeps rerun idempotent', async () => {
    const teamId = oid();
    const tmbId = oid();
    const appId = oid();
    const chats = [
      { chatId: 'chat-select', sourceType: ChatSourceTypeEnum.app },
      { chatId: 'chat-input', sourceType: ChatSourceTypeEnum.app },
      { chatId: 'chat-payment', sourceType: ChatSourceTypeEnum.app },
      { chatId: 'chat-agent-ask', sourceType: ChatSourceTypeEnum.app },
      { chatId: 'chat-loop', sourceType: ChatSourceTypeEnum.app },
      { chatId: 'chat-builder', sourceType: ChatSourceTypeEnum.workflowBuilder },
      { chatId: 'chat-helper', sourceType: ChatSourceTypeEnum.chatAgentHelper }
    ];
    for (const c of chats) {
      await insertChat({ teamId, tmbId, appId, chatId: c.chatId, sourceType: c.sourceType });
    }

    await chatItemCollection().insertMany([
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-select',
        dataId: 'ai-select',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('select_1', {
                interactiveId: 'int-sel-1',
                usageId: 'usage-sel-1'
              }),
              type: 'userSelect',
              params: {
                description: 'Choose',
                userSelectOptions: [{ key: 'a', value: 'Option A' }]
              }
            }
          }
        ],
        memories: {
          'workflow-variable-checkpoint/v1': { foo: 'bar' },
          classify_1: { category: 'keep-me' }
        }
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-input',
        dataId: 'ai-input',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('input_1'),
              type: 'userInput',
              params: {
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
              }
            }
          }
        ]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-payment',
        dataId: 'ai-payment',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('pay_1'),
              type: 'paymentPause',
              params: { description: 'Insufficient balance', continue: false }
            }
          }
        ]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-agent-ask',
        dataId: 'ai-agent-ask',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('agent_1'),
              type: 'agentAsk',
              params: {
                toolCallId: 'ask-call-1',
                arguments: JSON.stringify({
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
                })
              }
            }
          }
        ],
        memories: {
          [`${ChatSourceTypeEnum.app}:${String(appId)}:agent_1`]: [
            { obj: ChatRoleEnum.Human, value: [{ text: { content: 'deploy' } }] },
            {
              obj: ChatRoleEnum.AI,
              value: [
                {
                  interactive: {
                    type: 'agentAsk',
                    params: {
                      toolCallId: 'ask-call-1',
                      arguments: JSON.stringify({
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
                      })
                    }
                  }
                }
              ]
            }
          ]
        }
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-loop',
        dataId: 'ai-loop',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('loop_1'),
              type: 'loopRunInteractive',
              params: {
                iteration: 1,
                loopHistory: [],
                childrenResponse: {
                  ...createLegacyLayerFields('inner_sel'),
                  type: 'userSelect',
                  params: {
                    description: 'Inner choice',
                    userSelectOptions: [{ key: 'y', value: 'Yes' }]
                  }
                }
              }
            }
          }
        ]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        chatId: 'chat-builder',
        dataId: 'ai-builder',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              type: 'workflowBuilderPreview',
              params: {
                toolCallId: 'preview-1',
                arguments: JSON.stringify({
                  title: 'Create bot',
                  mermaid: 'flowchart TD\nA-->B',
                  sections: [{ title: 'Steps', content: 'Handle input' }]
                })
              }
            }
          }
        ]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        chatId: 'chat-helper',
        dataId: 'ai-helper',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              type: 'agentAsk',
              params: {
                toolCallId: 'helper-ask-1',
                arguments: JSON.stringify({
                  reason: 'Need confirmation',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Confirm?',
                      options: [
                        { summary: 'Yes', value: 'yes' },
                        { summary: 'No', value: 'no' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ]
      }
    ]);

    const run1 = createMigrationContext();
    const res1 = await migrateChatInteractiveCheckpoints(run1.context);
    expect(res1).toMatchObject({
      scannedItems: 7,
      migratedCheckpoints: 7,
      expiredTails: 0,
      shrunkItems: 7,
      prunedMemoryItems: 2
    });
    expect(run1.getFailures()).toEqual([]);

    // 校验 chat_checkpoints 可被运行时服务正常解析，且 ChatItem 已瘦身为纯展示卡片
    const selectResolved = await chatCheckpointService.resolveForResume({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(appId),
      chatId: 'chat-select',
      interruptId: 'int-sel-1'
    });
    expect(selectResolved).toMatchObject({
      kind: 'resume',
      checkpoint: { aiChatItemDataId: 'ai-select', usageId: 'usage-sel-1' },
      answeringInterrupt: { interruptId: 'int-sel-1', sourceNodeId: 'select_1' }
    });

    const selectDoc = await chatItemCollection().findOne({ chatId: 'chat-select' });
    expect(selectDoc?.value?.[0]?.interactive).toEqual({
      type: 'userSelect',
      params: { description: 'Choose', userSelectOptions: [{ key: 'a', value: 'Option A' }] },
      interruptId: 'int-sel-1',
      status: 'pending'
    });
    expect(selectDoc?.memories).toEqual({ classify_1: { category: 'keep-me' } });

    const inputDoc = await chatItemCollection().findOne({ chatId: 'chat-input' });
    expect(inputDoc?.value?.[0]?.interactive).toMatchObject({
      type: 'userInput',
      status: 'pending',
      params: {
        description: 'Fill form',
        inputForm: [{ key: 'name', label: 'Name', required: true }]
      }
    });
    expect(inputDoc?.value?.[0]?.interactive?.params?.submitted).toBeUndefined();
    expect(inputDoc?.value?.[0]?.interactive?.params?.inputForm?.[0]?.valueType).toBeUndefined();
    expect(inputDoc?.value?.[0]?.interactive?.params?.inputForm?.[0]?.maxLength).toBeUndefined();

    const agentCp = await chatCheckpointService.findByChat({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(appId),
      chatId: 'chat-agent-ask'
    });
    expect(agentCp?.scopes['root/agent_1']?.nodeState).toMatchObject({ pauseReason: 'agentAsk' });
    const agentDoc = await chatItemCollection().findOne({ chatId: 'chat-agent-ask' });
    expect(agentDoc?.memories).toBeUndefined();

    const loopCp = await chatCheckpointService.findByChat({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: String(appId),
      chatId: 'chat-loop'
    });
    expect(loopCp?.pendingInterrupts[0]).toMatchObject({
      rootEntryNodeId: 'loop_1',
      sourceNodeId: 'inner_sel'
    });
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        sourceId: String(appId),
        chatId: 'chat-builder'
      })
    ).toMatchObject({ aiChatItemDataId: 'ai-builder' });
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        sourceId: String(appId),
        chatId: 'chat-helper'
      })
    ).toMatchObject({ aiChatItemDataId: 'ai-helper' });

    // 二次重跑完全幂等，不重复写入
    const run2 = createMigrationContext();
    const res2 = await migrateChatInteractiveCheckpoints(run2.context);
    expect(res2).toMatchObject({
      scannedItems: 7,
      migratedCheckpoints: 0,
      expiredTails: 0,
      shrunkItems: 0,
      prunedMemoryItems: 0
    });
  });

  it('shrinks historical cards, expires non-recoverable wrappers and soft-deleted chats, and preserves parentToolCallId', async () => {
    const teamId = oid();
    const tmbId = oid();
    const appId = oid();
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-history' });
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-tool-wrap' });
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-deleted', deleteTime: new Date() });
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-soft-deleted-item' });

    await chatItemCollection().insertMany([
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-history',
        dataId: 'ai-old',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          { text: { content: 'keep sibling text' } },
          {
            interactive: {
              ...createLegacyLayerFields('sel_old'),
              type: 'userSelect',
              params: {
                description: 'Old select',
                userSelectOptions: [{ key: 'a', value: 'A' }],
                userSelectedVal: 'A'
              }
            }
          },
          { interactive: null }
        ],
        memories: { 'agentLoopMemory-n1': { step: 1 }, extract_1: { city: 'SH' } }
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-history',
        dataId: 'human-next',
        obj: ChatRoleEnum.Human,
        deleteTime: null,
        value: [{ text: { content: 'next turn' } }]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-tool-wrap',
        dataId: 'ai-tool-wrap',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('tool_parent'),
              type: 'toolChildrenInteractive',
              params: {
                toolCallId: 'parent-tc-1',
                childrenResponse: {
                  ...createLegacyLayerFields('child_sel'),
                  type: 'userSelect',
                  params: {
                    description: 'Child choice',
                    userSelectOptions: [{ key: 'x', value: 'X' }]
                  }
                }
              }
            }
          }
        ]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-deleted',
        dataId: 'ai-del-chat',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('sel_del'),
              type: 'userSelect',
              params: {
                description: 'Deleted chat select',
                userSelectOptions: [{ key: 'a', value: 'A' }]
              }
            }
          }
        ]
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-soft-deleted-item',
        dataId: 'ai-del-item',
        obj: ChatRoleEnum.AI,
        deleteTime: new Date(),
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('form_del'),
              type: 'userInput',
              params: {
                description: 'Soft-deleted unanswered form',
                inputForm: [
                  { type: FlowNodeInputTypeEnum.input, key: 'k', label: 'K', required: false }
                ]
              }
            }
          }
        ]
      }
    ]);

    const run = createMigrationContext();
    const res = await migrateChatInteractiveCheckpoints(run.context);
    expect(res).toMatchObject({
      migratedCheckpoints: 0,
      expiredTails: 3,
      shrunkItems: 4,
      prunedMemoryItems: 1
    });

    const oldDoc = await chatItemCollection().findOne({
      chatId: 'chat-history',
      dataId: 'ai-old'
    });
    expect(oldDoc?.value?.[0]).toEqual({ text: { content: 'keep sibling text' } });
    expect(oldDoc?.value?.[1]?.interactive).toMatchObject({
      type: 'userSelect',
      status: 'submitted'
    });
    expect(oldDoc?.value?.[1]?.interactive?.memoryEdges).toBeUndefined();
    expect(oldDoc?.value?.[2]?.interactive).toBeUndefined();
    expect(oldDoc?.memories).toEqual({ extract_1: { city: 'SH' } });

    const wrapDoc = await chatItemCollection().findOne({ chatId: 'chat-tool-wrap' });
    expect(wrapDoc?.value?.[0]?.interactive).toMatchObject({
      type: 'userSelect',
      status: 'expired',
      parentToolCallId: 'parent-tc-1'
    });
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(appId),
        chatId: 'chat-deleted'
      })
    ).toBeNull();
    const softDeletedDoc = await chatItemCollection().findOne({
      chatId: 'chat-soft-deleted-item'
    });
    expect(softDeletedDoc?.value?.[0]?.interactive).toMatchObject({
      type: 'userInput',
      status: 'expired'
    });
  });

  it('isolates corrupted agent transcript memories per document (both scoped and legacy prefix keys) without deleting originals and self-heals after repair', async () => {
    const teamId = oid();
    const tmbId = oid();
    const appId = oid();
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-corrupt-scoped' });
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-corrupt-legacy-key' });
    await insertChat({ teamId, tmbId, appId, chatId: 'chat-healthy' });

    const badScopedId = oid();
    const badLegacyKeyId = oid();
    const corruptedTranscript = [{ obj: ChatRoleEnum.AI, value: [null] }];
    await chatItemCollection().insertMany([
      {
        _id: badScopedId,
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-corrupt-scoped',
        dataId: 'ai-corrupt-scoped',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [{ text: { content: 'corrupt memory' } }],
        memories: {
          [`${ChatSourceTypeEnum.app}:${String(appId)}:agent_1`]: corruptedTranscript
        }
      },
      {
        _id: badLegacyKeyId,
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-corrupt-legacy-key',
        dataId: 'ai-corrupt-legacy-key',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('agent_1'),
              type: 'agentAsk',
              params: {
                toolCallId: 'ask-corrupt-1',
                arguments: JSON.stringify({
                  reason: 'Confirm',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Proceed?',
                      options: [
                        { summary: 'Yes', value: 'yes' },
                        { summary: 'No', value: 'no' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ],
        memories: {
          'agentLoopMemory-agent_1': corruptedTranscript
        }
      },
      {
        teamId,
        tmbId,
        appId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: 'chat-healthy',
        dataId: 'ai-healthy',
        obj: ChatRoleEnum.AI,
        deleteTime: null,
        value: [
          {
            interactive: {
              ...createLegacyLayerFields('sel_ok'),
              type: 'userSelect',
              params: {
                description: 'Healthy',
                userSelectOptions: [{ key: 'a', value: 'A' }]
              }
            }
          }
        ]
      }
    ]);

    const run1 = createMigrationContext();
    await expect(migrateChatInteractiveCheckpoints(run1.context)).rejects.toThrow(
      'Some chatitems failed during interactive checkpoint migration'
    );
    expect(run1.getFailures()).toEqual([
      expect.objectContaining({ stageKey: 'scan', data: { id: String(badScopedId) } }),
      expect.objectContaining({ stageKey: 'scan', data: { id: String(badLegacyKeyId) } })
    ]);
    // 损坏的旧前缀活跃 Ask 原件完整保留（未静默删 memories 或过期覆盖）
    const untouchedLegacy = await chatItemCollection().findOne({ _id: badLegacyKeyId });
    expect(untouchedLegacy?.memories).toEqual({ 'agentLoopMemory-agent_1': corruptedTranscript });
    expect(untouchedLegacy?.value?.[0]?.interactive?.status).toBeUndefined();
    // 同批次健康文档未被损坏记忆阻断，已成功迁入 chat_checkpoints
    expect(
      await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(appId),
        chatId: 'chat-healthy'
      })
    ).toMatchObject({ aiChatItemDataId: 'ai-healthy' });

    // 修复两条损坏文档后按原 checkpoint + failedRecords 重跑自愈并通过校验
    await chatItemCollection().updateMany(
      { _id: { $in: [badScopedId, badLegacyKeyId] } },
      { $unset: { memories: '' } }
    );
    const run2 = createMigrationContext(run1.getCheckpoint(), run1.getFailures());
    const res2 = await migrateChatInteractiveCheckpoints(run2.context);
    expect(res2.migratedCheckpoints).toBe(1);
    expect(run2.getFailures()).toEqual([]);
    expect(run2.context.reportProgress).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'validation', status: SystemMigrationStatusEnum.succeeded })
    );
  });
});
