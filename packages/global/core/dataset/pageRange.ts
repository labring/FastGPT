import z from 'zod';
import { strictEnum } from '../../common/zod/enum';

/** 解析结果的系统页码状态；仅用于内部持久化，不属于用户自定义 metadata。 */
export const DatasetPageInfoStatusSchema = strictEnum(['done', 'stale', 'skipped'], {
  reason: '页码系统状态是内部持久化契约，未知状态必须显式暴露并阻止页码展示'
});
export type DatasetPageInfoStatus = z.infer<typeof DatasetPageInfoStatusSchema>;

/** 集合级原文页码边界，和用户 metadata 分开保存。 */
export const DatasetCollectionSystemPageInfoSchema = z.object({
  boundaries: z.array(z.number().int().nonnegative()).optional(),
  status: DatasetPageInfoStatusSchema
});
export type DatasetCollectionSystemPageInfo = z.infer<typeof DatasetCollectionSystemPageInfoSchema>;

/** 分块级原文定位和页码，和用户 metadata 分开保存。 */
export const DatasetDataSystemPageRangeSchema = z.object({
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  startChar: z.number().int().nonnegative().optional(),
  endChar: z.number().int().nonnegative().optional(),
  pageStart: z.number().int().positive().optional(),
  pageEnd: z.number().int().positive().optional()
});
export type DatasetDataSystemPageRange = z.infer<typeof DatasetDataSystemPageRangeSchema>;
