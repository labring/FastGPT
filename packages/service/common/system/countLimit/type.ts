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
  { reason: '通知限频 Redis 键类型标识强校验，避免限频键名混淆' }
);

export type CountLimitTypeEnum = z.infer<typeof CountLimitTypeEnum>;
