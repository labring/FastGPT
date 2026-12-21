import { i18nT } from '@fastgpt/web/i18n/utils';
import type { ChatItemObjItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  ClientInteractiveCardSchema,
  type ClientInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';

export type DockInteractiveCard = Exclude<ClientInteractiveCard, { type: 'paymentPause' }>;

export type ActivePendingInteractive = {
  card: ClientInteractiveCard;
  chatItemDataId?: string;
  valueIndex: number;
};

export type ActivePendingInteractiveState = {
  /** 当前末尾 AI 消息中所有仍处于 `pending` 态的原始待办项（按出现顺序去重）。 */
  allPending: ActivePendingInteractive[];
  /** 遵循服务端 `priority=0` 规则派生出的当前可操作待办项（存在 pending `paymentPause` 时仅暴露欠费卡）。 */
  operablePending: ActivePendingInteractive[];
  /** 是否存在 pending 态 `paymentPause` 正在优先接管当前轮次。 */
  hasPendingPaymentPause: boolean;
  /** 仍在等待需保持挂载的底部业务待办卡（剔除 `paymentPause`，在欠费接管期间保持挂载以保活未提交表单草稿）。 */
  mountedDockCards: DockInteractiveCard[];
  /** 当前允许可见/可操作的底部业务待办卡（欠费接管期间为空）。 */
  operableDockCards: DockInteractiveCard[];
};

/** 解析扁平客户端交互卡片；结构损坏或旧脏数据时返回 undefined，避免阻断渲染和输入。 */
export const parseClientInteractiveCard = (
  interactive: unknown
): ClientInteractiveCard | undefined => {
  const result = ClientInteractiveCardSchema.safeParse(interactive);
  return result.success ? result.data : undefined;
};

/** 交互卡片缺省展示标题对应的 i18n 键（单点静态注册，供 PendingInterruptDock 使用）。 */
export const getInteractiveFallbackLabelKey = (type: DockInteractiveCard['type']) => {
  switch (type) {
    case 'userInput':
      return i18nT('chat:interactive.dock.fallback_form');
    case 'userSelect':
      return i18nT('chat:interactive.dock.fallback_select');
    case 'agentAsk':
      return i18nT('chat:interactive.dock.fallback_ask');
    case 'workflowBuilderPreview':
      return i18nT('chat:interactive.dock.fallback_preview');
  }
};

/** 判断卡片是否在气泡内渲染可点击重开胶囊（仅 pending 态 userInput / userSelect）。 */
export const isBubbleInteractivePillCard = (
  card: ClientInteractiveCard
): card is Extract<ClientInteractiveCard, { type: 'userInput' | 'userSelect' }> =>
  card.type === 'userInput' || card.type === 'userSelect';

/** 判断当前底部待办组是否允许收起：仅当组内存在至少一张可在气泡点击重开的胶囊卡时允许收起。 */
export const canCollapseInterruptDock = (cards: readonly DockInteractiveCard[]): boolean =>
  cards.some(isBubbleInteractivePillCard);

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
 * 单次解析当前会话末尾 AI 消息中的全部 pending 交互卡片，并分离：
 * - `mountedDockCards`（仍在等待需保持挂载的底部业务待办，防欠费暂停期间卸载丢失表单草稿）；
 * - `operablePending` / `operableDockCards`（遵循服务端 `priority=0` 规则的当前可操作待办）。
 */
export const getActivePendingInteractiveState = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractiveState => {
  const lastRecord = histories[histories.length - 1];
  if (!lastRecord || lastRecord.obj !== ChatRoleEnum.AI) {
    return {
      allPending: [],
      operablePending: [],
      hasPendingPaymentPause: false,
      mountedDockCards: [],
      operableDockCards: []
    };
  }

  const allPending: ActivePendingInteractive[] = [];
  const paymentPauseItems: ActivePendingInteractive[] = [];
  const mountedDockCards: DockInteractiveCard[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < lastRecord.value.length; i += 1) {
    const value = lastRecord.value[i];
    if (value.displayOnly || !value.interactive) continue;

    const card = parseClientInteractiveCard(value.interactive);
    if (!card || !isPendingInteractiveCard(card) || seenIds.has(card.interruptId)) continue;

    seenIds.add(card.interruptId);
    const entry: ActivePendingInteractive = {
      card,
      chatItemDataId: lastRecord.dataId,
      valueIndex: i
    };
    allPending.push(entry);
    if (card.type === 'paymentPause') {
      paymentPauseItems.push(entry);
    } else {
      mountedDockCards.push(card);
    }
  }

  const hasPendingPaymentPause = paymentPauseItems.length > 0;
  return {
    allPending,
    operablePending: hasPendingPaymentPause ? paymentPauseItems : allPending,
    hasPendingPaymentPause,
    mountedDockCards,
    operableDockCards: hasPendingPaymentPause ? [] : mountedDockCards
  };
};

/**
 * 收集当前会话末尾 AI 消息中所有遵循服务端 `priority=0` 规则处于可操作态的交互卡片：
 * - 仅扫描最后一条消息且必须为 AI 消息，跳过 displayOnly 与已结束卡片；
 * - 存在 pending 态 `paymentPause` 时仅对外暴露欠费卡而不篡改记录中其余业务卡的 `pending` 状态。
 */
export const findAllActivePendingInteractives = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractive[] => getActivePendingInteractiveState(histories).operablePending;

/**
 * 判断底部交互区当前是否处于用户手动收起态（收起后直接隐藏 Dock 并露出普通 `ChatInput`）：
 * - 仅当待办组内存在可点击气泡重开胶囊（`userInput` / `userSelect`）时允许收起；
 *   纯追问/方案确认组合（单卡或多卡）或剩余纯追问卡时强制保持面板可见；
 * - 仅当当前全部待办卡均已记录在 `collapsedInterruptIds` 中时返回 `true`，新待办抵达时自动重新展开。
 */
export const isInterruptDockCollapsed = ({
  cards,
  collapsedInterruptIds
}: {
  cards: readonly DockInteractiveCard[];
  collapsedInterruptIds: ReadonlySet<string>;
}): boolean => {
  if (cards.length === 0 || !canCollapseInterruptDock(cards)) return false;
  return cards.every((card) => collapsedInterruptIds.has(card.interruptId));
};
