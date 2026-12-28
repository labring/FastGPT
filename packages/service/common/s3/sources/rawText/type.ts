import { sangforFileParseConfigSchema } from '@fastgpt/global/core/dataset/type';
import z from 'zod';

export const AddRawTextBufferParamsSchema = z.object({
  customPdfParse: z.boolean().optional(),
  sangforFileParseConfig: sangforFileParseConfigSchema.optional(),
  sourceId: z.string().nonempty(),
  sourceName: z.string().nonempty(),
  text: z.string(),
  /** 解析产出的 page_boundaries（随缓存保存，命中缓存时也拿得到页码边界） */
  pageBoundaries: z.array(z.number().int().nonnegative()).optional()
});
export type AddRawTextBufferParams = z.input<typeof AddRawTextBufferParamsSchema>;
export type GetRawTextBufferParams = Pick<
  AddRawTextBufferParams,
  'customPdfParse' | 'sangforFileParseConfig' | 'sourceId'
>;
