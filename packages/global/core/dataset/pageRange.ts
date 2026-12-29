import z from 'zod';
import { fallbackEnum } from '../../common/zod/enum';

/**
 * 解析结果的系统页码状态；仅用于内部持久化，不属于用户自定义 metadata。
 * 用 fallbackEnum：未知/未来的状态值降级为 'unknown'，避免一条脏状态让整行集合读失败；
 * 消费方（getCollectionPageBoundaries）把非 'done' 一律当无边界（fail-closed 隐藏页码）。
 */
export const DatasetPageInfoStatusSchema = fallbackEnum(['done', 'stale', 'skipped']);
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

/**
 * 读模型容错：历史脏数据里的系统定位（如 pageStart=0）降级为 undefined，不连坐整行。
 * 写校验仍用严格的 DatasetDataSystemPageRangeSchema。
 */
export const TolerantSystemPageRangeReadSchema = z
  .unknown()
  .optional()
  .transform((val) => {
    const parsed = DatasetDataSystemPageRangeSchema.safeParse(val);
    return parsed.success ? parsed.data : undefined;
  });

/** 集合级系统页码信息的容错读：脏数据/未知结构降级为 undefined（不连坐整行集合读），写校验仍用严格 Schema。 */
export const TolerantSystemPageInfoReadSchema = z
  .unknown()
  .optional()
  .transform((val) => {
    const parsed = DatasetCollectionSystemPageInfoSchema.safeParse(val);
    return parsed.success ? parsed.data : undefined;
  });
