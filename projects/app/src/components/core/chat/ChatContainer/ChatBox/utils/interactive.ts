import type { ChatHistoryItemResType, ChatItemObjItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { isAgentAskInteractive } from '@fastgpt/global/core/workflow/runtime/utils';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { resolveFormInputFileValues } from '../../../components/FormInputResult';
import type { ChatSiteItemType } from '../type';
import {
  findActivePendingInteractive,
  isPendingInteractiveCard,
  parseClientInteractiveCard
} from './interactiveCard';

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

/** 判断当前 Agent Ask 是否正在等待多题选择回答。 */
export const isPendingAgentAsk = (interactive?: ClientInteractiveCard) => {
  const card = parseClientInteractiveCard(interactive);
  return Boolean(card && isPendingInteractiveCard(card) && isAgentAskInteractive(card));
};

/** 判断当前是否正在等待 Workflow Builder 的 Mermaid 方案确认。 */
export const isPendingWorkflowBuilderPreview = (interactive?: ClientInteractiveCard) => {
  const card = parseClientInteractiveCard(interactive);
  return Boolean(card && isPendingInteractiveCard(card) && card.type === 'workflowBuilderPreview');
};

const isSubmittedUserInputCard = (
  card: ClientInteractiveCard
): card is Extract<ClientInteractiveCard, { type: 'userInput' }> =>
  card.type === 'userInput' &&
  card.status !== 'expired' &&
  card.status !== 'cancelled' &&
  (card.status === 'submitted' || Boolean(card.params.submitted));

/**
 * 恢复流收到 `flowNodeResponse` 且带 `formInputResult` 时，把节点结果写回已提交的表单交互节点。
 *
 * 匹配目标交互节点（二者满足其一即可）：
 * 1. `card.sourceNodeId === nodeResponse.nodeId`；
 * 2. 全历史仅有一个 submitted 表单交互，且其字段 key 与 `formInputResult` 有交集（dataId 变化时的兜底）。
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
  const submittedFormInteractiveCount = histories.reduce((count, history) => {
    if (history.obj !== ChatRoleEnum.AI) return count;

    return (
      count +
      history.value.filter((value) => {
        const card = parseClientInteractiveCard(value.interactive);
        return Boolean(card && isSubmittedUserInputCard(card));
      }).length
    );
  }, 0);
  let hasUpdated = false;

  const nextHistories = histories.map((history) => {
    if (history.obj !== ChatRoleEnum.AI) return history;

    const nextValues = history.value.map((value) => {
      const card = parseClientInteractiveCard(value.interactive);
      if (!card || !isSubmittedUserInputCard(card)) return value;

      // 优先 sourceNodeId 精确匹配；仅一个 submitted 表单时允许 key 交集兜底（覆盖 dataId 漂移）。
      const matchedByNodeId =
        Boolean(card.sourceNodeId) && card.sourceNodeId === nodeResponse.nodeId;
      const matchedByOnlySubmittedForm =
        submittedFormInteractiveCount === 1 &&
        card.params.inputForm.some((input) => formInputKeys.includes(input.key));
      if (!matchedByNodeId && !matchedByOnlySubmittedForm) return value;

      const nextInputForm = card.params.inputForm.map((input) => {
        if (!(input.key in formInputValueMap)) return input;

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
            inputForm: nextInputForm,
            submitted: true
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

/** 读取当前会话是否处于待交互状态以及是否允许普通文本输入。 */
export const getInteractiveByHistories = (
  chatHistories: ChatSiteItemType[]
): {
  interactive: ClientInteractiveCard | undefined;
  canSendQuery: boolean;
} => {
  const active = findActivePendingInteractive(chatHistories);
  if (!active) {
    return {
      interactive: undefined,
      canSendQuery: true
    };
  }

  const { card } = active;
  if (isAgentAskInteractive(card)) {
    return {
      interactive: card,
      canSendQuery: true
    };
  }

  return {
    interactive: card,
    canSendQuery: false
  };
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

  if (interactive.continuationMode === 'query') return responseChatItemId;

  const previousAiItem = histories.findLast((item) => item.obj === ChatRoleEnum.AI);
  return previousAiItem?.dataId || responseChatItemId;
};

/**
 * 提交交互响应时同步更新本地聊天记录：
 * - query 模式保留原 AI 消息不可变与新建的 Human/AI 占位；
 * - submit 模式移除临时 Human/AI 占位，并按 `card.interruptId` 精确定位并回写已提交状态。
 */
export const rewriteHistoriesByInteractiveResponse = ({
  histories,
  interactiveVal,
  interactive
}: {
  histories: ChatSiteItemType[];
  interactiveVal: string;
  interactive: ClientInteractiveCard;
}): ChatSiteItemType[] => {
  const mode = interactive.continuationMode;

  const formatHistories = (() => {
    if (mode === 'query') {
      return histories;
    }
    return histories.slice(0, -2);
  })();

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
      if (!val.interactive || val.interactive.interruptId !== interactive.interruptId) {
        return val;
      }

      const card = parseClientInteractiveCard(val.interactive);
      if (!card) return val;

      if (card.type === 'userSelect') {
        return {
          ...val,
          interactive: {
            ...card,
            status: 'submitted' as const,
            params: {
              ...card.params,
              userSelectedVal: card.params.userSelectOptions.find(
                (option) => option.value === interactiveVal
              )?.value
            }
          }
        };
      }

      if (card.type === 'userInput') {
        const submittedData: Record<string, any> = (() => {
          try {
            return JSON.parse(interactiveVal);
          } catch {
            return {};
          }
        })();

        // 更新 inputForm 中的 value，并同步将卡片状态标记为 submitted。
        const updatedInputForm = card.params.inputForm.map((formItem) => ({
          ...formItem,
          value: submittedData[formItem.key] ?? formItem.value
        }));

        return {
          ...val,
          interactive: {
            ...card,
            status: 'submitted' as const,
            params: {
              ...card.params,
              inputForm: updatedInputForm,
              submitted: true
            }
          }
        };
      }

      if (card.type === 'paymentPause') {
        return {
          ...val,
          interactive: {
            ...card,
            status: 'submitted' as const,
            params: {
              ...card.params,
              continue: true
            }
          }
        };
      }

      return val;
    });

    return {
      ...item,
      status: ChatStatusEnum.loading,
      value
    } as ChatSiteItemType;
  });
};
