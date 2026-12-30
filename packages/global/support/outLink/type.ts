import z from 'zod';
import { DEFAULT_OUT_LINK_QPM, PublishChannelEnum } from './constant';
import type { OutLinkBrandConfigType } from './branding';
import { BoolSchema } from '../../common/zod';
import {
  fallbackEnum,
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum
} from '../../common/zod/enum';

export const OutLinkQpmWriteSchema = z.int().positive();
export type OutLinkQpmWriteType = z.infer<typeof OutLinkQpmWriteSchema>;

// 仅新建渠道时补齐 QPM，更新和读取保留缺省。
export const OutLinkQpmCreateSchema =
  OutLinkQpmWriteSchema.optional().default(DEFAULT_OUT_LINK_QPM);

// 新建和编辑只允许正整数。兼容历史 QPM 为 0 等无效值，列表和运行时均按默认每分钟 100 次处理。
export const OutLinkQpmReadSchema = OutLinkQpmWriteSchema.catch(DEFAULT_OUT_LINK_QPM);
export type OutLinkQpmReadType = z.infer<typeof OutLinkQpmReadSchema>;

/** 发布渠道写契约（不可静默降级的创建/写入边界）。 */
export const PublishChannelWriteSchema = strictEnum(PublishChannelEnum, {
  reason: '创建发布渠道写路径强校验，拒绝写入非法或未注册的渠道类型'
});

/** 发布渠道读契约（兼容存量或滚动升级期未知渠道，统一回退为 `'unknown'`）。 */
export const PublishChannelReadSchema = fallbackEnum(PublishChannelEnum);

/** 必填发布渠道查询筛选契约（缺省或空串返回 400，非空未知渠道降级为 `'unknown'`）。 */
export const PublishChannelQuerySchema = requiredFallbackEnum(PublishChannelEnum);

export const FeishuAppSchema = z.object({
  appId: z.string().trim().min(1),
  appSecret: z.string().trim().min(1),
  encryptKey: z.string().trim().optional()
});

/**
 * Feishu app config.
 * @see https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/configure-encrypt-key
 */
export type FeishuAppType = z.infer<typeof FeishuAppSchema>;

export const DingtalkAppSchema = z.object({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1)
});

/**
 * Dingtalk app config.
 * @see https://open.dingtalk.com/document/dingstart/create-application
 */
export type DingtalkAppType = z.infer<typeof DingtalkAppSchema>;

/**
 * WeCom app config
 * @see https://developer.work.weixin.qq.com/document/path/90238
 */
export const WecomAppSchema = z.object({
  CallbackToken: z.string().trim().min(1),
  CallbackEncodingAesKey: z.string().trim().min(1)
});

export type WecomAppType = z.infer<typeof WecomAppSchema>;

export const WecomConnectionErrorCodeSchema = strictEnum(
  [
    'AUTH_FAILED', // Bot ID 或 Secret 无效，企微认证失败。
    'NETWORK_ERROR', // WebSocket、网络或心跳异常。
    'CONNECTION_CONFLICT' // Bot 被其他连接占用或踢下线。
  ],
  {
    reason: '企微长连接存储配置与状态上报写契约，拒绝非法错误码'
  }
);

export const WecomConnectionStatusSchema = strictEnum(['offline', 'online', 'error'], {
  reason: '企微长连接存储配置状态写契约，缺省为 offline，显式非法状态必须拒绝'
});

export const WecomConnectionStatusMetaSchema = z.object({
  lastReportedAt: z.date().meta({ description: '最近一次有效状态上报的服务端接收时间' }),
  errorCode: WecomConnectionErrorCodeSchema.optional().meta({ description: '连接错误原因' })
});

/** 长连接存储配置；配置请求及公开响应由控制面分别校验，不能直接复用含 Secret 的结构。 */
export const WecomWebSocketAppSchema = z.object({
  botId: z.string().trim().min(1).max(256).meta({ description: '企微智能机器人 ID' }),
  secret: z.string().trim().min(1).max(1024).meta({ description: '企微智能机器人 Secret' }),
  // 持久化版本必须是正安全整数，不接受字符串或隐式类型转换。
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).meta({
    description: '服务端分配的连接配置版本'
  }),
  connectionStatus: WecomConnectionStatusSchema.default('offline').meta({
    description: '服务端维护的长连接状态'
  }),
  connectionStatusMeta: WecomConnectionStatusMetaSchema.optional().meta({
    description: '服务端维护的状态元数据，首次有效上报前可不存在'
  })
});

export type WecomWebSocketAppType = z.infer<typeof WecomWebSocketAppSchema>;

export const WechatConnectionStatusValues = ['online', 'offline', 'error'] as const;
const WechatConnectionErrorValues = [
  'invalid_url',
  'private_address',
  'request_failed',
  'session_expired'
] as const;

/** 微信渠道连接状态读契约：显式未知状态回退为 `'unknown'`，不伪造为 `'online'` 或静默改成 `'offline'`。 */
const WechatConnectionStatusReadSchema = fallbackEnum(WechatConnectionStatusValues);

/**
 * WeChat Claw Bot app config.
 * @see https://github.com/Tencent/openclaw-weixin
 */
export const WechatAppSchema = z.object({
  token: z.string().default(''),
  baseUrl: z.string().default('https://ilinkai.weixin.qq.com'),
  accountId: z.string().default(''),
  userId: z.string().optional(),
  syncBuf: z.string().default(''),
  // 缺失 status 默认视为未登录 offline；显式未知或损坏状态由 fallbackEnum 回退为 'unknown'。
  status: WechatConnectionStatusReadSchema.default('offline'),
  bindingId: z.uuid().optional(),
  qrAttemptId: z.uuid().optional(),
  loginTime: z.string().optional(),
  lastError: z.string().optional()
});
export type WechatAppType = z.infer<typeof WechatAppSchema>;

export const WechatConnectionErrorSchema = strictEnum(WechatConnectionErrorValues, {
  reason: '微信轮询异常落库写契约，拒绝写入未登记错误码'
});
export type WechatConnectionErrorType = z.infer<typeof WechatConnectionErrorSchema>;

/** 微信连接异常原因读契约：缺失与跨版本未知错误码统一降级为 `undefined`。 */
export const WechatConnectionErrorReadSchema = optionalFallbackEnum(WechatConnectionErrorValues);

/**
 * WeChat Official Account app config.
 * @see https://developers.weixin.qq.com/doc/service/guide/dev/api/
 */
export const OffiAccountAppSchema = z.object({
  appId: z.string().trim().min(1),
  isVerified: z.boolean().optional(),
  secret: z.string().trim().min(1),
  CallbackToken: z.string().trim().min(1),
  CallbackEncodingAesKey: z.string().trim().optional(),
  timeoutReply: z.string().optional()
});

export type OffiAccountAppType = z.infer<typeof OffiAccountAppSchema>;

/** 单应用 MCP 发布渠道的工具与调用身份配置。 */
export const McpOutLinkAppSchema = z.object({
  toolName: z.string().trim().min(1).max(100).meta({
    example: 'customer_support',
    description: 'MCP 工具名称'
  }),
  description: z.string().trim().min(1).max(2000).meta({
    example: '回答客户售后问题',
    description: 'MCP 工具描述'
  }),
  authProxy: z.boolean().optional().meta({
    example: false,
    description: '是否允许调用方代理团队成员执行此应用，默认关闭。仅应用所有者或团队 Owner 可开启。'
  })
});

export type McpOutLinkAppType = z.infer<typeof McpOutLinkAppSchema>;

export type OutlinkAppType =
  | FeishuAppType
  | WecomAppType
  | WecomWebSocketAppType
  | OffiAccountAppType
  | DingtalkAppType
  | WechatAppType
  | McpOutLinkAppType
  | undefined;

export type OutLinkSchemaType<T extends OutlinkAppType = undefined> = OutLinkBrandConfigType & {
  _id: string;
  shareId: string;
  teamId: string;
  tmbId: string;
  appId: string;
  name: string;
  usagePoints: number;
  lastTime?: Date;
  type: PublishChannelEnum;

  // whether to show the quote
  showCite?: boolean;
  // whether to show the running status
  showRunningStatus?: boolean;
  // whether to show skill reference logs
  showSkillReferences?: boolean;
  // whether to show the full text reader
  showFullText?: boolean;
  // whether can download source
  canDownloadSource?: boolean;
  // whether to show the whole response button
  showWholeResponse?: boolean;
  // Only share links use this field; legacy share links may omit it.
  allowAnonymous?: boolean;

  // response when request
  immediateResponse?: string;
  // response when error or other situation
  defaultResponse?: string;

  limit?: {
    expiredTime?: Date;
    // Questions per minute
    QPM?: number;
    maxUsagePoints?: number;
    // Verification message hook url
    hookUrl?: string;
  };

  app: T;

  //@deprecated
  responseDetail?: boolean;
  showNodeStatus?: boolean;
  showRawSource?: boolean;
};

// Edit the Outlink
export type OutLinkEditType<T extends OutlinkAppType = undefined> = {
  _id?: string;
  name: string;
  showCite?: OutLinkSchemaType<T>['showCite'];
  showRunningStatus?: OutLinkSchemaType<T>['showRunningStatus'];
  showSkillReferences?: OutLinkSchemaType<T>['showSkillReferences'];
  showFullText?: OutLinkSchemaType<T>['showFullText'];
  canDownloadSource?: OutLinkSchemaType<T>['canDownloadSource'];
  // response when request
  immediateResponse?: string;
  // response when error or other situation
  defaultResponse?: string;
  limit?: OutLinkSchemaType<T>['limit'];

  // config for specific platform
  app?: T;
};

export type ShareOutLinkSchemaType<T extends OutlinkAppType = undefined> = Omit<
  OutLinkSchemaType<T>,
  'type' | 'allowAnonymous'
> & {
  type: PublishChannelEnum.share;
  allowAnonymous: boolean;
};

export type OutLinkSchema<T extends OutlinkAppType = undefined> = OutLinkSchemaType<T>;

export const PlaygroundVisibilityConfigSchema = z.object({
  showRunningStatus: BoolSchema.meta({
    example: true,
    description: '是否显示运行状态'
  }),
  showSkillReferences: BoolSchema.optional().default(false).meta({
    example: false,
    description: '是否显示技能引用'
  }),
  showCite: BoolSchema.optional().default(true).meta({
    example: true,
    description: '是否显示引用'
  }),
  showFullText: BoolSchema.optional().default(true).meta({
    example: true,
    description: '是否显示全文'
  }),
  canDownloadSource: BoolSchema.optional().default(true).meta({
    example: true,
    description: '是否可下载来源'
  }),
  showWholeResponse: BoolSchema.optional().default(true).meta({
    example: true,
    description: '是否显示完整响应按钮'
  })
});

export type PlaygroundVisibilityConfigType = z.infer<typeof PlaygroundVisibilityConfigSchema>;
