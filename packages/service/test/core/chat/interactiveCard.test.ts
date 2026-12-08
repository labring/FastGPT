import { describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  buildClientInteractiveCardFromInterrupt,
  normalizeChatItemsInteractive,
  reconcilePendingInteractiveCards,
  toClientInteractiveCard
} from '@fastgpt/service/core/chat/interactiveCard';

const askArguments = JSON.stringify({
  reason: 'Need clarification',
  blockerType: 'user_choice',
  questions: [
    {
      question: 'Which env?',
      options: [
        { summary: 'Prod', value: 'prod' },
        { summary: 'Staging', value: 'staging' }
      ]
    }
  ]
});

describe('buildClientInteractiveCardFromInterrupt', () => {
  it('produces flat top-level type/params card and only sets pendingInterruptCount when > 1', () => {
    const entry = {
      interruptId: 'int-1',
      scopePath: 'root/select1',
      continuationMode: 'submit' as const,
      priority: 1 as const,
      rootEntryNodeId: 'select1',
      sourceNodeId: 'select1',
      parentToolCallId: 'tool-parent-1',
      prompt: {
        type: 'userSelect' as const,
        params: {
          description: 'Pick',
          userSelectOptions: [{ key: 'a', value: 'A' }]
        }
      }
    };

    const single = buildClientInteractiveCardFromInterrupt({ entry, pendingInterruptCount: 1 });
    expect(single).toEqual({
      type: 'userSelect',
      params: entry.prompt.params,
      interruptId: 'int-1',
      continuationMode: 'submit',
      status: 'pending',
      sourceNodeId: 'select1',
      parentToolCallId: 'tool-parent-1'
    });
    expect('pendingInterruptCount' in single).toBe(false);

    const queued = buildClientInteractiveCardFromInterrupt({ entry, pendingInterruptCount: 3 });
    expect(queued.pendingInterruptCount).toBe(3);
  });
});

describe('toClientInteractiveCard', () => {
  it('passes through new flat ClientInteractiveCard while stripping any stray runtime fields and normalizing legacy userInput items', () => {
    const raw = {
      type: 'userInput',
      params: {
        description: null,
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.numberInput,
            key: 'count',
            label: 'Count',
            required: false,
            min: '',
            max: 0
          }
        ],
        submitted: true
      },
      interruptId: 'int-new-1',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'form-node-1',
      // 模拟历史/异常残留字段，必须被剥离
      entryNodeIds: ['secret-node'],
      memoryEdges: [{ source: 'a', target: 'b' }],
      nodeOutputs: [{ nodeId: 'http1', key: 'res', value: 'secret-token' }]
    };

    const card = toClientInteractiveCard(raw);
    expect(card).toEqual({
      type: 'userInput',
      params: {
        description: '',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.numberInput,
            key: 'count',
            label: 'Count',
            required: false,
            min: undefined,
            max: 0,
            valueType: WorkflowIOValueTypeEnum.number
          }
        ],
        submitted: true
      },
      interruptId: 'int-new-1',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'form-node-1'
    });
    expect(card).not.toHaveProperty('entryNodeIds');
    expect(card).not.toHaveProperty('memoryEdges');
    expect(card).not.toHaveProperty('nodeOutputs');
    // 不原地修改输入对象
    expect(raw.params.inputForm[0].min).toBe('');
  });

  it('unwraps multi-layer legacy loopRun -> toolChildren -> children -> userInput, extracts parentToolCallId/sourceNodeId, and strips all runtime state', () => {
    const legacyNested = {
      type: 'loopRunInteractive',
      entryNodeIds: ['loop1'],
      memoryEdges: [],
      nodeOutputs: [{ nodeId: 'secret', key: 'pw', value: '123456' }],
      params: {
        iteration: 2,
        loopHistory: [{ idx: 0 }],
        childrenResponse: {
          type: 'toolChildrenInteractive',
          entryNodeIds: ['agent1'],
          memoryEdges: [],
          nodeOutputs: [],
          params: {
            toolParams: { toolCallId: 'call-parent-99' },
            childrenResponse: {
              type: 'childrenInteractive',
              entryNodeIds: ['app1'],
              memoryEdges: [],
              nodeOutputs: [],
              params: {
                childrenResponse: {
                  type: 'userInput',
                  interactiveId: 'legacy-int-77',
                  entryNodeIds: ['inner-form-node'],
                  memoryEdges: [{ source: 's', target: 't', status: 'active' }],
                  nodeOutputs: [{ nodeId: 'inner', key: 'k', value: 'v' }],
                  params: {
                    description: 'Fill details',
                    inputForm: [
                      {
                        type: FlowNodeInputTypeEnum.input,
                        key: 'name',
                        label: 'Name',
                        required: true,
                        maxLength: null
                      }
                    ],
                    submitted: true
                  }
                }
              }
            }
          }
        }
      }
    };

    const card = toClientInteractiveCard(legacyNested, {
      chatItemDataId: 'ai-9',
      valueIndex: 1,
      isTailItem: true
    });

    expect(card).toEqual({
      type: 'userInput',
      params: {
        description: 'Fill details',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'name',
            label: 'Name',
            required: true,
            maxLength: undefined,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ],
        submitted: true
      },
      interruptId: 'legacy-int-77',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'inner-form-node',
      parentToolCallId: 'call-parent-99'
    });
    expect(card).not.toHaveProperty('nodeOutputs');
    expect(card).not.toHaveProperty('loopHistory');
    expect(card).not.toHaveProperty('childrenResponse');
  });

  it('drops malformed toolChildrenInteractive missing toolCallId and guards cyclic childrenResponse without throwing', () => {
    const malformed = {
      type: 'toolChildrenInteractive',
      entryNodeIds: ['agent1'],
      memoryEdges: [],
      nodeOutputs: [],
      params: {
        childrenResponse: {
          type: 'agentAsk',
          entryNodeIds: ['childAgent'],
          memoryEdges: [],
          nodeOutputs: [],
          params: {
            toolCallId: 'ask-inner',
            arguments: askArguments
          }
        }
      }
    };
    const cyclic: Record<string, unknown> = {
      type: 'childrenInteractive',
      params: {}
    };
    (cyclic.params as Record<string, unknown>).childrenResponse = cyclic;

    expect(toClientInteractiveCard(malformed)).toBeUndefined();
    expect(toClientInteractiveCard(cyclic)).toBeUndefined();
  });

  it('projects historical status accurately for legacy userSelect, pre-submitted userInput, paymentPause, and agentAsk', () => {
    // 1. Legacy userSelect: answered -> submitted, unanswered -> expired
    expect(
      toClientInteractiveCard(
        {
          type: 'userSelect',
          entryNodeIds: ['s1'],
          memoryEdges: [],
          nodeOutputs: [],
          params: {
            description: '',
            userSelectOptions: [{ key: 'a', value: 'A' }],
            userSelectedVal: 'A'
          }
        },
        { chatItemDataId: 'ai-1', valueIndex: 0 }
      )
    ).toMatchObject({
      interruptId: 'legacy:ai-1:0',
      status: 'submitted',
      sourceNodeId: 's1'
    });

    expect(
      toClientInteractiveCard(
        {
          type: 'userSelect',
          entryNodeIds: ['s1'],
          memoryEdges: [],
          nodeOutputs: [],
          params: { description: '', userSelectOptions: [{ key: 'a', value: 'A' }] }
        },
        { chatItemDataId: 'ai-1', valueIndex: 0 }
      )?.status
    ).toBe('expired');

    // 2. Legacy pre-submitted userInput: non-tail or hasMoreNext -> submitted, tail -> expired
    const legacyPreSubmittedForm = {
      type: 'userInput',
      entryNodeIds: ['f1'],
      memoryEdges: [],
      nodeOutputs: [],
      params: { description: '', inputForm: [] }
    };
    expect(toClientInteractiveCard(legacyPreSubmittedForm, { isTailItem: false })?.status).toBe(
      'submitted'
    );
    expect(
      toClientInteractiveCard(legacyPreSubmittedForm, { isTailItem: true, hasMoreNext: true })
        ?.status
    ).toBe('submitted');
    expect(
      toClientInteractiveCard(legacyPreSubmittedForm, { isTailItem: true, hasMoreNext: false })
        ?.status
    ).toBe('expired');

    // 3. Legacy agentAsk: hasFollowingHuman or hasMoreNext -> submitted, else -> expired
    const legacyAsk = {
      type: 'agentAsk',
      entryNodeIds: ['a1'],
      memoryEdges: [],
      nodeOutputs: [],
      params: { toolCallId: 'ask-call-1', arguments: askArguments }
    };
    expect(toClientInteractiveCard(legacyAsk, { hasFollowingHuman: true })).toMatchObject({
      interruptId: 'ask-call-1',
      continuationMode: 'query',
      status: 'submitted'
    });
    expect(
      toClientInteractiveCard(legacyAsk, { hasFollowingHuman: false, hasMoreNext: false })?.status
    ).toBe('expired');
  });
});

describe('normalizeChatItemsInteractive & reconcilePendingInteractiveCards', () => {
  it('treats earlier interactive values in the same tail AI item as non-tail for pre-submitted legacy forms', () => {
    const histories = [
      {
        dataId: 'ai-multi',
        obj: ChatRoleEnum.AI as const,
        value: [
          {
            interactive: {
              type: 'userInput',
              entryNodeIds: ['form1'],
              memoryEdges: [],
              nodeOutputs: [],
              params: { description: 'Round 1', inputForm: [] }
            }
          },
          {
            interactive: {
              type: 'userInput',
              entryNodeIds: ['form2'],
              memoryEdges: [],
              nodeOutputs: [],
              params: { description: 'Round 2', inputForm: [] }
            }
          }
        ]
      }
    ];

    const normalized = normalizeChatItemsInteractive({ histories, hasMoreNext: false });
    const aiValues = normalized[0].obj === ChatRoleEnum.AI ? normalized[0].value : [];
    expect(aiValues[0].interactive?.status).toBe('submitted');
    expect(aiValues[1].interactive?.status).toBe('expired');
  });

  it('skips DB lookup when page has no pending cards or when hasMoreNext=true, and reconciles tail pending cards authoritatively', async () => {
    const loadActiveCheckpoint = vi.fn().mockResolvedValue(null);

    // 1. 无 pending 卡片：零查询
    const noPendingHistories: ChatItemMiniType[] = [
      {
        dataId: 'ai-done',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'All done' } }]
      }
    ];
    await reconcilePendingInteractiveCards({
      histories: noPendingHistories,
      hasMoreNext: false,
      loadActiveCheckpoint
    });
    expect(loadActiveCheckpoint).not.toHaveBeenCalled();

    const queryPendingCard: ClientInteractiveCard = {
      type: 'agentAsk',
      params: { toolCallId: 'ask-1', arguments: askArguments },
      interruptId: 'int-ask-1',
      continuationMode: 'query',
      status: 'pending'
    };
    const submitPendingCard: ClientInteractiveCard = {
      type: 'userSelect',
      params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] },
      interruptId: 'int-sel-1',
      continuationMode: 'submit',
      status: 'pending'
    };

    // 2. 非尾页（hasMoreNext=true）：零查询，query -> submitted，submit -> expired
    const nonTailRes = await reconcilePendingInteractiveCards({
      histories: [
        { dataId: 'ai-1', obj: ChatRoleEnum.AI, value: [{ interactive: queryPendingCard }] },
        { dataId: 'ai-2', obj: ChatRoleEnum.AI, value: [{ interactive: submitPendingCard }] }
      ],
      hasMoreNext: true,
      loadActiveCheckpoint
    });
    expect(loadActiveCheckpoint).not.toHaveBeenCalled();
    expect(
      nonTailRes[0].obj === ChatRoleEnum.AI && nonTailRes[0].value[0].interactive?.status
    ).toBe('submitted');
    expect(
      nonTailRes[1].obj === ChatRoleEnum.AI && nonTailRes[1].value[0].interactive?.status
    ).toBe('expired');

    // 3. 尾页（!hasMoreNext）且断点已过期/被消费：只查 1 次，query+Human -> submitted，未回答 submit -> expired
    const tailExpiredRes = await reconcilePendingInteractiveCards({
      histories: [
        { dataId: 'ai-ask', obj: ChatRoleEnum.AI, value: [{ interactive: queryPendingCard }] },
        { dataId: 'human-1', obj: ChatRoleEnum.Human, value: [{ text: { content: 'Prod' } }] },
        { dataId: 'ai-sel', obj: ChatRoleEnum.AI, value: [{ interactive: submitPendingCard }] }
      ],
      hasMoreNext: false,
      loadActiveCheckpoint
    });
    expect(loadActiveCheckpoint).toHaveBeenCalledTimes(1);
    expect(
      tailExpiredRes[0].obj === ChatRoleEnum.AI && tailExpiredRes[0].value[0].interactive?.status
    ).toBe('submitted');
    expect(
      tailExpiredRes[2].obj === ChatRoleEnum.AI && tailExpiredRes[2].value[0].interactive?.status
    ).toBe('expired');

    // 4. 尾页且与 activeCheckpoint 队首匹配：保持 'pending'（支持删回复重开后恢复 pending）
    loadActiveCheckpoint.mockResolvedValueOnce({
      pendingInterrupts: [{ interruptId: 'int-ask-1' }]
    });
    const tailActiveRes = await reconcilePendingInteractiveCards({
      histories: [
        { dataId: 'ai-ask', obj: ChatRoleEnum.AI, value: [{ interactive: queryPendingCard }] }
      ],
      hasMoreNext: false,
      loadActiveCheckpoint
    });
    expect(
      tailActiveRes[0].obj === ChatRoleEnum.AI && tailActiveRes[0].value[0].interactive?.status
    ).toBe('pending');
  });
});
