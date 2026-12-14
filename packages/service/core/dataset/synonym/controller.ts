import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ClientSession } from '../../../common/mongo';
import {
  bridgeClientSessionToDbSession,
  bridgeDbSessionToClientSession
} from '../../../common/mongo/sessionRun';
import { normalizePagination } from '../../../common/api/pagination';
import { hasDatasetTrainingTask } from '../training/orchestration';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService,
  invalidateDatasetSynonymMatcherCache
} from './service';
import { serviceEnv } from '../../../env';

/** 所有数据追上当前词表后才回收历史版本；失败或在途数据仍需要旧快照重试。 */
export const cleanupUnusedDatasetSynonymMappings = async (
  { teamId, datasetId, tx }: { teamId: string; datasetId: string; tx?: DbSession },
  session?: ClientSession
) => {
  // 无论同义词开关是否开启，入口契约校验必须先行：禁止同时传入不同底层会话的 session 与 tx。
  const bridgedClientSession = bridgeDbSessionToClientSession(tx, 'main');
  if (
    session !== undefined &&
    bridgedClientSession !== undefined &&
    session !== bridgedClientSession
  ) {
    throw new DbConfigurationError(
      'cleanupUnusedDatasetSynonymMappings received mismatched ClientSession and DbSession'
    );
  }

  if (!serviceEnv.DATASET_SYNONYM_ENABLED) return;

  const effectiveTx = tx ?? bridgeClientSessionToDbSession(session, 'main');

  const config = await datasetSynonymService.getConfig({
    teamId,
    datasetId,
    tx: effectiveTx
  });
  if (!config) return;
  const historicalData = await injectRepo(DatasetDataRepoToken).existsBySynonymVersionNotEqual({
    teamId: String(teamId),
    datasetId: String(datasetId),
    version: config.version,
    tx: effectiveTx
  });
  if (historicalData) return;

  const deletedCount = await datasetSynonymService.deleteMappingsBelowVersion({
    teamId,
    datasetId,
    beforeVersion: config.version,
    tx: effectiveTx
  });
  if (deletedCount) {
    if (effectiveTx) {
      effectiveTx.afterCommit(() => invalidateDatasetSynonymMatcherCache({ teamId, datasetId }));
    } else {
      invalidateDatasetSynonymMatcherCache({ teamId, datasetId });
    }
  }

  // 数据都已追上当前版本，更早的空词表版本不会再被引用，顺手回收。
  // 写入带读取时版本条件、且只 $pull 旧标记：清理与删除词表事务并发交错时
  // （旧清理读到 v3、删除事务随后提交 v4 并登记空版本 4），无条件覆盖会用 v3
  // 的旧数组吞掉 v4 的新标记——标记丢失会让 v5 重建无法识别 v4 向量来自原文，
  // 触发全量重算并刷新更新时间，抵消差量重建修复。
  const staleMarkers = (config.emptyVersions ?? []).filter((version) => version !== config.version);
  if (staleMarkers.length > 0) {
    await datasetSynonymService.pullEmptyVersions({
      id: config._id,
      teamId,
      datasetId,
      expectedVersion: config.version,
      versions: staleMarkers,
      tx: effectiveTx
    });
  }
};

/**
 * 获取当前同义词配置及其重建进度。
 * 进度直接由文档的训练记录派生；
 * 管理页面只需读取该接口，无需引擎提供专用进度 API 或状态字段。
 */
export const getDatasetSynonymDetail = async ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}) => {
  assertDatasetSynonymEnabled();

  const [file, rebuilding] = await Promise.all([
    datasetSynonymService.getConfig({ teamId, datasetId }),
    hasDatasetTrainingTask({ teamId, datasetId })
  ]);
  return {
    file: file ?? undefined,
    rebuilding
  };
};

/** 分页搜索当前生效的 mappings；offset（包含 0）优先，否则按页码定位，默认第一页。 */
export const searchDatasetSynonymMappings = async ({
  teamId,
  datasetId,
  search,
  pageNum,
  pageSize,
  offset
}: {
  teamId: string;
  datasetId: string;
  search?: string;
  pageNum?: number;
  pageSize: number;
  offset?: number;
}) => {
  assertDatasetSynonymEnabled();
  const { offset: skip } = normalizePagination({ pageSize, pageNum, offset });

  const config = await datasetSynonymService.getConfig({ teamId, datasetId });
  if (!config?.enabled) return { total: 0, list: [] };

  return datasetSynonymService.searchMappings({
    teamId,
    datasetId,
    fileVersion: config.version,
    search,
    offset: skip,
    limit: pageSize
  });
};
