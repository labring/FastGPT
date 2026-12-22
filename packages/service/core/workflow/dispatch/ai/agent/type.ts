import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { NodeToolConfigTypeSchema } from '@fastgpt/global/core/workflow/type/node';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { ChatHistoryItemResType, SubAgentToolRefType } from '@fastgpt/global/core/chat/type';
import type { ChatCompletionToolMessageContentPart } from '@fastgpt/global/core/ai/llm/type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { NodeSummary } from '../../../types/runtime';
import type { RunWorkflowProps } from '../../type';

/** Agent 工具分发子应用 / 插件共享的基础工作流调用参数。 */
export type SubAppDispatchBaseProps = Pick<
  RunWorkflowProps,
  | 'lang'
  | 'requestOrigin'
  | 'timezone'
  | 'externalProvider'
  | 'uid'
  | 'chatId'
  | 'responseChatItemId'
  | 'usageId'
  | 'runningAppInfo'
  | 'runningUserInfo'
  | 'retainDatasetCite'
  | 'nodeResponseParentId'
  | 'query'
> & {
  customAppVariables: Record<string, any>;
};

export type DispatchSubAppResponse = {
  response: string; // 返回给 LLM 的响应
  /** 工具执行失败的内部标记，不能直接作为用户可见的工具响应。 */
  errorMessage?: string;
  usages?: ChatNodeUsageType[];
  nodeSummary?: NodeSummary;
  /** 子工作流暂停时产出的轻量待处理中断列表（运行态已写入共享 scopes 草稿）。 */
  interactive?: PendingInterruptEntry[];
  /**
   * 工具自身的运行详情。显式 totalPoints 表示当前响应自身费用；省略时由外层按 usages 计算。
   */
  nodeResponse?: Omit<ChatHistoryItemResType, 'runningTime' | 'id' | 'nodeId'>;
  /**
   * 写入 LLM tool message 的结构化 content（text / image_url parts）。
   * 仅当工具显式返回合法的 parts 时才透传，缺省时按 response 字符串兜底。
   */
  content?: ChatCompletionToolMessageContentPart[];
  /** 子 Agent 运行引用摘要，透传至前端工具卡片与历史落盘，用于按轮懒加载与断点续跑。 */
  subAgentRef?: SubAgentToolRefType;
  /** 工具结果压缩后、写入 LLM `role: 'tool'` 消息前的纯模型格式化钩子（不污染 UI 展示字段）。 */
  formatModelResponse?: (finalText: string) => string;
  /** 待父层内容审核的完整候选文本（涵盖拟持久化轨迹中的全量推理/正文及错误摘要，缺省回退至 `response`）。 */
  moderationText?: string;
  /** 父层审核收口单点句柄：`true` 提交落库、`false` 放弃落库，幂等并统一释放同请求 `resumeAgentId` 并发占用。 */
  settleAfterModeration?: (
    shouldCommit: boolean
  ) => Promise<Pick<DispatchSubAppResponse, 'response' | 'errorMessage' | 'nodeResponse'> | void>;
};

export const SubAppRuntimeSchema = z.object({
  type: strictEnum(['tool', 'workflow', 'toolWorkflow', 'commercialTool'] as const, {
    reason: 'Agent 运行期子应用工具分发类型决定执行路由，非法值必须 fail-closed 拒绝'
  }),
  id: z.string(),
  name: z.string(),
  avatar: z.string().optional(),
  version: z.string().optional(),
  toolConfig: NodeToolConfigTypeSchema.optional(),
  inputs: z.custom<RuntimeNodeItemType['inputs']>().optional(),
  agentGeneratedInputKeys: z.array(z.string()).optional(),
  supportsResumeAgentId: z.boolean().optional(),
  params: z.record(z.string(), z.any()).optional()
});
export type SubAppRuntimeType = z.infer<typeof SubAppRuntimeSchema>;

export type GetSubAppInfoFnType = (id: string) => {
  name: string;
  avatar: string;
};
