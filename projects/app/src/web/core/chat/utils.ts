import type { ChatTargetInputType } from '@fastgpt/global/openapi/core/chat/api';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { CompletionFinishReasonSchema } from '@fastgpt/global/core/ai/llm/type';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatFileTypeReadSchema,
  ChatGenerateStatusReadSchema
} from '@fastgpt/global/core/chat/schema';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { DatasetSearchModeReadSchema } from '@fastgpt/global/core/dataset/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  AgentPlanNodeStatusReadSchema,
  DispatchHistoryPreviewListReadSchema
} from '@fastgpt/global/core/workflow/runtime/type';
import { FlowNodeTypeWriteSchema } from '@fastgpt/global/core/workflow/type/node';
import { isAuxiliaryGenerationSourceType } from '@fastgpt/global/common/chat/source';
import { useMemo } from 'react';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import type { OptionalChatAuthTargetInput, ResolvedChatAuthTargetInput } from './type';

type OptionalChatTargetInput = Partial<Record<'appId' | 'skillId', string>> & {
  sourceType?:
    | ChatSourceTypeEnum.app
    | ChatSourceTypeEnum.chatAgentHelper
    | ChatSourceTypeEnum.workflowBuilder;
};
type OptionalChatSourceInput = {
  sourceType?: ChatSourceTypeEnum;
  sourceId?: string;
};
type ChatAuthQueryInputSource = Partial<Record<'appId' | 'skillId', string>> &
  OptionalChatSourceInput & {
    outLinkAuthData?: OutLinkChatAuthProps;
    authProxy?: ChatAuthProxy;
  };
export type ChatAuthTargetInput = OptionalChatTargetInput & {
  outLinkAuthData?: OutLinkChatAuthProps;
};
export type ChatAuthQueryTargetInput = OptionalChatTargetInput & {
  outLinkAuthData?: string;
};

export type ChatSourceTarget = {
  sourceType:
    | ChatSourceTypeEnum.app
    | ChatSourceTypeEnum.skillEdit
    | ChatSourceTypeEnum.chatAgentHelper
    | ChatSourceTypeEnum.workflowBuilder;
  sourceId: string;
};

/**
 * 将 OpenAPI raw target 转换为前端内部标准 source target。
 *
 * 仅用于 SandboxEditor 等 API 边界 raw target 需要生成内部 source key 的场景；
 * ChatBox 和 WorkflowRuntimeContext 必须直接接收 `ChatSourceTarget`。
 */
export const toChatSourceTarget = (target: ChatTargetInputType): ChatSourceTarget => {
  if ('skillId' in target && target.skillId) {
    return {
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: target.skillId
    };
  }

  return {
    sourceType: isAuxiliaryGenerationSourceType(target.sourceType)
      ? target.sourceType
      : ChatSourceTypeEnum.app,
    sourceId: target.appId!
  };
};

/**
 * 将前端内部 source target 转换为 OpenAPI raw target。
 *
 * 所有标准 chat 请求仍按对外协议传 `appId/skillId`，由 API route 的 runtime schema
 * 负责转换为服务端 `sourceType/sourceId`。
 */
export const toChatApiTarget = (target: ChatSourceTarget): ChatTargetInputType => {
  if (target.sourceType === ChatSourceTypeEnum.skillEdit) {
    return { skillId: target.sourceId };
  }
  if (isAuxiliaryGenerationSourceType(target.sourceType)) {
    return { appId: target.sourceId, sourceType: target.sourceType };
  }

  return { appId: target.sourceId };
};

/**
 * 将内部 source target 转成带鉴权上下文的 OpenAPI raw target。
 *
 * share 模式的 schema 要求只传 `outLinkAuthData`，真实 App 由 API 鉴权解析；
 * 普通 App/Skill 调用继续传 `appId/skillId`。
 */
export const toChatAuthApiTarget = ({
  sourceTarget,
  outLinkAuthData
}: {
  sourceTarget: ChatSourceTarget;
  outLinkAuthData?: OutLinkChatAuthProps;
}): ResolvedChatAuthTargetInput => {
  const hasShareAuth = !!(outLinkAuthData?.shareId && outLinkAuthData.outLinkUid);

  if (hasShareAuth) {
    return { outLinkAuthData };
  }

  return toChatApiTarget(sourceTarget);
};

/**
 * 从已是 OpenAPI raw 格式的对象中提取 chat 鉴权 target。
 *
 * 引用详情、原文件读取等 metadata 会把数据集 sourceId/sourceName 一起携带；
 * 这里只保留 Web 登录态或分享的 chat 鉴权字段，避免和数据集来源字段混用。
 */
export function getChatAuthTargetInput(
  target: ResolvedChatAuthTargetInput
): ResolvedChatAuthTargetInput;
export function getChatAuthTargetInput(target: ChatAuthTargetInput): OptionalChatAuthTargetInput;
export function getChatAuthTargetInput(target: ChatAuthTargetInput): OptionalChatAuthTargetInput {
  const outLinkAuthData = target.outLinkAuthData;
  if (outLinkAuthData?.shareId && outLinkAuthData.outLinkUid) {
    return { outLinkAuthData };
  }

  if (target.skillId) {
    return { skillId: target.skillId };
  }

  if (target.appId) {
    return isAuxiliaryGenerationSourceType(target.sourceType)
      ? { appId: target.appId, sourceType: target.sourceType }
      : { appId: target.appId };
  }

  return {};
}

/**
 * 将 chat 鉴权 target 转成 query 传输形态。
 *
 * GET/DELETE query 无法稳定保留嵌套对象，share 模式在 chat API 层统一序列化；
 * API 边界的 zod schema 会再解析回对象，业务层仍只接收对象。
 */
export const toChatAuthQueryTarget = (target: ChatAuthTargetInput): ChatAuthQueryTargetInput => {
  const chatAuthTarget = getChatAuthTargetInput(target);
  const outLinkAuthData = chatAuthTarget.outLinkAuthData;

  if (outLinkAuthData?.shareId && outLinkAuthData.outLinkUid) {
    return {
      outLinkAuthData: JSON.stringify(outLinkAuthData)
    };
  }

  if (chatAuthTarget.skillId) {
    return { skillId: chatAuthTarget.skillId };
  }

  if (chatAuthTarget.appId) {
    return isAuxiliaryGenerationSourceType(chatAuthTarget.sourceType)
      ? { appId: chatAuthTarget.appId, sourceType: chatAuthTarget.sourceType }
      : { appId: chatAuthTarget.appId };
  }

  return {};
};

/** 保留 chat API 其它 query 字段，只把鉴权 target 转成 query 传输形态。 */
export const toChatAuthQueryInput = <T extends ChatAuthQueryInputSource>(
  data: T
): Omit<T, 'appId' | 'skillId' | 'sourceType' | 'outLinkAuthData' | 'authProxy'> &
  ChatAuthQueryTargetInput & { authProxy?: string } => {
  const { appId, skillId, sourceType, outLinkAuthData, authProxy, ...rest } = data;

  return {
    ...rest,
    ...(authProxy !== undefined ? { authProxy: JSON.stringify(authProxy) } : {}),
    ...(!appId && !skillId && sourceType ? { sourceType } : {}),
    ...toChatAuthQueryTarget({
      appId,
      skillId,
      sourceType: isAuxiliaryGenerationSourceType(sourceType) ? sourceType : undefined,
      outLinkAuthData
    })
  };
};

/** 在组件内把标准 source target 转为 OpenAPI raw target，避免各请求点重复拼 appId/skillId。 */
export const useChatApiTarget = (target: ChatSourceTarget): ChatTargetInputType =>
  useMemo(() => toChatApiTarget(target), [target]);

/** 在组件内把标准 source target 转为带分享鉴权语义的 OpenAPI raw target。 */
export const useChatAuthApiTarget = ({
  sourceTarget,
  outLinkAuthData
}: {
  sourceTarget: ChatSourceTarget;
  outLinkAuthData?: OutLinkChatAuthProps;
}): ResolvedChatAuthTargetInput =>
  useMemo(
    () => toChatAuthApiTarget({ sourceTarget, outLinkAuthData }),
    [sourceTarget, outLinkAuthData]
  );

/** 返回前端运行时状态隔离 key，避免 App 与 Skill Edit 只按裸 id 混用。 */
export const getChatSourceKey = (target?: ChatSourceTarget | null) =>
  target ? `${target.sourceType}:${target.sourceId}` : '';

/** App Chat 的前端运行时状态隔离 key。 */
export const getAppChatSourceKey = (appId?: string) =>
  appId ? getChatSourceKey({ sourceType: ChatSourceTypeEnum.app, sourceId: appId }) : '';

/** Skill Edit Chat 的前端运行时状态隔离 key。 */
export const getSkillEditChatSourceKey = (skillId?: string) =>
  skillId ? getChatSourceKey({ sourceType: ChatSourceTypeEnum.skillEdit, sourceId: skillId }) : '';

/**
 * 规范化前端标准 chat API 的 raw target 入参。
 *
 * 前端请求层仍按 OpenAPI 暴露 `appId/skillId`，由 API route 的 zod transform
 * 转成 `sourceType/sourceId`；业务组件不要自己拼内部字段。
 */
export const getChatTargetInput = (target: ChatTargetInputType): ChatTargetInputType => {
  if ('skillId' in target && target.skillId) {
    return { skillId: target.skillId };
  }

  return isAuxiliaryGenerationSourceType(target.sourceType)
    ? { appId: target.appId!, sourceType: target.sourceType }
    : { appId: target.appId! };
};

export const hasChatTargetInput = (target?: { appId?: unknown; skillId?: unknown } | null) =>
  typeof target?.appId === 'string' || typeof target?.skillId === 'string';

/** 判断当前会话上下文是否具备读取/下载知识库媒体源文件的权限与鉴权参数。 */
export const canAccessChatMediaSource = ({
  canDownloadSource,
  chatId,
  chatItemDataId,
  chatAuthTarget
}: {
  canDownloadSource?: boolean;
  chatId?: string;
  chatItemDataId?: string;
  chatAuthTarget?: ChatAuthTargetInput;
}): boolean =>
  Boolean(
    canDownloadSource &&
    chatId &&
    chatItemDataId &&
    chatAuthTarget &&
    (chatAuthTarget.appId ||
      chatAuthTarget.skillId ||
      (chatAuthTarget.outLinkAuthData?.shareId && chatAuthTarget.outLinkAuthData.outLinkUid))
  );

/** 判断 raw 请求是否只有一种完整会话上下文，避免把全可选字段误当成已确定的 union 分支。 */
export const hasChatAuthTargetInput = (
  target?:
    | ({
        outLinkAuthData?: unknown;
      } & {
        appId?: unknown;
        skillId?: unknown;
        sourceType?: unknown;
      })
    | null
): target is ResolvedChatAuthTargetInput => {
  if (!target) return false;
  const { appId, skillId, sourceType, outLinkAuthData } = target;
  if (outLinkAuthData !== undefined) {
    return !!(
      outLinkAuthData &&
      typeof outLinkAuthData === 'object' &&
      'shareId' in outLinkAuthData &&
      typeof outLinkAuthData.shareId === 'string' &&
      'outLinkUid' in outLinkAuthData &&
      typeof outLinkAuthData.outLinkUid === 'string' &&
      outLinkAuthData.shareId &&
      outLinkAuthData.outLinkUid &&
      appId === undefined &&
      skillId === undefined &&
      sourceType === undefined
    );
  }
  if (typeof appId === 'string') {
    return (
      skillId === undefined &&
      (sourceType === undefined ||
        sourceType === ChatSourceTypeEnum.app ||
        isAuxiliaryGenerationSourceType(sourceType))
    );
  }
  return typeof skillId === 'string' && appId === undefined && sourceType === undefined;
};

export const getAppIdFromChatTarget = (target: ChatTargetInputType) =>
  'appId' in target ? target.appId : undefined;

/**
 * 归一化聊天 HTTP 读响应中可选的跨版本数字生成态字段。
 * 仅在字段显式存在时执行读回退（未知数值回退 `done` 防轮询死锁），避免调用方重复判空或二次包装 `.optional()`。
 */
export const normalizeOptionalChatGenerateStatusField = <
  T extends { chatGenerateStatus?: unknown }
>(
  item: T
): T => {
  if (item.chatGenerateStatus === undefined) {
    return item;
  }
  return {
    ...item,
    chatGenerateStatus: ChatGenerateStatusReadSchema.parse(item.chatGenerateStatus)
  };
};

/**
 * 递归归一化工作流节点响应中的跨版本枚举字段（读边界无原地修改）：
 * 供 `getChatResDataSkeleton`、`getChatResDataNode`、`getChatRecords`、`postWorkflowDebug` 与 SSE `flowNodeResponse` 共用，
 * 避免新服务端新增节点类型、检索模式、计划状态或预览角色导致旧前端展示异常或崩溃。
 */
export const normalizeChatHistoryItemRes = <T>(item: T): T => {
  if (!isPlainRecord(item)) {
    return item;
  }

  const next: Record<string, unknown> = { ...item };

  if (Object.hasOwn(item, 'moduleType') && item.moduleType !== undefined) {
    const parsedModuleType = FlowNodeTypeWriteSchema.safeParse(item.moduleType);
    next.moduleType = parsedModuleType.success ? parsedModuleType.data : FlowNodeTypeEnum.emptyNode;
  }

  if (Object.hasOwn(item, 'agentPlanStatus')) {
    const parsedStatus = AgentPlanNodeStatusReadSchema.parse(item.agentPlanStatus);
    if (parsedStatus === undefined) {
      delete next.agentPlanStatus;
    } else {
      next.agentPlanStatus = parsedStatus;
    }
  }

  if (Object.hasOwn(item, 'searchMode')) {
    if (item.searchMode === null || item.searchMode === undefined) {
      delete next.searchMode;
    } else {
      next.searchMode = DatasetSearchModeReadSchema.parse(item.searchMode);
    }
  }

  if (Object.hasOwn(item, 'finishReason') && item.finishReason !== undefined) {
    const parsedFinishReason = CompletionFinishReasonSchema.parse(item.finishReason);
    if (parsedFinishReason === undefined) {
      delete next.finishReason;
    } else {
      next.finishReason = parsedFinishReason;
    }
  }

  if (Object.hasOwn(item, 'historyPreview')) {
    const parsedHistoryPreview = DispatchHistoryPreviewListReadSchema.parse(item.historyPreview);
    if (parsedHistoryPreview === undefined) {
      delete next.historyPreview;
    } else {
      next.historyPreview = parsedHistoryPreview;
    }
  }

  for (const field of childrenResponseFields) {
    const children = item[field];
    if (Array.isArray(children)) {
      next[field] = children.map((child) =>
        isPlainRecord(child) ? normalizeChatHistoryItemRes(child) : child
      );
    }
  }

  return next as T;
};

/**
 * 归一化单条聊天记录中的跨版本枚举：
 * - Human 消息：未知附件文件类型降级为 `unknown`；
 * - AI 消息：递归归一化可选 `responseData` 节点响应枚举。
 * 供 `getRecords_v2` 与 `streamResumeFetch` 已完成恢复记录共用。
 */
export const normalizeChatRecordFileTypes = <T>(item: T): T => {
  if (!isPlainRecord(item)) {
    return item;
  }

  if (item.obj === ChatRoleEnum.Human && Array.isArray(item.value)) {
    return {
      ...item,
      value: item.value.map((val) =>
        isPlainRecord(val) && isPlainRecord(val.file)
          ? {
              ...val,
              file: {
                ...val.file,
                type: ChatFileTypeReadSchema.parse(val.file.type)
              }
            }
          : val
      )
    } as T;
  }

  if (item.obj === ChatRoleEnum.AI && Array.isArray(item.responseData)) {
    return {
      ...item,
      responseData: item.responseData.map((res) =>
        isPlainRecord(res) ? normalizeChatHistoryItemRes(res) : res
      )
    } as T;
  }

  return item;
};
