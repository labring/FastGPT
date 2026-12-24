import { i18nT } from '@fastgpt/web/i18n/utils';
import type { ChatItemObjItemType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  ClientInteractiveCardSchema,
  type ClientInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';

export type WorkflowInteractiveCard = Extract<
  ClientInteractiveCard,
  { type: 'userInput' | 'userSelect' }
>;
export type DockInteractiveCard = Exclude<ClientInteractiveCard, { type: 'paymentPause' }>;

export type ActivePendingInteractive = {
  card: ClientInteractiveCard;
  chatItemDataId?: string;
  valueIndex: number;
};

export type ActivePendingInteractiveState = {
  /** 遵循严格 3 级优先级（paymentPause > userInput/userSelect > agentAsk/workflowBuilderPreview）派生出的当前可操作待办项。 */
  operablePending: ActivePendingInteractive[];
  /** 是否存在 pending 态 `paymentPause` 正在优先接管当前轮次。 */
  hasPendingPaymentPause: boolean;
  /** 仍在等待需保持挂载的底部业务待办卡（剔除 `paymentPause` 并分层隔离 Priority 1 与 Priority 2，欠费期间保活未提交表单草稿）。 */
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

/** 工作流交互节点（`userInput` / `userSelect`）缺省展示标题对应的 i18n 键。 */
export const getInteractiveFallbackLabelKey = (type: WorkflowInteractiveCard['type']) => {
  switch (type) {
    case 'userInput':
      return i18nT('chat:interactive.dock.fallback_form');
    case 'userSelect':
      return i18nT('chat:interactive.dock.fallback_select');
  }
};

/** 判断卡片是否属于气泡内统一轻量折叠行承接的工作流交互节点（`userInput` / `userSelect`）。 */
export const isWorkflowInteractiveCard = (
  card: ClientInteractiveCard
): card is WorkflowInteractiveCard => card.type === 'userInput' || card.type === 'userSelect';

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
 * 单次解析当前会话末尾 AI 消息中的全部 pending 交互卡片，并按严格 3 级优先级分离：
 * - Priority 0：`paymentPause`（欠费暂停优先接管，但保留 Priority 1 在 `mountedDockCards` 以保活草稿）；
 * - Priority 1：`userInput` / `userSelect`（优先处理完所有工作流交互节点，绝不混入 `agentAsk` 造成分页器嵌套）；
 * - Priority 2：`agentAsk` / `workflowBuilderPreview`（仅在 Priority 1 清空后暴露队首单张独立透传）。
 */
export const getActivePendingInteractiveState = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractiveState => {
  const lastRecord = histories[histories.length - 1];
  if (!lastRecord || lastRecord.obj !== ChatRoleEnum.AI) {
    return {
      operablePending: [],
      hasPendingPaymentPause: false,
      mountedDockCards: [],
      operableDockCards: []
    };
  }

  const paymentPauseItems: ActivePendingInteractive[] = [];
  const workflowItems: Array<ActivePendingInteractive & { card: WorkflowInteractiveCard }> = [];
  const queryItems: Array<ActivePendingInteractive & { card: DockInteractiveCard }> = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < lastRecord.value.length; i += 1) {
    const value = lastRecord.value[i];
    if (value.displayOnly || !value.interactive) continue;

    const card = parseClientInteractiveCard(value.interactive);
    if (!card || !isPendingInteractiveCard(card) || seenIds.has(card.interruptId)) continue;

    seenIds.add(card.interruptId);
    const entry = {
      card,
      chatItemDataId: lastRecord.dataId,
      valueIndex: i
    };
    if (card.type === 'paymentPause') {
      paymentPauseItems.push(entry);
    } else if (isWorkflowInteractiveCard(card)) {
      workflowItems.push({ ...entry, card });
    } else {
      queryItems.push({ ...entry, card });
    }
  }

  const hasPendingPaymentPause = paymentPauseItems.length > 0;
  // 优先处理完 Priority 1（工作流交互），全部清空后再逐张暴露 Priority 2 队首单张，彻底避免分页器嵌套。
  const mountedDockCards: DockInteractiveCard[] =
    workflowItems.length > 0
      ? workflowItems.map((item) => item.card)
      : queryItems.length > 0
        ? [queryItems[0].card]
        : [];
  const operablePending: ActivePendingInteractive[] = hasPendingPaymentPause
    ? paymentPauseItems
    : workflowItems.length > 0
      ? workflowItems
      : queryItems.length > 0
        ? [queryItems[0]]
        : [];

  return {
    operablePending,
    hasPendingPaymentPause,
    mountedDockCards,
    operableDockCards: hasPendingPaymentPause ? [] : mountedDockCards
  };
};

/**
 * 收集当前会话末尾 AI 消息中所有遵循严格 3 级优先级处于可操作态的交互卡片：
 * - 仅扫描最后一条消息且必须为 AI 消息，跳过 displayOnly 与已结束卡片；
 * - Priority 0（`paymentPause`）> Priority 1（`userInput`/`userSelect`）> Priority 2（队首单张 `agentAsk`/`workflowBuilderPreview`）。
 */
export const findAllActivePendingInteractives = (
  histories: readonly (ChatItemObjItemType & { dataId?: string })[]
): ActivePendingInteractive[] => getActivePendingInteractiveState(histories).operablePending;

export type ActiveInterruptSelection = {
  interruptId: string;
  cardIds: readonly string[];
};

const EMPTY_CARD_IDS: readonly string[] = [];

/**
 * 计算待办卡片列表变化后的下一张激活卡片 ID：
 * - 若当前激活卡仍在 `nextCards` 中则保持不动；
 * - 若当前激活卡已被提交/移除且与 `prevCards` 同属一组（存在交集），则顺延切至 `Math.min(prevIndex, nextCards.length - 1)`；
 * - 列表清空时返回 `undefined`，新轮次或跨优先级切换（无交集）时回落队首。
 */
export const resolveNextActiveInterruptId = ({
  prevCards,
  nextCards,
  activeInterruptId
}: {
  prevCards: readonly (Pick<DockInteractiveCard, 'interruptId'> | string)[];
  nextCards: readonly DockInteractiveCard[];
  activeInterruptId?: string;
}): string | undefined => {
  if (nextCards.length === 0) return undefined;

  if (activeInterruptId && nextCards.some((card) => card.interruptId === activeInterruptId)) {
    return activeInterruptId;
  }

  if (activeInterruptId && prevCards.length > 0) {
    const prevIds = prevCards.map((item) => (typeof item === 'string' ? item : item.interruptId));
    const nextIdSet = new Set(nextCards.map((card) => card.interruptId));
    if (prevIds.some((id) => nextIdSet.has(id))) {
      const prevIndex = prevIds.indexOf(activeInterruptId);
      if (prevIndex >= 0) {
        return nextCards[Math.min(prevIndex, nextCards.length - 1)]?.interruptId;
      }
    }
  }

  return nextCards[0]?.interruptId;
};

/**
 * 依据当前 `nextCards` 收敛激活态锚点：
 * 队列增删或激活卡落定后立即刷新 `{ interruptId, cardIds }`，避免已移除卡继续充当后续新卡到达时的旧锚点抢焦点；
 * 仅当激活 ID 或 ID 列表发生真实变化时返回新对象，保持引用稳定。
 */
export const reconcileActiveInterruptSelection = ({
  selection,
  nextCards
}: {
  selection: ActiveInterruptSelection;
  nextCards: readonly DockInteractiveCard[];
}): ActiveInterruptSelection => {
  const nextId =
    resolveNextActiveInterruptId({
      prevCards: selection.cardIds,
      nextCards,
      activeInterruptId: selection.interruptId
    }) ?? '';
  const isSameCardIds =
    selection.cardIds.length === nextCards.length &&
    selection.cardIds.every((id, index) => id === nextCards[index]?.interruptId);

  if (selection.interruptId === nextId && isSameCardIds) {
    return selection;
  }

  return {
    interruptId: nextId,
    cardIds: nextCards.length > 0 ? nextCards.map((card) => card.interruptId) : EMPTY_CARD_IDS
  };
};
