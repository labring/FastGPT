import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import type { ReasoningEffort } from '@fastgpt/global/core/ai/llm/type';
import type { AiChatQuoteRoleType } from '@fastgpt/global/core/workflow/template/system/aiChat/type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { InteractivePromptPayload } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type {
  AIChatItemValueItemType,
  ChatItemMiniType,
  ToolRunResponseItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type {
  DispatchNodeResponseType,
  RuntimeNodeItemType
} from '@fastgpt/global/core/workflow/runtime/type';
import type { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { WorkflowRuntimeSummaryFields } from './summary';
import type { AgentSandboxPrepareAction } from '../dispatch/ai/agent/sub/sandbox/prepare';

/*
  1. 输入线分类：普通线(实际上就是从 start 直接过来的分支）和递归线（可以追溯到自身的分支）
  2. 递归线，会根据最近的一个 target 分支进行分类，同一个分支的属于一组
  2. 起始线全部非 waiting 执行，或递归线任意一组全部非 waiting 执行
*/
// 节点边分组结构（简化版：不再区分 common 和 recursive）
export type NodeEdgeGroups = RuntimeEdgeItemType[][]; // 二维数组，每组代表一个独立的逻辑路径

// 预构建的 Map
export type NodeEdgeGroupsMap = Map<string, NodeEdgeGroups>;

export type ExternalProviderType = {
  openaiAccount?: OpenaiAccountType;
  externalWorkflowVariables?: Record<string, string>;
};

/* workflow props */
export type WorkflowDispatchProps = {
  lang?: localeType;
  requestOrigin?: string;
  timezone: string;
  externalProvider: ExternalProviderType;

  runningAppInfo: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    teamId: string;
    tmbId: string; // App tmbId
    name: string;
    isChildApp?: boolean;
  };
  runningUserInfo: {
    username: string;
    teamName: string;
    memberName: string;
    contact: string;
    teamId: string;
    tmbId: string;
    /** 显式成员身份校验标记：仅当入口确认调用方代表已鉴权团队成员时为 true（应用 Key 与匿名访客不设置）。 */
    hasVerifiedMember?: boolean;
    /** 会话入口在鉴权后绑定的导出来源；旧 Worker 和未接入的入口不授予导出能力。 */
    datasetExportSource?: { appId: string; share?: { shareId: string; id: string } };
    /** 免登录外链/第三方渠道匿名访客标记：此时 tmbId 仅用于归属与计费，不可作为成员 ACL 身份回退。 */
    isAnonymousVisitor?: boolean;
    timezone?: string;
    externalProvider?: ExternalProviderType;
  };
  uid: string; // Who run this workflow

  chatId: string;
  /** 当前 AI 回复 chat item 的 dataId；workflow 运行期必须有值，外部入口缺省时由 dispatchWorkFlow 补齐。 */
  responseChatItemId: string;
  histories: ChatItemMiniType[];
  query: UserChatItemValueItemType[]; // trigger query
  chatConfig?: AppChatConfigType;
  stream: boolean;
  retainDatasetCite?: boolean;

  nodeResponseParentId?: string; // 传递给 child，用于设置 nodeResponse 的 parentId

  usageId?: string;
};

export type ModuleDispatchProps<T> = WorkflowDispatchProps & {
  /** 入口提供的 Agent 沙盒准备动作；属于显式业务输入，不是 Queue 控制能力。 */
  agentSandboxPrepareActions?: AgentSandboxPrepareAction[];
  node: RuntimeNodeItemType;
  runtimeNodes: RuntimeNodeItemType[];
  runtimeNodesMap: Map<string, RuntimeNodeItemType>;
  runtimeEdges: RuntimeEdgeItemType[];
  params: T;
  /** 单步运行使用 test 模式的副作用约定，节点仍需识别用户手填的调试值。 */
  isDebugMode?: boolean;

  usagePush: (usages: ChatNodeUsageType[]) => void;
  nodeSummary: NodeSummaryCollector;
};

export type SystemVariablesType = {
  userId: string;
  appId?: string;
  chatId?: string;
  responseChatItemId?: string;
  histories: ChatItemMiniType[];
  cTime: string;
};

/** 当前节点 callback 可向 queue 贡献的运行摘要增量。 */
export type NodeSummary = Partial<WorkflowRuntimeSummaryFields>;

/** 节点触发交互暂停时的返回载体：叶子节点返回展示载荷，容器节点返回已落草稿的轻量中断列表。 */
export type NodeInteractiveSuspendResult =
  | InteractivePromptPayload
  | {
      type: 'suspended';
      pendingInterrupts: PendingInterruptEntry[];
    };

/** 当前节点执行单元的摘要及其统一增量合并入口。 */
export type NodeSummaryCollector = Omit<NodeSummary, 'llmInputTokens' | 'llmOutputTokens'> & {
  llmInputTokens: number;
  llmOutputTokens: number;
  mergeNodeSummary: (summary?: NodeSummary) => void;
};

/**
 * data/error 分别承载正常分支和错误分支的输出记录，不能用分支选择推断系统异常。
 * rawError 独立保留原始异常，返回它时必须同时提供 error 输出；只有该字段参与异常分类和日志。
 * 主动选择错误分支可以只返回 error，原始异常字段存在性兼容 throw undefined。
 * 原始异常仅在请求运行期传递，详情、SSE 和恢复数据只保存展示文本。
 */
export type DispatchNodeResultType<
  T = Record<string, never>,
  ERR = {
    [NodeOutputKeyEnum.errorText]?: string;
  }
> = {
  [DispatchNodeResponseKeyEnum.answerText]?: string;
  [DispatchNodeResponseKeyEnum.reasoningText]?: string;
  [DispatchNodeResponseKeyEnum.skipHandleId]?: string[]; // skip some edge handle id
  [DispatchNodeResponseKeyEnum.nodeResponse]?: DispatchNodeResponseType; // The node response detail
  [DispatchNodeResponseKeyEnum.toolResponse]?: ToolRunResponseItemType; // Tool response
  [DispatchNodeResponseKeyEnum.assistantResponses]?: AIChatItemValueItemType[]; // Assistant response(Store to db)
  [DispatchNodeResponseKeyEnum.rewriteHistories]?: ChatItemMiniType[];
  [DispatchNodeResponseKeyEnum.runTimes]?: number;
  [DispatchNodeResponseKeyEnum.memories]?: Record<string, any>;
  [DispatchNodeResponseKeyEnum.interactive]?: NodeInteractiveSuspendResult;
  [DispatchNodeResponseKeyEnum.customFeedbacks]?: string[];

  data?: T;
} & (
  | {
      rawError?: never;
      error?: never;
    }
  | {
      error: ERR & { [NodeOutputKeyEnum.errorText]?: string };
      rawError?: unknown;
    }
);

/* Single node props */
export type AIChatNodeProps = {
  [NodeInputKeyEnum.aiModelId]?: string;
  [NodeInputKeyEnum.aiSystemPrompt]?: string;
  [NodeInputKeyEnum.aiChatTemperature]?: number;
  [NodeInputKeyEnum.aiChatMaxToken]?: number;
  [NodeInputKeyEnum.aiChatIsResponseText]: boolean;
  [NodeInputKeyEnum.aiChatVision]?: boolean;
  [NodeInputKeyEnum.aiChatAudio]?: boolean;
  [NodeInputKeyEnum.aiChatVideo]?: boolean;
  [NodeInputKeyEnum.aiChatExtractFiles]?: boolean;
  [NodeInputKeyEnum.aiChatReasoning]?: boolean;
  [NodeInputKeyEnum.aiChatReasoningEffort]?: ReasoningEffort;
  [NodeInputKeyEnum.aiChatTopP]?: number;
  [NodeInputKeyEnum.aiChatStopSign]?: string;
  [NodeInputKeyEnum.aiChatResponseFormat]?: string;
  [NodeInputKeyEnum.aiChatJsonSchema]?: string;

  [NodeInputKeyEnum.aiChatQuoteRole]?: AiChatQuoteRoleType;
  [NodeInputKeyEnum.aiChatQuoteTemplate]?: string;
  [NodeInputKeyEnum.aiChatQuotePrompt]?: string;

  [NodeInputKeyEnum.stringQuoteText]?: string;
  [NodeInputKeyEnum.fileUrlList]?: string[];
};
