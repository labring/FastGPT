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

/**
 * 前端索引规模分桶展示项：
 * - `filterable === false` 表示该分组包含由跨版本未来规模降级而来的数据，仅展示、禁止联动 `indexScale=unknown` 以免漏查；
 * - 多组在客户端折叠为 `'unknown'` 时因缺少原始直方图与 PG 路由计数，`p50Ms`/`p95Ms`/`p99Ms` 与 `pgHnswRate` 显式置 `null`。
 */
export type DatasetSearchIndexScaleStatItem = Omit<
  DatasetSearchIndexScaleStat,
  'p50Ms' | 'p95Ms' | 'p99Ms'
> & {
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  filterable?: boolean;
};

export type DatasetSearchPerfOverviewResponse = Omit<
  GetDatasetSearchPerfResponse,
  'indexScaleStats'
> & {
  indexScaleStats: DatasetSearchIndexScaleStatItem[];
};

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

/**
 * 归一化索引规模统计列表：
 * - 单条已知规模或原生 `'unknown'` 保持原样并允许点击联动；
 * - 包含跨版本降级未知规模的分组标记 `filterable: false` 禁止误发 `indexScale=unknown`；
 * - 多个分桶折叠为 `'unknown'` 时仅合并可精确推导的计数/占比/均耗/失败率，无法还原的分位数与 HNSW 命中率置 `null`。
 */
const normalizeIndexScaleStats = (
  rows: readonly DatasetSearchIndexScaleStat[]
): DatasetSearchIndexScaleStatItem[] => {
  const merged = new Map<DatasetIndexScale, DatasetSearchIndexScaleStatItem>();
  for (const row of rows) {
    const scale = DatasetIndexScaleReadSchema.parse(row.scale);
    const isNativeScale = scale === row.scale;
    const existing = merged.get(scale);
    if (!existing) {
      merged.set(scale, isNativeScale ? row : { ...row, scale, filterable: false });
      continue;
    }

    const totalCount = existing.count + row.count;
    const weightedAvg = (a: number, b: number) =>
      totalCount > 0 ? (a * existing.count + b * row.count) / totalCount : 0;
    const filterable = existing.filterable !== false && isNativeScale;

    merged.set(scale, {
      scale,
      count: totalCount,
      ratio: Math.min(1, existing.ratio + row.ratio),
      avgMs: weightedAvg(existing.avgMs, row.avgMs),
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      errorRate: Math.min(1, weightedAvg(existing.errorRate, row.errorRate)),
      pgHnswRate: null,
      ...(filterable ? {} : { filterable: false })
    });
  }
  return Array.from(merged.values());
};

const normalizePerfOverview = (
  data: GetDatasetSearchPerfResponse
): DatasetSearchPerfOverviewResponse => ({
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
): Promise<DatasetSearchPerfOverviewResponse | undefined> => {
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
