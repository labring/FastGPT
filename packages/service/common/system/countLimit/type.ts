import type z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';

export const CountLimitTypeEnum = strictEnum(
  [
    'notice:30PercentPoints',
    'notice:10PercentPoints',
    'notice:LackOfPoints',
    'notice:30PercentDatasetIndexes',
    'notice:10PercentDatasetIndexes',
    'notice:NoDatasetIndexes'
  ],
  {
    reason:
      '系统通知计数限流内部配置字典键与服务入参类型，直接用于 z.record 键及 CountLimitConfig[type] 索引，不可静默降级'
  }
);

export type CountLimitTypeEnum = z.infer<typeof CountLimitTypeEnum>;
