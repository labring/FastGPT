import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import type {
  DatasetDeleteNodeDTO,
  DatasetDeleteStateDTO,
  DatasetIdDTO,
  DatasetSubtreeNodeView
} from '@fastgpt/dal/db/repos/dataset/repo.type';
import { type DatasetEntityType } from '@fastgpt/global/core/dataset/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { markCollectionsForDeletion } from './collection/controller';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { UserError } from '@fastgpt/global/common/error/utils';
import { datasetSynonymService } from './synonym/service';

const DELETE_STATE_FIELDS = new Set(['_id', 'deleteTime']);
const DELETE_CLEANUP_FIELDS = new Set(['_id', 'teamId', 'avatar']);

/** 将调用方请求的空格字段串精确收敛为对应的最小子树窄视图，避免多投无关字段触发脏行报错或漏分支。 */
const resolveSubtreeNodeView = (fields?: string): DatasetSubtreeNodeView | undefined => {
  if (!fields) return undefined;
  const tokens = fields.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  if (tokens.every((token) => token === '_id')) return 'id';
  if (tokens.every((token) => DELETE_STATE_FIELDS.has(token))) return 'deleteState';
  if (tokens.every((token) => DELETE_CLEANUP_FIELDS.has(token))) return 'deleteCleanup';
  return undefined;
};

/* ============= dataset ========== */
/* find all datasetId by top datasetId */
export async function findDatasetAndAllChildren(params: {
  teamId: string;
  datasetId: string;
  fields: '_id';
  tx?: DbSession;
}): Promise<DatasetIdDTO[]>;
export async function findDatasetAndAllChildren(params: {
  teamId: string;
  datasetId: string;
  fields: '_id deleteTime';
  tx?: DbSession;
}): Promise<DatasetDeleteStateDTO[]>;
export async function findDatasetAndAllChildren(params: {
  teamId: string;
  datasetId: string;
  fields: '_id teamId avatar';
  tx?: DbSession;
}): Promise<DatasetDeleteNodeDTO[]>;
export async function findDatasetAndAllChildren(params: {
  teamId: string;
  datasetId: string;
  fields?: string;
  tx?: DbSession;
}): Promise<DatasetEntityType[]>;
export async function findDatasetAndAllChildren({
  teamId,
  datasetId,
  fields,
  tx
}: {
  teamId: string;
  datasetId: string;
  fields?: string;
  tx?: DbSession;
}): Promise<
  DatasetIdDTO[] | DatasetDeleteStateDTO[] | DatasetDeleteNodeDTO[] | DatasetEntityType[]
> {
  const datasetRepo = injectRepo(DatasetRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedDatasetId = String(datasetId);

  const collectSubtree = async <TNode extends { _id: string }>({
    findRoot,
    findChildren
  }: {
    findRoot: () => Promise<TNode | null>;
    findChildren: (parentId: string) => Promise<TNode[]>;
  }): Promise<TNode[]> => {
    const walk = async (id: string): Promise<TNode[]> => {
      const children = await findChildren(id);
      let datasets = children;
      for (const child of children) {
        const grandChildren = await walk(child._id);
        datasets = datasets.concat(grandChildren);
      }
      return datasets;
    };

    // 活跃事务内严禁同会话并发查询；先查根节点不存在即可提前返回。
    const dataset = await findRoot();
    if (!dataset) {
      return Promise.reject(new UserError('Dataset not found'));
    }
    const childDatasets = await walk(normalizedDatasetId);

    return [dataset, ...childDatasets];
  };

  const view = resolveSubtreeNodeView(fields);
  if (view !== undefined) {
    return collectSubtree({
      findRoot: () => datasetRepo.findSubtreeNodeById({ id: normalizedDatasetId, view, tx }),
      findChildren: (parentId) =>
        datasetRepo.listSubtreeNodesByParent({
          teamId: normalizedTeamId,
          parentId,
          view,
          tx
        })
    });
  }

  return collectSubtree({
    findRoot: () => datasetRepo.findById({ id: normalizedDatasetId, tx }),
    findChildren: (parentId) =>
      datasetRepo.listByParent({
        teamId: normalizedTeamId,
        parentId,
        tx
      })
  });
}

export async function getCollectionWithDataset(collectionId: string) {
  const data = await injectRepo(DatasetCollectionRepoToken).findById({
    id: String(collectionId),
    excludeTraining: true
  });
  if (!data) {
    return Promise.reject(DatasetErrEnum.unExistCollection);
  }
  const dataset = await injectRepo(DatasetRepoToken).findById({
    id: String(data.datasetId)
  });
  return {
    ...data,
    dataset
  };
}

/** 同步准入后一次性接管旧页面。校验期间配置已更新或已被其他任务接管时，当前任务退出。 */
export async function beginWebsiteRebuild(input: {
  teamId: string;
  datasetId: string;
  updateTime: Date;
  tx?: DbSession;
}): Promise<boolean> {
  if (!input.tx) {
    return runInTransaction(
      (tx) => beginWebsiteRebuild({ ...input, tx }),
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetSynonymRepoToken,
        DatasetSynonymMappingRepoToken,
        S3TtlRepoToken
      ])
    );
  }

  const claimed = await injectRepo(DatasetRepoToken).consumeWebsiteRebuild(input);
  if (!claimed) return false;

  // 旧集合立即退出查重和召回，后续新页面不在本次删除范围内。
  const { teamId, datasetId, tx } = input;
  const scope = { teamId, datasetId, tx };
  await markCollectionsForDeletion({ ...scope, collectionIds: 'all' });
  const config = await datasetSynonymService.getConfig(scope);
  if (config) {
    await datasetSynonymService.deleteMappingsBelowVersion({
      ...scope,
      beforeVersion: config.version
    });
  }
  return true;
}
