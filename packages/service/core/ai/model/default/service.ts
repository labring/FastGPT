import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelDefaultIdsSchema, type ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { writeSystemModelAudit, type ModelAuditActor } from '../audit';
import { runModelTransaction } from '../catalog/transaction';
import { MongoAIModelCatalog } from '../catalog/schema';
import { MongoAIModel } from '../schema';
import { assertModelAvailable } from '../../utils';
import { updatedReloadSystemModel } from '../catalog/service';
import { upsertSystemDefaultModelIds } from '../catalog/entity';

const DEFAULT_MODEL_FIELD_SPECS = [
  { slot: 'llm', expectedType: ModelTypeEnum.llm },
  { slot: 'embedding', expectedType: ModelTypeEnum.embedding },
  { slot: 'tts', expectedType: ModelTypeEnum.tts },
  { slot: 'stt', expectedType: ModelTypeEnum.stt },
  { slot: 'rerank', expectedType: ModelTypeEnum.rerank },
  { slot: 'datasetTextLLM', expectedType: ModelTypeEnum.llm },
  { slot: 'datasetImageLLM', expectedType: ModelTypeEnum.llm, requiresVision: true },
  { slot: 'chatTitleLLM', expectedType: ModelTypeEnum.llm }
] as const;

/** 校验默认模型引用并提交配置，不接受失效或类型不匹配的引用。 */
export const updateSystemDefaultModels = async (
  defaults: ModelDefaultIds,
  options?: { audit?: ModelAuditActor }
): Promise<void> => {
  const auditChanges = await runModelTransaction(
    { scope: ModelScopeEnum.system },
    async (session) => {
      const defaultFields = DEFAULT_MODEL_FIELD_SPECS.flatMap((spec) => {
        const modelId = defaults[spec.slot];
        return typeof modelId === 'string' ? [{ ...spec, modelId }] : [];
      });

      const existingCatalog = options?.audit
        ? await MongoAIModelCatalog.findOne({ scope: ModelScopeEnum.system })
            .select({ defaultModelIds: 1 })
            .session(session)
            .lean()
        : null;
      const previousDefaults = existingCatalog
        ? ModelDefaultIdsSchema.parse(existingCatalog.defaultModelIds ?? {})
        : {};

      const modelMap =
        defaultFields.length > 0 || options?.audit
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

      for (const spec of defaultFields) {
        assertModelAvailable({
          model: modelMap.get(spec.modelId),
          type: spec.expectedType,
          vision: 'requiresVision' in spec ? spec.requiresVision : undefined
        });
      }

      await upsertSystemDefaultModelIds(defaults, session);

      if (!options?.audit) return [];
      const resolveLabel = (modelId?: string) => {
        if (!modelId) return undefined;
        const found = modelMap.get(modelId);
        return found?.name?.trim() || found?.model?.trim() || modelId;
      };
      return DEFAULT_MODEL_FIELD_SPECS.flatMap(({ slot }) => {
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
    await writeSystemModelAudit({
      audit: options.audit,
      event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL,
      params: { changes: auditChanges }
    });
  }
};
