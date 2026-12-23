import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { writeSystemModelAudit, type ModelAuditActor } from '../audit';
import { runModelTransaction } from '../catalog/transaction';
import { assertModelAvailable } from '../../utils';
import { updatedReloadSystemModel } from '../catalog/service';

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
  const normalizedDefaults = Object.fromEntries(
    Object.entries(defaults).map(([slot, modelId]) => [
      slot,
      typeof modelId === 'string' ? normalizeEntityId(modelId) : modelId
    ])
  ) as ModelDefaultIds;

  const auditChanges = await runModelTransaction({ scope: ModelScopeEnum.system }, async (tx) => {
    const defaultFields = DEFAULT_MODEL_FIELD_SPECS.flatMap((spec) => {
      const modelId = normalizedDefaults[spec.slot];
      return typeof modelId === 'string' ? [{ ...spec, modelId }] : [];
    });

    const aiModelCatalogRepo = injectRepo(AIModelCatalogRepoToken);
    const previousDefaults = options?.audit
      ? await aiModelCatalogRepo.findSystemDefaultModelIds({ tx })
      : {};

    const modelMap =
      defaultFields.length > 0 || options?.audit
        ? new Map(
            (await injectRepo(AIModelRepoToken).listSystemModelsForDefaultCheck({ tx })).map(
              (model) => [normalizeEntityId(model._id), model]
            )
          )
        : new Map();

    for (const spec of defaultFields) {
      assertModelAvailable({
        model: modelMap.get(spec.modelId),
        type: spec.expectedType,
        vision: 'requiresVision' in spec ? spec.requiresVision : undefined
      });
    }

    await aiModelCatalogRepo.upsertSystemDefaultModelIds({
      defaultModelIds: normalizedDefaults,
      tx
    });

    if (!options?.audit) return [];
    const resolveLabel = (modelId?: string) => {
      if (!modelId) return undefined;
      const found = modelMap.get(modelId);
      return found?.name?.trim() || found?.model?.trim() || modelId;
    };
    return DEFAULT_MODEL_FIELD_SPECS.flatMap(({ slot }) => {
      const rawOldId = previousDefaults[slot];
      const oldId = typeof rawOldId === 'string' ? normalizeEntityId(rawOldId) : rawOldId;
      const newId = normalizedDefaults[slot];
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
  });

  await updatedReloadSystemModel();
  if (options?.audit && auditChanges.length > 0) {
    await writeSystemModelAudit({
      audit: options.audit,
      event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL,
      params: { changes: auditChanges }
    });
  }
};
