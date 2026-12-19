import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type {
  DatasetModelReplacementRowDTO,
  DatasetModelSlotExpectedState
} from '@fastgpt/dal/db/repos/dataset/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { extractStaticModelId } from '@fastgpt/global/common/workflow/model/parse';
import type { DatasetModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { datasetModelSlots } from '@fastgpt/global/core/dataset/constants';

/** 查询指定团队内可用于索引模型校验的知识库引用。 */
export const findDatasetIndexModelReferences = ({
  datasetIds,
  teamId,
  tx
}: {
  datasetIds: string[];
  teamId: string;
  tx?: DbSession;
}) =>
  injectRepo(DatasetRepoToken).listActiveIndexModelRefsByIds({
    teamId: String(teamId),
    datasetIds: datasetIds.map(String),
    tx
  });

const datasetModelFields = Object.values(datasetModelSlots);
type ObjectIdLike = { toHexString(): string };
type StoredDatasetModelId = string | ObjectIdLike | null | undefined;

export type DatasetModelReferenceRow = DatasetModelReplacementRowDTO;

/** 将原始或已归一化的模型 ID 转为供业务匹配使用的字符串。 */
export const getDatasetStoredModelId = (value: StoredDatasetModelId): string | undefined => {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && typeof value.toHexString === 'function') {
    return value.toHexString();
  }
  return undefined;
};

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
  modelIds,
  sortById
}: {
  teamId: string;
  modelIds?: readonly string[];
  sortById?: boolean;
}): AsyncGenerator<DatasetModelReferenceRow> =>
  injectRepo(DatasetRepoToken).iterateModelReferences({
    teamId: String(teamId),
    modelIds,
    sortById
  });

/** 补齐已命中的当前页展示字段。 */
export const findDatasetModelReferenceBasicInfoByIds = async (teamId: string, ids: string[]) => {
  const cards = await injectRepo(DatasetRepoToken).listActiveAccessibleCardsByIds({ teamId, ids });
  return cards.map(({ _id, name, avatar }) => ({ id: _id, name, avatar }));
};

/** 流式读取替换所需的原始引用和审计元数据。 */
export const iterateDatasetModelReplacementRows = (
  teamId: string,
  modelIds: readonly string[]
): AsyncGenerator<DatasetModelReferenceRow> =>
  injectRepo(DatasetRepoToken).iterateModelReplacementRows({
    teamId: String(teamId),
    modelIds
  });

type DatasetModelLookup = { teamId: string; datasetId: string };

/** 用原始 CAS 状态重新读取知识库引用，供写冲突后重试。 */
export const findDatasetModelReplacementRow = ({ teamId, datasetId }: DatasetModelLookup) =>
  injectRepo(DatasetRepoToken).findModelReplacementRow({
    teamId: String(teamId),
    datasetId: String(datasetId)
  });

const toExpectedSlotState = (
  casState: DatasetModelSlotExpectedState | undefined,
  fallbackValue: StoredDatasetModelId
): DatasetModelSlotExpectedState => {
  if (casState !== undefined) return casState;
  if (fallbackValue === undefined) return { kind: 'missing' };
  if (fallbackValue === null) return { kind: 'null' };
  if (typeof fallbackValue === 'string') {
    return { kind: 'string', value: fallbackValue };
  }
  return { kind: 'entityId', value: fallbackValue.toHexString() };
};

/** 仅在模型引用与读取的快照一致时写回已修改的文本、图片、音频、视频模型字段。 */
export const updateDatasetLanguageModelReferences = async ({
  teamId,
  expected,
  next,
  computeModelIssues,
  tx
}: {
  teamId: string;
  expected: DatasetModelReferenceRow;
  next: {
    agentModelId?: string;
    vlmModelId?: string;
    audioModelId?: string;
    videoModelId?: string;
  };
  computeModelIssues: (
    dataset: Pick<
      DatasetModelReferenceRow,
      'agentModelId' | 'vlmModelId' | 'audioModelId' | 'videoModelId' | 'vectorModelId'
    >
  ) => DatasetModelIssue[];
  tx?: DbSession;
}) =>
  injectRepo(DatasetRepoToken).updateLanguageModelReferences({
    teamId: String(teamId),
    datasetId: String(expected._id),
    expected: {
      agentModelId: toExpectedSlotState(expected.agentModelIdCas, expected.agentModelId),
      vlmModelId: toExpectedSlotState(expected.vlmModelIdCas, expected.vlmModelId),
      audioModelId: toExpectedSlotState(expected.audioModelIdCas, expected.audioModelId),
      videoModelId: toExpectedSlotState(expected.videoModelIdCas, expected.videoModelId),
      vectorModelId: toExpectedSlotState(expected.vectorModelIdCas, expected.vectorModelId)
    },
    next,
    modelIssues: computeModelIssues({
      agentModelId: next.agentModelId ?? expected.agentModelId,
      vlmModelId: next.vlmModelId ?? expected.vlmModelId,
      audioModelId: next.audioModelId ?? expected.audioModelId,
      videoModelId: next.videoModelId ?? expected.videoModelId,
      vectorModelId: expected.vectorModelId
    }),
    tx
  });
