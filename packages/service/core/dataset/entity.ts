import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { extractStaticModelId } from '@fastgpt/global/common/workflow/model/parse';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { Types, type ClientSession } from '../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../common/mongo/sessionRun';
import { MongoDataset } from './schema';

/** 查询指定团队内可用于索引模型校验的知识库引用。 */
export const findDatasetIndexModelReferences = ({
  datasetIds,
  teamId,
  session
}: {
  datasetIds: string[];
  teamId: string;
  session?: ClientSession;
}) =>
  MongoDataset.find(
    { _id: { $in: datasetIds }, teamId, deleteTime: null },
    'vectorModelId vectorModel'
  )
    .session(session ?? null)
    .lean();

export const datasetModelSlots = {
  agent: 'agentModelId',
  vlm: 'vlmModelId',
  embedding: 'vectorModelId'
} as const;

const datasetModelFields = Object.values(datasetModelSlots);
type StoredDatasetModelId = string | Types.ObjectId | null | undefined;
type DatasetModelReferenceFields = Record<
  (typeof datasetModelFields)[number],
  StoredDatasetModelId
>;

export type DatasetModelReferenceRow = Partial<DatasetModelReferenceFields> & {
  _id: Types.ObjectId;
  name?: string;
  avatar?: string;
  type?: DatasetTypeEnum;
};

const datasetModelReferenceProjection = {
  _id: 1,
  ...Object.fromEntries(datasetModelFields.map((field) => [field, 1] as const))
} as const;

const datasetModelReplacementProjection = {
  ...datasetModelReferenceProjection,
  name: 1,
  avatar: 1,
  type: 1
} as const;

const datasetModelReferenceScope = (teamId: string) => ({
  teamId: new Types.ObjectId(teamId),
  deleteTime: null,
  type: { $ne: DatasetTypeEnum.folder }
});

/** 将原始 BSON 或字符串模型 ID 转为供业务匹配使用的字符串。 */
export const getDatasetStoredModelId = (value: StoredDatasetModelId) =>
  typeof value === 'string' || value instanceof Types.ObjectId ? String(value) : undefined;

/** 将知识库的静态模型槽位归一为稳定模型 ID。 */
export const getDatasetReferenceId = (value: StoredDatasetModelId): string | undefined => {
  const id = extractStaticModelId(getDatasetStoredModelId(value));
  return id ? normalizeEntityId(id) : undefined;
};

/** 读取知识库所有静态模型槽位的引用。 */
export const getDatasetReferenceIds = (dataset: DatasetModelReferenceRow): string[] =>
  datasetModelFields
    .map((field) => getDatasetReferenceId(dataset[field]))
    .filter((id) => id !== undefined);

/** 流式读取影响查询所需的模型 ID，按指定 ID 缩小候选集。 */
export const iterateDatasetModelReferences = ({
  teamId,
  modelIds
}: {
  teamId: string;
  modelIds?: readonly string[];
}) => iterateDatasetModelRows({ teamId, modelIds, projection: datasetModelReferenceProjection });

/** 流式读取替换所需的原始引用和审计元数据。 */
export const iterateDatasetModelReplacementRows = (teamId: string) =>
  iterateDatasetModelRows({ teamId, projection: datasetModelReplacementProjection });

async function* iterateDatasetModelRows({
  teamId,
  modelIds,
  projection
}: {
  teamId: string;
  modelIds?: readonly string[];
  projection: Record<string, 1>;
}): AsyncGenerator<DatasetModelReferenceRow> {
  const candidates = modelIds ?? [];
  const ids = [
    ...candidates,
    ...candidates.filter(isValidEntityId).map((id) => new Types.ObjectId(id))
  ];
  // 原生游标保留 CAS 比较所需的 BSON 类型；排序规则覆盖历史大写实体 ID。
  const cursor = MongoDataset.collection.find<DatasetModelReferenceRow>(
    {
      ...datasetModelReferenceScope(teamId),
      ...(modelIds && { $or: datasetModelFields.map((field) => ({ [field]: { $in: ids } })) })
    },
    { projection, ...(modelIds && { collation: { locale: 'en', strength: 2 } }) }
  );
  try {
    yield* cursor;
  } finally {
    await cursor.close();
  }
}

type DatasetModelLookup = { teamId: string; datasetId: string };

/** 用原始类型重新读取知识库引用，供写冲突后重试。 */
export const findDatasetModelReplacementRow = ({ teamId, datasetId }: DatasetModelLookup) =>
  MongoDataset.collection.findOne<DatasetModelReferenceRow>(
    { ...datasetModelReferenceScope(teamId), _id: new Types.ObjectId(datasetId) },
    { projection: datasetModelReplacementProjection }
  );

/** 仅在模型引用与读取的快照一致时写回已修改的文本、图片模型字段。 */
export const updateDatasetLanguageModelReferences = async ({
  teamId,
  expected,
  next,
  tx
}: {
  teamId: string;
  expected: DatasetModelReferenceRow;
  next: { agentModelId?: string; vlmModelId?: string };
  tx?: DbSession;
}) => {
  const fieldMatch = (value: StoredDatasetModelId) =>
    value === undefined ? { $exists: false } : value;
  const session = bridgeDbSessionToClientSession(tx);
  const { modifiedCount } = await MongoDataset.collection.updateOne(
    {
      ...datasetModelReferenceScope(teamId),
      _id: expected._id,
      agentModelId: fieldMatch(expected.agentModelId),
      vlmModelId: fieldMatch(expected.vlmModelId)
    },
    { $set: next },
    { session }
  );
  return modifiedCount === 1;
};
