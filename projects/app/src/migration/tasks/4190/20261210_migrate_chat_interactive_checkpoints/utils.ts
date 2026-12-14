import { requiresExplicitChatSourceType } from '@fastgpt/global/common/chat/source';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import {
  InteractiveCardStatusWriteSchema,
  PersistedInteractiveCardWriteSchema
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { Types } from '@fastgpt/service/common/mongo';
import type { ChatSourceParams } from '@fastgpt/service/core/chat/source';
import { toClientInteractiveCard } from '@fastgpt/service/core/chat/interactiveCard';

const MAX_LEGACY_UNWRAP_DEPTH = 100;

const WORKFLOW_VARIABLE_CHECKPOINT_MEMORY_PREFIX = 'workflow-variable-checkpoint/';
const LEGACY_AGENT_LOOP_MEMORY_PREFIX = 'agentLoopMemory-';

const VALID_CHAT_ROLES = new Set<string>(Object.values(ChatRoleEnum));
const LEGACY_WRAPPER_TYPES = new Set<string>([
  'childrenInteractive',
  'toolChildrenInteractive',
  'loopInteractive',
  'loopRunInteractive'
]);

export type RawProjectedChatItem = {
  _id: Types.ObjectId;
  __v?: unknown;
  sourceType?: unknown;
  appId?: unknown;
  chatId?: unknown;
  dataId?: unknown;
  obj?: unknown;
  value?: unknown;
  memories?: unknown;
};

type ChatItemChatScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
};

export type ChatInteractiveBatchStats = {
  shrunkItems: number;
  prunedMemoryItems: number;
};

type ChatItemMongoUpdate = {
  $set?: Record<string, unknown>;
  $unset?: Record<string, ''>;
};

export type ChatItemCardCompactOp = {
  filter: Record<string, unknown>;
  update: ChatItemMongoUpdate;
};

export type ChatItemMemoryCompactOp = {
  id: Types.ObjectId;
  expectedVersion: number | null;
  update: ChatItemMongoUpdate;
};

type ChatItemCompactOperations = {
  cardOp?: ChatItemCardCompactOp;
  memoryOp?: ChatItemMemoryCompactOp;
};

type PruneLegacyMemoriesResult = {
  hasLegacyMemories: boolean;
  /** `undefined` 表示清理后无剩余键，应执行 `$unset: { memories: '' }`；否则执行 `$set`。 */
  nextMemories: Record<string, unknown> | undefined;
};

/** 判断值是否为纯粹普通对象（排除 Date / ObjectId / Buffer / 数组等实例）。 */
export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 递归剥离普通对象自有 `undefined` 属性，防止 MongoDB 原生驱动写入 BSON `null`。 */
const stripUndefinedDeep = <T>(value: T): T => {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as T;
  }
  if (isPlainObject(value)) {
    const cleaned: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (entryValue !== undefined) {
        cleaned[key] = stripUndefinedDeep(entryValue);
      }
    }
    return cleaned as T;
  }
  return value;
};

export const parseRequiredDataId = (rawDataId: unknown): string => {
  if (typeof rawDataId !== 'string' || rawDataId.trim().length === 0) {
    throw new Error('ChatItem dataId is missing or invalid');
  }
  return rawDataId;
};

/** 解析 `ChatItem.__v` 乐观版本号：仅兼容缺失/`null` 与非负安全整数，其余非法值抛错走单条隔离。 */
export const parseChatItemVersion = (rawVersion: unknown): number | null => {
  if (rawVersion === undefined || rawVersion === null) return null;
  if (typeof rawVersion === 'number' && Number.isSafeInteger(rawVersion) && rawVersion >= 0) {
    return rawVersion;
  }
  throw new Error('ChatItem __v is invalid');
};

/** 仅在需要查询同会话后续消息区分 `submitted`/`expired` 时解析会话定位字段。 */
export const parseChatItemChatScope = (rawDoc: RawProjectedChatItem): ChatItemChatScope => {
  const parsedSourceId = EntityIdSchema.safeParse(rawDoc.appId);
  if (!parsedSourceId.success) throw new Error('ChatItem appId/sourceId is missing or invalid');

  if (typeof rawDoc.chatId !== 'string' || rawDoc.chatId.trim().length === 0) {
    throw new Error('ChatItem chatId is missing or invalid');
  }

  const sourceType = (() => {
    if (rawDoc.sourceType === null || rawDoc.sourceType === undefined) {
      return ChatSourceTypeEnum.app;
    }
    const parsed = ChatSourceTypeSchema.safeParse(rawDoc.sourceType);
    if (!parsed.success) {
      throw new Error(`ChatItem sourceType "${String(rawDoc.sourceType)}" is invalid`);
    }
    return parsed.data;
  })();

  return {
    sourceType,
    sourceId: parsedSourceId.data,
    chatId: rawDoc.chatId
  };
};

/**
 * 判定 `value[i].interactive` 是否为 4.18 及更早版本旧卡片或损坏载荷：
 * 已上线的 4.18 卡片不含 `status` / `interruptId`，4.19 新卡片写入前已完成瘦身定格。
 */
export const isLegacyInteractiveValue = (rawInteractive: unknown): boolean =>
  !isPlainObject(rawInteractive) ||
  typeof rawInteractive.interruptId !== 'string' ||
  rawInteractive.interruptId.length === 0 ||
  typeof rawInteractive.status !== 'string' ||
  !InteractiveCardStatusWriteSchema.safeParse(rawInteractive.status).success;

/** 判定 4.18 暂停 Agent 遗留在 `ChatItem.memories` 中的消息数组形态键（合法记忆均为对象）。 */
const isLegacyAgentTranscriptMemory = (rawValue: unknown): boolean =>
  Array.isArray(rawValue) &&
  rawValue.length > 0 &&
  rawValue.every(
    (item) =>
      isPlainObject(item) &&
      typeof item.obj === 'string' &&
      VALID_CHAT_ROLES.has(item.obj) &&
      Array.isArray(item.value)
  );

/** 裁剪 4.18 旧断点与暂停 Agent 记忆键，保留 `classifyQuestion` / `extract` 对象型记忆。 */
export const pruneLegacyMemories = (rawMemories: unknown): PruneLegacyMemoriesResult => {
  if (rawMemories === null || rawMemories === undefined) {
    return { hasLegacyMemories: false, nextMemories: undefined };
  }
  if (!isPlainObject(rawMemories)) {
    return { hasLegacyMemories: true, nextMemories: undefined };
  }

  let hasLegacyMemories = false;
  const preserved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawMemories)) {
    const isLegacyKey =
      key.startsWith(WORKFLOW_VARIABLE_CHECKPOINT_MEMORY_PREFIX) ||
      key.startsWith(LEGACY_AGENT_LOOP_MEMORY_PREFIX) ||
      isLegacyAgentTranscriptMemory(value);
    if (isLegacyKey) {
      hasLegacyMemories = true;
      continue;
    }
    if (value !== undefined) {
      preserved[key] = stripUndefinedDeep(value);
    } else {
      hasLegacyMemories = true;
    }
  }

  if (!hasLegacyMemories) {
    return { hasLegacyMemories: false, nextMemories: preserved };
  }
  return {
    hasLegacyMemories: true,
    nextMemories: Object.keys(preserved).length > 0 ? preserved : undefined
  };
};

/** 将 `pruneLegacyMemories` 裁剪结果映射为 MongoDB `$set` / `$unset` 更新体。 */
export const buildMemoryMongoUpdate = (
  memoriesCheck: PruneLegacyMemoriesResult
): ChatItemMongoUpdate =>
  memoriesCheck.nextMemories
    ? { $set: { memories: memoriesCheck.nextMemories } }
    : { $unset: { memories: '' } };

/** 查找 AI 消息 `value[]` 中最后一个非 `displayOnly` 且存在 `interactive` 的槽位下标。 */
const findLastVisibleInteractiveIndex = (values: readonly unknown[]): number => {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const slot = values[i];
    if (isPlainObject(slot) && !slot.displayOnly && slot.interactive !== undefined) {
      return i;
    }
  }
  return -1;
};

/**
 * 判断 AI 消息尾部的旧交互卡片是否依赖同会话后续消息来区分 `submitted` 与 `expired`：
 * 仅尾槽为无 `submitted` 的旧 `userInput`、或 `agentAsk` / `workflowBuilderPreview` 时需要点查。
 */
export const needsNextVisibleItemLookup = (rawValues: readonly unknown[]): boolean => {
  const lastVisibleIdx = findLastVisibleInteractiveIndex(rawValues);
  if (lastVisibleIdx < 0) return false;

  const slot = rawValues[lastVisibleIdx];
  if (!isPlainObject(slot) || slot.interactive === undefined) return false;
  if (!isLegacyInteractiveValue(slot.interactive)) return false;

  const rawInteractive = slot.interactive;
  if (!isPlainObject(rawInteractive) || typeof rawInteractive.status === 'string') {
    return false;
  }

  const visited = new WeakSet<object>();
  let current: Record<string, unknown> = rawInteractive;
  for (let depth = 0; depth < MAX_LEGACY_UNWRAP_DEPTH; depth += 1) {
    visited.add(current);
    const params = current.params;
    if (isPlainObject(params) && 'childrenResponse' in params) {
      const next = params.childrenResponse;
      if (!isPlainObject(next) || visited.has(next)) return false;
      current = next;
      continue;
    }
    break;
  }

  if (typeof current.type !== 'string' || LEGACY_WRAPPER_TYPES.has(current.type)) {
    return false;
  }

  if (current.type === 'agentAsk' || current.type === 'workflowBuilderPreview') {
    return true;
  }
  if (current.type === 'userInput') {
    return !(isPlainObject(current.params) && Boolean(current.params.submitted));
  }
  return false;
};

/**
 * 构建单个 `ChatItem` 的瘦身更新操作（卡片更新与旧记忆清理分离）：
 * - 对无 `status` 的旧卡加 `value.<idx>.interactive.status: { $exists: false }` CAS 条件，
 *   防止在线并发窗口覆盖 4.19 `sealLegacyTailInteractiveInTx` 已写入的 `expired` 状态；
 * - 旧记忆清理携带读取时的 `__v` 乐观版本，事务内冲突时重读最新记忆再裁剪，避免覆盖并发续跑新写入的记忆。
 */
export const buildChatItemCompactOperations = ({
  rawId,
  rawVersion,
  rawValues,
  memoriesCheck,
  chatItemDataId,
  hasMoreNext,
  hasFollowingHuman
}: {
  rawId: Types.ObjectId;
  rawVersion?: unknown;
  rawValues: readonly unknown[];
  memoriesCheck: PruneLegacyMemoriesResult;
  chatItemDataId?: string;
  hasMoreNext: boolean;
  hasFollowingHuman: boolean;
}): ChatItemCompactOperations => {
  const cardSet: Record<string, unknown> = {};
  const cardUnset: Record<string, ''> = {};
  const cardFilter: Record<string, unknown> = { _id: rawId };

  const lastVisibleIdx = !hasMoreNext ? findLastVisibleInteractiveIndex(rawValues) : -1;

  rawValues.forEach((slot, idx) => {
    if (!isPlainObject(slot) || slot.interactive === undefined) return;
    if (!isLegacyInteractiveValue(slot.interactive)) return;

    const isTailSlot = !hasMoreNext && idx === lastVisibleIdx;
    const projected = toClientInteractiveCard(slot.interactive, {
      chatItemDataId,
      valueIndex: idx,
      isTailItem: isTailSlot,
      hasMoreNext: hasMoreNext || !isTailSlot,
      hasFollowingHuman: isTailSlot ? hasFollowingHuman : false,
      keepInternalFields: true
    });
    const validated = projected
      ? PersistedInteractiveCardWriteSchema.safeParse(stripUndefinedDeep(projected))
      : undefined;

    if (validated?.success) {
      cardSet[`value.${idx}.interactive`] = stripUndefinedDeep(validated.data);
    } else {
      cardUnset[`value.${idx}.interactive`] = '';
    }

    // 仅对原本无 status 的旧卡加存在性 CAS，保留对已带非法 status 脏数据的清理能力。
    if (!(isPlainObject(slot.interactive) && 'status' in slot.interactive)) {
      cardFilter[`value.${idx}.interactive.status`] = { $exists: false };
    }
  });

  const hasCardSet = Object.keys(cardSet).length > 0;
  const hasCardUnset = Object.keys(cardUnset).length > 0;
  const cardOp =
    hasCardSet || hasCardUnset
      ? {
          filter: cardFilter,
          update: {
            ...(hasCardSet ? { $set: cardSet } : {}),
            ...(hasCardUnset ? { $unset: cardUnset } : {})
          }
        }
      : undefined;

  const memoryOp = memoriesCheck.hasLegacyMemories
    ? {
        id: rawId,
        expectedVersion: parseChatItemVersion(rawVersion),
        update: buildMemoryMongoUpdate(memoriesCheck)
      }
    : undefined;

  return { cardOp, memoryOp };
};

/** 迁移批扫描使用原生 Mongo 集合查询，显式兼容 ObjectId 存量 `appId` 字段。 */
export const buildChatSourceAggregateMatch = ({
  sourceType,
  sourceId
}: ChatSourceParams): Record<string, unknown> => {
  const physicalSourceId = Types.ObjectId.isValid(sourceId)
    ? new Types.ObjectId(sourceId)
    : sourceId;

  if (sourceType === ChatSourceTypeEnum.app) {
    return {
      appId: physicalSourceId,
      $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
    };
  }

  if (requiresExplicitChatSourceType(sourceType)) {
    return {
      appId: physicalSourceId,
      sourceType
    };
  }

  const exhaustiveCheck: never = sourceType;
  throw new Error(`Unsupported chat source type: ${exhaustiveCheck}`);
};
