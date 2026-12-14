import type { ChatItemObjItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  ClientInteractiveCardSchema,
  type ClientInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';

export type ActivePendingInteractive = {
  card: ClientInteractiveCard;
  chatItemDataId?: string;
  valueIndex: number;
};

/** 解析扁平客户端交互卡片；结构损坏或旧脏数据时返回 undefined，避免阻断渲染和输入。 */
export const parseClientInteractiveCard = (
  interactive: unknown
): ClientInteractiveCard | undefined => {
  const result = ClientInteractiveCardSchema.safeParse(interactive);
  return result.success ? result.data : undefined;
};

/** 判断扁平交互卡片是否处于待用户响应状态（过滤已提交、已过期与已取消卡片）。 */
export const isPendingInteractiveCard = (card: ClientInteractiveCard): boolean => {
  if (card.status !== 'pending') return false;
  if (card.type === 'userSelect' && card.params.userSelectedVal) return false;
  if (card.type === 'userInput' && card.params.submitted) return false;
  if (card.type === 'paymentPause' && card.params.continue) return false;
  return true;
};

/**
 * 定位当前会话末尾仍处于待用户响应态的交互卡片。
 *
 * 仅检查最后一条消息（且必须为 AI 消息），因此 query 模式（agentAsk / workflowBuilderPreview）
 * 在本地刚插入后续 Human 回复但尚未刷新历史时，不会被误判为仍处于待回答状态；
 * 同时跳过末尾 displayOnly 展示项，并过滤 submitted / expired / cancelled 卡片。
 */
export const findActivePendingInteractive = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractive | undefined => {
  const lastRecord = histories[histories.length - 1];
  if (!lastRecord || lastRecord.obj !== ChatRoleEnum.AI) return;

  for (let i = lastRecord.value.length - 1; i >= 0; i--) {
    const value = lastRecord.value[i];
    if (value.displayOnly || !value.interactive) continue;

    const card = parseClientInteractiveCard(value.interactive);
    if (!card || !isPendingInteractiveCard(card)) return;

    return {
      card,
      chatItemDataId: lastRecord.dataId,
      valueIndex: i
    };
  }

  return;
};
