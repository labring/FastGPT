import type { NodeHttpRequest, NodeHttpResponse } from '../../../types/http';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  HistoricalChatItemType
} from '@fastgpt/global/core/chat/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import type { AuxiliaryGenerationChatFileType } from '@fastgpt/global/core/ai/auxiliaryGeneration/type';
import type { AuxiliaryGenerationStreamContext, AuxiliaryGenerationStreamWriter } from './stream';

export type AuxiliaryGenerationUser = {
  teamId: string;
  tmbId: string;
  userId: string;
  isRoot: boolean;
  lang: localeType;
};

export type AuxiliaryGenerationProcessorParams<T = unknown> = {
  query: string;
  userAnswer?: string;
  files: AuxiliaryGenerationChatFileType[];
  data: T;
  histories: HistoricalChatItemType[];
  streamWriter?: AuxiliaryGenerationStreamWriter;
  requestOrigin?: string;
  maxFiles?: number;
  customPdfParse?: boolean;
  checkIsStopping?: () => boolean;
  stopSignal?: AbortSignal;
  usageSink?: (usages: ChatNodeUsageType[]) => void;
  user: AuxiliaryGenerationUser;
};

export type AuxiliaryGenerationProcessorResponse = {
  aiResponse: AIChatItemValueItemType[];
  /** 独立保存的运行详情，不参与模型上下文恢复。 */
  nodeResponses?: ChatHistoryItemResType[];
  memories?: Record<string, any>;
  usage: {
    modelId: string;
    inputTokens: number;
    outputTokens: number;
  };
};

export type AuxiliaryGenerationRunParams<T = unknown> = {
  req: NodeHttpRequest;
  res: NodeHttpResponse;
  teamId: string;
  tmbId: string;
  userId: string;
  isRoot: boolean;
  lang: localeType;
  appName: string;
  relatedObjectName?: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  generationToken?: string;
  runId?: string;
  epoch?: number;
  query: string;
  userAnswer?: string;
  files: AuxiliaryGenerationChatFileType[];
  data: T;
  histories: HistoricalChatItemType[];
  usageSource: UsageSourceEnum.fastgpt | UsageSourceEnum.assist_generate_skill;
  processor: (
    params: AuxiliaryGenerationProcessorParams<T>
  ) => Promise<AuxiliaryGenerationProcessorResponse>;
  maxFiles?: number;
  customPdfParse?: boolean;
  /** SSE 创建后立即暴露给路由层，用于失败时写 error 和 flush resume。 */
  onStreamContextReady?: (streamContext: AuxiliaryGenerationStreamContext) => void;
};

export type AuxiliaryGenerationRunResult = AuxiliaryGenerationProcessorResponse & {
  durationSeconds: number;
};
