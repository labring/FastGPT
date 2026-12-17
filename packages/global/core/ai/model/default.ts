import { z } from 'zod';
import { optionalNullToUndefined } from '../../../common/zod';
import { ModelTypeEnum } from '../constants';

/** 各业务槽位配置的默认模型稳定 ID。 */
export const ModelDefaultIdsSchema = z.object({
  [ModelTypeEnum.llm]: z.string().optional(),
  [ModelTypeEnum.embedding]: z.string().optional(),
  [ModelTypeEnum.tts]: z.string().optional(),
  [ModelTypeEnum.stt]: z.string().optional(),
  [ModelTypeEnum.rerank]: z.string().optional(),
  datasetTextLLM: z.string().optional(),
  datasetImageLLM: z.string().optional(),
  chatTitleLLM: z.string().optional()
});

export type ModelDefaultIds = z.infer<typeof ModelDefaultIdsSchema>;

const OptionalModelIdReadSchema = optionalNullToUndefined(z.string());

/** 默认模型 ID 读契约：将历史持久化 BSON `null` 槽位归一为 `undefined` 并剔除空键，与 `ModelDefaultIds` 对齐。 */
export const ModelDefaultIdsReadSchema = z
  .object({
    [ModelTypeEnum.llm]: OptionalModelIdReadSchema,
    [ModelTypeEnum.embedding]: OptionalModelIdReadSchema,
    [ModelTypeEnum.tts]: OptionalModelIdReadSchema,
    [ModelTypeEnum.stt]: OptionalModelIdReadSchema,
    [ModelTypeEnum.rerank]: OptionalModelIdReadSchema,
    datasetTextLLM: OptionalModelIdReadSchema,
    datasetImageLLM: OptionalModelIdReadSchema,
    chatTitleLLM: OptionalModelIdReadSchema
  })
  .transform((val): ModelDefaultIds => {
    const result: ModelDefaultIds = {};
    for (const key of Object.keys(val) as (keyof ModelDefaultIds)[]) {
      const value = val[key];
      if (value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  });
