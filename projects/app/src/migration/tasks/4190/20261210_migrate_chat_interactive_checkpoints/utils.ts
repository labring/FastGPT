import { z } from 'zod';
import {
  isAuxiliaryGenerationSourceType,
  requiresExplicitChatSourceType
} from '@fastgpt/global/common/chat/source';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatItemMiniSchema, type ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import {
  DagCursorSchema,
  PendingInterruptEntrySchema,
  ScopeCheckpointSchema,
  type DagCursor,
  type PausedNodeCursor,
  type PendingInterruptEntry,
  type ScopeCheckpoint,
  type SparseEdgeStateMap
} from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  encodeEdgeStateKey,
  encodeScopeSegment
} from '@fastgpt/global/core/workflow/checkpoint/utils';
import { NodeOutputItemSchema } from '@fastgpt/global/core/workflow/runtime/type';
import { filterWorkflowEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { normalizeUserInputFormItem } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import {
  InteractiveCardStatusWriteSchema,
  InteractivePromptPayloadSchema,
  PersistedInteractiveCardWriteSchema,
  type InteractivePromptPayload,
  type PersistedInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { StoreEdgeItemTypeSchema } from '@fastgpt/global/core/workflow/type/edge';
import { Types } from '@fastgpt/service/common/mongo';
import type { ChatSourceParams } from '@fastgpt/service/core/chat/source';
import {
  buildPersistedInteractiveCardFromInterrupt,
  normalizeChatItemsInteractive,
  toClientInteractiveCard,
  type RawChatItemForInteractiveNormalization
} from '@fastgpt/service/core/chat/interactiveCard';
import { readAgentLoopCoreActivePlan } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context/activePlan';

const ROOT_SCOPE_PATH = 'root';
const WORKFLOW_BUILDER_AGENT_NODE_ID = 'workflow-builder-agent';
const CHAT_AGENT_HELPER_NODE_ID = 'chat-agent-helper';
const MAX_RECONSTRUCT_LOOP_DEPTH = 20;
const MAX_LEGACY_UNWRAP_DEPTH = 100;

const WORKFLOW_VARIABLE_CHECKPOINT_MEMORY_PREFIX = 'workflow-variable-checkpoint/';
const LEGACY_AGENT_LOOP_MEMORY_PREFIX = 'agentLoopMemory-';

const LEGACY_WRAPPER_TYPES = new Set<string>([
  'childrenInteractive',
  'toolChildrenInteractive',
  'loopInteractive',
  'loopRunInteractive'
]);

const LegacyRuntimeEdgeSchema = StoreEdgeItemTypeSchema.extend({
  status: strictEnum(['waiting', 'active', 'skipped'], {
    reason: 'Validate 4.18 legacy workflow memoryEdges status during migration'
  })
});

const LoopRunCheckpointStateSchema = z.object({
  iteration: z.number().int().positive(),
  loopHistory: z.array(
    z.object({
      iteration: z.number().int().positive(),
      customOutputs: z.record(z.string(), z.any()),
      success: z.boolean(),
      error: optionalNullToUndefined(z.string())
    })
  ),
  pendingIterationSummary: optionalNullToUndefined(
    z.object({
      responseIds: z.array(z.string()),
      finishedNodeIds: z.array(z.string()),
      errorText: optionalNullToUndefined(z.string()),
      errorCount: z.number(),
      hasLoopRunBreak: z.boolean(),
      hasToolStop: z.boolean(),
      hasNestedEnd: z.boolean(),
      nestedEndOutput: z.any().optional(),
      pluginOutput: optionalNullToUndefined(z.record(z.string(), z.any())),
      citeCollectionIds: z.array(z.string()),
      totalPoints: optionalNullToUndefined(z.number()),
      childResponseCount: optionalNullToUndefined(z.number()),
      hasModerationBlock: optionalNullToUndefined(z.boolean()),
      hasToolResultModerated: optionalNullToUndefined(z.boolean()),
      llmInputTokens: z.number(),
      llmOutputTokens: z.number()
    })
  )
});

const LegacyLoopCheckpointStateSchema = z.object({
  currentIndex: z.number().int().nonnegative(),
  loopResult: z.array(z.any())
});

const NormalizedAgentTranscriptSchema = z.array(ChatItemMiniSchema).min(1);

export type RawProjectedChatItem = {
  _id: Types.ObjectId;
  teamId?: unknown;
  sourceType?: unknown;
  appId?: unknown;
  chatId?: unknown;
  dataId?: unknown;
  obj?: unknown;
  deleteTime?: Date | null;
  value?: unknown;
  memories?: unknown;
};

export type ChatItemScopeIdentity = {
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  dataId: string;
};

export type ChatInteractiveBatchStats = {
  migratedCheckpoints: number;
  expiredTails: number;
  shrunkItems: number;
  prunedMemoryItems: number;
};

export type ChatItemMongoUpdate = {
  $set?: Record<string, unknown>;
  $unset?: Record<string, ''>;
};

export type PruneLegacyMemoriesResult = {
  hasLegacyMemories: boolean;
  /** `undefined` 表示清理后无剩余键，应执行 `$unset: { memories: '' }`；否则执行 `$set`。 */
  nextMemories: Record<string, unknown> | undefined;
};

export type UnwrappedLegacyLeafInfo = {
  leaf: Record<string, unknown>;
  prompt: InteractivePromptPayload;
  isLeafUnanswered: boolean;
};

export type ActiveTailReconstructionResult =
  | {
      kind: 'reconstruct';
      scopes: Record<string, ScopeCheckpoint>;
      pendingInterrupts: PendingInterruptEntry[];
      usageId?: string;
      persistedCard: PersistedInteractiveCard;
    }
  | {
      kind: 'expire';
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

export const parseChatItemScopeIdentity = (rawDoc: RawProjectedChatItem): ChatItemScopeIdentity => {
  const parsedTeamId = EntityIdSchema.safeParse(rawDoc.teamId);
  if (!parsedTeamId.success) throw new Error('ChatItem teamId is missing or invalid');

  const parsedSourceId = EntityIdSchema.safeParse(rawDoc.appId);
  if (!parsedSourceId.success) throw new Error('ChatItem appId/sourceId is missing or invalid');

  if (typeof rawDoc.chatId !== 'string' || rawDoc.chatId.trim().length === 0) {
    throw new Error('ChatItem chatId is missing or invalid');
  }

  const dataId = parseRequiredDataId(rawDoc.dataId);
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
    teamId: parsedTeamId.data,
    sourceType,
    sourceId: parsedSourceId.data,
    chatId: rawDoc.chatId,
    dataId
  };
};

const normalizeUserInputLeaf = (raw: Record<string, unknown>): Record<string, unknown> => {
  if (
    raw.type !== 'userInput' ||
    !isPlainObject(raw.params) ||
    !Array.isArray(raw.params.inputForm)
  ) {
    return raw;
  }
  return {
    ...raw,
    params: {
      ...raw.params,
      inputForm: raw.params.inputForm.map((item) =>
        isPlainObject(item) ? stripUndefinedDeep(normalizeUserInputFormItem(item)) : item
      )
    }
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

/**
 * 解析 4.18 `ChatItem.memories` 中的暂停 Agent 消息数组；
 * 若转录数组含空/非对象槽位，明确抛错供单文档隔离并保留原件。
 */
const parseLegacyAgentTranscriptMemory = (rawValue: unknown): ChatItemMiniType[] | undefined => {
  if (!Array.isArray(rawValue) || rawValue.length === 0) return undefined;

  const candidateItems: RawChatItemForInteractiveNormalization[] = [];
  for (const item of rawValue) {
    if (!isPlainObject(item) || typeof item.obj !== 'string' || !Array.isArray(item.value)) {
      return undefined;
    }
    for (const slot of item.value) {
      if (!isPlainObject(slot)) {
        throw new Error('Legacy agent transcript memory contains corrupted non-object value slot');
      }
    }
    candidateItems.push(item as RawChatItemForInteractiveNormalization);
  }

  const normalized = normalizeChatItemsInteractive({
    histories: candidateItems,
    hasMoreNext: false,
    keepInternalFields: true
  });
  const parsed = NormalizedAgentTranscriptSchema.safeParse(stripUndefinedDeep(normalized));
  return parsed.success ? stripUndefinedDeep(parsed.data) : undefined;
};

/** 裁剪 4.18 旧断点/暂停 Agent 记忆键，保留 `classifyQuestion` / `extract` 对象型记忆。 */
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
    // 先校验数组形态 Agent 转录（含旧前缀 agentLoopMemory-*），避免前缀短路吞掉损坏槽位异常并静默删原件。
    const isAgentTranscript = parseLegacyAgentTranscriptMemory(value) !== undefined;
    const isLegacyKey =
      isAgentTranscript ||
      key.startsWith(WORKFLOW_VARIABLE_CHECKPOINT_MEMORY_PREFIX) ||
      key.startsWith(LEGACY_AGENT_LOOP_MEMORY_PREFIX);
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

/** 查找 AI 消息 `value[]` 中最后一个非 `displayOnly` 且存在 `interactive` 的槽位下标。 */
export const findLastVisibleInteractiveIndex = (values: readonly unknown[]): number => {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const slot = values[i];
    if (isPlainObject(slot) && !slot.displayOnly && slot.interactive !== undefined) {
      return i;
    }
  }
  return -1;
};

/** 展开 4.18 旧版未带 `status` 的交互载荷至叶子层并判断是否仍未回答。 */
export const inspectLegacyUnstatusedInteractive = (
  rawInteractive: unknown
): UnwrappedLegacyLeafInfo | undefined => {
  if (!isPlainObject(rawInteractive) || typeof rawInteractive.status === 'string') {
    return undefined;
  }

  const visited = new WeakSet<object>();
  let current: Record<string, unknown> = rawInteractive;
  for (let depth = 0; depth < MAX_LEGACY_UNWRAP_DEPTH; depth += 1) {
    visited.add(current);
    const params = current.params;
    if (isPlainObject(params) && 'childrenResponse' in params) {
      const next = params.childrenResponse;
      if (!isPlainObject(next) || visited.has(next)) return undefined;
      current = next;
      continue;
    }
    break;
  }

  if (typeof current.type !== 'string' || LEGACY_WRAPPER_TYPES.has(current.type)) {
    return undefined;
  }

  const parsedLeaf = InteractivePromptPayloadSchema.safeParse(normalizeUserInputLeaf(current));
  if (!parsedLeaf.success) return undefined;

  const prompt = stripUndefinedDeep(parsedLeaf.data);
  const rawParams = isPlainObject(current.params) ? current.params : {};
  const isLeafUnanswered = (() => {
    switch (prompt.type) {
      case 'userSelect':
        return !prompt.params.userSelectedVal;
      case 'userInput':
        return !rawParams.submitted;
      case 'paymentPause':
        return !rawParams.continue;
      case 'agentAsk':
      case 'workflowBuilderPreview':
        return true;
    }
  })();

  return { leaf: current, prompt, isLeafUnanswered };
};

/** 与 `toClientInteractiveCard` 保持一致的确定性 `interruptId`，确保重试幂等。 */
const resolveDeterministicInterruptId = ({
  leaf,
  prompt,
  chatItemDataId,
  valueIndex
}: {
  leaf: Record<string, unknown>;
  prompt: InteractivePromptPayload;
  chatItemDataId: string;
  valueIndex: number;
}): string => {
  if (typeof leaf.interactiveId === 'string' && leaf.interactiveId.trim().length > 0) {
    return leaf.interactiveId;
  }
  if (prompt.type === 'agentAsk' || prompt.type === 'workflowBuilderPreview') {
    return prompt.params.toolCallId;
  }
  return `legacy:${chatItemDataId}:${valueIndex}`;
};

const extractValidUsageId = (rawUsageId: unknown): string | undefined => {
  if (typeof rawUsageId !== 'string') return undefined;
  const trimmed = rawUsageId.trim();
  return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : undefined;
};

/** 从 4.18 单层工作流交互快照构建 `DagCursor`。 */
const buildDagCursorFromLegacyLayer = (
  rawLayer: Record<string, unknown>,
  entryMode: 'pre_execute' | 'mid_node'
): { dag: DagCursor; entryNodeIds: string[] } | undefined => {
  const parsedEntryIds = z.array(z.string().min(1)).safeParse(rawLayer.entryNodeIds);
  if (!parsedEntryIds.success) return undefined;

  const entryNodeIds = Array.from(new Set(parsedEntryIds.data));
  if (
    (entryMode === 'mid_node' && entryNodeIds.length !== 1) ||
    (entryMode === 'pre_execute' && entryNodeIds.length < 1)
  ) {
    return undefined;
  }

  const parsedEdges = z.array(LegacyRuntimeEdgeSchema).safeParse(rawLayer.memoryEdges);
  const parsedOutputs = z.array(NodeOutputItemSchema).safeParse(rawLayer.nodeOutputs);
  const parsedSkipQueue = DagCursorSchema.shape.skipNodeQueue.safeParse(
    rawLayer.skipNodeQueue ?? []
  );
  if (!parsedEdges.success || !parsedOutputs.success || !parsedSkipQueue.success) {
    return undefined;
  }

  const pausedIdSet = new Set(entryNodeIds);
  const consumedByNode = new Map<string, SparseEdgeStateMap>(
    entryNodeIds.map((nodeId) => [nodeId, {}])
  );
  const edgeStates: SparseEdgeStateMap = {};
  for (const edge of filterWorkflowEdges(parsedEdges.data)) {
    if (edge.status !== 'active' && edge.status !== 'skipped') continue;
    const edgeKey = encodeEdgeStateKey(edge);
    if (pausedIdSet.has(edge.target)) {
      consumedByNode.get(edge.target)![edgeKey] = edge.status;
    } else {
      edgeStates[edgeKey] = edge.status;
    }
  }

  const rawNodeResponseId =
    entryMode === 'mid_node' &&
    typeof rawLayer.nodeResponseId === 'string' &&
    rawLayer.nodeResponseId.trim().length > 0
      ? rawLayer.nodeResponseId
      : undefined;

  const pausedNodes: Record<string, PausedNodeCursor> = {};
  for (const nodeId of entryNodeIds) {
    pausedNodes[nodeId] = {
      entryMode,
      consumedIncomingEdges: consumedByNode.get(nodeId) ?? {},
      ...(rawNodeResponseId ? { nodeResponseId: rawNodeResponseId } : {})
    };
  }

  const validated = DagCursorSchema.safeParse(
    stripUndefinedDeep({
      pausedNodes,
      edgeStates,
      nodeOutputs: parsedOutputs.data,
      skipNodeQueue: parsedSkipQueue.data
    })
  );
  return validated.success ? { dag: validated.data, entryNodeIds } : undefined;
};

const resolveRootAgentAskNodeState = ({
  sourceType,
  sourceId,
  nodeId,
  interruptId,
  askToolCallId,
  rawMemories
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  nodeId: string;
  interruptId: string;
  askToolCallId: string;
  rawMemories: unknown;
}): Record<string, unknown> | undefined => {
  if (!isPlainObject(rawMemories)) return undefined;

  const scopedKey = `${sourceType}:${sourceId}:${nodeId}`;
  const legacyKey = `${LEGACY_AGENT_LOOP_MEMORY_PREFIX}${nodeId}`;
  const rawTranscript = Object.hasOwn(rawMemories, scopedKey)
    ? rawMemories[scopedKey]
    : Object.hasOwn(rawMemories, legacyKey)
      ? rawMemories[legacyKey]
      : undefined;

  const parsedTranscript = parseLegacyAgentTranscriptMemory(rawTranscript);
  if (!parsedTranscript?.length) return undefined;

  const lastMessage = parsedTranscript[parsedTranscript.length - 1];
  const adjustedTranscript: ChatItemMiniType[] = (() => {
    if (lastMessage.obj !== ChatRoleEnum.AI) return parsedTranscript;
    const lastIdx = findLastVisibleInteractiveIndex(lastMessage.value);
    const lastCard = lastIdx >= 0 ? lastMessage.value[lastIdx]?.interactive : undefined;
    if (
      !lastCard ||
      lastCard.parentToolCallId ||
      lastCard.type !== 'agentAsk' ||
      lastCard.params.toolCallId !== askToolCallId
    ) {
      return parsedTranscript;
    }
    return [
      ...parsedTranscript.slice(0, -1),
      {
        ...lastMessage,
        value: lastMessage.value.map((val, idx) =>
          idx === lastIdx
            ? { ...val, interactive: { ...lastCard, interruptId, status: 'pending' as const } }
            : val
        )
      }
    ];
  })();

  const validated = NormalizedAgentTranscriptSchema.safeParse(
    stripUndefinedDeep(adjustedTranscript)
  );
  if (!validated.success) return undefined;

  const activePlan = readAgentLoopCoreActivePlan({ histories: validated.data });
  return stripUndefinedDeep({
    transcript: validated.data,
    pauseReason: 'agentAsk',
    ...(activePlan ? { activePlan } : {})
  });
};

/** 尝试将 4.18 未回答的末尾交互无损重建为 4.19 `chat_checkpoints` 载荷；不可重建则返回 `expire`。 */
export const tryReconstructActiveTailCheckpoint = ({
  sourceType,
  sourceId,
  chatItemDataId,
  valueIndex,
  rawInteractive,
  rawMemories
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatItemDataId: string;
  valueIndex: number;
  rawInteractive: unknown;
  rawMemories: unknown;
}): ActiveTailReconstructionResult => {
  if (!isPlainObject(rawInteractive) || typeof rawInteractive.status === 'string') {
    return { kind: 'expire' };
  }

  const finalize = ({
    scopes,
    entry,
    usageId
  }: {
    scopes: Record<string, ScopeCheckpoint>;
    entry: PendingInterruptEntry;
    usageId?: string;
  }): ActiveTailReconstructionResult => {
    const validatedScopes = z.record(z.string(), ScopeCheckpointSchema).safeParse(scopes);
    const validatedEntry = PendingInterruptEntrySchema.safeParse(entry);
    if (!validatedScopes.success || !validatedEntry.success) return { kind: 'expire' };

    const persistedCard = stripUndefinedDeep(
      buildPersistedInteractiveCardFromInterrupt({ entry: validatedEntry.data, status: 'pending' })
    );
    const validatedCard = PersistedInteractiveCardWriteSchema.safeParse(persistedCard);
    if (!validatedCard.success) return { kind: 'expire' };

    return {
      kind: 'reconstruct',
      scopes: stripUndefinedDeep(validatedScopes.data),
      pendingInterrupts: [stripUndefinedDeep(validatedEntry.data)],
      ...(usageId ? { usageId } : {}),
      persistedCard: stripUndefinedDeep(validatedCard.data)
    };
  };

  if (isAuxiliaryGenerationSourceType(sourceType)) {
    const parsedPrompt = InteractivePromptPayloadSchema.safeParse(rawInteractive);
    if (!parsedPrompt.success) return { kind: 'expire' };

    const auxiliaryNodeId =
      sourceType === ChatSourceTypeEnum.workflowBuilder &&
      (parsedPrompt.data.type === 'agentAsk' || parsedPrompt.data.type === 'workflowBuilderPreview')
        ? WORKFLOW_BUILDER_AGENT_NODE_ID
        : sourceType === ChatSourceTypeEnum.chatAgentHelper && parsedPrompt.data.type === 'agentAsk'
          ? CHAT_AGENT_HELPER_NODE_ID
          : undefined;
    if (!auxiliaryNodeId) return { kind: 'expire' };

    const prompt = stripUndefinedDeep(parsedPrompt.data);
    return finalize({
      scopes: {},
      usageId: extractValidUsageId(rawInteractive.usageId),
      entry: {
        interruptId: resolveDeterministicInterruptId({
          leaf: rawInteractive,
          prompt,
          chatItemDataId,
          valueIndex
        }),
        scopePath: ROOT_SCOPE_PATH,
        priority: 1,
        rootEntryNodeId: auxiliaryNodeId,
        sourceNodeId: auxiliaryNodeId,
        prompt
      }
    });
  }

  if (typeof rawInteractive.type === 'string' && !LEGACY_WRAPPER_TYPES.has(rawInteractive.type)) {
    const parsedPrompt = InteractivePromptPayloadSchema.safeParse(
      normalizeUserInputLeaf(rawInteractive)
    );
    if (!parsedPrompt.success) return { kind: 'expire' };

    const prompt = stripUndefinedDeep(parsedPrompt.data);
    const usageId = extractValidUsageId(rawInteractive.usageId);
    const interruptId = resolveDeterministicInterruptId({
      leaf: rawInteractive,
      prompt,
      chatItemDataId,
      valueIndex
    });

    if (prompt.type === 'userSelect' || prompt.type === 'userInput') {
      if (
        (prompt.type === 'userSelect' && Boolean(prompt.params.userSelectedVal)) ||
        (prompt.type === 'userInput' &&
          isPlainObject(rawInteractive.params) &&
          Boolean(rawInteractive.params.submitted))
      ) {
        return { kind: 'expire' };
      }
      const dagResult = buildDagCursorFromLegacyLayer(rawInteractive, 'mid_node');
      if (!dagResult) return { kind: 'expire' };
      const nodeId = dagResult.entryNodeIds[0];
      return finalize({
        scopes: { [ROOT_SCOPE_PATH]: { dag: dagResult.dag } },
        usageId,
        entry: {
          interruptId,
          scopePath: `${ROOT_SCOPE_PATH}/${encodeScopeSegment(nodeId)}`,
          priority: 1,
          rootEntryNodeId: nodeId,
          sourceNodeId: nodeId,
          prompt
        }
      });
    }

    if (prompt.type === 'paymentPause') {
      if (isPlainObject(rawInteractive.params) && Boolean(rawInteractive.params.continue)) {
        return { kind: 'expire' };
      }
      const dagResult = buildDagCursorFromLegacyLayer(rawInteractive, 'pre_execute');
      if (!dagResult) return { kind: 'expire' };
      const primaryNodeId = dagResult.entryNodeIds[0];
      return finalize({
        scopes: { [ROOT_SCOPE_PATH]: { dag: dagResult.dag } },
        usageId,
        entry: {
          interruptId,
          scopePath: ROOT_SCOPE_PATH,
          priority: 0,
          rootEntryNodeId: primaryNodeId,
          sourceNodeId: primaryNodeId,
          prompt
        }
      });
    }

    if (prompt.type === 'agentAsk') {
      const dagResult = buildDagCursorFromLegacyLayer(rawInteractive, 'mid_node');
      if (!dagResult) return { kind: 'expire' };
      const nodeId = dagResult.entryNodeIds[0];
      const agentNodeState = resolveRootAgentAskNodeState({
        sourceType,
        sourceId,
        nodeId,
        interruptId,
        askToolCallId: prompt.params.toolCallId,
        rawMemories
      });
      if (!agentNodeState) return { kind: 'expire' };

      const agentScopePath = `${ROOT_SCOPE_PATH}/${encodeScopeSegment(nodeId)}`;
      return finalize({
        scopes: {
          [ROOT_SCOPE_PATH]: { dag: dagResult.dag },
          [agentScopePath]: { nodeState: agentNodeState }
        },
        usageId,
        entry: {
          interruptId,
          scopePath: agentScopePath,
          priority: 1,
          rootEntryNodeId: nodeId,
          sourceNodeId: nodeId,
          prompt
        }
      });
    }

    return { kind: 'expire' };
  }

  if (rawInteractive.type === 'loopRunInteractive' || rawInteractive.type === 'loopInteractive') {
    const scopes: Record<string, ScopeCheckpoint> = {};
    const visited = new WeakSet<object>();
    let currentDagScope = ROOT_SCOPE_PATH;
    let currentLayer: Record<string, unknown> = rawInteractive;
    let rootEntryNodeId: string | undefined;

    for (let depth = 0; depth < MAX_RECONSTRUCT_LOOP_DEPTH; depth += 1) {
      if (visited.has(currentLayer)) return { kind: 'expire' };
      visited.add(currentLayer);
      if (currentLayer.type !== 'loopRunInteractive' && currentLayer.type !== 'loopInteractive') {
        break;
      }

      const dagResult = buildDagCursorFromLegacyLayer(currentLayer, 'mid_node');
      if (!dagResult || !isPlainObject(currentLayer.params)) return { kind: 'expire' };

      const loopNodeId = dagResult.entryNodeIds[0];
      rootEntryNodeId ??= loopNodeId;
      scopes[currentDagScope] = { dag: dagResult.dag };

      const parsedLoopState =
        currentLayer.type === 'loopRunInteractive'
          ? LoopRunCheckpointStateSchema.safeParse({
              iteration: currentLayer.params.iteration,
              loopHistory: currentLayer.params.loopHistory,
              ...(currentLayer.params.pendingIterationSummary !== undefined
                ? { pendingIterationSummary: currentLayer.params.pendingIterationSummary }
                : {})
            })
          : LegacyLoopCheckpointStateSchema.safeParse({
              currentIndex: currentLayer.params.currentIndex,
              loopResult: currentLayer.params.loopResult
            });
      if (!parsedLoopState.success) return { kind: 'expire' };

      const loopNodeScope = `${currentDagScope}/${encodeScopeSegment(loopNodeId)}`;
      scopes[loopNodeScope] = { nodeState: stripUndefinedDeep(parsedLoopState.data) };

      const nextChild = currentLayer.params.childrenResponse;
      if (!isPlainObject(nextChild)) return { kind: 'expire' };
      currentDagScope = `${loopNodeScope}/${encodeScopeSegment('body')}`;
      currentLayer = nextChild;
    }

    if (
      !rootEntryNodeId ||
      (currentLayer.type !== 'userSelect' && currentLayer.type !== 'userInput')
    ) {
      return { kind: 'expire' };
    }

    const parsedLeaf = InteractivePromptPayloadSchema.safeParse(
      normalizeUserInputLeaf(currentLayer)
    );
    if (
      !parsedLeaf.success ||
      (parsedLeaf.data.type !== 'userSelect' && parsedLeaf.data.type !== 'userInput')
    ) {
      return { kind: 'expire' };
    }

    const leafPrompt = stripUndefinedDeep(parsedLeaf.data);
    if (
      (leafPrompt.type === 'userSelect' && Boolean(leafPrompt.params.userSelectedVal)) ||
      (leafPrompt.type === 'userInput' &&
        isPlainObject(currentLayer.params) &&
        Boolean(currentLayer.params.submitted))
    ) {
      return { kind: 'expire' };
    }

    const leafDagResult = buildDagCursorFromLegacyLayer(currentLayer, 'mid_node');
    if (!leafDagResult) return { kind: 'expire' };

    const leafNodeId = leafDagResult.entryNodeIds[0];
    scopes[currentDagScope] = { dag: leafDagResult.dag };

    return finalize({
      scopes,
      usageId:
        extractValidUsageId(rawInteractive.usageId) ?? extractValidUsageId(currentLayer.usageId),
      entry: {
        interruptId: resolveDeterministicInterruptId({
          leaf: currentLayer,
          prompt: leafPrompt,
          chatItemDataId,
          valueIndex
        }),
        scopePath: `${currentDagScope}/${encodeScopeSegment(leafNodeId)}`,
        priority: 1,
        rootEntryNodeId,
        sourceNodeId: leafNodeId,
        prompt: leafPrompt
      }
    });
  }

  return { kind: 'expire' };
};

/** 构建单个 `ChatItem` 的局部点路径更新（仅写回发生变化的 `value.<idx>.interactive` 与 `memories`）。 */
export const buildChatItemCompactUpdate = ({
  rawValues,
  memoriesCheck,
  chatItemDataId,
  isTailMessage,
  hasMoreNext,
  hasFollowingHuman,
  tailPendingOverride
}: {
  rawValues: readonly unknown[];
  memoriesCheck: PruneLegacyMemoriesResult;
  chatItemDataId: string;
  isTailMessage: boolean;
  hasMoreNext: boolean;
  hasFollowingHuman: boolean;
  tailPendingOverride?: {
    index: number;
    card: PersistedInteractiveCard;
  };
}): {
  update: ChatItemMongoUpdate | undefined;
  hasCardMutation: boolean;
} => {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  let hasCardMutation = false;

  const lastVisibleIdx = isTailMessage ? findLastVisibleInteractiveIndex(rawValues) : -1;

  rawValues.forEach((slot, idx) => {
    if (!isPlainObject(slot) || slot.interactive === undefined) return;

    if (tailPendingOverride && idx === tailPendingOverride.index) {
      $set[`value.${idx}.interactive`] = stripUndefinedDeep(tailPendingOverride.card);
      hasCardMutation = true;
      return;
    }

    const isTailSlot = isTailMessage && idx === lastVisibleIdx;
    if (!isLegacyInteractiveValue(slot.interactive)) return;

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
      $set[`value.${idx}.interactive`] = stripUndefinedDeep(validated.data);
    } else {
      $unset[`value.${idx}.interactive`] = '';
    }
    hasCardMutation = true;
  });

  if (memoriesCheck.hasLegacyMemories) {
    if (memoriesCheck.nextMemories) {
      $set.memories = memoriesCheck.nextMemories;
    } else {
      $unset.memories = '';
    }
  }

  const hasSet = Object.keys($set).length > 0;
  const hasUnset = Object.keys($unset).length > 0;
  if (!hasSet && !hasUnset) {
    return { update: undefined, hasCardMutation: false };
  }

  return {
    update: {
      ...(hasSet ? { $set } : {}),
      ...(hasUnset ? { $unset } : {})
    },
    hasCardMutation
  };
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
