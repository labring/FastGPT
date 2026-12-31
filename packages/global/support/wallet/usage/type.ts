import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import { UsageSourceEnum } from './constants';

export const UsageSourceWriteSchema = strictEnum(UsageSourceEnum, {
  reason: '用量账单写入与多选来源筛选入参强校验，拒绝非法来源避免脏写或筛选静默放宽为全量'
});

/** 用量来源读契约（兼容存量及滚动升级期未知来源，未命中枚举值时统一回退为 `'unknown'`）。 */
export const UsageSourceReadSchema = fallbackEnum(UsageSourceEnum);
