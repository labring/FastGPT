import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetSynonymLimits } from '@fastgpt/global/core/dataset/synonym';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import type {
  ActivateDatasetSynonymVersionWriteInput,
  CreateDatasetSynonymWriteInput,
  DatasetSynonymDeleteScope,
  DatasetSynonymDomainDTO,
  DatasetSynonymRepository,
  DisableDatasetSynonymVersionWriteInput
} from '@fastgpt/dal/db/repos/datasetSynonym/repo.type';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import type {
  CreateDatasetSynonymMappingWriteInput,
  DatasetSynonymMappingDomainDTO,
  DatasetSynonymMappingRepository
} from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ApiHttpError } from '../../../common/http/apiError';
import { serviceEnv } from '../../../env';
import {
  buildSynonymMatcher,
  type DatasetSynonymMatcher,
  type DatasetSynonymMatcherMapping
} from './utils';

export type DatasetSynonymServiceDeps = {
  synonymRepo?: DatasetSynonymRepository;
  mappingRepo?: DatasetSynonymMappingRepository;
};

/** 知识库同义词领域服务（通过构造函数一次性注入双仓储代理，隔离持久化方言与生命周期）。 */
export class DatasetSynonymService {
  private readonly synonymRepo: DatasetSynonymRepository;
  private readonly mappingRepo: DatasetSynonymMappingRepository;

  constructor(deps: DatasetSynonymServiceDeps = {}) {
    this.synonymRepo = deps.synonymRepo ?? injectRepo(DatasetSynonymRepoToken);
    this.mappingRepo = deps.mappingRepo ?? injectRepo(DatasetSynonymMappingRepoToken);
  }

  getConfigById(params: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    return this.synonymRepo.findById(params);
  }

  getConfig(params: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    return this.synonymRepo.findByTeamAndDataset(params);
  }

  createConfig(params: {
    data: CreateDatasetSynonymWriteInput;
    tx?: DbSession;
  }): Promise<DatasetSynonymDomainDTO> {
    return this.synonymRepo.create(params);
  }

  activateVersion(params: {
    data: ActivateDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.synonymRepo.activateVersion(params);
  }

  disableVersion(params: {
    data: DisableDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.synonymRepo.disableVersion(params);
  }

  pullEmptyVersions(params: {
    id: string;
    teamId: string;
    datasetId: string;
    expectedVersion: number;
    versions: readonly number[];
    tx?: DbSession;
  }): Promise<boolean> {
    return this.synonymRepo.pullEmptyVersions(params);
  }

  getMappings(params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymMappingDomainDTO[]> {
    return this.mappingRepo.listByVersion(params);
  }

  searchMappings(params: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    search?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: DatasetSynonymMappingDomainDTO[] }> {
    return this.mappingRepo.searchPage(params);
  }

  countMappings(params: {
    teamId: string;
    datasetId: string;
    fileVersion?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    return this.mappingRepo.count(params);
  }

  createMappings(params: {
    items: readonly CreateDatasetSynonymMappingWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    return this.mappingRepo.createMany(params);
  }

  deleteMappingsBelowVersion(params: {
    teamId: string;
    datasetId: string;
    beforeVersion: number;
    tx?: DbSession;
  }): Promise<number> {
    return this.mappingRepo.deleteBelowVersion(params);
  }

  async deleteByDatasets(
    params: DatasetSynonymDeleteScope & { tx?: DbSession }
  ): Promise<{ deletedConfigs: number; deletedMappings: number }> {
    const deletedMappings = await this.mappingRepo.deleteByDatasets(params);
    const deletedConfigs = await this.synonymRepo.deleteByDatasets(params);
    return { deletedConfigs, deletedMappings };
  }
}

export const datasetSynonymService = new DatasetSynonymService();

type DatasetSynonymMatcherSnapshot = DatasetSynonymMatcher & { hasMappings: boolean };

const matcherCacheMaxWeight = DatasetSynonymLimits.maxTotalTermCodePoints * 2;
const matcherCache = new Map<string, { matcher: DatasetSynonymMatcherSnapshot; weight: number }>();
let matcherCacheWeight = 0;
const transformConfigCacheTtl = 5000;
const transformConfigCacheMaxSize = 1000;
const transformConfigCache = new Map<
  string,
  { expiresAt: number; promise: Promise<DatasetSynonymDomainDTO | null> }
>();

/**
 * 判断服务端是否启用知识库同义词能力，默认关闭。
 * 同义词开关暂时留在 ENV（DATASET_SYNONYM_ENABLED），不从实例配置读取。
 */
export const isDatasetSynonymEnabled = () => serviceEnv.DATASET_SYNONYM_ENABLED;

/** 阻止关闭状态下的同义词管理操作进入解析、鉴权和数据访问链路。 */
export const assertDatasetSynonymEnabled = () => {
  if (!isDatasetSynonymEnabled()) {
    throw new ApiHttpError(403, '知识库同义词功能未启用');
  }
};

/** 规范化 24 位 hex 大小写，防止大小写不同的实体 ID 命中或遗漏同一知识库的本地缓存。 */
const getConfigCacheKey = ({ teamId, datasetId }: { teamId: string; datasetId: string }) =>
  `${normalizeEntityId(teamId)}:${normalizeEntityId(datasetId)}`;

const getMatcherCacheKey = ({
  teamId,
  datasetId,
  fileVersion
}: {
  teamId: string;
  datasetId: string;
  fileVersion: number;
}) => `${getConfigCacheKey({ teamId, datasetId })}:${fileVersion}`;

/**
 * 合并短时间内同一知识库的配置读取，包括未配置结果。
 * 检索装饰和差量重建用它判断历史空词表版本。
 */
export const getCachedDatasetSynonymConfig = ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}) => {
  const cacheKey = getConfigCacheKey({ teamId, datasetId });
  const cached = transformConfigCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;

  const promise = datasetSynonymService.getConfig({ teamId, datasetId }).catch((error) => {
    if (transformConfigCache.get(cacheKey)?.promise === promise) {
      transformConfigCache.delete(cacheKey);
    }
    throw error;
  });
  transformConfigCache.delete(cacheKey);
  transformConfigCache.set(cacheKey, {
    expiresAt: Date.now() + transformConfigCacheTtl,
    promise
  });

  while (transformConfigCache.size > transformConfigCacheMaxSize) {
    const oldestKey = transformConfigCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    transformConfigCache.delete(oldestKey);
  }

  return promise;
};

const toMatcherMapping = (
  mapping: DatasetSynonymMappingDomainDTO
): DatasetSynonymMatcherMapping => ({
  logicalMappingId: mapping.logicalMappingId,
  datasetId: mapping.datasetId,
  fileVersion: mapping.fileVersion,
  standardizedTerm: mapping.standardizedTerm,
  normalizedStandardizedTerm: mapping.normalizedStandardizedTerm,
  synonymTerms: mapping.synonymTerms,
  normalizedSynonymTerms: mapping.normalizedSynonymTerms
});

/**
 * 获取版本隔离的 matcher。缓存 key 包含归一化后的团队、知识库和文件版本，版本切换不会
 * 原地修改已有 matcher，也不会把一个租户的词表暴露给另一个租户。
 */
export const getDatasetSynonymMatcher = async ({
  teamId,
  datasetId,
  fileVersion
}: {
  teamId: string;
  datasetId: string;
  fileVersion: number;
}): Promise<DatasetSynonymMatcherSnapshot> => {
  const cacheKey = getMatcherCacheKey({ teamId, datasetId, fileVersion });
  const cached = matcherCache.get(cacheKey);
  if (cached) {
    matcherCache.delete(cacheKey);
    matcherCache.set(cacheKey, cached);
    return cached.matcher;
  }

  const mappings =
    fileVersion <= 0
      ? []
      : await datasetSynonymService.getMappings({ teamId, datasetId, fileVersion });
  const matcher = {
    ...buildSynonymMatcher(mappings.map(toMatcherMapping)),
    // 空版本可能是禁用词表，也可能已被旧代码清理；历史比较不能将它视为可靠快照。
    hasMappings: mappings.length > 0
  };
  const weight = mappings.reduce(
    (sum, mapping) =>
      sum +
      Array.from(mapping.normalizedStandardizedTerm).length +
      mapping.normalizedSynonymTerms.reduce(
        (termSum, term) => termSum + Array.from(term).length,
        0
      ),
    0
  );
  matcherCacheWeight -= matcherCache.get(cacheKey)?.weight ?? 0;
  matcherCache.set(cacheKey, { matcher, weight });
  matcherCacheWeight += weight;

  while (matcherCacheWeight > matcherCacheMaxWeight && matcherCache.size > 1) {
    const oldestKey = matcherCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = matcherCache.get(oldestKey);
    matcherCache.delete(oldestKey);
    matcherCacheWeight -= oldest?.weight ?? 0;
  }

  return matcher;
};

/** 清理一个知识库的全部版本 matcher 与短时配置缓存，用于删除知识库和回收旧版本。 */
export const invalidateDatasetSynonymMatcherCache = ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}) => {
  const configKey = getConfigCacheKey({ teamId, datasetId });
  const prefix = `${configKey}:`;
  transformConfigCache.delete(configKey);
  for (const key of matcherCache.keys()) {
    if (!key.startsWith(prefix)) continue;
    matcherCacheWeight -= matcherCache.get(key)?.weight ?? 0;
    matcherCache.delete(key);
  }
};

/** 返回当前已生效的 matcher；配置更新后立即用于查询和新写入。 */
export const getDatasetSynonymRuntimeConfig = async ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}) => {
  if (!serviceEnv.DATASET_SYNONYM_ENABLED) return null;

  const config = await datasetSynonymService.getConfig({ teamId, datasetId });
  if (!config) return null;

  const activeMatcher = config.enabled
    ? await getDatasetSynonymMatcher({ teamId, datasetId, fileVersion: config.version })
    : undefined;

  return {
    config,
    active: activeMatcher ? { version: config.version, matcher: activeMatcher } : undefined
  };
};

/**
 * 获取数据写入使用的文本转换上下文。原始数据保持不变，转换仅用于 embedding 输入。
 */
export const getDatasetSynonymTransformContext = async ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}) => {
  if (!serviceEnv.DATASET_SYNONYM_ENABLED) {
    return {
      version: 0,
      transformText: (text: string) => text,
      isCurrent: async () => true
    };
  }

  // 保存词表的 API 与执行重建的 Worker 可能在不同进程，写入快照以数据库为准。
  const config = await datasetSynonymService.getConfig({ teamId, datasetId });
  const matcher = config?.enabled
    ? await getDatasetSynonymMatcher({
        teamId,
        datasetId,
        fileVersion: config.version
      })
    : undefined;
  return {
    version: config?.version ?? 0,
    transformText: (text: string) => matcher?.transform(text).transformedText ?? text,
    /** 无配置和禁用状态同样参与快照校验，防止 embedding 期间启用新配置。 */
    isCurrent: async (tx?: DbSession) => {
      const current = await datasetSynonymService.getConfig({ teamId, datasetId, tx });
      if (!config) return current === null;
      return current?.enabled === config.enabled && current.version === config.version;
    }
  };
};
