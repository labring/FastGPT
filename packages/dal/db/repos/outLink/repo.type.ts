import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum } from '@fastgpt/global/common/zod/enum';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  McpOutLinkAppSchema,
  OutLinkQpmCreateSchema,
  OutLinkQpmWriteSchema,
  PublishChannelReadSchema,
  PublishChannelWriteSchema,
  type WechatConnectionErrorType
} from '@fastgpt/global/support/outLink/type';
import { PersistedDateSchema, nullishToDefault } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 新建发布渠道时两种仓储与 Mongo Schema 共用的 QPM 默认值。 */
export const OUT_LINK_DEFAULT_QPM = OutLinkQpmCreateSchema.parse(undefined);
/** 发布渠道未设置积分上限时的默认哨兵值。 */
export const OUT_LINK_DEFAULT_MAX_USAGE_POINTS = -1;
/** 企微智能机器人长连接 `botId` 跨团队全局唯一约束标识（DB 无关）。 */
export const OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT = 'outlinks_wecom_bot_id';

/** 发布渠道访问限制读契约（保留历史缺失与 `null` 的 `undefined` 缺省语义，避免覆盖运行时跳过限流逻辑）。 */
export const OutLinkLimitReadSchema = z.object({
  expiredTime: optionalNullToUndefined(PersistedDateSchema),
  QPM: optionalNullToUndefined(z.number()),
  maxUsagePoints: optionalNullToUndefined(z.number()),
  hookUrl: optionalNullToUndefined(z.string())
});
export type OutLinkLimitDTO = z.infer<typeof OutLinkLimitReadSchema>;

/**
 * 发布渠道（OutLink）领域读模型契约：
 * - 兼容历史记录缺失或为 `null` 的展示开关、`usagePoints`、`lastTime`、`limit` 与废弃字段；
 * - 保留展示开关、`limit.QPM`、`limit.maxUsagePoints`、`isShowBrand` 与 `allowAnonymous` 的 `undefined` 缺省语义，
 *   让运行时鉴权（如 `showRunningStatus ?? true`、空 `QPM` 跳过限流）、Playground（`?? true`）与列表展示（`OutLinkListResponseSchema`）按各自契约处理默认值；
 * - `app` 保留开放字段供各渠道专用 Schema 在业务边界逐字段解析，避免历史异构/残缺凭据阻断整页列表或后台管理。
 */
export const OutLinkReadSchema = z.object({
  _id: EntityIdSchema,
  shareId: z.string().min(1),
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  appId: EntityIdSchema,
  // 兼容存量或滚动升级期间出现的未知历史渠道类型，读边界回退为 'unknown' 交由上层显式收窄处理。
  type: PublishChannelReadSchema,
  name: nullishToDefault(z.string(), ''),
  usagePoints: nullishToDefault(z.number(), 0),
  lastTime: optionalNullToUndefined(PersistedDateSchema),
  showRunningStatus: optionalNullToUndefined(z.boolean()),
  showSkillReferences: optionalNullToUndefined(z.boolean()),
  showCite: optionalNullToUndefined(z.boolean()),
  showFullText: optionalNullToUndefined(z.boolean()),
  canDownloadSource: optionalNullToUndefined(z.boolean()),
  showWholeResponse: optionalNullToUndefined(z.boolean()),
  isShowBrand: optionalNullToUndefined(z.boolean()),
  allowAnonymous: optionalNullToUndefined(z.boolean()),
  limit: optionalNullToUndefined(OutLinkLimitReadSchema),
  app: optionalNullToUndefined(z.unknown()),
  immediateResponse: optionalNullToUndefined(z.string()),
  defaultResponse: optionalNullToUndefined(z.string()),
  responseDetail: optionalNullToUndefined(z.boolean()),
  showNodeStatus: optionalNullToUndefined(z.boolean()),
  showRawSource: optionalNullToUndefined(z.boolean())
});
export type OutLinkDTO = z.infer<typeof OutLinkReadSchema>;

/** 写后返回或在线轮询扫描使用的最小 `shareId` 窄投影读契约。 */
export const OutLinkShareIdReadSchema = OutLinkReadSchema.pick({
  shareId: true
});
export type OutLinkShareIdDTO = z.infer<typeof OutLinkShareIdReadSchema>;

/** 公开分享页 SSR 渲染及应用元数据回表使用的窄读契约（不含第三方凭据与无关字段）。 */
export const OutLinkPublicShareMetaReadSchema = OutLinkReadSchema.pick({
  _id: true,
  appId: true,
  canDownloadSource: true,
  showCite: true,
  showFullText: true,
  showRunningStatus: true,
  showSkillReferences: true
});
export type OutLinkPublicShareMetaDTO = z.infer<typeof OutLinkPublicShareMetaReadSchema>;

/** Playground 展示配置窄读契约（从 `OutLinkReadSchema` 投影派生，保留未持久化布尔字段为 `undefined`）。 */
export const OutLinkPlaygroundConfigReadSchema = OutLinkReadSchema.pick({
  showRunningStatus: true,
  showSkillReferences: true,
  showCite: true,
  showFullText: true,
  canDownloadSource: true,
  showWholeResponse: true
});
export type OutLinkPlaygroundConfigDTO = z.infer<typeof OutLinkPlaygroundConfigReadSchema>;

/** 按 ID 批量回填对话发布来源名称使用的窄读契约。 */
export const OutLinkNameReadSchema = OutLinkReadSchema.pick({
  _id: true,
  name: true,
  type: true
});
export type OutLinkNameDTO = z.infer<typeof OutLinkNameReadSchema>;

/** 按 `shareId` 与渠道类型批量回填名称使用的窄读契约。 */
export const OutLinkShareNameReadSchema = OutLinkReadSchema.pick({
  shareId: true,
  name: true
});
export type OutLinkShareNameDTO = z.infer<typeof OutLinkShareNameReadSchema>;

/** 历史对话来源回填迁移按 `shareId` 核验归属与渠道类型使用的窄读契约。 */
export const OutLinkPublishSourceRefReadSchema = OutLinkReadSchema.pick({
  _id: true,
  shareId: true,
  teamId: true,
  appId: true
}).extend({
  // 未知历史渠道类型降级为 undefined，由迁移层显式报类型不匹配而非静默跳行。
  type: optionalFallbackEnum(PublishChannelEnum)
});
export type OutLinkPublishSourceRefDTO = z.infer<typeof OutLinkPublishSourceRefReadSchema>;

/** 成员离职交接残余外链所有权时使用的窄读契约。 */
export const OutLinkOwnerTransferCandidateReadSchema = OutLinkReadSchema.pick({
  _id: true,
  appId: true
});
export type OutLinkOwnerTransferCandidateDTO = z.infer<
  typeof OutLinkOwnerTransferCandidateReadSchema
>;

/** 应用侧栏发布渠道按类型聚合计数读契约。 */
export const OutLinkTypeCountReadSchema = z.object({
  type: PublishChannelReadSchema,
  count: z.number().int().nonnegative()
});
export type OutLinkTypeCountDTO = z.infer<typeof OutLinkTypeCountReadSchema>;

/**
 * 在线微信轮询渠道窄读契约：
 * `baseUrl` / `loginTime` / `bindingId` / `syncBuf` 均保持 `optionalNullToUndefined`，
 * 使缺失/`null` 与空串 `''` 在读取与后续 CAS 过滤谓词间保持严格对称。
 */
export const OutLinkActiveWechatReadSchema = z.object({
  _id: EntityIdSchema,
  shareId: z.string().min(1),
  app: z.object({
    status: z.literal('online'),
    token: z.string().min(1),
    baseUrl: optionalNullToUndefined(z.string()),
    loginTime: optionalNullToUndefined(z.string()),
    bindingId: optionalNullToUndefined(z.string()),
    syncBuf: optionalNullToUndefined(z.string())
  })
});
export type OutLinkActiveWechatDTO = z.infer<typeof OutLinkActiveWechatReadSchema>;

/** 微信轮询绑定快照校验入参（用于游标推进与异常降级 CAS 谓词）。 */
export const OutLinkWechatBindingSchema = z.object({
  token: z.string().min(1),
  baseUrl: z.string().optional(),
  loginTime: z.string().optional()
});
export type OutLinkWechatBindingInput = z.input<typeof OutLinkWechatBindingSchema>;

/** 微信扫码确认绑定原子写入契约。 */
export const ConfirmWechatBindingWriteSchema = z.object({
  attemptId: z.string().min(1),
  token: z.string().min(1),
  baseUrl: z.string().min(1),
  accountId: z.string().min(1),
  userId: z.string().default(''),
  loginTime: z.string().min(1)
});
export type ConfirmWechatBindingWriteInput = z.input<typeof ConfirmWechatBindingWriteSchema>;

/** 微信扫码确认绑定 CAS 结果（未命中时回读实存绑定状态区分并发确认与过期会话）。 */
export type ConfirmWechatBindingResult = 'confirmed' | 'already_confirmed' | 'expired';

/** 发布渠道访问限制写契约。 */
export const OutLinkLimitWriteSchema = z.object({
  expiredTime: PersistedDateSchema.optional(),
  QPM: OutLinkQpmWriteSchema.optional(),
  maxUsagePoints: z.number().optional(),
  hookUrl: z.string().optional()
});
export type OutLinkLimitWriteInput = z.input<typeof OutLinkLimitWriteSchema>;

/** 创建发布渠道写契约（保留 `isShowBrand` / `allowAnonymous` / `app` 的缺省语义，不强塞多余字段）。 */
export const CreateOutLinkWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  shareId: z.string().min(1),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  // 创建发布渠道属于写入边界，必须拒绝非法或未注册的渠道类型，避免写入脏枚举。
  type: PublishChannelWriteSchema,
  name: z.string().min(1),
  usagePoints: z.number().default(0),
  lastTime: PersistedDateSchema.optional(),
  showRunningStatus: z.boolean().default(false),
  showSkillReferences: z.boolean().default(false),
  showCite: z.boolean().default(false),
  showFullText: z.boolean().default(false),
  canDownloadSource: z.boolean().default(false),
  showWholeResponse: z.boolean().default(true),
  isShowBrand: z.boolean().optional(),
  allowAnonymous: z.boolean().optional(),
  limit: OutLinkLimitWriteSchema.optional(),
  // 公开 API 与历史 Mixed 字段允许显式传入 null（表示无第三方配置），省略与 null 分开处理。
  app: z.record(z.string(), z.unknown()).nullable().optional(),
  immediateResponse: z.string().optional(),
  defaultResponse: z.string().optional()
});
export type CreateOutLinkWriteInput = z.input<typeof CreateOutLinkWriteSchema>;

const OutLinkLimitUpdateSchema = OutLinkLimitWriteSchema.extend({
  expiredTime: PersistedDateSchema.nullable().optional()
});

/** 局部更新发布渠道写契约（仅写入显式传入的字段，严禁以读默认值覆盖存量字段）。 */
export const UpdateOutLinkWriteSchema = z
  .object({
    name: z.string().min(1).optional(),
    showRunningStatus: z.boolean().optional(),
    showSkillReferences: z.boolean().optional(),
    showCite: z.boolean().optional(),
    showFullText: z.boolean().optional(),
    canDownloadSource: z.boolean().optional(),
    isShowBrand: z.boolean().optional(),
    allowAnonymous: z.boolean().optional(),
    limit: OutLinkLimitUpdateSchema.optional(),
    // 区分省略字段（保留既有配置）与显式 null（清空第三方配置）。
    app: z.record(z.string(), z.unknown()).nullable().optional()
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.showRunningStatus !== undefined ||
      data.showSkillReferences !== undefined ||
      data.showCite !== undefined ||
      data.showFullText !== undefined ||
      data.canDownloadSource !== undefined ||
      data.isShowBrand !== undefined ||
      data.allowAnonymous !== undefined ||
      data.limit !== undefined ||
      data.app !== undefined,
    {
      message: 'At least one updatable field must be provided'
    }
  );
export type UpdateOutLinkWriteInput = z.input<typeof UpdateOutLinkWriteSchema>;

/** 单应用 MCP 按字段编辑工具和限额，显式 null 清除过期时间。 */
export const UpdateMcpOutLinkWriteSchema = z.object({
  name: UpdateOutLinkWriteSchema.shape.name,
  app: McpOutLinkAppSchema.partial().optional(),
  limit: OutLinkLimitUpdateSchema.omit({ hookUrl: true }).optional()
});
export type UpdateMcpOutLinkWriteInput = z.input<typeof UpdateMcpOutLinkWriteSchema>;

/** Playground 展示配置 upsert 写契约。 */
export const UpsertPlaygroundOutLinkWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  showRunningStatus: z.boolean(),
  showSkillReferences: z.boolean(),
  showCite: z.boolean(),
  showFullText: z.boolean(),
  canDownloadSource: z.boolean(),
  showWholeResponse: z.boolean()
});
export type UpsertPlaygroundOutLinkWriteInput = z.input<typeof UpsertPlaygroundOutLinkWriteSchema>;

export type OutLinkRepository = {
  findByIdInTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<OutLinkDTO | null>;
  findByShareIdAndType: (
    params: { shareId: string; type: PublishChannelEnum } & DbReadOptions
  ) => Promise<OutLinkDTO | null>;
  /**
   * 按 `shareId` 列表与渠道类型批量返回 `{ shareId, name }`（Type 2 可选能力，仅 MongoDB 实现；未实现时调用方应降级）。
   * - 无序返回，自动去重并忽略空串；仅匹配指定 `type`，排除其他渠道同名记录；
   * - 缺失或 `null` 名称归一为 `""`，非字符串脏名称行在读侧校验时跳过（不抛错）；
   * - 空输入返回 `[]` 且不发起查询，但仍校验 `tx`（外方言或错误数据源事务抛 `DbConfigurationError`）。
   */
  listNamesByShareIdsAndType?: (
    params: { shareIds: readonly string[]; type: PublishChannelEnum } & DbReadOptions
  ) => Promise<OutLinkShareNameDTO[]>;
  findPublicShareMetaByShareId: (
    params: { shareId: string } & DbReadOptions
  ) => Promise<OutLinkPublicShareMetaDTO | null>;
  findHookUrlByShareId: (params: { shareId: string } & DbReadOptions) => Promise<string | null>;
  findPlaygroundConfig: (
    params: { appId: string } & DbReadOptions
  ) => Promise<OutLinkPlaygroundConfigDTO | null>;
  listByAppAndType: (
    params: { appId: string; type: PublishChannelEnum } & DbReadOptions
  ) => Promise<OutLinkDTO[]>;
  countByAppAndType: (
    params: { appId: string; type: PublishChannelEnum } & DbWriteOptions
  ) => Promise<number>;
  countByTeamAppAndTypes: (
    params: {
      teamId: string;
      appId: string;
      types: readonly PublishChannelEnum[];
    } & DbReadOptions
  ) => Promise<OutLinkTypeCountDTO[]>;
  /** 统计指定团队下多个应用关联的分享链接数量（用于同步删前限额校验）。 */
  countByTeamAndApps: (
    params: { teamId: string; appIds: readonly string[] } & DbReadOptions
  ) => Promise<number>;
  findNamesByTeamAppAndIds: (
    params: { teamId: string; appId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<OutLinkNameDTO[]>;
  findPublishSourceRefsByShareIds: (
    params: { shareIds: readonly string[] } & DbReadOptions
  ) => Promise<OutLinkPublishSourceRefDTO[]>;
  findOwnerTransferCandidates: (
    params: { teamId: string; tmbId: string } & DbReadOptions
  ) => Promise<OutLinkOwnerTransferCandidateDTO[]>;
  create: (params: { data: CreateOutLinkWriteInput } & DbWriteOptions) => Promise<OutLinkDTO>;
  updateById: (
    params: {
      id: string;
      teamId: string;
      data: UpdateOutLinkWriteInput;
    } & DbWriteOptions
  ) => Promise<OutLinkShareIdDTO | null>;
  updateMcpById: (
    params: { id: string; teamId: string; data: UpdateMcpOutLinkWriteInput } & DbWriteOptions
  ) => Promise<OutLinkShareIdDTO | null>;
  upsertPlaygroundConfig: (
    params: { data: UpsertPlaygroundOutLinkWriteInput } & DbWriteOptions
  ) => Promise<void>;
  incrementUsagePointsByShareId: (
    params: { shareId: string; delta: number; lastTime?: Date } & DbWriteOptions
  ) => Promise<boolean>;
  transferOwnerByApps: (
    params: {
      teamId: string;
      fromTmbId: string;
      toTmbId: string;
      appIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
  transferOwnerByIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      expectedTmbId: string;
      nextTmbId: string;
    } & DbWriteOptions
  ) => Promise<number>;
  deleteById: (params: { id: string; teamId: string } & DbWriteOptions) => Promise<number>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
  deleteByTeamAndApps: (
    params: { teamId: string; appIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  setWechatQrAttempt: (
    params: { id: string; teamId: string; attemptId: string } & DbWriteOptions
  ) => Promise<boolean>;
  confirmWechatBinding: (
    params: {
      id: string;
      teamId: string;
      data: ConfirmWechatBindingWriteInput;
    } & DbWriteOptions
  ) => Promise<ConfirmWechatBindingResult>;
  logoutWechatChannel: (
    params: { id: string; teamId: string } & DbWriteOptions
  ) => Promise<boolean>;
  findActiveWechatByShareId: (
    params: { shareId: string } & DbReadOptions
  ) => Promise<OutLinkActiveWechatDTO | null>;
  existsActiveWechatByShareId: (params: { shareId: string } & DbReadOptions) => Promise<boolean>;
  iterateOnlineWechatShareIds: (params?: DbReadOptions) => AsyncGenerator<string>;
  existsWechatCursorBinding: (
    params: {
      shareId: string;
      binding: OutLinkWechatBindingInput;
      expectedSyncBuf?: string;
    } & DbReadOptions
  ) => Promise<boolean>;
  advanceWechatSyncBuf: (
    params: {
      shareId: string;
      binding: OutLinkWechatBindingInput;
      expectedSyncBuf?: string;
      nextSyncBuf: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  markWechatPollingError: (
    params: {
      shareId: string;
      binding: OutLinkWechatBindingInput;
      lastError: WechatConnectionErrorType;
    } & DbWriteOptions
  ) => Promise<boolean>;
};
