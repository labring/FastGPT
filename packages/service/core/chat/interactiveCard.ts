import type z from 'zod';
import type {
  ChatItemInteractiveEntryPatch,
  ChatItemProjectedDTO
} from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { getSecretCipherValue, parseSecretValue } from '@fastgpt/global/common/secret/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { decryptSecretValue, encryptSecretValue } from '../../common/secret/utils';
import { isAuthorizedChatFileS3Key, parseChatFileS3Key } from '../../common/s3/sources/chat/key';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { normalizeChatFileStoreValues } from './fileStoreValue';
import {
  HistoricalAIChatItemValueItemSchema,
  HistoricalChatItemSchema,
  HistoricalSystemChatItemValueItemSchema,
  HistoricalUserChatItemValueItemSchema,
  type AIChatItemValueItemType,
  type ChatItemMiniType,
  type HistoricalChatItemType,
  type HistoricalChatItemWithResponsesType
} from '@fastgpt/global/core/chat/type';
import { getLogger, LogCategories } from '../../common/logger';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem,
  WorkflowInterruptAnswerPayload
} from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  getInteractiveContinuationMode,
  normalizeUserInputFormItem
} from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import {
  ClientInteractiveCardSchema,
  InteractivePromptPayloadSchema,
  PersistedInteractiveCardSchema,
  PersistedInteractiveCardWriteSchema,
  type ClientInteractiveCard,
  type InteractiveCardStatus,
  type PersistedInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';

const MAX_LEGACY_INTERACTIVE_DEPTH = 100;
const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);
/** 出站历史/SSE 密码字段脱敏占位：保留 `{ secret }` 结构以保活前端 `isConfigured` 展示，绝不泄露真实密文。 */
const MASKED_INTERACTIVE_SECRET_PLACEHOLDER = '__masked__';

const LEGACY_CHILD_WRAPPER_TYPES = new Set([
  'childrenInteractive',
  'toolChildrenInteractive',
  'loopInteractive',
  'loopRunInteractive'
]);

const normalizeUserInputLeaf = (raw: Record<string, unknown>): Record<string, unknown> => {
  if (raw.type !== 'userInput' || !isPlainRecord(raw.params)) {
    return raw;
  }
  if (!Array.isArray(raw.params.inputForm)) {
    return raw;
  }
  const normalizedInputForm = raw.params.inputForm.map((formItem) =>
    isPlainRecord(formItem) ? normalizeUserInputFormItem(formItem) : formItem
  );
  return {
    ...raw,
    params: {
      ...raw.params,
      inputForm: normalizedInputForm
    }
  };
};

const extractLegacyParentToolCallId = (wrapper: Record<string, unknown>): string | undefined => {
  const params = wrapper.params;
  if (!isPlainRecord(params)) return undefined;
  const directId = params.toolCallId;
  if (typeof directId === 'string' && directId.trim().length > 0) {
    return directId;
  }
  if (isPlainRecord(params.toolParams)) {
    const legacyId = params.toolParams.toolCallId;
    if (typeof legacyId === 'string' && legacyId.trim().length > 0) {
      return legacyId;
    }
  }
  return undefined;
};

const hasUnmaskedPasswordSecret = (card: Record<string, unknown>): boolean => {
  if (card.type !== 'userInput' || !isPlainRecord(card.params)) return false;
  if (!Array.isArray(card.params.inputForm)) return false;
  return card.params.inputForm.some((item) => {
    if (!isPlainRecord(item) || item.type !== FlowNodeInputTypeEnum.password) return false;
    const cipher = getSecretCipherValue(item.value);
    if (cipher && cipher !== MASKED_INTERACTIVE_SECRET_PLACEHOLDER) return true;
    const secretVal = parseSecretValue(item.value);
    if (secretVal && 'value' in secretVal && secretVal.value !== '') return true;
    return typeof item.value === 'string' && item.value !== '';
  });
};

const maskPasswordFormValuesForClient = <T extends ClientInteractiveCard>(card: T): T => {
  if (card.type !== 'userInput' || !hasUnmaskedPasswordSecret(card as Record<string, unknown>)) {
    return card;
  }
  return {
    ...card,
    params: {
      ...card.params,
      inputForm: card.params.inputForm.map((item) => {
        if (item.type !== FlowNodeInputTypeEnum.password) return item;
        const cipher = getSecretCipherValue(item.value);
        if (cipher && cipher !== MASKED_INTERACTIVE_SECRET_PLACEHOLDER) {
          return { ...item, value: { secret: MASKED_INTERACTIVE_SECRET_PLACEHOLDER } };
        }
        const secretVal = parseSecretValue(item.value);
        if (secretVal && 'value' in secretVal && secretVal.value !== '') {
          return { ...item, value: { secret: MASKED_INTERACTIVE_SECRET_PLACEHOLDER } };
        }
        if (typeof item.value === 'string' && item.value !== '') {
          return { ...item, value: { secret: MASKED_INTERACTIVE_SECRET_PLACEHOLDER } };
        }
        return item;
      })
    }
  };
};

/** 为面向客户端的已结束 userInput 卡片派生只读兼容字段 `params.submitted: true` 并剥离密码真实密文（数据库不双写）。 */
const deriveClientInteractiveCompatFields = (
  card: ClientInteractiveCard
): ClientInteractiveCard => {
  if (card.type !== 'userInput') return card;
  const maskedCard = maskPasswordFormValuesForClient(card);
  if (maskedCard.status === 'pending') {
    if (!Object.hasOwn(maskedCard.params, 'submitted')) return maskedCard;
    const { submitted: _omitted, ...params } = maskedCard.params;
    return { ...maskedCard, params };
  }
  return maskedCard.params.submitted === true
    ? maskedCard
    : { ...maskedCard, params: { ...maskedCard.params, submitted: true } };
};

const needsClientInteractiveProjection = (card: unknown): boolean =>
  isPlainRecord(card) &&
  (Object.hasOwn(card, 'parentToolCallId') ||
    Object.hasOwn(card, 'parentModelResponseId') ||
    hasUnmaskedPasswordSecret(card) ||
    (card.type === 'userInput' &&
      (card.status === 'pending'
        ? isPlainRecord(card.params) && Object.hasOwn(card.params, 'submitted')
        : !isPlainRecord(card.params) || card.params.submitted !== true)));

/** 将服务端 PendingInterruptEntry 投影为公开扁平 ClientInteractiveCard（供 SSE / 调试共用，零内部字段）。 */
export const buildClientInteractiveCardFromInterrupt = ({
  entry,
  status = 'pending'
}: {
  entry: PendingInterruptEntry;
  status?: InteractiveCardStatus;
}): ClientInteractiveCard =>
  deriveClientInteractiveCompatFields({
    ...entry.prompt,
    interruptId: entry.interruptId,
    status,
    ...(entry.nodeName ? { nodeName: entry.nodeName } : {})
  });

/** 将服务端 PendingInterruptEntry 构建为 ChatItem 持久化卡片（附带内部归属字段，出站自动剥离）。 */
export const buildPersistedInteractiveCardFromInterrupt = ({
  entry,
  status = 'pending'
}: {
  entry: PendingInterruptEntry;
  status?: InteractiveCardStatus;
}): PersistedInteractiveCard => ({
  ...entry.prompt,
  interruptId: entry.interruptId,
  status,
  ...(entry.nodeName ? { nodeName: entry.nodeName } : {}),
  ...(entry.parentToolCallId ? { parentToolCallId: entry.parentToolCallId } : {}),
  ...(entry.parentModelResponseId ? { parentModelResponseId: entry.parentModelResponseId } : {})
});

/**
 * 按目标中断卡片定义校验并归一化单条结构化答卷载荷（冷/热受理入口共用同一规则）：
 * - 仅 `continue` 续跑模式（`paymentPause`）允许省略或空载荷；
 * - `userSelect` 要求非空字符串或 `{ value: string }` 并归一化为字符串；
 * - `userInput` 要求普通对象或可解析为对象的 JSON 字符串，并仅按 `fileSelect` 字段归一化文件数组；
 * - `query` 续跑模式（`agentAsk` / `workflowBuilderPreview`）要求非空载荷。
 */
const unwrapCompatSelectPayload = (payload: unknown): string | undefined => {
  if (typeof payload === 'string') return payload;
  if (
    isPlainRecord(payload) &&
    typeof payload.value === 'string' &&
    Object.keys(payload).length === 1
  ) {
    return payload.value;
  }
  return undefined;
};

const parseRecordPayload = (payload: unknown): Record<string, unknown> | undefined => {
  if (isPlainRecord(payload)) return payload;
  if (typeof payload === 'string') {
    try {
      const parsed: unknown = JSON.parse(payload);
      return isPlainRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

const getUserInputPasswordKeys = (entry?: PendingInterruptEntry): Set<string> =>
  entry?.prompt.type === 'userInput'
    ? new Set(
        entry.prompt.params.inputForm
          .filter((item) => item.type === FlowNodeInputTypeEnum.password)
          .map((item) => item.key)
      )
    : new Set();

const isUserInputRequiredValuePresent = (
  formItem: Extract<ClientInteractiveCard, { type: 'userInput' }>['params']['inputForm'][number],
  value: unknown
): boolean => {
  if (value === undefined || value === null) return false;
  if (formItem.type === FlowNodeInputTypeEnum.switch) {
    return typeof value === 'boolean';
  }
  if (formItem.type === FlowNodeInputTypeEnum.numberInput) {
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'string') return value.trim().length > 0 && Number.isFinite(Number(value));
    return false;
  }
  if (formItem.type === FlowNodeInputTypeEnum.password) {
    if (getSecretCipherValue(value)) return true;
    if (typeof value === 'string') return value.length > 0;
    const secretVal = parseSecretValue(value);
    return Boolean(secretVal && 'value' in secretVal && secretVal.value.length > 0);
  }
  if (
    formItem.type === FlowNodeInputTypeEnum.fileSelect ||
    formItem.type === FlowNodeInputTypeEnum.multipleSelect
  ) {
    return Array.isArray(value) && value.length > 0;
  }
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
};

export const normalizeAndValidateInterruptAnswer = ({
  entry,
  payload
}: {
  entry: PendingInterruptEntry;
  payload?: WorkflowInterruptAnswerPayload;
}): { normalizedPayload?: WorkflowInterruptAnswerPayload } => {
  if (entry.prompt.type === 'paymentPause') {
    return { ...(payload !== undefined ? { normalizedPayload: payload } : {}) };
  }

  if (entry.prompt.type === 'userSelect') {
    const selected = unwrapCompatSelectPayload(payload);
    if (!selected || selected.trim().length === 0) {
      throw new UserConfigError('Interactive selection answer payload is required');
    }
    const validOptions = entry.prompt.params.userSelectOptions;
    if (validOptions.length > 0 && !validOptions.some((option) => option.value === selected)) {
      throw new UserConfigError('Interactive selection answer is not in available options');
    }
    return { normalizedPayload: selected };
  }

  if (entry.prompt.type === 'userInput') {
    const rawRecord = parseRecordPayload(payload);
    if (!rawRecord) {
      throw new UserConfigError('Interactive form answer payload is required');
    }

    const normalizedRecord: Record<string, unknown> = { ...rawRecord };

    // 单一流水线：先补入允许的 defaultValue -> 统一执行字段归一化 -> 对归一化最终值做必填校验并交付下游。
    for (const formItem of entry.prompt.params.inputForm) {
      const hasProvidedValue =
        Object.hasOwn(normalizedRecord, formItem.key) &&
        normalizedRecord[formItem.key] !== undefined;
      if (hasProvidedValue || formItem.defaultValue === undefined) continue;
      if (
        formItem.type === FlowNodeInputTypeEnum.fileSelect &&
        !Array.isArray(formItem.defaultValue)
      ) {
        continue;
      }
      normalizedRecord[formItem.key] = formItem.defaultValue;
    }

    for (const formItem of entry.prompt.params.inputForm) {
      const fieldKey = formItem.key;
      const fieldVal = normalizedRecord[fieldKey];
      if (formItem.type === FlowNodeInputTypeEnum.fileSelect) {
        if (Array.isArray(fieldVal)) {
          normalizedRecord[fieldKey] = normalizeChatFileStoreValues(
            fieldVal.map((item) => {
              if (typeof item === 'string') return { url: item.trim() };
              if (isPlainRecord(item)) {
                return {
                  ...item,
                  ...(typeof item.url === 'string' ? { url: item.url.trim() } : {}),
                  ...(typeof item.key === 'string' ? { key: item.key.trim() } : {})
                };
              }
              return item;
            })
          );
        }
        continue;
      }
      if (formItem.type === FlowNodeInputTypeEnum.password) {
        if (fieldVal === undefined) continue;
        if (fieldVal === null) {
          normalizedRecord[fieldKey] = encryptSecretValue({ value: '' });
          continue;
        }
        if (typeof fieldVal === 'string') {
          normalizedRecord[fieldKey] = encryptSecretValue({ value: fieldVal });
          continue;
        }
        // 前端 SecretValueInput 提交 `{ value: string }`；严格拒绝 `{ secret }` 与 `{ ref }` 防止密文预言机与密钥引用穿透。
        const secretValue = parseSecretValue(fieldVal);
        if (!secretValue || !('value' in secretValue)) {
          throw new UserConfigError(`Invalid password field payload: ${fieldKey}`);
        }
        normalizedRecord[fieldKey] = encryptSecretValue(secretValue);
      }
    }

    for (const formItem of entry.prompt.params.inputForm) {
      if (!formItem.required) continue;
      if (!isUserInputRequiredValuePresent(formItem, normalizedRecord[formItem.key])) {
        throw new UserConfigError(`Required interactive form field is missing: ${formItem.key}`);
      }
    }

    return { normalizedPayload: normalizedRecord };
  }

  // query 模式（agentAsk / workflowBuilderPreview）要求明确非空答卷
  if (
    payload === undefined ||
    (typeof payload === 'string' && payload.trim().length === 0) ||
    (isPlainRecord(payload) && Object.keys(payload).length === 0)
  ) {
    throw new UserConfigError('Interactive answer payload is required');
  }
  return { normalizedPayload: payload };
};

/**
 * 将结构化中断回答列表格式化为标准文本数组，供入口审核（Entry Guard）、外链 Hook 与跨进程兼容文本共用。
 * 单条回答保持原语义文本/JSON 序列化（对 `{ value: string }` 单选对象解包为纯文本以兼容滚动混跑期旧 Worker），
 * 多条回答按行拼接以便审核覆盖所有提交内容。
 */
export const formatInterruptAnswersText = (
  answers: readonly (Pick<WorkflowInterruptAnswerItem, 'payload'> & {
    entry?: PendingInterruptEntry;
  })[],
  options?: { omitPasswordFields?: boolean }
): string => {
  const serializeRecord = (
    record: Record<string, unknown>,
    entry?: PendingInterruptEntry
  ): string => {
    let payloadForText: Record<string, unknown> = record;
    if (options?.omitPasswordFields) {
      const passwordKeys = getUserInputPasswordKeys(entry);
      const filteredEntries = Object.entries(record).filter(
        ([key, val]) => !passwordKeys.has(key) && !(isPlainRecord(val) && parseSecretValue(val))
      );
      if (filteredEntries.length === 0) return '';
      if (filteredEntries.length !== Object.keys(record).length) {
        payloadForText = Object.fromEntries(filteredEntries);
      }
    }
    try {
      return JSON.stringify(payloadForText);
    } catch {
      return String(payloadForText);
    }
  };

  return answers
    .map((item) => {
      if (item.payload === undefined || item.payload === null) return '';

      // 与执行校验共用按 prompt.type 解析口径：userInput 统一将对象或 JSON 字符串解析为记录，
      // 不可解析时 fail-closed 返回空串，绝不将未过滤 JSON 原文泄入分享 hookUrl 或审核。
      if (item.entry?.prompt.type === 'userInput') {
        const parsedRecord = parseRecordPayload(item.payload);
        return parsedRecord ? serializeRecord(parsedRecord, item.entry) : '';
      }

      const plainText = unwrapCompatSelectPayload(item.payload);
      if (plainText !== undefined) return plainText;
      if (isPlainRecord(item.payload)) {
        return serializeRecord(item.payload, item.entry);
      }
      try {
        return JSON.stringify(item.payload);
      } catch {
        return String(item.payload);
      }
    })
    .filter((part) => part.length > 0)
    .join('\n');
};

/**
 * 从已落盘（或待落盘）AI 消息的 `submitted` 表单卡片中，仅提取 `fileSelect` 字段下经校验归属的聊天 S3 文件 key，
 * 避免普通选项 `key` 或任意未校验字符串中的伪造 key 进入 `removeS3TTL`。
 */
export const extractPersistedUserInputFileKeys = ({
  values,
  scope
}: {
  values?: readonly AIChatItemValueItemType[];
  scope?: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    uid: string;
    chatId?: string;
  };
}): string[] => {
  if (!values || values.length === 0) return [];
  const keys = new Set<string>();
  for (const item of values) {
    const card = item.interactive;
    if (!card || card.type !== 'userInput' || card.status !== 'submitted') continue;
    for (const formItem of card.params.inputForm) {
      if (formItem.type !== FlowNodeInputTypeEnum.fileSelect || !Array.isArray(formItem.value)) {
        continue;
      }
      for (const file of formItem.value) {
        if (!isPlainRecord(file) || typeof file.key !== 'string' || !file.key) continue;
        if (!parseChatFileS3Key(file.key)) continue;
        if (scope && !isAuthorizedChatFileS3Key({ key: file.key, ...scope })) continue;
        keys.add(file.key);
      }
    }
  }
  return Array.from(keys);
};

/**
 * 将单条交互答卷载荷应用到对应持久化卡片（供 saveChat 冷恢复落库与 WorkflowQueue 热唤醒复用）：
 * - `userSelect`：写入 `userSelectedVal` 并置 `status: 'submitted'`；
 * - `userInput`：逐项回填 `inputForm`（密码加密存储、文件数组归一化）并置 `status: 'submitted'`；
 * - 其余类型原样返回。
 */
export const applyInteractiveAnswerToPersistedCard = ({
  card,
  payload,
  fallbackText,
  fallbackRecord
}: {
  card: PersistedInteractiveCard;
  payload?: unknown;
  fallbackText?: string;
  fallbackRecord?: Record<string, unknown>;
}): PersistedInteractiveCard => {
  if (card.type === 'userSelect') {
    const selectedVal = unwrapCompatSelectPayload(payload) ?? fallbackText ?? '';
    return {
      ...card,
      status: 'submitted',
      params: {
        ...card.params,
        userSelectedVal: selectedVal
      }
    };
  }

  if (card.type === 'userInput') {
    const formValues = parseRecordPayload(payload) ?? fallbackRecord;

    const nextInputForm = formValues
      ? card.params.inputForm.map((item) => {
          const itemValue = formValues[item.key];
          if (itemValue === undefined) return item;

          if (item.type === FlowNodeInputTypeEnum.password) {
            const decryptedVal = decryptSecretValue(itemValue);
            if (typeof decryptedVal === 'string') {
              return {
                ...item,
                value: encryptSecretValue({ value: decryptedVal })
              };
            }
            return {
              ...item,
              value: itemValue
            };
          }

          if (item.type === FlowNodeInputTypeEnum.fileSelect) {
            return {
              ...item,
              value: Array.isArray(itemValue) ? normalizeChatFileStoreValues(itemValue) : itemValue
            };
          }

          return {
            ...item,
            value: itemValue
          };
        })
      : card.params.inputForm;

    return {
      ...card,
      status: 'submitted',
      params: {
        ...card.params,
        inputForm: nextInputForm
      }
    };
  }

  return card;
};

/** 面向客户端出站边界统一投影交互卡片：剥离服务端内部字段（如 parentToolCallId），并为非 pending 的 userInput 派生兼容字段 params.submitted: true。 */
export const stripInternalInteractiveFields = <
  T extends ChatItemMiniType | HistoricalChatItemType | HistoricalChatItemWithResponsesType
>(
  histories: readonly T[]
): T[] =>
  histories.map((item) => {
    if (item.obj !== ChatRoleEnum.AI || !Array.isArray(item.value)) {
      return item;
    }
    const needsProjection = item.value.some((value) =>
      needsClientInteractiveProjection(value.interactive)
    );
    if (!needsProjection) {
      return item;
    }
    return {
      ...item,
      value: item.value.map((value) => {
        if (!value.interactive || !needsClientInteractiveProjection(value.interactive)) {
          return value;
        }
        const parsed = ClientInteractiveCardSchema.safeParse(value.interactive);
        if (!parsed.success) {
          const { interactive: _dropped, ...rest } = value;
          return rest;
        }
        return {
          ...value,
          interactive: deriveClientInteractiveCompatFields(parsed.data)
        };
      })
    };
  });

/**
 * 将尾消息中已无活跃断点（既不在 `pendingInterrupts` 也不在 `activeRun.activeInterrupts`）的僵尸 `pending` 卡片
 * 在读边界收敛为 `expired`（保持纯只读投影，绝不误杀运行中热早推卡片）。
 */
export const reconcileTailPendingInteractiveCards = <
  T extends ChatItemMiniType | HistoricalChatItemType | HistoricalChatItemWithResponsesType
>({
  histories,
  hasMoreNext,
  activeInterruptIds
}: {
  histories: readonly T[];
  hasMoreNext: boolean;
  activeInterruptIds: ReadonlySet<string>;
}): T[] => {
  if (hasMoreNext || histories.length === 0) return [...histories];
  const lastIndex = histories.length - 1;
  const lastItem = histories[lastIndex];
  if (lastItem.obj !== ChatRoleEnum.AI || !Array.isArray(lastItem.value)) {
    return [...histories];
  }
  const hasStalePending = lastItem.value.some(
    (entry) =>
      !entry.displayOnly &&
      entry.interactive?.status === 'pending' &&
      !activeInterruptIds.has(entry.interactive.interruptId)
  );
  if (!hasStalePending) return [...histories];

  const nextList = [...histories];
  nextList[lastIndex] = {
    ...lastItem,
    value: lastItem.value.map((entry) => {
      if (
        entry.displayOnly ||
        entry.interactive?.status !== 'pending' ||
        activeInterruptIds.has(entry.interactive.interruptId)
      ) {
        return entry;
      }
      return {
        ...entry,
        interactive: deriveClientInteractiveCompatFields({
          ...entry.interactive,
          status: 'expired'
        })
      };
    })
  };
  return nextList;
};

export type ToClientInteractiveCardContext = {
  chatItemDataId?: string;
  valueIndex?: number;
  /** 该交互卡片是否位于当前页最后一条可见 AI 消息中（支持同轮并行多 pending 卡片共存）。 */
  isTailMessage?: boolean;
  /** 该交互卡片是否为当前会话/页中最后一条可见交互项（兼容旧版未标记 submitted 的非尾项 userInput）。 */
  isTailItem?: boolean;
  /** 当前分页之后是否还有更新的消息（非尾页翻页时历史卡片一律视为已结束）。 */
  hasMoreNext?: boolean;
  /** 该 AI 消息之后是否紧跟 Human 消息（用于推导旧版存量 agentAsk / workflowBuilderPreview 完成态）。 */
  hasFollowingHuman?: boolean;
  /** 是否保留服务端内部字段 parentToolCallId（默认 false，面向客户端出站时自动剥离）。 */
  keepInternalFields?: boolean;
};

/**
 * 历史读边界统一只读投影：将新格式或旧版存量格式（含 4 种旧嵌套包装）ChatItem.value[].interactive
 * 无副作用转换为扁平交互卡片（彻底剔除所有运行态字段与编辑器配置字段），损坏载荷返回 undefined。
 */
export function toClientInteractiveCard(
  rawInteractive: unknown,
  context: ToClientInteractiveCardContext & { keepInternalFields: true }
): PersistedInteractiveCard | undefined;
export function toClientInteractiveCard(
  rawInteractive: unknown,
  context?: ToClientInteractiveCardContext
): ClientInteractiveCard | undefined;
export function toClientInteractiveCard(
  rawInteractive: unknown,
  context: ToClientInteractiveCardContext = {}
): PersistedInteractiveCard | ClientInteractiveCard | undefined {
  if (!isPlainRecord(rawInteractive)) {
    return undefined;
  }

  // 1. 已是 4.19 扁平卡片格式：先清洗可能残留的旧数值空串脏字段（如 maxLength: ""），再经目标 Schema 校验。
  if (
    typeof rawInteractive.interruptId === 'string' &&
    typeof rawInteractive.status === 'string' &&
    typeof rawInteractive.type === 'string' &&
    !LEGACY_CHILD_WRAPPER_TYPES.has(rawInteractive.type)
  ) {
    const normalizedFlat = normalizeUserInputLeaf(rawInteractive);
    const isStaleCard =
      context.hasMoreNext ||
      (context.isTailMessage !== undefined
        ? context.isTailMessage === false
        : context.isTailItem === false);
    const expireIfNonTail = <TCard extends PersistedInteractiveCard | ClientInteractiveCard>(
      card: TCard
    ): TCard => (isStaleCard && card.status === 'pending' ? { ...card, status: 'expired' } : card);

    if (context.keepInternalFields) {
      const parsed = PersistedInteractiveCardSchema.safeParse(normalizedFlat);
      return parsed.success ? expireIfNonTail(parsed.data) : undefined;
    }
    const parsed = ClientInteractiveCardSchema.safeParse(normalizedFlat);
    return parsed.success
      ? deriveClientInteractiveCompatFields(expireIfNonTail(parsed.data))
      : undefined;
  }

  // 2. 存量旧格式：沿 params.childrenResponse 逐层展开（深度上限 100 + WeakSet 防环），
  //    并扫描每一层中间包装提取 parentToolCallId；遇到缺失 toolCallId 的畸形 toolChildrenInteractive 直接丢弃。
  const visited = new WeakSet<object>();
  let current: Record<string, unknown> = rawInteractive;
  let parentToolCallId: string | undefined;

  for (let depth = 0; depth < MAX_LEGACY_INTERACTIVE_DEPTH; depth += 1) {
    visited.add(current);

    if (current.type === 'toolChildrenInteractive') {
      const extractedToolCallId = extractLegacyParentToolCallId(current);
      if (!extractedToolCallId) {
        return undefined;
      }
      parentToolCallId ??= extractedToolCallId;
    }

    const params = current.params;
    if (isPlainRecord(params) && 'childrenResponse' in params) {
      const next = params.childrenResponse;
      if (!isPlainRecord(next) || visited.has(next)) {
        return undefined;
      }
      current = next;
      continue;
    }

    break;
  }

  if (typeof current.type !== 'string' || LEGACY_CHILD_WRAPPER_TYPES.has(current.type)) {
    return undefined;
  }

  const legacySubmittedFlag = isPlainRecord(current.params) && Boolean(current.params.submitted);
  const legacyContinueFlag = isPlainRecord(current.params) && Boolean(current.params.continue);

  // 3. 归一化存量 userInput 表单项（清理空数值限制，保留 0），再经 Schema 校验并自动剔除旧运行态/编辑器配置字段。
  const normalizedLeaf = normalizeUserInputLeaf(current);
  const parsedLeaf = InteractivePromptPayloadSchema.safeParse(normalizedLeaf);
  if (!parsedLeaf.success) {
    return undefined;
  }

  const prompt = parsedLeaf.data;
  const interruptId = (() => {
    if (typeof current.interactiveId === 'string' && current.interactiveId.trim().length > 0) {
      return current.interactiveId;
    }
    if (prompt.type === 'agentAsk' || prompt.type === 'workflowBuilderPreview') {
      return prompt.params.toolCallId;
    }
    return `legacy:${context.chatItemDataId ?? 'unknown'}:${context.valueIndex ?? 0}`;
  })();

  // 4. 推导存量历史状态：已完成交互映射为 'submitted'，存量未提交交互统一映射为 'expired' 解锁输入。
  const status: InteractiveCardStatus = (() => {
    switch (prompt.type) {
      case 'userSelect':
        return prompt.params.userSelectedVal ? 'submitted' : 'expired';
      case 'userInput':
        return legacySubmittedFlag || context.isTailItem === false || context.hasMoreNext
          ? 'submitted'
          : 'expired';
      case 'paymentPause':
        return legacyContinueFlag ? 'submitted' : 'expired';
      case 'agentAsk':
      case 'workflowBuilderPreview':
        return context.hasFollowingHuman || context.hasMoreNext ? 'submitted' : 'expired';
    }
  })();

  const card = {
    ...prompt,
    interruptId,
    status,
    ...(context.keepInternalFields && parentToolCallId ? { parentToolCallId } : {})
  };
  return context.keepInternalFields ? card : deriveClientInteractiveCompatFields(card);
}

export type RawAIChatItemValueForNormalization = Omit<AIChatItemValueItemType, 'interactive'> & {
  interactive?: unknown;
  [key: string]: unknown;
};

export type RawChatItemForInteractiveNormalization =
  | Exclude<HistoricalChatItemType, { obj: ChatRoleEnum.AI }>
  | (Omit<Extract<ChatItemMiniType, { obj: ChatRoleEnum.AI }>, 'value'> & {
      value: RawAIChatItemValueForNormalization[];
      [key: string]: unknown;
    });

type NormalizableChatItem =
  | HistoricalChatItemType
  | HistoricalChatItemWithResponsesType
  | RawChatItemForInteractiveNormalization
  | ChatItemProjectedDTO;

type NormalizedChatItem =
  | HistoricalChatItemType
  | HistoricalChatItemWithResponsesType
  | ChatItemProjectedDTO
  | (Omit<Extract<ChatItemMiniType, { obj: ChatRoleEnum.AI }>, 'value'> & {
      value: Record<string, unknown>[];
      [key: string]: unknown;
    });

const normalizeLegacyValueEntry = (
  value: unknown,
  options?: { stripInteractive?: boolean }
): Record<string, unknown> => {
  if (value === null || value === undefined) {
    return {};
  }
  // 与旧 `{ interactive: _omit, ...rest } = value` 展开语义 1:1 等价，避免原始字符串或 null 透传导致下游 `'file' in value` 崩溃。
  const record: Record<string, unknown> = Object.assign({}, value);
  if (options?.stripInteractive) {
    delete record.interactive;
  }
  return record;
};

const isCompleteChatItemShell = (
  item: NormalizableChatItem | NormalizedChatItem,
  requireId: boolean
): item is NormalizedChatItem & {
  obj: ChatRoleEnum;
  value: Record<string, unknown>[];
} => {
  if (requireId && (!('_id' in item) || typeof item._id !== 'string')) {
    return false;
  }
  if (
    item.obj !== ChatRoleEnum.Human &&
    item.obj !== ChatRoleEnum.System &&
    item.obj !== ChatRoleEnum.AI
  ) {
    return false;
  }
  if (!Array.isArray(item.value) || !item.value.every(isPlainRecord)) {
    return false;
  }
  if (item.obj === ChatRoleEnum.AI) {
    return item.value.every(
      (entry) =>
        isPlainRecord(entry) &&
        (entry.interactive === undefined ||
          ClientInteractiveCardSchema.safeParse(entry.interactive).success)
    );
  }
  return true;
};

const getHistoricalEntrySchemaByRole = (obj: ChatRoleEnum) => {
  if (obj === ChatRoleEnum.Human) return HistoricalUserChatItemValueItemSchema;
  if (obj === ChatRoleEnum.System) return HistoricalSystemChatItemValueItemSchema;
  return HistoricalAIChatItemValueItemSchema;
};

const reorderParsedRecordKeys = (
  source: Record<string, unknown>,
  target: Record<string, unknown>
): void => {
  if (source === target) return;

  const snapshot: Record<string, unknown> = { ...target };
  for (const key of Object.keys(target)) {
    delete target[key];
  }

  const alignValue = (srcVal: unknown, tgtVal: unknown): void => {
    if (isPlainRecord(srcVal) && isPlainRecord(tgtVal)) {
      reorderParsedRecordKeys(srcVal, tgtVal);
      return;
    }
    if (Array.isArray(srcVal) && Array.isArray(tgtVal) && srcVal !== tgtVal) {
      tgtVal.forEach((entry, index) => {
        alignValue(srcVal[index], entry);
      });
    }
  };

  for (const key of Object.keys(source)) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, key)) continue;
    alignValue(source[key], snapshot[key]);
    target[key] = snapshot[key];
  }

  for (const key of Object.keys(snapshot)) {
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      target[key] = snapshot[key];
    }
  }
};

const sanitizeHistoricalValueEntries = (
  entries: readonly Record<string, unknown>[],
  entrySchema: z.ZodType<Record<string, unknown>>,
  context: { chatItemId?: unknown; obj: ChatRoleEnum }
): Record<string, unknown>[] =>
  entries.map((entry, entryIndex) => {
    const parsed = entrySchema.safeParse(entry);
    if (parsed.success) {
      reorderParsedRecordKeys(entry, parsed.data);
      return parsed.data;
    }

    // 与 normalizePersistedAgentData 保持同一降级不变量：剥离损坏子字段，保留合法内容，不阻断整页历史读取。
    const sanitized: Record<string, unknown> = { ...entry };
    const strippedKeys: string[] = [];
    for (const issue of parsed.error.issues) {
      const topKey = issue.path[0];
      if (typeof topKey === 'string' && Object.prototype.hasOwnProperty.call(sanitized, topKey)) {
        delete sanitized[topKey];
        strippedKeys.push(topKey);
      }
    }
    logger.warn('Stripped malformed persisted chat item value fields', {
      chatItemId: context.chatItemId,
      obj: context.obj,
      entryIndex,
      strippedKeys,
      issues: parsed.error.issues
    });

    const reParsed = entrySchema.safeParse(sanitized);
    if (reParsed.success) {
      reorderParsedRecordKeys(sanitized, reParsed.data);
      return reParsed.data;
    }
    return {};
  });

const normalizeHistoricalProjectedItemForConsumer = (
  item: NormalizableChatItem | NormalizedChatItem,
  options: { requireId: boolean }
): HistoricalChatItemType => {
  if (!isCompleteChatItemShell(item, options.requireId)) {
    const itemId = '_id' in item && item._id !== undefined ? String(item._id) : item.dataId;
    throw new Error(
      `Projected chat item ${String(itemId ?? 'unknown')} is missing required normalized fields (obj, value)`
    );
  }

  const parsed = HistoricalChatItemSchema.safeParse(item);
  if (parsed.success) {
    reorderParsedRecordKeys(item, parsed.data);
    return parsed.data;
  }

  const chatItemId = '_id' in item && item._id !== undefined ? item._id : item.dataId;
  const entrySchema = getHistoricalEntrySchemaByRole(item.obj);
  const nextItem: Record<string, unknown> = {
    ...item,
    value: sanitizeHistoricalValueEntries(item.value, entrySchema, {
      chatItemId,
      obj: item.obj
    })
  };

  const reParsed = HistoricalChatItemSchema.safeParse(nextItem);
  if (reParsed.success) {
    reorderParsedRecordKeys(nextItem, reParsed.data);
    return reParsed.data;
  }

  const strippedTopKeys: string[] = [];
  for (const issue of reParsed.error.issues) {
    const topKey = issue.path[0];
    if (
      typeof topKey === 'string' &&
      topKey !== 'obj' &&
      topKey !== 'value' &&
      topKey !== '_id' &&
      Object.prototype.hasOwnProperty.call(nextItem, topKey)
    ) {
      delete nextItem[topKey];
      strippedTopKeys.push(topKey);
    }
  }
  logger.warn('Stripped malformed persisted chat item metadata fields', {
    chatItemId,
    obj: item.obj,
    strippedTopKeys,
    issues: reParsed.error.issues
  });

  const finalParsed = HistoricalChatItemSchema.parse(nextItem);
  reorderParsedRecordKeys(nextItem, finalParsed);
  return finalParsed;
};

/**
 * 专供 `getChatItems` 历史读出口使用：校验并归一化历史文档（未知附件类型回退为 `unknown`，
 * 兼容 `Human.file` 缺省 `url`、`responseData: null`、旧版 `tool`/`tools` 与合法 `null` 反馈），
 * 遇到坏子字段时按降级原则剥离而不阻断整页历史读取。
 */
export const parseHistoricalCompleteChatItem = (
  item: ChatItemProjectedDTO
): HistoricalChatItemType =>
  normalizeHistoricalProjectedItemForConsumer(item, {
    requireId: true
  });

const normalizeAiInteractiveEntry = <TValue extends Record<string, unknown>>(
  value: TValue,
  valueIndex: number,
  context: {
    chatItemDataId?: string;
    isTailMessage: boolean;
    isTailItem: boolean;
    hasMoreNext: boolean;
    hasFollowingHuman: boolean;
    keepInternalFields: boolean;
  }
): Omit<TValue, 'interactive'> & {
  interactive?: PersistedInteractiveCard | ClientInteractiveCard;
} => {
  if (value.interactive === undefined) {
    const { interactive: _omit, ...rest } = value;
    return rest;
  }

  const commonContext = {
    chatItemDataId: context.chatItemDataId,
    valueIndex,
    isTailMessage: context.isTailMessage,
    isTailItem: context.isTailItem,
    hasMoreNext: context.hasMoreNext,
    hasFollowingHuman: context.hasFollowingHuman
  };
  const card = context.keepInternalFields
    ? toClientInteractiveCard(value.interactive, { ...commonContext, keepInternalFields: true })
    : toClientInteractiveCard(value.interactive, commonContext);

  if (!card) {
    const { interactive: _dropped, ...rest } = value;
    return rest;
  }

  return {
    ...value,
    interactive: card
  };
};

const normalizeChatItemsList = ({
  histories,
  hasMoreNext = false,
  keepInternalFields = true
}: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
  keepInternalFields?: boolean;
}): NormalizedChatItem[] =>
  histories.map((item, itemIndex): NormalizedChatItem => {
    if (!Array.isArray(item.value)) {
      return item;
    }

    if (item.obj !== ChatRoleEnum.AI) {
      if (item.value.every(isPlainRecord)) {
        return item;
      }
      return {
        ...item,
        value: item.value.map((v) => (isPlainRecord(v) ? v : normalizeLegacyValueEntry(v)))
      };
    }

    const isLastMessageInPage = itemIndex === histories.length - 1;
    const hasFollowingHuman =
      !isLastMessageInPage && histories[itemIndex + 1]?.obj === ChatRoleEnum.Human;

    const lastVisibleInteractiveValueIndex = (() => {
      if (!isLastMessageInPage) return -1;
      for (let i = item.value.length - 1; i >= 0; i -= 1) {
        const candidate = item.value[i];
        if (
          isPlainRecord(candidate) &&
          !candidate.displayOnly &&
          candidate.interactive !== undefined
        ) {
          return i;
        }
      }
      return -1;
    })();

    const nextValues = item.value.map((value, valueIndex) =>
      isPlainRecord(value)
        ? normalizeAiInteractiveEntry(value, valueIndex, {
            chatItemDataId: item.dataId,
            isTailMessage: isLastMessageInPage && !value.displayOnly,
            isTailItem: isLastMessageInPage && valueIndex === lastVisibleInteractiveValueIndex,
            hasMoreNext,
            hasFollowingHuman,
            keepInternalFields
          })
        : normalizeLegacyValueEntry(value, { stripInteractive: true })
    );

    return {
      ...item,
      value: nextValues
    };
  });

/**
 * 对一页聊天历史批量执行只读交互卡片投影（不原地修改输入对象，原样保留全部投影键），
 * 适用于 getChatItems 以及绕过 getChatItems 直查 ChatItem 仓储的历史读取路径。
 */
export function normalizeChatItemsInteractive(params: {
  histories: readonly HistoricalChatItemWithResponsesType[];
  hasMoreNext?: boolean;
  keepInternalFields?: boolean;
}): HistoricalChatItemWithResponsesType[];
export function normalizeChatItemsInteractive(params: {
  histories: readonly (HistoricalChatItemType | RawChatItemForInteractiveNormalization)[];
  hasMoreNext?: boolean;
  keepInternalFields?: boolean;
}): HistoricalChatItemType[];
export function normalizeChatItemsInteractive(params: {
  histories: readonly ChatItemProjectedDTO[];
  hasMoreNext?: boolean;
  keepInternalFields?: boolean;
}): ChatItemProjectedDTO[];
export function normalizeChatItemsInteractive(params: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
  keepInternalFields?: boolean;
}): NormalizedChatItem[] {
  return normalizeChatItemsList(params);
}

/**
 * 对已包含完整消息字段的投影历史统一执行只读归一化，并在历史读边界兼容/非阻断降级为历史读类型数组，
 * 供直查 ChatItem 仓储的完整消息消费链路复用。
 */
export const normalizeCompleteProjectedChatItems = ({
  histories,
  hasMoreNext = false
}: {
  histories: readonly NormalizableChatItem[];
  hasMoreNext?: boolean;
}): HistoricalChatItemType[] =>
  normalizeChatItemsList({ histories, hasMoreNext }).map((item) =>
    normalizeHistoricalProjectedItemForConsumer(item, {
      requireId: '_id' in item && item._id !== undefined
    })
  );

/** 判断持久化原始 interactive 字段是否为尚未定格 status 的存量旧格式或损坏非对象值。 */
const isUnsealedRawInteractiveValue = (rawInteractive: unknown): boolean =>
  rawInteractive !== undefined &&
  (!isPlainRecord(rawInteractive) || typeof rawInteractive.status !== 'string');

/**
 * 为会话末尾可见 AI 消息构造交互卡片下标级补丁（供 ChatItemRepository.patchValueInteractiveEntries 使用，不执行 DB I/O）：
 * - `expireOpenCards = false`（追加新普通轮次前）：定格无 `status` 的存量旧卡与损坏非对象值；`expirePendingCards = true` 时同步收口残留 `pending` 卡；
 * - `expireOpenCards = true`（软删除截断回滚后）：同时将残留 `pending` 与 `query` 模式（`agentAsk` / `workflowBuilderPreview`）卡片置为 `expired`。
 */
export const buildTailInteractiveSealPatches = ({
  tailItem,
  expireOpenCards = false,
  expirePendingCards = false
}: {
  tailItem?: NormalizableChatItem | null;
  expireOpenCards?: boolean;
  /** 新开普通轮次清理陈旧断点时置 true，顺带将残留的 pending 卡片收口为 expired（保留已 submitted 的 query 卡）。 */
  expirePendingCards?: boolean;
}): ChatItemInteractiveEntryPatch[] => {
  if (tailItem?.obj !== ChatRoleEnum.AI || !Array.isArray(tailItem.value)) {
    return [];
  }

  const shouldExpirePending = expireOpenCards || expirePendingCards;
  const hasCandidate = expireOpenCards
    ? tailItem.value.some((item) => isPlainRecord(item) && item.interactive !== undefined)
    : tailItem.value.some(
        (item) =>
          isPlainRecord(item) &&
          (isUnsealedRawInteractiveValue(item.interactive) ||
            (shouldExpirePending &&
              isPlainRecord(item.interactive) &&
              item.interactive.status === 'pending'))
      );
  if (!hasCandidate) {
    return [];
  }

  const [normalized] = normalizeChatItemsList({
    histories: [tailItem],
    hasMoreNext: false,
    keepInternalFields: true
  });
  if (normalized?.obj !== ChatRoleEnum.AI || !Array.isArray(normalized.value)) {
    return [];
  }

  const normalizedValues = normalized.value;
  const patches: ChatItemInteractiveEntryPatch[] = [];
  tailItem.value.forEach((rawVal, index) => {
    if (!isPlainRecord(rawVal) || rawVal.interactive === undefined) return;
    const isLegacyOrMalformed = isUnsealedRawInteractiveValue(rawVal.interactive);
    const isStalePending =
      shouldExpirePending &&
      isPlainRecord(rawVal.interactive) &&
      rawVal.interactive.status === 'pending';
    if (!expireOpenCards && !isLegacyOrMalformed && !isStalePending) return;

    const normalizedEntry = normalizedValues[index];
    const parsedCard =
      isPlainRecord(normalizedEntry) && normalizedEntry.interactive !== undefined
        ? PersistedInteractiveCardWriteSchema.safeParse(normalizedEntry.interactive)
        : undefined;
    const card = parsedCard?.success ? parsedCard.data : undefined;
    if (!card) {
      patches.push({ index, interactive: null });
      return;
    }

    const shouldExpire =
      (shouldExpirePending && card.status === 'pending') ||
      (expireOpenCards && getInteractiveContinuationMode(card.type) === 'query');

    if (shouldExpire && card.status !== 'expired') {
      patches.push({ index, interactive: { ...card, status: 'expired' } });
    } else if (isLegacyOrMalformed) {
      patches.push({ index, interactive: card });
    }
  });

  return patches;
};
