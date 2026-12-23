import type { AppResource } from '@fastgpt/global/core/app/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ModelHandle } from '../ai/model/catalog/handle';
import { findDatasetIndexModelReferences } from './entity';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetEntityType } from '@fastgpt/global/core/dataset/type';
import type {
  EmbeddingModelDataType,
  LLMModelDataType,
  ModelReferenceType
} from '@fastgpt/global/core/ai/model/schema';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { getTeamModelHandle } from '../ai/model/catalog/service';
import { computeDatasetModelIssues, createReferenceModelLookup } from '../ai/model/issue';
import type { DatasetModelAuthContext } from './collection/controller';
import { assertWritableDataset } from './externalDataset/service';
import { getAuthorizedModelIds } from '../../support/permission/model/auth';

type DatasetModelFields = Pick<
  DatasetEntityType,
  'vectorModelId' | 'vectorModel' | 'agentModelId' | 'agentModel' | 'vlmModelId' | 'vlmModel'
>;

/** 纯引用转换：稳定 ID 优先，缺少 ID 才保留历史名称；不读取缓存，也不执行模型校验。 */
export const getDatasetModelReference = (
  dataset: Partial<DatasetModelFields>,
  slot: 'embedding' | 'agent' | 'vlm'
): ModelReferenceType => {
  const keys = {
    embedding: ['vectorModelId', 'vectorModel'],
    agent: ['agentModelId', 'agentModel'],
    vlm: ['vlmModelId', 'vlmModel']
  } as const;
  const [idKey, nameKey] = keys[slot];
  const id = dataset[idKey];
  return {
    modelId: id === undefined || id === null ? undefined : String(id),
    model: dataset[nameKey]
  };
};

/** 将已校验的初始槽位和模型问题写入新建知识库。 */
export const buildDatasetModelFields = ({
  agent,
  embedding,
  vlm,
  isFolder = false
}: {
  agent: LLMModelDataType;
  embedding: EmbeddingModelDataType;
  vlm?: LLMModelDataType;
  isFolder?: boolean;
}) => {
  const slots = {
    vectorModelId: embedding.modelId,
    agentModelId: agent.modelId,
    ...(vlm && { vlmModelId: vlm.modelId })
  };
  if (isFolder) return slots;

  const lookup = createReferenceModelLookup(vlm ? [embedding, agent, vlm] : [embedding, agent]);
  const modelIssues = computeDatasetModelIssues(slots, lookup);
  return { ...slots, ...(modelIssues.length > 0 && { modelIssues }) };
};

/**
 * 校验 HTTP 身份可使用当前知识库的 embedding 模型。
 * 同一次校验的模型目录快照与授权集合继续传给导入流程，避免重复构造。
 */
export const getDatasetModelAuthContext = async ({
  dataset,
  teamId,
  tmbId,
  isRoot
}: {
  dataset: DatasetEntityType;
  teamId: string;
  tmbId: string;
  isRoot: boolean;
}): Promise<DatasetModelAuthContext> => {
  assertWritableDataset(dataset);
  const modelHandle = await getTeamModelHandle({ teamId });
  const authorizedIds = await getAuthorizedModelIds({
    actor: { teamId, tmbId, isRoot },
    handle: modelHandle
  });

  const embeddingModels = await assertAppDatasetIndexModelsAvailable({
    resources: [{ type: 'dataset', id: String(dataset._id) }],
    teamId,
    modelHandle,
    authorizedIds
  });
  // 鉴权后知识库可能被删除，仍校验已读取的引用，避免查询空结果绕过校验。
  modelHandle.getModelData(
    embeddingModels.get(String(dataset._id)) ?? getDatasetModelReference(dataset, 'embedding'),
    {
      type: 'embedding',
      authorizedIds
    }
  );

  return { modelHandle, authorizedIds };
};

/**
 * 批量校验知识库的 embedding 索引模型存在、启用且操作者可授权。
 * 返回已解析的模型数据，供调用方直接复用，避免同一引用再次查目录。
 */
export const assertAppDatasetIndexModelsAvailable = async ({
  resources,
  teamId,
  modelHandle,
  authorizedIds,
  tx
}: {
  resources: AppResource[];
  teamId: string;
  modelHandle: ModelHandle;
  authorizedIds: ReadonlySet<string>;
  tx?: DbSession;
}) => {
  const datasetIds = Array.from(
    new Set(
      resources
        .filter((resource) => resource.type === 'dataset')
        .map(({ id }) => normalizeEntityId(String(id)))
    )
  );
  const embeddingModels = new Map<string, EmbeddingModelDataType>();
  if (datasetIds.length === 0) return embeddingModels;

  const datasets = await findDatasetIndexModelReferences({ datasetIds, teamId, tx });

  datasets.forEach((dataset) => {
    // 第三方只读知识库无本地向量索引模型，跳过 embedding 校验。
    if (dataset.type === DatasetTypeEnum.externalDataset) return;
    embeddingModels.set(
      normalizeEntityId(String(dataset._id)),
      modelHandle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
        type: 'embedding',
        authorizedIds
      })
    );
  });

  return embeddingModels;
};

/**
 * 从 assert 结果读取当前知识库的 embedding 模型。
 * 调用方刚按同一 datasetId 校验过，缺失代表切换期间知识库被删除或团队变化，必须直接拒绝。
 */
export const getAssertedDatasetEmbeddingModel = (
  embeddingModels: ReadonlyMap<string, EmbeddingModelDataType>,
  datasetId: string
) => {
  const model = embeddingModels.get(normalizeEntityId(String(datasetId)));
  if (!model) throw new UserError(ModelErrEnum.unExist);
  return model;
};
