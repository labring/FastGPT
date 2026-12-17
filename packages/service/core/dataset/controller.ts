import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type {
  DatasetDeleteNodeDTO,
  DatasetDeleteStateDTO,
  DatasetIdDTO,
  DatasetSubtreeNodeView
} from '@fastgpt/dal/db/repos/dataset/repo.type';
import { type DatasetEntityType } from '@fastgpt/global/core/dataset/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { delCollectionRelatedSource } from './collection/controller';
import { deleteCollectionPermissions } from '../../support/permission/collection/controller';
import { datasetQaTrainingService } from './training/qaService';
import {
  getDeletableParseRawTextS3Key,
  scheduleDatasetParseChunksCleanup
} from './training/mongo/progress';
import { scheduleScopeVectorDeletion } from './vectorTask/service';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { UserError } from '@fastgpt/global/common/error/utils';
import { datasetSynonymService, invalidateDatasetSynonymMatcherCache } from './synonym/service';
import { scheduleS3Deletion } from '../../common/s3/utils';
import { getChunkImageCleanupPrefixes, parseChunkImageKey } from './data/inlineImages/utils';
import { isAuthorizedDatasetFileS3Key } from '../../common/s3/sources/dataset/key';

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

/**
 * 清理同一团队的知识库内容，并在当前事务内把待清理 S3 资源写入 `s3_ttls` Outbox（0s + 提交后即时冲刷）。
 * 实际删库按 `dataset/<id>/` 前缀回收；保留知识库的清空仅按旧资源 `keys`/`chunkImagePrefix` 回收，避免误删后续导入。
 */
export async function delDatasetRelevantData(
  {
    datasets,
    tx,
    deleteDataset = false
  }: {
    datasets: { _id: string; teamId: string }[];
    tx: DbSession;
    /** 仅实际删除知识库时允许回收总目录；清空保留库时必须按旧资源范围回收。 */
    deleteDataset?: boolean;
  },
  { keepSynonyms = false }: { keepSynonyms?: boolean } = {}
): Promise<void> {
  if (!datasets.length) return;

  const teamId = datasets[0].teamId;

  if (!teamId) {
    return Promise.reject(new UserError('TeamId is required'));
  }

  const datasetIds = datasets.map((item) => item._id);

  const normalizedTeamId = String(teamId);
  const normalizedDatasetIds = datasetIds.map(String);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const datasetDataRepo = injectRepo(DatasetDataRepoToken);

  // Get _id, teamId, fileId, metadata.relatedImgId for all collections
  const collections = await collectionRepo.listDatasetCleanupTargets({
    teamId: normalizedTeamId,
    datasetIds: normalizedDatasetIds,
    tx
  });
  const cleanupTargets = await (async (): Promise<{ prefixes: string[]; keys: string[] }> => {
    if (deleteDataset) {
      // datasetId 来自可信的知识库记录；尾部斜线防止目录范围扩大到相近 ID。
      return {
        prefixes: datasetIds.map((id) => `dataset/${id}/`),
        keys: []
      };
    }

    // 保留知识库时需在删数据前保存旧独立图片和源文件范围，不能清理整个库目录。
    const images = await datasetDataRepo.listImageRefsByCollections({
      teamId: normalizedTeamId,
      datasetIds: normalizedDatasetIds,
      requireImageIdExists: true,
      tx
    });
    const keys = [
      ...new Set(
        [
          ...collections.map(({ datasetId, fileId }) => ({ datasetId, key: fileId })),
          ...collections.flatMap(({ datasetId, fileId, training }) => {
            const key = getDeletableParseRawTextS3Key({
              key: training?.parse?.rawTextS3Key,
              fileId,
              datasetId: String(datasetId)
            });
            return key ? [{ datasetId, key }] : [];
          }),
          ...images.map(({ datasetId, imageId }) => ({ datasetId, key: imageId }))
        ].flatMap(({ datasetId, key }) =>
          key &&
          !parseChunkImageKey(key) &&
          isAuthorizedDatasetFileS3Key({ key, datasetId: String(datasetId) })
            ? [key]
            : []
        )
      )
    ];
    return {
      prefixes: getChunkImageCleanupPrefixes(collections),
      keys
    };
  })();
  // 集合先参与事务写入，阻止仍持有 runId 的 Worker 在清理期间提交新分块。
  await collectionRepo.deleteByDatasets({
    teamId: normalizedTeamId,
    datasetIds: normalizedDatasetIds,
    tx
  });
  await datasetQaTrainingService.deleteMany({
    teamId: normalizedTeamId,
    datasetIds: normalizedDatasetIds,
    tx
  });

  // 同义词配置和映射属于 dataset 数据，即使功能关闭也必须随知识库删除。
  // 例外：web 站点改分块设置等「数据重建而非删除知识库」的调用方传
  // keepSynonyms: true——配置与当前生效版本的映射原地保留（重建后的分块仍需
  // 同义词对齐能力），仅顺手清理当前版本之前的历史残留映射，交给既有队列回收。
  if (!keepSynonyms) {
    await datasetSynonymService.deleteByDatasets({
      teamId: normalizedTeamId,
      datasetIds: normalizedDatasetIds,
      tx
    });
  } else if (datasets.length === 1) {
    const targetDatasetId = normalizedDatasetIds[0];
    const config = await datasetSynonymService.getConfig({
      teamId: normalizedTeamId,
      datasetId: targetDatasetId,
      tx
    });
    if (config) {
      await datasetSynonymService.deleteMappingsBelowVersion({
        teamId: normalizedTeamId,
        datasetId: targetDatasetId,
        beforeVersion: config.version,
        tx
      });
    }
  }

  // 与旧资源快照同事务删除，避免重试时数据已被事务外删除而丢失 imageId 清理范围。
  for (const datasetId of normalizedDatasetIds) {
    await scheduleScopeVectorDeletion({ teamId: normalizedTeamId, datasetIds: [datasetId], tx });
    await datasetDataRepo.deleteByScope({
      scope: {
        teamId: normalizedTeamId,
        datasetId
      },
      maxTimeMs: 300000,
      tx
    });
  }

  await delCollectionRelatedSource({ collections, tx });

  // Delete collection permission snapshots in the same transaction.
  const collectionIds = collections.map((item) => String(item._id));
  await deleteCollectionPermissions({ teamId, collectionIds, tx });
  // 在同一事务内批量登记 S3 立即删除 Outbox，提交后经 afterCommit 精准冲刷，避免事务外直投队列丢任务。
  if (cleanupTargets.prefixes.length > 0) {
    await scheduleS3Deletion({
      bucketName: 'private',
      prefixes: cleanupTargets.prefixes,
      delayMs: 0,
      tx
    });
  }
  if (cleanupTargets.keys.length > 0) {
    await scheduleS3Deletion({
      bucketName: 'private',
      keys: cleanupTargets.keys,
      delayMs: 0,
      tx
    });
  }

  // 暂存表可能包含超大解析批次，不塞入删库主事务；提交后按已删集合或已删知识库分页清理，由定时孤儿巡检兜底。
  const parseChunkCleanupScope = deleteDataset
    ? { teamId: normalizedTeamId, datasetIds: normalizedDatasetIds }
    : collectionIds.length > 0
      ? { teamId: normalizedTeamId, datasetIds: normalizedDatasetIds, collectionIds }
      : undefined;
  if (parseChunkCleanupScope) {
    tx.afterCommit(() => scheduleDatasetParseChunksCleanup(parseChunkCleanupScope));
  }

  // keepSynonyms 时配置与映射原地保留，matcher 缓存仍然有效，无需失效；删除时延后至事务提交后失效，避免回滚污染缓存。
  if (!keepSynonyms) {
    const invalidateCaches = () => {
      for (const datasetId of normalizedDatasetIds) {
        invalidateDatasetSynonymMatcherCache({ teamId: normalizedTeamId, datasetId });
      }
    };
    if (tx) {
      tx.afterCommit(invalidateCaches);
    } else {
      invalidateCaches();
    }
  }
}
