import { describe, expect, it, vi } from 'vitest';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import {
  getLastAiDataId,
  hasMeaningfulAiOutput,
  mergeResumeCompletedChatRecords,
  settlePendingInterruptSync,
  shouldCheckChatResumeStatus,
  shouldCreateResumeAiPlaceholder,
  shouldAppendResumeInteractive,
  waitForConflictRecoveryRecords
} from '@/components/core/chat/ChatContainer/ChatBox/utils/resume';
import { applyChatStreamEvent } from '@/components/core/chat/ChatContainer/ChatBox/utils/streamValues';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';

const createAiRecord = (override: Partial<ChatSiteItemType>): ChatSiteItemType =>
  ({
    id: 'ai-1',
    dataId: 'ai-1',
    obj: ChatRoleEnum.AI,
    value: [],
    status: ChatStatusEnum.loading,
    ...override
  }) as ChatSiteItemType;

const createHumanRecord = (
  override: Partial<Extract<ChatSiteItemType, { obj: ChatRoleEnum.Human }>>
): ChatSiteItemType =>
  ({
    id: 'human-1',
    dataId: 'human-1',
    obj: ChatRoleEnum.Human,
    value: [],
    status: ChatStatusEnum.finish,
    ...override
  }) as ChatSiteItemType;

const createNodeResponse = (
  override: Partial<ChatHistoryItemResType> & { id: string }
): ChatHistoryItemResType => ({
  nodeId: override.id,
  moduleName: override.id,
  moduleType: FlowNodeTypeEnum.agent,
  ...override
});

describe('shouldCreateResumeAiPlaceholder', () => {
  it('returns true for visible resume stream events', () => {
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.flowNodeResponse)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.answer)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.fastAnswer)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.toolCall)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.toolParams)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.toolResponse)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.interactive)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.plan)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.workflowBuilderVersion)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.workflowDuration)).toBe(true);
    expect(shouldCreateResumeAiPlaceholder(AuxiliaryGenerationEventEnum.status)).toBe(true);
  });

  it('returns false for stream control events that do not create chat content', () => {
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.error)).toBe(false);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.planStatus)).toBe(false);
    expect(shouldCreateResumeAiPlaceholder(SseResponseEventEnum.updateVariables)).toBe(false);
  });
});

describe('shouldCheckChatResumeStatus', () => {
  const validParams = {
    enableAutoResume: true,
    isReady: true,
    isChatRecordsLoaded: true,
    sourceKey: 'app:app-1',
    chatId: 'chat-1',
    isChatting: false,
    isResumeRequestActive: false,
    chatBoxSourceKey: 'app:app-1',
    chatBoxChatId: 'chat-1'
  };

  it('checks server status when the visible chat has no local stream', () => {
    expect(shouldCheckChatResumeStatus(validParams)).toBe(true);
  });

  it.each([
    { enableAutoResume: false },
    { isReady: false },
    { isChatRecordsLoaded: false },
    { sourceKey: undefined },
    { chatId: undefined },
    { isChatting: true },
    { isResumeRequestActive: true },
    { chatBoxSourceKey: 'app:other' },
    { chatBoxChatId: 'chat-other' }
  ])('skips checks for an ineligible local state: %o', (override) => {
    expect(
      shouldCheckChatResumeStatus({
        ...validParams,
        ...override
      })
    ).toBe(false);
  });
});

describe('chat generating conflict recovery', () => {
  it('recovers an already loaded server round even when the rejected send allocated a new ID', async () => {
    const records = [createAiRecord({ dataId: 'active-A', status: ChatStatusEnum.finish })];
    const loadRecords = vi.fn(async () => records);
    await expect(
      waitForConflictRecoveryRecords({
        loadRecords,
        responseChatItemId: 'active-A',
        previousAiDataId: 'active-A',
        canReusePreviousAi: false,
        retryIntervalMs: 0
      })
    ).resolves.toBe(records);
    expect(loadRecords).toHaveBeenCalledOnce();
  });

  it('waits for the exact occupied round instead of accepting a different stale record', async () => {
    const oldRecords = [createAiRecord({ dataId: 'stale-C' })];
    const activeRecords = [createAiRecord({ dataId: 'active-A' })];
    const loadRecords = vi
      .fn()
      .mockResolvedValueOnce(oldRecords)
      .mockResolvedValueOnce(activeRecords);
    await expect(
      waitForConflictRecoveryRecords({
        loadRecords,
        responseChatItemId: 'active-A',
        previousAiDataId: 'another-old-id',
        canReusePreviousAi: true,
        retryIntervalMs: 0
      })
    ).resolves.toBe(activeRecords);
    expect(loadRecords).toHaveBeenCalledTimes(2);
  });

  it('uses the server round id after refreshing records', () => {
    const recoveredRecords = [
      createHumanRecord({ id: 'old-human', dataId: 'old-round' }),
      createAiRecord({ id: 'old-ai', dataId: 'old-round', status: ChatStatusEnum.finish }),
      createHumanRecord({ id: 'active-human', dataId: 'active-round' }),
      createAiRecord({ id: 'active-ai', dataId: 'active-round' })
    ];

    expect(getLastAiDataId(recoveredRecords)).toBe('active-round');
  });

  it('waits until a newly pre-created round becomes visible', async () => {
    const oldRecords = [createAiRecord({ dataId: 'old-round' })];
    const activeRecords = [
      ...oldRecords,
      createHumanRecord({ dataId: 'active-round' }),
      createAiRecord({ dataId: 'active-round' })
    ];
    let calls = 0;

    await expect(
      waitForConflictRecoveryRecords({
        loadRecords: async () => (++calls === 1 ? oldRecords : activeRecords),
        previousAiDataId: 'old-round',
        canReusePreviousAi: false,
        retryIntervalMs: 0
      })
    ).resolves.toEqual(activeRecords);
    expect(calls).toBe(2);
  });

  it('accepts the previous AI id for an interactive continuation', async () => {
    const records = [createAiRecord({ dataId: 'interactive-round' })];

    await expect(
      waitForConflictRecoveryRecords({
        loadRecords: async () => records,
        previousAiDataId: 'interactive-round',
        canReusePreviousAi: true,
        retryIntervalMs: 0
      })
    ).resolves.toEqual(records);
  });

  it('retries a transient record refresh failure', async () => {
    const activeRecords = [createAiRecord({ dataId: 'active-round' })];
    let calls = 0;

    await expect(
      waitForConflictRecoveryRecords({
        loadRecords: async () => {
          if (++calls === 1) throw new Error('Temporary failure');
          return activeRecords;
        },
        previousAiDataId: 'old-round',
        canReusePreviousAi: false,
        retryIntervalMs: 0
      })
    ).resolves.toEqual(activeRecords);
    expect(calls).toBe(2);
  });

  it('stops after the configured attempts when the active round is not visible', async () => {
    const records = [createAiRecord({ dataId: 'old-round' })];
    let calls = 0;

    await expect(
      waitForConflictRecoveryRecords({
        loadRecords: async () => {
          calls++;
          return records;
        },
        previousAiDataId: 'old-round',
        canReusePreviousAi: false,
        maxAttempts: 3,
        retryIntervalMs: 0
      })
    ).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });

  it('does not refresh records after the resume target is aborted', async () => {
    const controller = new AbortController();
    const loadRecords = vi.fn(async () => [createAiRecord({ dataId: 'active-round' })]);
    controller.abort('leave');

    await expect(
      waitForConflictRecoveryRecords({
        loadRecords,
        previousAiDataId: 'old-round',
        canReusePreviousAi: false,
        signal: controller.signal,
        retryIntervalMs: 0
      })
    ).resolves.toBeUndefined();
    expect(loadRecords).not.toHaveBeenCalled();
  });
});

describe('hasMeaningfulAiOutput', () => {
  it('returns false when the record is missing, human, or empty AI placeholder', () => {
    expect(hasMeaningfulAiOutput()).toBe(false);
    expect(
      hasMeaningfulAiOutput({
        id: 'human-1',
        dataId: 'human-1',
        obj: ChatRoleEnum.Human,
        value: [],
        status: ChatStatusEnum.finish
      } as ChatSiteItemType)
    ).toBe(false);
    expect(hasMeaningfulAiOutput(createAiRecord({ value: [] }))).toBe(false);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              text: {
                content: ''
              }
            }
          ]
        })
      )
    ).toBe(false);
  });

  it('returns true for AI records with response data or visible value content', () => {
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          responseData: [{} as any]
        })
      )
    ).toBe(true);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              text: {
                content: 'answer'
              }
            }
          ]
        })
      )
    ).toBe(true);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              reasoning: {
                content: 'reasoning'
              }
            }
          ]
        })
      )
    ).toBe(true);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              tools: [
                {
                  id: 'tool-1',
                  name: 'tool',
                  params: '{}'
                } as any
              ]
            }
          ]
        })
      )
    ).toBe(true);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              skills: [
                {
                  id: 'skill-1',
                  skillName: 'skill',
                  skillAvatar: '',
                  description: '',
                  skillMdPath: '/tmp/skill.md'
                }
              ]
            }
          ]
        })
      )
    ).toBe(true);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              plan: {} as any
            }
          ]
        })
      )
    ).toBe(true);
    expect(
      hasMeaningfulAiOutput(
        createAiRecord({
          value: [
            {
              interactive: {} as any
            }
          ]
        })
      )
    ).toBe(true);
  });
});

describe('mergeResumeCompletedChatRecords', () => {
  it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
    'matches %s by interruptId/toolCallId so pagination cannot copy an earlier answer into the next question',
    (type) => {
      const createInteractive = (id: string, interruptId = `int-${id}`): ClientInteractiveCard => {
        if (type === 'agentAsk') {
          return {
            type,
            interruptId,
            status: 'pending',
            params: {
              toolCallId: id,
              arguments: JSON.stringify({
                reason: '',
                blockerType: 'user_choice',
                questions: [
                  {
                    question: 'Question',
                    options: [
                      { summary: 'A', value: 'A' },
                      { summary: 'B', value: 'B' }
                    ]
                  }
                ]
              })
            }
          };
        }
        return {
          type,
          interruptId,
          status: 'pending',
          params: {
            toolCallId: id,
            arguments: JSON.stringify({
              title: 'Confirm?',
              mermaid: 'flowchart TD; A-->B',
              sections: [{ title: 'Goal', content: 'Build' }]
            })
          }
        };
      };
      const submitted = createInteractive('old-interaction');
      const pending = createInteractive('next-interaction');
      const pendingSame = createInteractive('old-interaction');
      const existingValues = [{ interactive: submitted }];
      expect(shouldAppendResumeInteractive({ existingValues, incomingInteractive: pending })).toBe(
        true
      );
      expect(
        shouldAppendResumeInteractive({ existingValues, incomingInteractive: pendingSame })
      ).toBe(false);

      const current = createAiRecord({ dataId: 'old-ai', value: existingValues });
      const user = createHumanRecord({
        value: [
          {
            text: { content: 'Answer' },
            select:
              type === 'agentAsk'
                ? {
                    type,
                    questions: [{ question: 'Question', value: 'Answer' }]
                  }
                : {
                    type,
                    action: 'confirm'
                  }
          }
        ]
      });
      const completed = createAiRecord({
        dataId: 'next-ai',
        value: [
          {
            interactive: {
              ...pending,
              parentToolCallId: 'parent-call-1'
            }
          }
        ]
      });
      const result = mergeResumeCompletedChatRecords({
        currentRecords: [current, user],
        completedRecords: [user, completed],
        responseChatId: 'next-ai'
      });
      expect(result[0]).toBe(user);
      expect(result[1].value).toEqual(completed.value);

      const sameRound = createAiRecord({ dataId: 'old-ai', value: [{ interactive: pendingSame }] });
      const restored = mergeResumeCompletedChatRecords({
        currentRecords: [current],
        completedRecords: [sameRound],
        responseChatId: 'old-ai'
      });
      expect(restored[0].value).toEqual(existingValues);
    }
  );

  it('merges replayed children into matching completed responseData nodes', () => {
    const completed = createAiRecord({
      dataId: 'response-ai',
      responseData: [
        createNodeResponse({
          id: 'root-response'
        })
      ]
    });
    const current = createAiRecord({
      dataId: 'response-ai',
      responseData: [
        createNodeResponse({
          id: 'root-response',
          childrenResponses: [
            createNodeResponse({
              id: 'child-response',
              parentId: 'root-response'
            })
          ]
        })
      ]
    });

    const result = mergeResumeCompletedChatRecords({
      currentRecords: [current],
      completedRecords: [completed],
      responseChatId: 'response-ai'
    });

    const aiRecord = result[0] as Extract<ChatSiteItemType, { obj: ChatRoleEnum.AI }>;
    expect(aiRecord.responseData?.[0].childrenResponses?.map((item) => item.id)).toEqual([
      'child-response'
    ]);
  });
});

describe('resume interactive compatibility', () => {
  it.each(['userInput', 'workflowBuilderPreview'])(
    'skips invalid replayed %s interactions and accepts a valid replacement',
    (type) => {
      const invalid = { type, params: null };
      const valid: ClientInteractiveCard = {
        type: 'paymentPause',
        interruptId: 'int-pay-1',
        status: 'pending',
        params: {}
      };
      expect(
        Reflect.apply(shouldAppendResumeInteractive, undefined, [
          { existingValues: [], incomingInteractive: invalid }
        ])
      ).toBe(false);
      expect(
        Reflect.apply(shouldAppendResumeInteractive, undefined, [
          {
            existingValues: [{ interactive: invalid }],
            incomingInteractive: valid
          }
        ])
      ).toBe(true);
    }
  );

  it('preserves pending sync IDs across mid-run disconnect and refreshes on reconnect live [DONE]', () => {
    const targetKey = 'app:app-1:chat-1';
    const pendingAttachIds = new Map<string, Set<string>>([[targetKey, new Set(['int-a'])]]);
    const pendingHotIds = new Map<string, Set<string>>();
    const settle = (
      finalStatus: ChatGenerateStatusEnum,
      fromResume: boolean,
      hasAuthoritativeRecords = false
    ) =>
      settlePendingInterruptSync({
        targetKey,
        finalStatus,
        fromResume,
        hasAuthoritativeRecords,
        pendingAttachIds,
        pendingHotIds
      });

    // 首次 attach 断流（generating）仅解锁按钮、保留待同步 ID；非 resume 终态不误清 attach；重连实时流 [DONE] 触发回读并清空
    expect(settle(ChatGenerateStatusEnum.generating, true)).toEqual({
      unlockIds: ['int-a'],
      shouldRefreshRecords: false
    });
    expect(settle(ChatGenerateStatusEnum.done, false)).toEqual({
      unlockIds: [],
      shouldRefreshRecords: false
    });
    expect(pendingAttachIds.get(targetKey)).toEqual(new Set(['int-a']));
    expect(settle(ChatGenerateStatusEnum.done, true)).toEqual({
      unlockIds: ['int-a'],
      shouldRefreshRecords: true
    });
    expect(pendingAttachIds.has(targetKey)).toBe(false);

    // 热提交原流断流后经重连携带权威 completedRecords 收尾：保留至终态后清空且不重复回读
    pendingHotIds.set(targetKey, new Set(['int-hot']));
    expect(settle(ChatGenerateStatusEnum.generating, false)).toEqual({
      unlockIds: ['int-hot'],
      shouldRefreshRecords: false
    });
    expect(pendingHotIds.get(targetKey)).toEqual(new Set(['int-hot']));
    expect(settle(ChatGenerateStatusEnum.done, true, true)).toEqual({
      unlockIds: ['int-hot'],
      shouldRefreshRecords: false
    });
    expect(pendingHotIds.has(targetKey)).toBe(false);
  });

  it('keeps two parallel formal agentAsk(call_0) cards with distinct interruptIds while still deduping provisional call_0 placeholders', () => {
    const mkAsk = (interruptId: string, question: string): ClientInteractiveCard => ({
      type: 'agentAsk',
      interruptId,
      status: 'pending',
      params: {
        toolCallId: 'call_0',
        arguments: JSON.stringify({
          reason: question,
          blockerType: 'user_choice',
          questions: [
            {
              question,
              options: [
                { summary: 'Y', value: 'yes' },
                { summary: 'N', value: 'no' }
              ]
            }
          ]
        })
      }
    });
    const formalA = mkAsk('formal-ask-a', 'Confirm A?');
    const formalB = mkAsk('formal-ask-b', 'Confirm B?');
    const provisional = mkAsk('call_0', 'Confirm A?');

    expect(
      shouldAppendResumeInteractive({
        existingValues: [{ interactive: formalA }],
        incomingInteractive: formalB
      })
    ).toBe(true);
    expect(
      shouldAppendResumeInteractive({
        existingValues: [{ interactive: provisional }],
        incomingInteractive: formalA
      })
    ).toBe(false);

    const afterA = applyChatStreamEvent([], {
      event: SseResponseEventEnum.interactive,
      interactive: formalA
    });
    const afterB = applyChatStreamEvent(afterA, {
      event: SseResponseEventEnum.interactive,
      interactive: formalB
    });
    expect(afterB.map((v) => v.interactive?.interruptId)).toEqual(['formal-ask-a', 'formal-ask-b']);
  });
});
