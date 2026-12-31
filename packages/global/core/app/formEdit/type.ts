import { SelectedDatasetSchema, type FlowNodeInputItemType } from '../../workflow/type/io';
import z from 'zod';
import type { ScheduledTaskClientItemType } from '../scheduledTask/type';
import { AppChatConfigTypeSchema, AppDatasetSearchParamsTypeSchema } from '../type';
import { FlowNodeTemplateTypeSchema } from '../../workflow/type/node';
import { NodeInputKeyEnum } from '../../workflow/constants';
import { AiChatQuoteRoleSchema } from '../../workflow/template/system/aiChat/type';
import { SANDBOX_ENTRYPOINT_MAX_LENGTH } from '../../ai/sandbox/constants';
import { AgentToolSchema } from '../tool/type';
import { AgentSkillSourceReadSchema, AgentSkillSourceWriteSchema } from '../../ai/skill/type';
import { ReasoningEffortLevelReadSchema, ReasoningEffortLevelSchema } from '../../ai/model/schema';

/* ===== Agent Skill ===== */
export const SelectedAgentSkillItemTypeSchema = z.object({
  skillId: z.string(),
  source: AgentSkillSourceReadSchema.optional(),
  name: z.string(),
  description: z.string().default(''),
  avatar: z.string().optional(),
  /** 资源异常状态码（如 resource_missing, resource_no_permission），正常时为 undefined */
  error: z.string().optional()
});
export type SelectedAgentSkillItemType = z.infer<typeof SelectedAgentSkillItemTypeSchema>;
export const StoredSelectedAgentSkillItemTypeSchema = z.object({
  skillId: z.string(),
  source: AgentSkillSourceWriteSchema.optional(),
  name: z.string().optional(),
  avatar: z.string().optional(),
  description: z.string().optional()
});
export type StoredSelectedAgentSkillItemType = z.infer<
  typeof StoredSelectedAgentSkillItemTypeSchema
>;

/* ===== Tool ===== */
export const SelectedToolItemTypeSchema = FlowNodeTemplateTypeSchema.extend({
  /** 工具加载失败时保留持久化输入来源；不冒充可编辑的完整 NodeIO。 */
  rawInputs: AgentToolSchema.shape.inputs,
  config: z.record(z.string(), z.unknown()).optional()
});
export type SelectedToolItemType = z.infer<typeof SelectedToolItemTypeSchema>;

export const AppFormEditFormV1TypeSchema = z.object({
  aiSettings: z.object({
    [NodeInputKeyEnum.aiModelId]: z.string().optional(),
    /** @deprecated */
    [NodeInputKeyEnum.aiModel]: z.string().optional(),
    [NodeInputKeyEnum.aiSystemPrompt]: z.string().optional(),

    [NodeInputKeyEnum.aiChatTemperature]: z.number().optional(),
    [NodeInputKeyEnum.aiChatMaxToken]: z.number().optional(),
    [NodeInputKeyEnum.aiChatIsResponseText]: z.boolean(),
    /** @deprecated 仅兼容旧节点。 */
    [NodeInputKeyEnum.aiChatQuoteRole]: AiChatQuoteRoleSchema.optional().meta({ deprecated: true }),
    maxHistories: z.int().min(0).max(100),
    [NodeInputKeyEnum.aiChatVision]: z.boolean().optional(),
    [NodeInputKeyEnum.aiChatAudio]: z.boolean().optional(),
    [NodeInputKeyEnum.aiChatVideo]: z.boolean().optional(),
    [NodeInputKeyEnum.aiChatExtractFiles]: z.boolean().optional(),
    [NodeInputKeyEnum.aiChatReasoning]: z.boolean().optional(),
    [NodeInputKeyEnum.aiChatReasoningEffort]: ReasoningEffortLevelSchema.nullish(),
    [NodeInputKeyEnum.aiChatTopP]: z.number().optional(),
    [NodeInputKeyEnum.aiChatStopSign]: z.string().optional(),
    [NodeInputKeyEnum.aiChatResponseFormat]: z.string().optional(),
    [NodeInputKeyEnum.aiChatJsonSchema]: z.string().optional(),
    [NodeInputKeyEnum.useAgentSandbox]: z.boolean().default(false).optional(),
    [NodeInputKeyEnum.sandboxEntrypoint]: z.string().max(SANDBOX_ENTRYPOINT_MAX_LENGTH).optional()
  }),
  dataset: AppDatasetSearchParamsTypeSchema.extend({
    datasets: z.array(SelectedDatasetSchema)
  }),
  selectedTools: z.array(SelectedToolItemTypeSchema),
  selectedAgentSkills: z.array(SelectedAgentSkillItemTypeSchema).optional(),
  chatConfig: AppChatConfigTypeSchema
});
export type AppFormEditFormType = z.infer<typeof AppFormEditFormV1TypeSchema> & {
  aiSettings: z.infer<typeof AppFormEditFormV1TypeSchema>['aiSettings'] & {
    /** 仅用于编辑器态保留当前版本无法识别的原始持久化思考等级（如未来等级）；未显式修改时原样写回工作流节点，不写入模板写契约。 */
    rawAiChatReasoningEffort?: string;
    /** 仅保留已存工作流中简易应用无法编辑的引用设置。 */
    rawQuoteInputs?: FlowNodeInputItemType[];
  };
  /** 编辑器工作副本中的定时任务（随保存/发布整体写入目标版本记录）。 */
  scheduledTasks?: ScheduledTaskClientItemType[];
};

/** 历史或跨版本简单应用表单读契约：未知思考等级降级为 `undefined`，保留 `null`（跟随模型默认）与合法等级。 */
export const AppFormEditFormV1ReadSchema = AppFormEditFormV1TypeSchema.extend({
  aiSettings: AppFormEditFormV1TypeSchema.shape.aiSettings.extend({
    [NodeInputKeyEnum.aiChatReasoningEffort]: ReasoningEffortLevelReadSchema
  })
});
