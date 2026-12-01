import z from 'zod';

export const CountLimitTypeEnum = z.enum([
  'notice:30PercentPoints',
  'notice:10PercentPoints',
  'notice:LackOfPoints',
  'notice:30PercentDatasetIndexes',
  'notice:10PercentDatasetIndexes',
  'notice:NoDatasetIndexes'
]);

export type CountLimitTypeEnum = z.infer<typeof CountLimitTypeEnum>;
