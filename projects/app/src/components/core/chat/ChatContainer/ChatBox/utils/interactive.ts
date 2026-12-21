import type { ChatHistoryItemResType, ChatItemObjItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatInputSubmission } from '@/web/core/chat/inputDraft/useChatInputDraft';
import { resolveFormInputFileValues } from '../../../components/FormInputResult';
import type { ChatBoxInputType, ChatSiteItemType, SendPromptFnType } from '../type';
import { isPendingInteractiveCard, parseClientInteractiveCard } from './interactiveCard';

/** 按服务端签发的 interruptId 从历史记录中精确查找对应的交互卡片。 */
export const findInteractiveByInterruptId = (
  histories: readonly ChatItemObjItemType[],
  interruptId: string
): ClientInteractiveCard | undefined => {
  for (let i = histories.length - 1; i >= 0; i--) {
    const history = histories[i];
    if (history.obj !== ChatRoleEnum.AI) continue;

    for (let j = history.value.length - 1; j >= 0; j--) {
      const interactive = history.value[j]?.interactive;
      if (!interactive || interactive.interruptId !== interruptId) continue;

      const card = parseClientInteractiveCard(interactive);
      if (card) return card;
    }
  }

  return;
};

const isSubmittedUserInputCard = (
  card: ClientInteractiveCard
): card is Extract<ClientInteractiveCard, { type: 'userInput' }> =>
  card.type === 'userInput' && card.status === 'submitted';

/**
 * 恢复流收到 `flowNodeResponse` 且带 `formInputResult` 时，把节点结果写回最近一条字段匹配的已提交表单交互节点。
 *
 * `fileSelect` 字段优先保留历史中持久化的 key/url + name/type；
 * URL 运行结果仅在原始值缺失时兜底。
 * 无任何字段更新时返回原 `histories` 引用，避免触发多余渲染。
 */
export const refreshSubmittedFormInteractiveValues = ({
  histories,
  nodeResponse
}: {
  histories: ChatSiteItemType[];
  nodeResponse: ChatHistoryItemResType;
}): ChatSiteItemType[] => {
  const formInputResult = nodeResponse.formInputResult;
  if (!formInputResult || typeof formInputResult !== 'object' || Array.isArray(formInputResult)) {
    return histories;
  }

  const formInputValueMap = formInputResult as Record<string, unknown>;
  const formInputKeys = Object.keys(formInputValueMap);
  if (formInputKeys.length === 0) return histories;

  // 从后往前定位最近一条与 formInputResult 字段有交集的已提交表单，避免多表单场景误覆写更早的记录。
  let targetHistoryIndex = -1;
  let targetValueIndex = -1;
  for (let i = histories.length - 1; i >= 0 && targetHistoryIndex < 0; i--) {
    const history = histories[i];
    if (history.obj !== ChatRoleEnum.AI) continue;

    for (let j = history.value.length - 1; j >= 0; j--) {
      const card = parseClientInteractiveCard(history.value[j]?.interactive);
      if (
        card &&
        isSubmittedUserInputCard(card) &&
        card.params.inputForm.some((input) => Object.hasOwn(formInputValueMap, input.key))
      ) {
        targetHistoryIndex = i;
        targetValueIndex = j;
        break;
      }
    }
  }
  if (targetHistoryIndex < 0 || targetValueIndex < 0) return histories;

  let hasUpdated = false;
  const nextHistories = histories.map((history, historyIndex) => {
    if (historyIndex !== targetHistoryIndex || history.obj !== ChatRoleEnum.AI) return history;

    const nextValues = history.value.map((value, valueIndex) => {
      if (valueIndex !== targetValueIndex) return value;
      const card = parseClientInteractiveCard(value.interactive);
      if (!card || !isSubmittedUserInputCard(card)) return value;

      const nextInputForm = card.params.inputForm.map((input) => {
        if (!Object.hasOwn(formInputValueMap, input.key)) return input;

        const nextValue = (() => {
          const responseValue = formInputValueMap[input.key];
          if (input.type !== FlowNodeInputTypeEnum.fileSelect || !Array.isArray(responseValue)) {
            return responseValue;
          }

          return resolveFormInputFileValues({
            storedValue: input.value,
            runtimeValue: responseValue
          });
        })();

        hasUpdated = true;
        return {
          ...input,
          value: nextValue
        };
      });

      return {
        ...value,
        interactive: {
          ...card,
          status: 'submitted' as const,
          params: {
            ...card.params,
            inputForm: nextInputForm
          }
        }
      };
    });

    return {
      ...history,
      value: nextValues
    };
  });

  return hasUpdated ? nextHistories : histories;
};

/**
 * 解析前端本轮请求应该携带的 responseChatItemId。
 *
 * interactive submit 会把运行结果追加回上一轮 AI 消息，前端也需要沿用上一轮 AI 的 dataId；
 * Agent 追问和方案确认使用 query，会产生新的 Human/AI 轮次，因此保留本轮新生成的 id。
 */
export const resolveInteractiveResponseChatItemId = ({
  histories,
  interactive,
  responseChatItemId
}: {
  histories: ChatSiteItemType[];
  interactive?: ClientInteractiveCard;
  responseChatItemId: string;
}) => {
  if (!interactive) return responseChatItemId;

  if (getInteractiveContinuationMode(interactive.type) === 'query') return responseChatItemId;

  const previousAiItem = histories.findLast((item) => item.obj === ChatRoleEnum.AI);
  return previousAiItem?.dataId || responseChatItemId;
};

/**
 * 将单条客户端交互答卷乐观写回对应的扁平交互卡片（`userSelect` / `userInput` / `paymentPause`），
 * 供 `rewriteHistoriesByInteractiveResponse` 在前端冷提交与 `chatTest` 草稿续跑时更新回执状态。
 */
const applyClientInteractiveAnswer = (
  card: ClientInteractiveCard,
  payload: unknown
): ClientInteractiveCard => {
  if (card.type === 'userSelect') {
    const selectedText = typeof payload === 'string' ? payload : undefined;
    return {
      ...card,
      status: 'submitted' as const,
      params: {
        ...card.params,
        userSelectedVal: selectedText
          ? card.params.userSelectOptions.find((option) => option.value === selectedText)?.value
          : card.params.userSelectedVal
      }
    };
  }

  if (card.type === 'userInput') {
    const submittedData: Record<string, unknown> = (() => {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        return payload as Record<string, unknown>;
      }
      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          return {};
        }
      }
      return {};
    })();

    const updatedInputForm = card.params.inputForm.map((formItem) => ({
      ...formItem,
      value: Object.hasOwn(submittedData, formItem.key)
        ? submittedData[formItem.key]
        : formItem.value
    }));

    return {
      ...card,
      status: 'submitted' as const,
      params: {
        ...card.params,
        inputForm: updatedInputForm
      }
    };
  }

  if (card.type === 'paymentPause') {
    return {
      ...card,
      status: 'submitted' as const,
      params: {
        ...card.params
      }
    };
  }

  return card;
};

/**
 * 提交交互响应时同步更新本地聊天记录：
 * - query 模式保留原 AI 消息不可变与新建的 Human/AI 占位；
 * - submit 模式移除临时 Human/AI 占位，并按 `interruptAnswers` 或 `card.interruptId` 精确定位并回写已提交状态。
 */
export const rewriteHistoriesByInteractiveResponse = ({
  histories,
  interactiveVal,
  interactive,
  interruptAnswers
}: {
  histories: ChatSiteItemType[];
  interactiveVal: string;
  interactive: ClientInteractiveCard;
  interruptAnswers?: readonly WorkflowInterruptAnswerItem[];
}): ChatSiteItemType[] => {
  const mode = getInteractiveContinuationMode(interactive.type);

  const formatHistories = (() => {
    if (mode === 'query') {
      return histories;
    }
    return histories.slice(0, -2);
  })();

  const answerMap = new Map<string, unknown>();
  if (interruptAnswers && interruptAnswers.length > 0) {
    for (const answer of interruptAnswers) {
      answerMap.set(answer.interruptId, answer.payload);
    }
  } else {
    answerMap.set(interactive.interruptId, interactiveVal);
  }

  return formatHistories.map((item, i) => {
    if (i !== formatHistories.length - 1) return item;

    if (mode === 'query') {
      return {
        ...item,
        status: ChatStatusEnum.loading
      } as ChatSiteItemType;
    }

    if (item.obj !== ChatRoleEnum.AI) {
      return {
        ...item,
        status: ChatStatusEnum.loading
      } as ChatSiteItemType;
    }

    const value = item.value.map((val) => {
      if (!val.interactive || !answerMap.has(val.interactive.interruptId)) {
        return val;
      }

      const card = parseClientInteractiveCard(val.interactive);
      if (!card) return val;

      return {
        ...val,
        interactive: applyClientInteractiveAnswer(card, answerMap.get(card.interruptId))
      };
    });

    return {
      ...item,
      status: ChatStatusEnum.loading,
      value
    } as ChatSiteItemType;
  });
};

/**
 * 取消接口成功后，若回刷记录失败，将末尾 AI 消息上待处理交互卡片标记为已过期，
 * 避免新轮次发送失败回退时残留待办态或误重开交互区。
 */
export const expirePendingInterruptsInHistories = (
  histories: ChatSiteItemType[]
): ChatSiteItemType[] => {
  const lastIndex = histories.length - 1;
  const lastRecord = histories[lastIndex];
  if (!lastRecord || lastRecord.obj !== ChatRoleEnum.AI) return histories;

  let changed = false;
  const nextValues = lastRecord.value.map((val) => {
    if (!val.interactive) return val;
    const card = parseClientInteractiveCard(val.interactive);
    if (!card || !isPendingInteractiveCard(card)) return val;

    changed = true;
    return {
      ...val,
      interactive: {
        ...card,
        status: 'expired' as const
      }
    };
  });

  if (!changed) return histories;
  return [...histories.slice(0, lastIndex), { ...lastRecord, value: nextValues }];
};

/**
 * Web 端普通输入框发送前的交互收口：
 * - 无未决 `userInput`/`userSelect` 时直接透传（不影响 `paymentPause`/`agentAsk` 及外部 API 契约）；
 * - 存在未决 `userInput`/`userSelect` 且处于冷暂停态时，先校验非空并提前固定输入快照，再静默取消未决交互；
 *   取消失败则中止发送并保留输入，取消成功后剥离交互字段并以最新历史开启全新一轮对话。
 */
export const sendChatInputWithAutoCancel = async ({
  input,
  hasPendingInterrupts,
  isChatting,
  captureSubmittedInput,
  cancelPendingInterrupts,
  sendPrompt,
  onEmptyInput,
  onBusy
}: {
  input: ChatBoxInputType;
  hasPendingInterrupts: boolean;
  isChatting: boolean;
  captureSubmittedInput?: (input: ChatBoxInputType) => ChatInputSubmission;
  cancelPendingInterrupts: () => Promise<ChatSiteItemType[] | undefined>;
  sendPrompt: SendPromptFnType;
  onEmptyInput: () => void;
  onBusy: () => void;
}): Promise<boolean> => {
  if (!hasPendingInterrupts) {
    sendPrompt(input);
    return true;
  }

  if (isChatting) {
    if (!input.hideInUI) onBusy();
    return false;
  }

  const hasSendableContent = Boolean(
    input.text?.trim() ||
    (input.files && input.files.length > 0) ||
    input.select ||
    (input.interruptAnswers && input.interruptAnswers.length > 0)
  );
  if (!hasSendableContent) {
    onEmptyInput();
    return false;
  }

  // 在异步取消网络往返前先固定草稿快照，防止等待期间用户继续编辑/加附件被延后捕获并误清。
  const submittedInput =
    input.clearInput && captureSubmittedInput ? captureSubmittedInput(input) : undefined;

  const nextHistory = await cancelPendingInterrupts();
  if (!nextHistory) return false;

  sendPrompt({
    ...input,
    history: nextHistory,
    submittedInput,
    interactive: undefined,
    interruptId: undefined,
    interruptAnswers: undefined
  });
  return true;
};
