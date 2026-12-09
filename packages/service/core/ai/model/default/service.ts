import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelDefaultIdsSchema, type ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import { recordDefaultModelUpdateAudit, type ModelAuditActor } from '../audit';
import { runModelTransaction } from '../catalog/transaction';
import { MongoAIModelCatalog } from '../catalog/schema';
import { MongoAIModel } from '../schema';
import { assertModelAvailable } from '../../utils';
import { updatedReloadSystemModel } from '../catalog/service';
import { upsertSystemDefaultModelIds } from '../catalog/entity';

const DEFAULT_MODEL_SLOTS = [
  'llm',
  'embedding',
  'tts',
  'stt',
  'rerank',
  'datasetTextLLM',
  'datasetImageLLM',
  'chatTitleLLM'
] as const;

/** 校验默认模型引用并提交配置，不接受失效或类型不匹配的引用。 */
export const updateSystemDefaultModels = async (
  defaults: ModelDefaultIds,
  options?: { audit?: ModelAuditActor }
): Promise<void> => {
  const auditChanges = await runModelTransaction(
    { scope: ModelScopeEnum.system },
    async (session) => {
      const defaultFields = [
        {
          modelId: defaults.llm,
          expectedType: ModelTypeEnum.llm
        },
        {
          modelId: defaults.embedding,
          expectedType: ModelTypeEnum.embedding
        },
        {
          modelId: defaults.tts,
          expectedType: ModelTypeEnum.tts
        },
        {
          modelId: defaults.stt,
          expectedType: ModelTypeEnum.stt
        },
        {
          modelId: defaults.rerank,
          expectedType: ModelTypeEnum.rerank
        },
        {
          modelId: defaults.datasetTextLLM,
          expectedType: ModelTypeEnum.llm
        },
        {
          modelId: defaults.datasetImageLLM,
          expectedType: ModelTypeEnum.llm,
          requiresVision: true
        },
        {
          modelId: defaults.chatTitleLLM,
          expectedType: ModelTypeEnum.llm
        }
      ].filter(
        (item): item is typeof item & { modelId: string } => typeof item.modelId === 'string'
      );

      const existingCatalog = options?.audit
        ? await MongoAIModelCatalog.findOne({ scope: ModelScopeEnum.system })
            .select({ defaultModelIds: 1 })
            .session(session)
            .lean()
        : null;
      const previousDefaults = existingCatalog
        ? ModelDefaultIdsSchema.parse(existingCatalog.defaultModelIds ?? {})
        : {};

      const needModelMap = defaultFields.length > 0 || Boolean(options?.audit);
      const modelMap = needModelMap
        ? new Map(
            (
              await MongoAIModel.find(
                { scope: ModelScopeEnum.system },
                '_id name model type isActive config.vision'
              )
                .session(session)
                .lean()
            ).map((model) => [String(model._id), model])
          )
        : new Map();

      for (const { modelId, expectedType, requiresVision } of defaultFields) {
        assertModelAvailable({
          model: modelMap.get(modelId),
          type: expectedType,
          vision: requiresVision
        });
      }

      await upsertSystemDefaultModelIds(defaults, session);

      if (!options?.audit) return [];
      const resolveLabel = (modelId?: string) => {
        if (!modelId) return undefined;
        const found = modelMap.get(modelId);
        return found?.name?.trim() || found?.model?.trim() || modelId;
      };
      return DEFAULT_MODEL_SLOTS.flatMap((slot) => {
        const oldId = previousDefaults[slot];
        const newId = defaults[slot];
        if (oldId === newId) return [];
        const oldName = resolveLabel(oldId);
        const newName = resolveLabel(newId);
        return [
          {
            slot,
            ...(oldName ? { oldName } : {}),
            ...(newName ? { newName } : {})
          }
        ];
      });
    }
  );

  await updatedReloadSystemModel();
  if (options?.audit && auditChanges.length > 0) {
    await recordDefaultModelUpdateAudit({
      audit: options.audit,
      params: { changes: auditChanges }
    });
  }
};
