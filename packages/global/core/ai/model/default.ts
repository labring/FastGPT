import { z } from 'zod';
import { optionalNullToUndefined } from '../../../common/zod';
import { ModelTypeEnum } from '../constants';

const createModelDefaultIdsShape = <TSlot extends z.ZodTypeAny>(slotSchema: TSlot) => ({
  [ModelTypeEnum.llm]: slotSchema,
  [ModelTypeEnum.embedding]: slotSchema,
  [ModelTypeEnum.tts]: slotSchema,
  [ModelTypeEnum.stt]: slotSchema,
  [ModelTypeEnum.rerank]: slotSchema,
  datasetTextLLM: slotSchema,
  datasetImageLLM: slotSchema,
  chatTitleLLM: slotSchema
});

/** 各业务槽位配置的默认模型稳定 ID。 */
export const ModelDefaultIdsSchema = z.object(createModelDefaultIdsShape(z.string().optional()));

export type ModelDefaultIds = z.infer<typeof ModelDefaultIdsSchema>;

/** 默认模型 ID 读契约：将历史持久化 BSON `null` 槽位归一为 `undefined`，与 `ModelDefaultIds` 对齐。 */
export const ModelDefaultIdsReadSchema = z.object(
  createModelDefaultIdsShape(optionalNullToUndefined(z.string()))
);
