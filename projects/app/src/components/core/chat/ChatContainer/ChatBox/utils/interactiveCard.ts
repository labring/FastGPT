import { i18nT } from '@fastgpt/web/i18n/utils';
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

/** 交互卡片缺省展示标题对应的 i18n 键（单点静态注册，供 PendingInterruptDock 与 InteractivePendingPill 共用）。 */
export const getInteractiveFallbackLabelKey = (type: ClientInteractiveCard['type']) => {
  switch (type) {
    case 'userInput':
      return i18nT('chat:interactive.dock.fallback_form');
    case 'userSelect':
      return i18nT('chat:interactive.dock.fallback_select');
    case 'paymentPause':
      return i18nT('chat:interactive.dock.fallback_payment');
    case 'agentAsk':
      return i18nT('chat:interactive.dock.fallback_ask');
    case 'workflowBuilderPreview':
      return i18nT('chat:interactive.dock.fallback_preview');
  }
};

/** 判断扁平交互卡片是否处于待用户响应状态（过滤已提交与已过期卡片）。 */
export const isPendingInteractiveCard = (card: ClientInteractiveCard): boolean => {
  if (card.status !== 'pending') return false;
  if (card.type === 'userSelect' && card.params.userSelectedVal) return false;
  return true;
};

/**
 * 定位当前会话末尾仍处于待用户响应态的交互卡片。
 *
 * 仅检查最后一条消息（且必须为 AI 消息），因此 query 模式（agentAsk / workflowBuilderPreview）
 * 在本地刚插入后续 Human 回复但尚未刷新历史时，不会被误判为仍处于待回答状态；
 * 同时跳过末尾 displayOnly 展示项，并过滤 submitted / expired 卡片。
 */
export const findActivePendingInteractive = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractive | undefined => {
  const allActive = findAllActivePendingInteractives(histories);
  return allActive.length > 0 ? allActive[allActive.length - 1] : undefined;
};

/**
 * 收集当前会话末尾 AI 消息中所有仍处于待用户响应态的交互卡片（支持并行多卡共存）：
 * - 仅扫描最后一条消息且必须为 AI 消息，跳过 displayOnly 与已结束卡片；
 * - 存在 paymentPause（priority=0）时遵循后端独占规则仅返回该欠费卡；
 * - 其余普通交互按出现顺序去重返回，供底部统一交互区多 Tab 展示。
 */
export const findAllActivePendingInteractives = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractive[] => {
  const lastRecord = histories[histories.length - 1];
  if (!lastRecord || lastRecord.obj !== ChatRoleEnum.AI) return [];

  const result: ActivePendingInteractive[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < lastRecord.value.length; i += 1) {
    const value = lastRecord.value[i];
    if (value.displayOnly || !value.interactive) continue;

    const card = parseClientInteractiveCard(value.interactive);
    if (!card || !isPendingInteractiveCard(card) || seenIds.has(card.interruptId)) continue;

    seenIds.add(card.interruptId);
    result.push({
      card,
      chatItemDataId: lastRecord.dataId,
      valueIndex: i
    });
  }

  const paymentPause = result.find((item) => item.card.type === 'paymentPause');
  return paymentPause ? [paymentPause] : result;
};
