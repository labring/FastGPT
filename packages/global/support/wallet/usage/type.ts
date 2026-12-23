import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import type { SourceMemberType } from '../../../support/user/type';
import { UsageSourceEnum, type UsageItemTypeEnum } from './constants';

export const UsageSourceWriteSchema = strictEnum(UsageSourceEnum, {
  reason: '用量账单写入与多选来源筛选入参强校验，拒绝非法来源避免脏写或筛选静默放宽为全量'
});

/** 用量来源读契约（兼容存量及滚动升级期未知来源，未命中枚举值时统一回退为 `'unknown'`）。 */
export const UsageSourceReadSchema = fallbackEnum(UsageSourceEnum);

/** @deprecated 旧接口 DTO，分类写入使用 TeamUsageOrigin 和 SubmitUsageInput。 */
export type UsageSchemaType = {
  _id: string;
  time: Date;

  teamId: string;
  tmbId: string;
  appName: string;
  totalPoints: number;
  source: `${UsageSourceEnum}`;

  appId?: string;
  skillId?: string;
  datasetId?: string;

  /** @deprecated */
  list?: UsageItemType[];
};

export type UsageItemCountType = {
  modelId?: string;
  /** @deprecated 历史用量记录使用 provider model 标识。 */
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** 包含在 inputTokens 中的缓存读取量。 */
  cacheReadTokens?: number;
  /** 包含在 inputTokens 中的缓存创建量。 */
  cacheCreationTokens?: number;
  charsLength?: number;
  duration?: number;
  pages?: number;
  count?: number; // Times

  // deprecated
  tokens?: number;
};

export type UsageItemType = UsageItemCountType & {
  relatedObjectType?: 'app' | 'skill' | 'tool' | 'dataset';
  relatedObjectId?: string;
  multipleModels?: true;
  moduleName: string;
  amount: number;
  itemType?: UsageItemTypeEnum;
};

export type UsageListItemType = {
  id: string;
  time: Date;
  appName: string;
  source: UsageSchemaType['source'];
  totalPoints: number;
  list: Omit<UsageItemType, 'itemType'>[];
  sourceMember: SourceMemberType;
};
