import { GET } from '@/web/admin/common/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import type { DatasetIndexScale } from '@fastgpt/global/common/opsPerf/constants';
import {
  DatasetIndexScaleReadSchema,
  DatasetSearchModeReadSchema,
  OpsPerfErrorCodeReadSchema,
  OpsPerfEventReasonReadSchema,
  OpsPerfEventStatusReadSchema,
  SearchEngineMetricReadSchema
} from '@fastgpt/global/common/opsPerf/type';
import {
  DatasetSearchStageGroupReadSchema,
  OpsPerfTrendGranularityReadSchema,
  type DatasetSearchIndexScaleStat,
  type DatasetSearchPerfEventItem,
  type GetDatasetSearchPerfEventsQuery,
  type GetDatasetSearchPerfEventsResponse,
  type GetDatasetSearchPerfQuery,
  type GetDatasetSearchPerfResponse
} from '@fastgpt/global/openapi/admin/ops/performance';

/** 识别商业版总览接口是否返回完整结构，过滤 silentDegrade404 降级产生的 `{ total: 0, list: [] }`。 */
const isValidDatasetSearchPerfOverview = (
  value: unknown
): value is GetDatasetSearchPerfResponse => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<GetDatasetSearchPerfResponse>;
  return Boolean(
    candidate.meta &&
    typeof candidate.meta.bucketGranularity === 'string' &&
    candidate.summary &&
    typeof candidate.summary.totalCount === 'number' &&
    Array.isArray(candidate.trend) &&
    Array.isArray(candidate.stageStats)
  );
};

/** 归一化索引规模统计列表；跨版本多个未知规模同时折为 `'unknown'` 时按调用量折叠，避免 React key 冲突与重复柱条。 */
const normalizeIndexScaleStats = (
  rows: readonly DatasetSearchIndexScaleStat[]
): DatasetSearchIndexScaleStat[] => {
  const merged = new Map<DatasetIndexScale, DatasetSearchIndexScaleStat>();
  for (const row of rows) {
    const scale = DatasetIndexScaleReadSchema.parse(row.scale);
    const existing = merged.get(scale);
    if (!existing) {
      merged.set(scale, scale === row.scale ? row : { ...row, scale });
      continue;
    }

    const totalCount = existing.count + row.count;
    const weightedAvg = (a: number, b: number) =>
      totalCount > 0 ? (a * existing.count + b * row.count) / totalCount : 0;
    const pgHnswRate =
      existing.pgHnswRate !== null && row.pgHnswRate !== null
        ? totalCount > 0
          ? (existing.pgHnswRate * existing.count + row.pgHnswRate * row.count) / totalCount
          : existing.pgHnswRate
        : (existing.pgHnswRate ?? row.pgHnswRate);

    merged.set(scale, {
      scale,
      count: totalCount,
      ratio: Math.min(1, existing.ratio + row.ratio),
      avgMs: weightedAvg(existing.avgMs, row.avgMs),
      p50Ms: Math.max(existing.p50Ms, row.p50Ms),
      p95Ms: Math.max(existing.p95Ms, row.p95Ms),
      p99Ms: Math.max(existing.p99Ms, row.p99Ms),
      errorRate: Math.min(1, weightedAvg(existing.errorRate, row.errorRate)),
      pgHnswRate
    });
  }
  return Array.from(merged.values());
};

const normalizePerfOverview = (
  data: GetDatasetSearchPerfResponse
): GetDatasetSearchPerfResponse => ({
  ...data,
  meta: {
    ...data.meta,
    searchEngine: SearchEngineMetricReadSchema.parse(data.meta.searchEngine),
    bucketGranularity: OpsPerfTrendGranularityReadSchema.parse(data.meta.bucketGranularity)
  },
  stageStats: data.stageStats.map((stage) => ({
    ...stage,
    group: DatasetSearchStageGroupReadSchema.parse(stage.group)
  })),
  ...(Array.isArray(data.indexScaleStats)
    ? { indexScaleStats: normalizeIndexScaleStats(data.indexScaleStats) }
    : {})
});

const normalizePerfEventItem = (item: DatasetSearchPerfEventItem): DatasetSearchPerfEventItem => {
  const { errorCode: rawErrorCode, ...rest } = item;
  const errorCode = OpsPerfErrorCodeReadSchema.parse(rawErrorCode);
  return {
    ...rest,
    reason: OpsPerfEventReasonReadSchema.parse(item.reason),
    status: OpsPerfEventStatusReadSchema.parse(item.status),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(item.dims
      ? {
          dims: {
            ...item.dims,
            searchMode: DatasetSearchModeReadSchema.parse(item.dims.searchMode),
            indexScale: DatasetIndexScaleReadSchema.parse(item.dims.indexScale),
            searchEngine: SearchEngineMetricReadSchema.parse(item.dims.searchEngine)
          }
        }
      : {})
  };
};

/** 获取知识库搜索性能聚合总览（走 /proApi 代理到 pro/admin）；商业版未配置或滚动升级 404 时返回 undefined。 */
export const getDatasetSearchPerfOverview = async (
  params: Partial<GetDatasetSearchPerfQuery>
): Promise<GetDatasetSearchPerfResponse | undefined> => {
  const data = await GET<GetDatasetSearchPerfResponse>({
    url: '/proApi/admin/ops/performance/datasetSearch',
    params
  });
  return isValidDatasetSearchPerfOverview(data) ? normalizePerfOverview(data) : undefined;
};

/** 分页获取知识库搜索单点排查记录（走 /proApi 代理到 pro/admin）。 */
export const getDatasetSearchPerfEvents = async (
  params: Partial<GetDatasetSearchPerfEventsQuery>
): Promise<GetDatasetSearchPerfEventsResponse> => {
  const data = await GET<GetDatasetSearchPerfEventsResponse>({
    url: '/proApi/admin/ops/performance/datasetSearch/events',
    params
  });
  if (data && Array.isArray(data.list) && typeof data.total === 'number') {
    return normalizeListResponse(data, normalizePerfEventItem);
  }
  return { total: 0, list: [] };
};
