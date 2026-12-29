import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ReplaceableModelTypeSchema } from '@fastgpt/global/core/ai/model/issue';
import type { ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { findDeletedModelSummaries } from '@fastgpt/service/core/ai/model/deleted';

/** 已软删除记录仅在替换入口作为停用源使用，不加入可执行的模型目录。 */
export const readTeamModelReplacementSources = async ({
  teamId,
  handle,
  modelIds
}: {
  teamId: string;
  handle: Pick<ModelHandle, 'getAllModels'>;
  modelIds?: readonly string[];
}) => {
  const requested = modelIds && new Set(modelIds);
  const models = handle
    .getAllModels()
    .filter(({ modelId }) => !requested || requested.has(modelId));
  for (const { modelId } of models) requested?.delete(modelId);
  const deleted = await findDeletedModelSummaries({
    teamId,
    modelIds: requested && [...requested]
  });

  return [
    ...models.map((model) => ({
      modelId: model.modelId,
      name: model.name,
      provider: model.provider,
      avatar: model.avatar,
      scope: model.scope,
      type: model.type,
      isActive: model.isActive,
      isUpcomingDeprecation: model.isUpcomingDeprecation,
      plannedDeprecationAt: model.plannedDeprecationAt,
      testMode: model.testMode,
      ...(model.type === ModelTypeEnum.llm
        ? {
            vision: Boolean(model.config.vision),
            audio: Boolean(model.config.audio),
            video: Boolean(model.config.video)
          }
        : {})
    })),
    ...deleted.map(({ _id, name, provider, scope, type }) => ({
      modelId: _id,
      name,
      provider,
      avatar: undefined,
      scope,
      type,
      isActive: false,
      isUpcomingDeprecation: false,
      plannedDeprecationAt: undefined,
      testMode: undefined,
      vision: undefined,
      audio: undefined,
      video: undefined
    }))
  ].flatMap(
    ({
      type,
      modelId,
      name,
      provider,
      avatar,
      scope,
      isActive,
      isUpcomingDeprecation,
      plannedDeprecationAt,
      testMode,
      vision,
      audio,
      video
    }) => {
      const modelType = ReplaceableModelTypeSchema.parse(type);
      if (!modelType) return [];
      return [
        {
          modelId,
          name,
          provider,
          avatar,
          scope,
          type: modelType,
          isActive: isActive === true,
          isUpcomingDeprecation,
          plannedDeprecationAt,
          testMode,
          ...(vision !== undefined ? { vision } : {}),
          ...(audio !== undefined ? { audio } : {}),
          ...(video !== undefined ? { video } : {})
        }
      ];
    }
  );
};
