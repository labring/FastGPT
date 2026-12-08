import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatSourceSchema } from '@fastgpt/global/core/chat/schema';
import { ChatPublishSourceSchema } from '@fastgpt/global/core/chat/publishSource/type';

/** 支持按旧外链记录恢复 publishSource.id 引用的外部发布渠道聊天来源全集。 */
export const RESTORABLE_OUTLINK_CHAT_SOURCES: ReadonlySet<ChatSourceEnum> = new Set([
  ChatSourceEnum.share,
  ChatSourceEnum.feishu,
  ChatSourceEnum.wecom,
  ChatSourceEnum.wechat,
  ChatSourceEnum.official_account,
  ChatSourceEnum.dingtalk
]);

// 日常读取可归类为未知；迁移核验已落库的新来源时必须检查原值，不能把解析兜底视为已完成写入。
export const StoredPublishSourceSchema = ChatPublishSourceSchema.extend({
  type: ChatSourceSchema.unwrap()
});

export const LegacyPublishSourceRecordSchema = z.object({
  _id: ObjectIdSchema,
  teamId: ObjectIdSchema,
  appId: ObjectIdSchema,
  // 旧资源类型只用于判断能否恢复外链引用，不参与 publishSource.type 转换。
  sourceType: z.unknown().optional(),
  // 旧版曾将渠道名称写入 source；仅来源解析失败时归为未知，不吞掉其他字段错误。
  source: ChatSourceSchema,
  shareId: z.string().nullish(),
  sourceName: z.string().nullish(),
  publishSource: ChatPublishSourceSchema.nullish()
});
export type LegacyPublishSourceRecord = z.infer<typeof LegacyPublishSourceRecordSchema>;

/** 仅明确 App 或缺失旧资源类型时恢复引用；未知类型不猜测归属，仍可回填来源分类。 */
export const canRestoreOutLinkReference = (
  record: Pick<LegacyPublishSourceRecord, 'sourceType' | 'shareId' | 'source'>
) =>
  (record.sourceType === undefined || record.sourceType === ChatSourceTypeEnum.app) &&
  !!record.shareId &&
  RESTORABLE_OUTLINK_CHAT_SOURCES.has(record.source);
