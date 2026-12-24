import z from 'zod';
import { BoolSchema, IntSchema } from '../../../common/zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import { PluginEnginesSchema } from '../../../sdk/fastgpt-plugin';
import { ChatIdSchema } from '../../chat/schema';
import {
  DEFAULT_MODERATION_STREAM_INTERVAL,
  ModerationActionEnum,
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum,
  ModerationStageEnum
} from './constants';

/**
 * 内容审查插件的本地配置记录。
 *
 * 与系统工具（`system_plugin_tools`）分开存储：审查插件不是工具，不进工具列表、不进工作流节点，
 * 也没有计费、推荐标签、工具体积等字段。两者共用的只有「插件标识 + 密钥」这一概念。
 *
 * 允许多条记录同时存在，但同一时间只允许一条 `enabled === true`（互斥启用，由 service 层保证）。
 */
export const ModerationPluginConfigSchema = z.object({
  _id: z.string(),
  /** 插件 ID。与 plugin service 中的 pluginId 一致，不带 `systemTool-` 前缀 */
  pluginId: z.string(),
  /** 插件来源。系统内置为 'system'，团队安装为 'teamId:<teamId>' */
  source: z.string().optional(),
  /** 用户选择的插件版本；为空表示跟随最新版本 */
  version: z.string().optional(),
  /**
   * 是否启用。全局同一时间只允许一个插件启用，因为单次审查只以一个 provider 的裁决为准。
   * 允许多条记录存在，是为了保留多个 provider 的配置，方便切换。
   */
  enabled: z.boolean().optional(),
  /**
   * 加密后的插件配置值（厂商凭据、策略 ID 等）。
   * 读取时按 `secretSchema` 决定哪些字段脱敏，API 响应中不返回明文。
   */
  secretsVal: z.record(z.string(), z.unknown()).nullish(),
  /** Soft-uninstall marker; configuration is retained for restoration. */
  deleted: z.boolean().optional(),
  deletedAt: z.date().optional(),
  deletedByTmbId: z.string().optional(),
  createTime: z.date().optional(),
  updateTime: z.date().optional()
});
export type ModerationPluginConfigType = z.infer<typeof ModerationPluginConfigSchema>;

/**
 * 管理列表项：plugin service 的插件信息 + 本地配置合并后的展示结构。
 *
 * plugin 侧的 `ModerationDetailType` 不含任何本地状态，因此这个合并结构只能在 FastGPT 侧定义。
 */
export const AdminModerationPluginItemSchema = z.object({
  pluginId: z.string().meta({ description: '插件 ID', example: 'baidu-moderation' }),
  source: z.string().meta({ description: '插件来源', example: 'system' }),
  version: z.string().optional().meta({ description: '当前版本；为空表示未解析到' }),
  etag: z.string().optional().meta({ description: '当前安装包内容标识' }),
  isLatestVersion: z.boolean().optional().meta({ description: '是否为最新版本' }),
  name: z.string().meta({ description: '插件名称', example: '百度内容审核' }),
  description: z.string().optional().meta({ description: '插件简介' }),
  icon: z.string().optional().meta({ description: '插件图标地址' }),
  author: z.string().optional().meta({ description: '插件作者' }),
  provider: z.string().meta({ description: 'provider 标识，来自 manifest.meta.provider' }),
  docUrl: z.string().optional().meta({ description: 'provider 文档地址' }),
  readmeUrl: z.string().optional().meta({ description: '插件 README 地址' }),
  /** 插件声明的配置项（JSON Schema），用于渲染配置表单 */
  secretSchema: z.unknown().optional().meta({ description: '配置项 JSON Schema' }),
  /** 合并后的配置值。密钥字段为脱敏占位值 */
  secretsVal: z
    .record(z.string(), z.unknown())
    .optional()
    .meta({ description: '已保存的配置值（密钥脱敏）' }),
  hasConfiguredSecrets: z
    .boolean()
    .optional()
    .meta({ description: '是否已保存过配置。用于区分「未配置」与「配置为空」' }),
  enabled: z.boolean().optional().meta({ description: '是否启用。全局同一时间只有一个插件启用' }),
  /** 是否允许在当前环境启用。插件缺失或加载失败时为 false */
  deleted: z.boolean().optional().meta({ description: '是否已卸载（保留配置可恢复）' }),
  available: z.boolean().optional().meta({ description: '插件是否可用（服务侧解析成功）' }),
  engines: PluginEnginesSchema.optional().meta({ description: '插件声明的运行环境版本要求' }),
  compatible: z.boolean().optional().meta({
    description: '当前插件版本是否兼容当前 fastgpt-plugin 服务版本'
  })
});
export type AdminModerationPluginItemType = z.infer<typeof AdminModerationPluginItemSchema>;

/** 内容审核裁决合法值列表（写路径与 Mongoose 持久化共用单一事实源） */
export const ModerationVerdictValues = ['pass', 'suspected', 'block', 'error'] as const;

/** 内容审核记录写路径严格枚举（拒绝非法值持久化） */
export const ModerationStageWriteSchema = strictEnum(ModerationStageEnum, {
  reason: '内容审核记录写路径强校验，禁止写入非法审核环节'
});
export const ModerationVerdictWriteSchema = strictEnum(ModerationVerdictValues, {
  reason: '内容审核记录写路径强校验，禁止写入非法裁决结果'
});
export const ModerationActionWriteSchema = strictEnum(ModerationActionEnum, {
  reason: '内容审核记录写路径强校验，禁止写入非法执行动作'
});

export const ModerationStageReadSchema = fallbackEnum(ModerationStageEnum);
export const ModerationVerdictReadSchema = fallbackEnum(ModerationVerdictValues);
export const ModerationActionReadSchema = fallbackEnum(ModerationActionEnum);
const ModerationRiskActionWriteSchema = strictEnum(ModerationRiskActionEnum, {
  reason: '全局内容审核策略写路径入参，非法疑似风险处理方式必须拒绝并返回 400'
});
const ModerationExceptionActionWriteSchema = strictEnum(ModerationExceptionActionEnum, {
  reason: '全局内容审核策略写路径入参，非法服务异常处理方式必须拒绝并返回 400'
});
// 缺省沿用 DefaultSystemModerationPolicy 默认值；显式存在未知动作时在读契约中保持为 'unknown'，
// 避免在管理端伪装成具体选项并在保存时改写持久化原值，运行时由 checker 按 fail-closed 保守处理。
export const ModerationRiskActionReadSchema = fallbackEnum(ModerationRiskActionEnum).default(
  ModerationRiskActionEnum.blockAndLog
);
export const ModerationExceptionActionReadSchema = fallbackEnum(
  ModerationExceptionActionEnum
).default(ModerationExceptionActionEnum.pass);

/** 全局内容审核策略完整契约（含默认动作与严格枚举） */
export const SystemModerationPolicySchema = z.object({
  /** 是否开启内容审核 */
  enabled: BoolSchema.default(false).meta({ description: '是否开启内容审核' }),
  /** 当前生效的审核插件 ID */
  activePluginId: z.string().optional().meta({ description: '当前生效的审核插件 ID' }),
  /** 审核生效环节 */
  hooks: z.object({
    userInput: BoolSchema.default(true).meta({ description: '用户输入' }),
    modelInput: BoolSchema.default(true).meta({ description: '模型输入' }),
    finalOutput: BoolSchema.default(true).meta({ description: '最终输出' })
  }),
  /** 处理策略 */
  strategy: z.object({
    streamInterval: IntSchema.min(1)
      .default(DEFAULT_MODERATION_STREAM_INTERVAL)
      .meta({ description: '流式审核间隔（字符/次）' }),
    suspectedRiskAction: ModerationRiskActionWriteSchema.default(
      ModerationRiskActionEnum.blockAndLog
    ).meta({ description: '疑似风险处理方式' }),
    serviceExceptionAction: ModerationExceptionActionWriteSchema.default(
      ModerationExceptionActionEnum.pass
    ).meta({ description: '服务异常处理方式' })
  })
});
export type SystemModerationPolicyType = z.infer<typeof SystemModerationPolicySchema>;

/**
 * 全局内容审核策略写路径 Schema（供 POST 入参与写入边界校验）。
 * 动作字段省略时保留数据库持久化原值（含滚动升级中的未知动作）；显式传入时严格校验并拒绝非法值。
 */
export const SystemModerationPolicyUpdateSchema = SystemModerationPolicySchema.extend({
  strategy: SystemModerationPolicySchema.shape.strategy.extend({
    suspectedRiskAction: ModerationRiskActionWriteSchema.optional().meta({
      description: '疑似风险处理方式；省略时保留当前持久化值'
    }),
    serviceExceptionAction: ModerationExceptionActionWriteSchema.optional().meta({
      description: '服务异常处理方式；省略时保留当前持久化值'
    })
  })
});
export type SystemModerationPolicyUpdateType = z.infer<typeof SystemModerationPolicyUpdateSchema>;

/** 全局内容审核策略读路径 Schema（显式未知动作保持为 'unknown'，缺省沿用默认值并保留其余有效字段） */
export const SystemModerationPolicyReadSchema = SystemModerationPolicySchema.extend({
  strategy: SystemModerationPolicySchema.shape.strategy.extend({
    suspectedRiskAction: ModerationRiskActionReadSchema.meta({
      description: '疑似风险处理方式'
    }),
    serviceExceptionAction: ModerationExceptionActionReadSchema.meta({
      description: '服务异常处理方式'
    })
  })
});
export type SystemModerationPolicyReadType = z.infer<typeof SystemModerationPolicyReadSchema>;

export const DefaultSystemModerationPolicy: SystemModerationPolicyType = {
  enabled: false,
  activePluginId: undefined,
  hooks: {
    userInput: true,
    modelInput: true,
    finalOutput: true
  },
  strategy: {
    streamInterval: DEFAULT_MODERATION_STREAM_INTERVAL,
    suspectedRiskAction: ModerationRiskActionEnum.blockAndLog,
    serviceExceptionAction: ModerationExceptionActionEnum.pass
  }
};

/**
 * 审查记录 Schema
 *
 * 用于 MongoDB 集合 `system_moderation_records` 与管理端审计记录数据调取。
 */
export const ModerationRecordSchema = z.object({
  _id: z.string(),
  teamId: z.string().optional().meta({ description: '团队 ID' }),
  tmbId: z.string().optional().meta({ description: '操作人 ID' }),
  appId: z.string().optional().meta({ description: '应用 ID' }),
  chatId: ChatIdSchema.optional().meta({ description: '会话 ID' }),
  responseChatItemId: z.string().optional().meta({ description: '回复消息 ID' }),
  requestId: z.string().optional().meta({ description: '全局请求追踪 ID' }),

  // 1. 审核环节与上下文
  stage: ModerationStageReadSchema.meta({
    description: '审核环节：信息接入平台 | 信息进入模型 | 输出检查'
  }),
  nodeId: z.string().optional().meta({ description: '触发节点 ID' }),
  nodeName: z.string().optional().meta({ description: '触发节点名称' }),
  targetField: z.string().optional().meta({
    description: '具体被审字段，如 userInput / systemPrompt / toolResult / answerText 等'
  }),

  // 2. 被审内容与结果
  content: z.string().meta({ description: '送审的文本内容（供管理端审计调取）' }),
  pluginId: z.string().optional().meta({ description: '调用的审查插件 ID' }),
  provider: z.string().optional().meta({ description: '审查服务提供商' }),
  verdict: ModerationVerdictReadSchema.meta({ description: '裁决结果' }),
  keywords: z.array(z.string()).default([]).meta({ description: '命中的敏感词' }),
  hits: z
    .array(
      z.object({
        label: z.string(),
        providerLabel: z.string().optional(),
        score: z.number().optional(),
        keywords: z.array(z.string()).optional()
      })
    )
    .default([]),
  errorMessage: z.string().optional(),

  // 3. 平台最终采取的执行策略与动作
  actionTaken: ModerationActionReadSchema.meta({
    description: '实际执行动作：直接放行 (pass) | 拦截阻断 (block) | 替换脱敏文本 (replace)'
  }),

  duration: z.number().optional().meta({ description: '审查耗时 (ms)' }),
  createTime: z.date().default(() => new Date())
});
export type ModerationRecordType = z.infer<typeof ModerationRecordSchema>;

/**
 * 工作流节点运行详情中的内容审核拦截记录 Schema（仅对应用写权限用户可见）
 */
export const NodeModerationRecordSchema = z.object({
  stage: ModerationStageReadSchema.meta({
    description: '审核环节：entry(用户输入) | model_input(传入模型) | output(展示给用户)'
  }),
  targetField: z.string().optional().meta({ description: '具体被审字段' }),
  verdict: ModerationVerdictReadSchema.meta({ description: '裁决结果' }),
  actionTaken: ModerationActionReadSchema.meta({ description: '执行动作' }),
  hits: z
    .array(
      z.object({
        label: z.string(),
        providerLabel: z.string().optional(),
        score: z.number().optional(),
        keywords: z.array(z.string()).optional()
      })
    )
    .optional(),
  keywords: z.array(z.string()).optional(),
  content: z.string().optional().meta({ description: '被审文本原文' }),
  errorMessage: z.string().optional()
});
export type NodeModerationRecordType = z.infer<typeof NodeModerationRecordSchema>;

/** 运行时审查业务上下文（用于持久化审计与追踪） */
export type ModerationRuntimeContext = {
  teamId?: string;
  tmbId?: string;
  appId?: string;
  chatId?: string;
  responseChatItemId?: string;
  requestId?: string;
  nodeId?: string;
  nodeName?: string;
};

/** 运行时审查调用参数 */
export type CheckContentByPolicyParams = {
  /** 待审查的文本内容 */
  text: string;
  /** 审查生效环节 */
  stage: `${ModerationStageEnum}` | ModerationStageEnum;
  /** 具体被审字段 */
  targetField?: string;
  /** 全局审核策略（可选；若未传入则自动读取最新配置） */
  policy?: SystemModerationPolicyReadType;
  /** 违规时的实际执行动作（默认 block；当上层将违规内容替换为脱敏文本时传 replace） */
  actionOnBlock?: ModerationActionEnum.block | ModerationActionEnum.replace;
  /** 流式窗口上下文关联 ID（流式审查复用同一 sessionId） */
  sessionId?: string;
  /** 标记文本是否仍在流式增长 */
  partial?: boolean;
  /** 业务上下文（用于持久化审计与追踪） */
  context?: ModerationRuntimeContext;
  /** 用户主动停止信号；触发后立即中断审核请求并丢弃在审内容 */
  signal?: AbortSignal;
};

/** 运行时审查判定结果 */
export type CheckContentByPolicyResult = {
  /** 最终执行动作：通过 (pass)、拦截 (block) 或替换 (replace) */
  action: `${ModerationActionEnum}` | ModerationActionEnum;
  /** 是否放行 */
  isPass: boolean;
  /** 是否因用户主动停止而被立即中止（丢弃在审内容，不视为合规违规） */
  aborted?: boolean;
  /** 送审文本内容 */
  text: string;
  /** 原始裁决结果 */
  verdict?: 'pass' | 'suspected' | 'block' | 'error';
  /** 命中敏感明细 */
  hits?: Array<{
    label: string;
    providerLabel?: string;
    score?: number;
    keywords?: string[];
  }>;
  /** 命中的敏感词列表 */
  keywords?: string[];
  /** 错误信息 */
  errorMessage?: string;
  /** 审查耗时 (ms) */
  duration?: number;
  /** 审查插件 ID */
  pluginId?: string;
  /** 审查提供商 */
  provider?: string;
};
