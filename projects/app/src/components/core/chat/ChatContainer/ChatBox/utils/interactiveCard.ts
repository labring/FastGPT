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

/**
 * 合并服务端 init 快照 `activeInterrupts` 与前端实时 `chatRecords` 中的待处理交互卡片：
 * - 任何已在 `chatRecords` 或本地乐观集合中进入非 `pending`（`submitted`/`expired`）终态的卡片立即排除，
 *   防止过时的 init 快照把已提交卡片重新复活；
 * - 若最后一条消息已是 Human（尚未收到新一轮 AI 输出），仅保留仍在活跃态的 init 卡片或清空，
 *   保持 `paymentPause` 独占优先级一致。
 */
export const mergeActiveInterruptCards = ({
  histories,
  initInterrupts,
  locallyClosedIds
}: {
  histories: readonly (ChatItemObjItemType & { dataId?: string })[];
  initInterrupts?: readonly ClientInteractiveCard[];
  locallyClosedIds?: ReadonlySet<string>;
}): ClientInteractiveCard[] => {
  const closedIds = new Set<string>(locallyClosedIds ?? []);
  const lastIndex = histories.length - 1;
  const lastRecord = lastIndex >= 0 ? histories[lastIndex] : undefined;

  for (let i = 0; i < histories.length; i += 1) {
    const record = histories[i];
    if (record.obj !== ChatRoleEnum.AI) continue;
    const isTailRecord = i === lastIndex;
    for (const val of record.value) {
      if (!val.interactive) continue;
      const card = parseClientInteractiveCard(val.interactive);
      // 任何已结束的卡片，或属于更早历史轮次的旧卡片，都不能被过时的 init 快照重新复活。
      if (card && (!isTailRecord || !isPendingInteractiveCard(card))) {
        closedIds.add(card.interruptId);
      }
    }
  }

  // 最新一条已是 Human 回复（如新轮次刚发出或 query 模式追问已答复），不再展示上一轮的挂起卡片。
  if (lastRecord?.obj === ChatRoleEnum.Human) {
    return [];
  }

  const fromRecords = findAllActivePendingInteractives(histories)
    .map((item) => item.card)
    .filter((card) => !closedIds.has(card.interruptId));

  const seenIds = new Set(fromRecords.map((card) => card.interruptId));
  const merged: ClientInteractiveCard[] = [...fromRecords];

  if (initInterrupts && initInterrupts.length > 0) {
    for (const rawCard of initInterrupts) {
      const card = parseClientInteractiveCard(rawCard);
      if (
        !card ||
        !isPendingInteractiveCard(card) ||
        closedIds.has(card.interruptId) ||
        seenIds.has(card.interruptId)
      ) {
        continue;
      }
      seenIds.add(card.interruptId);
      merged.push(card);
    }
  }

  const paymentPause = merged.find((card) => card.type === 'paymentPause');
  return paymentPause ? [paymentPause] : merged;
};
