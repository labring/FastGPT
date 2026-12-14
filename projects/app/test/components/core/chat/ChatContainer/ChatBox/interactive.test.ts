import { describe, expect, it } from 'vitest';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type {
  ClientInteractiveCard,
  InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';
import {
  findInteractiveByInterruptId,
  getInteractiveByHistories,
  refreshSubmittedFormInteractiveValues,
  isPendingAgentAsk,
  isPendingWorkflowBuilderPreview,
  resolveInteractiveResponseChatItemId,
  rewriteHistoriesByInteractiveResponse
} from '@/components/core/chat/ChatContainer/ChatBox/utils/interactive';

const createAiRecord = (
  interactive?: ClientInteractiveCard,
  override: Partial<ChatSiteItemType> = {}
): ChatSiteItemType =>
  ({
    id: override.id ?? 'ai-1',
    dataId: override.dataId ?? 'ai-1',
    obj: ChatRoleEnum.AI,
    status: ChatStatusEnum.finish,
    value: interactive
      ? [
          {
            interactive
          }
        ]
      : [
          {
            text: {
              content: 'done'
            }
          }
        ],
    ...override
  }) as ChatSiteItemType;

const createHumanRecord = (id = 'human-1'): ChatSiteItemType =>
  ({
    id,
    dataId: id,
    obj: ChatRoleEnum.Human,
    status: ChatStatusEnum.finish,
    value: [
      {
        text: {
          content: id
        }
      }
    ]
  }) as ChatSiteItemType;

const createAiPlaceholder = (id = 'ai-placeholder'): ChatSiteItemType =>
  createAiRecord(undefined, {
    id,
    dataId: id,
    status: ChatStatusEnum.loading,
    value: [
      {
        text: {
          content: ''
        }
      }
    ]
  });

const createUserSelectInteractive = ({
  userSelectedVal,
  status = userSelectedVal ? 'submitted' : 'pending',
  interruptId = 'int-select-1',
  sourceNodeId = 'node-1'
}: {
  userSelectedVal?: string;
  status?: InteractiveCardStatus;
  interruptId?: string;
  sourceNodeId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'userSelect' }> => ({
  type: 'userSelect',
  interruptId,
  continuationMode: 'submit',
  status,
  sourceNodeId,
  params: {
    description: 'choose one',
    userSelectOptions: [
      {
        key: 'A',
        value: 'A'
      },
      {
        key: 'B',
        value: 'B'
      }
    ],
    ...(userSelectedVal ? { userSelectedVal } : {})
  }
});

const createUserInputInteractive = ({
  submitted = false,
  status = submitted ? 'submitted' : 'pending',
  interruptId = 'int-form-1',
  sourceNodeId = 'node-1'
}: {
  submitted?: boolean;
  status?: InteractiveCardStatus;
  interruptId?: string;
  sourceNodeId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'userInput' }> => ({
  type: 'userInput',
  interruptId,
  continuationMode: 'submit',
  status,
  sourceNodeId,
  params: {
    description: 'fill form',
    submitted,
    inputForm: [
      {
        type: FlowNodeInputTypeEnum.input,
        key: 'name',
        label: 'Name',
        value: '',
        valueType: WorkflowIOValueTypeEnum.string,
        required: false
      }
    ]
  }
});

const createPaymentPauseInteractive = ({
  continued = false,
  status = continued ? 'submitted' : 'pending',
  interruptId = 'int-pay-1'
}: {
  continued?: boolean;
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'paymentPause' }> => ({
  type: 'paymentPause',
  interruptId,
  continuationMode: 'submit',
  status,
  sourceNodeId: 'node-1',
  params: {
    description: 'insufficient points',
    ...(continued ? { continue: true } : {})
  }
});

const createAgentAskInteractive = ({
  status = 'pending',
  interruptId = 'int-ask-1',
  parentToolCallId
}: {
  status?: InteractiveCardStatus;
  interruptId?: string;
  parentToolCallId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'agentAsk' }> => ({
  type: 'agentAsk',
  interruptId,
  continuationMode: 'query',
  status,
  sourceNodeId: 'agent-1',
  ...(parentToolCallId ? { parentToolCallId } : {}),
  params: {
    toolCallId: 'ask-1',
    arguments: JSON.stringify({
      reason: '',
      blockerType: 'user_choice',
      questions: [
        {
          question: 'Choose?',
          options: [
            { summary: 'A', value: 'A' },
            { summary: 'B', value: 'B' }
          ]
        }
      ]
    })
  }
});

const createPreviewInteractive = ({
  status = 'pending',
  interruptId = 'int-preview-1'
}: {
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'workflowBuilderPreview' }> => ({
  type: 'workflowBuilderPreview',
  interruptId,
  continuationMode: 'query',
  status,
  params: {
    toolCallId: 'preview-1',
    arguments: JSON.stringify({
      title: 'Confirm workflow',
      mermaid: 'flowchart LR\n  A --> B',
      sections: [{ title: 'Goal', content: 'Build the workflow' }]
    })
  }
});

describe('getInteractiveByHistories', () => {
  it.each([false, true])(
    'derives pending Ask from the adjacent user (answered: %s)',
    (answered) => {
      for (const interactive of [
        createAgentAskInteractive(),
        createAgentAskInteractive({ parentToolCallId: 'parent-tool-1' })
      ]) {
        const records = [createAiRecord(interactive), ...(answered ? [createHumanRecord()] : [])];
        expect(getInteractiveByHistories(records)).toEqual({
          interactive: answered ? undefined : interactive,
          canSendQuery: true
        });
      }
    }
  );

  it('unlocks normal input for expired and cancelled interactive cards across all types', () => {
    for (const status of ['expired', 'cancelled'] as const) {
      for (const card of [
        createUserSelectInteractive({ status }),
        createUserInputInteractive({ status }),
        createPaymentPauseInteractive({ status }),
        createAgentAskInteractive({ status }),
        createPreviewInteractive({ status })
      ]) {
        expect(getInteractiveByHistories([createAiRecord(card)])).toEqual({
          interactive: undefined,
          canSendQuery: true
        });
      }
    }
  });

  it.each(['userSelect', 'userInput', 'paymentPause', 'agentAsk', 'workflowBuilderPreview'])(
    'allows ordinary input for invalid historical %s interactions',
    (type) => {
      for (const params of [undefined, null, 'legacy']) {
        const interactive = {
          interruptId: 'int-invalid',
          continuationMode: 'submit',
          status: 'pending',
          type,
          params
        };
        const record: ReturnType<typeof createAiRecord> = Reflect.apply(createAiRecord, undefined, [
          interactive
        ]);
        const histories = [record];
        expect(getInteractiveByHistories(histories)).toEqual({
          interactive: undefined,
          canSendQuery: true
        });
        expect(
          refreshSubmittedFormInteractiveValues({
            histories,
            nodeResponse: { nodeId: 'node-1', formInputResult: { name: 'Alice' } } as any
          })
        ).toBe(histories);
      }
    }
  );

  it('ignores submitted historical forms without a field array during hydration', () => {
    const interactive = {
      interruptId: 'int-broken-form',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'node-1',
      type: 'userInput',
      params: { submitted: true }
    };
    const record: ReturnType<typeof createAiRecord> = Reflect.apply(createAiRecord, undefined, [
      interactive
    ]);
    const histories = [record];
    expect(
      refreshSubmittedFormInteractiveValues({
        histories,
        nodeResponse: { nodeId: 'node-1', formInputResult: { name: 'Alice' } } as any
      })
    ).toBe(histories);
  });

  it('allows normal chat when no pending interactive exists', () => {
    expect(getInteractiveByHistories([createAiRecord()])).toEqual({
      interactive: undefined,
      canSendQuery: true
    });
  });

  it('blocks normal query for unselected userSelect interactive even with trailing displayOnly item', () => {
    const interactive = createUserSelectInteractive();
    const record = createAiRecord(undefined, {
      value: [{ interactive }, { displayOnly: true, text: { content: 'sub-tool log' } }]
    });

    expect(getInteractiveByHistories([record])).toEqual({
      interactive,
      canSendQuery: false
    });
  });

  it('allows normal query after userSelect has been answered', () => {
    expect(
      getInteractiveByHistories([
        createAiRecord(createUserSelectInteractive({ userSelectedVal: 'A' }))
      ])
    ).toEqual({
      interactive: undefined,
      canSendQuery: true
    });
  });

  it('blocks the normal input while a workflow builder preview awaits confirmation', () => {
    const interactive = createPreviewInteractive();

    const pending = getInteractiveByHistories([createAiRecord(interactive)]);
    expect(pending).toEqual({ interactive, canSendQuery: false });
    expect(isPendingWorkflowBuilderPreview(pending.interactive)).toBe(true);

    expect(getInteractiveByHistories([createAiRecord(interactive), createHumanRecord()])).toEqual({
      interactive: undefined,
      canSendQuery: true
    });
  });
});

describe('isPendingAgentAsk', () => {
  it('matches only pending agentAsk records', () => {
    expect(isPendingAgentAsk(createAgentAskInteractive())).toBe(true);
    expect(isPendingAgentAsk(createAgentAskInteractive({ status: 'expired' }))).toBe(false);
    expect(isPendingAgentAsk(createAgentAskInteractive({ status: 'cancelled' }))).toBe(false);
    expect(isPendingAgentAsk(createUserInputInteractive())).toBe(false);
    expect(isPendingAgentAsk()).toBe(false);
  });
});

describe('findInteractiveByInterruptId', () => {
  it('locates a card by interruptId regardless of its position in AI values', () => {
    const first = createUserSelectInteractive({
      interruptId: 'int-1',
      userSelectedVal: 'A'
    });
    const second = createUserInputInteractive({ interruptId: 'int-2' });
    const records = [
      createAiRecord(undefined, {
        value: [{ interactive: first }, { interactive: second }, { text: { content: 'trailing' } }]
      })
    ];

    expect(findInteractiveByInterruptId(records, 'int-2')).toEqual(second);
    expect(findInteractiveByInterruptId(records, 'int-1')).toEqual(first);
    expect(findInteractiveByInterruptId(records, 'missing')).toBeUndefined();
  });
});

describe('rewriteHistoriesByInteractiveResponse', () => {
  it('writes userSelect answer by interruptId even when not at the end of value array', () => {
    const earlier = createUserSelectInteractive({
      interruptId: 'int-earlier',
      userSelectedVal: 'A'
    });
    const target = createUserSelectInteractive({ interruptId: 'int-target' });
    const aiRecord = createAiRecord(undefined, {
      value: [
        { interactive: earlier },
        { interactive: target },
        { displayOnly: true, text: { content: 'presentation' } }
      ]
    });

    const result = rewriteHistoriesByInteractiveResponse({
      histories: [aiRecord, createHumanRecord(), createAiPlaceholder()],
      interactive: target,
      interactiveVal: 'B'
    });

    expect(result).toHaveLength(1);
    expect(result[0].status).toBe(ChatStatusEnum.loading);
    expect((result[0].value[0] as any).interactive.params.userSelectedVal).toBe('A');
    expect((result[0].value[1] as any).interactive.status).toBe('submitted');
    expect((result[0].value[1] as any).interactive.params.userSelectedVal).toBe('B');
    expect(result[0].value[2]).toEqual({ displayOnly: true, text: { content: 'presentation' } });
  });

  it('writes parsed userInput values into the submitted form', () => {
    const interactive = createUserInputInteractive();
    const result = rewriteHistoriesByInteractiveResponse({
      histories: [createAiRecord(interactive), createHumanRecord(), createAiPlaceholder()],
      interactive,
      interactiveVal: JSON.stringify({
        name: 'FastGPT'
      })
    });

    expect(result).toHaveLength(1);
    expect((result[0].value[0] as any).interactive.status).toBe('submitted');
    expect((result[0].value[0] as any).interactive.params.submitted).toBe(true);
    expect((result[0].value[0] as any).interactive.params.inputForm[0].value).toBe('FastGPT');
  });

  it('marks paymentPause as continued and removes temporary round records', () => {
    const interactive = createPaymentPauseInteractive();

    const result = rewriteHistoriesByInteractiveResponse({
      histories: [createAiRecord(interactive), createHumanRecord(), createAiPlaceholder()],
      interactive,
      interactiveVal: ''
    });

    expect(result).toHaveLength(1);
    expect((result[0].value[0] as any).interactive.status).toBe('submitted');
    expect((result[0].value[0] as any).interactive.params.continue).toBe(true);
  });
});

describe('resolveInteractiveResponseChatItemId', () => {
  it('uses the previous AI dataId for interactive submit', () => {
    const interactive = createUserSelectInteractive();

    expect(
      resolveInteractiveResponseChatItemId({
        histories: [
          createAiRecord(undefined, { dataId: 'old-ai-1' }),
          createHumanRecord('human-2'),
          createAiRecord(interactive, { dataId: 'old-ai-2' })
        ],
        interactive,
        responseChatItemId: 'new-response-id'
      })
    ).toBe('old-ai-2');
  });

  it('keeps the new responseChatItemId for agentAsk', () => {
    const interactive = createAgentAskInteractive();

    expect(
      resolveInteractiveResponseChatItemId({
        histories: [createAiRecord(interactive, { dataId: 'old-ai-1' })],
        interactive,
        responseChatItemId: 'new-response-id'
      })
    ).toBe('new-response-id');
  });

  it('falls back to the new responseChatItemId when no previous AI item exists', () => {
    const interactive = createUserInputInteractive();

    expect(
      resolveInteractiveResponseChatItemId({
        histories: [createHumanRecord('human-1')],
        interactive,
        responseChatItemId: 'new-response-id'
      })
    ).toBe('new-response-id');
  });
});

describe('Ask and Preview immutable questions', () => {
  it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
    'keeps the original %s and the new structured user round unchanged',
    (type) => {
      const interactive =
        type === 'agentAsk' ? createAgentAskInteractive() : createPreviewInteractive();
      const human: ChatSiteItemType = {
        ...createHumanRecord(),
        obj: ChatRoleEnum.Human,
        value: [
          {
            select:
              type === 'agentAsk'
                ? { type, questions: [{ question: 'Choose?', value: 'A' }] }
                : { type, action: 'confirm' }
          }
        ]
      };
      const histories = [createAiRecord(interactive), human, createAiPlaceholder()];
      const original = structuredClone(histories);
      const result = rewriteHistoriesByInteractiveResponse({
        histories,
        interactive,
        interactiveVal: ''
      });
      expect(result).toEqual(original);
      expect(histories).toEqual(original);
      expect(result[1].value[0]).not.toHaveProperty('askId');
      expect(result[1].value[0]).not.toHaveProperty('interactiveReply');
    }
  );
});
