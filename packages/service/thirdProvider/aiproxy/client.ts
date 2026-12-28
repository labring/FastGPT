import pLimit from 'p-limit';
import z from 'zod';
import { axiosWithoutSSRF } from '../../common/api/axios';
import { isAiproxyHttpNotFoundError, isAiproxyNotFoundError } from './error';
import { getAIProxyAdminConfig } from './config';
import {
  AIPROXY_BATCH_STATUS_CONCURRENCY,
  AIPROXY_LIST_PAGE_SIZE,
  AiproxyChannelListItemSchema,
  AiproxyChannelModelsSchema,
  MAX_AIPROXY_LIST_ALL_PAGES,
  type AddChannelData,
  type AiproxyChannel,
  type AiproxyChannelListItem,
  type AiproxyChannelModel,
  type AiproxyDashboardParams,
  type AiproxyDashboardPoint,
  type AiproxyEnvelope,
  type AiproxyGroupChannel,
  type AiproxyLogDetail,
  type AiproxyLogItem,
  type AiproxyLogSearchParams,
  type AiproxyLogSearchResult,
  type AiproxyTypeMetaItem,
  type BatchChannelStatusResult,
  type ChannelListParams,
  type ChannelListResult,
  type ChannelStatus,
  type UpdateChannelData
} from './type';

const buildChannelListUrl = (
  basePath: string,
  { page, perPage, search }: ChannelListParams = {},
  extraParams?: Record<string, string | undefined>
) => {
  const isSearch = Boolean(search && search.trim());
  const normalizedBasePath = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
  const path = isSearch ? `${normalizedBasePath}/search` : `${normalizedBasePath}/`;
  const params = new URLSearchParams();
  if (page) params.set('page', String(page));
  if (perPage) params.set('per_page', String(perPage));
  if (isSearch) params.set('keyword', search!.trim());
  if (extraParams) {
    Object.entries(extraParams).forEach(([k, v]) => {
      if (v !== undefined) params.set(k, v);
    });
  }
  const qs = params.toString();
  return `${path}${qs ? `?${qs}` : ''}`;
};

const normalizeListResult = <T>(data?: ChannelListResult<T>): ChannelListResult<T> => {
  if (!data || !Array.isArray(data.channels)) {
    return { channels: [], total: 0 };
  }
  return {
    channels: data.channels,
    total: data.total ?? data.channels.length
  };
};

const StrictChannelListPageSchema = z.looseObject({
  channels: z.array(AiproxyChannelListItemSchema).nullable().optional(),
  total: z.number().int().nonnegative()
});

/**
 * 严格校验完整拉取（`listAll`）的单页原始响应（以 `unknown` 入口经 Zod 收窄为 `AiproxyChannelListItem[]`）：
 * - 展示分页（`list`）继续走 `normalizeListResult` 容忍 `{ channels: null, total: 1 }` 空页降级；
 * - 清理确认与全量拉取严禁将缺失 `data`、缺失/非法 `total`、缺失/非数组 `channels`（非明确 `total: 0`）
 *   或缺少有效正整数 `id` / 字符串 `name` 的渠道项静默放行，确保返回类型与运行时校验完全一致。
 */
const parseStrictListResult = (raw: unknown): ChannelListResult<AiproxyChannelListItem> => {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid AIProxy channel list response: missing data payload');
  }
  const parsed = StrictChannelListPageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid AIProxy channel list response: ${parsed.error.message}`);
  }
  const { channels, total } = parsed.data;
  if (!Array.isArray(channels)) {
    if (total === 0) {
      return { channels: [], total: 0 };
    }
    throw new Error('Invalid AIProxy channel list response: channels array is missing');
  }
  return { channels, total };
};

const toQueryString = (params: Record<string, string | number | boolean | undefined>): string => {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== '') query.set(key, String(value));
  });
  const queryString = query.toString();
  return queryString ? `?${queryString}` : '';
};

/**
 * 统一的 AI Proxy HTTP 客户端（基础设施防腐层）
 *
 * 封装与 labring/aiproxy 服务的低级网络通信，
 * 隔离底层的 REST 路由、Token 注入、SSRF 防御与 Envelope 解包。
 */
export class AIProxyClient {
  private readonly getConfig: () => { baseUrl: string; token: string };

  constructor(configGetter: () => { baseUrl: string; token: string } = getAIProxyAdminConfig) {
    this.getConfig = configGetter;
  }

  private async request<T>(
    method: 'get' | 'post' | 'put' | 'delete',
    url: string,
    body?: unknown
  ): Promise<T> {
    const { baseUrl, token } = this.getConfig();

    const res = await axiosWithoutSSRF({
      method,
      url: `${baseUrl}${url}`,
      data: body,
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000
    });

    const envelope = res.data as AiproxyEnvelope<T>;
    if (envelope.success === false) {
      throw new Error(envelope.message || 'aiproxy request failed');
    }
    return envelope.data as T;
  }

  public get<T>(url: string) {
    return this.request<T>('get', url);
  }

  public post<T>(url: string, body?: unknown) {
    return this.request<T>('post', url, body);
  }

  public put<T>(url: string, body?: unknown) {
    return this.request<T>('put', url, body);
  }

  public del<T>(url: string) {
    return this.request<T>('delete', url);
  }

  /* ═══ Shared Operation Factories ═══ */

  private createChannelOperations<T extends AiproxyChannel | AiproxyGroupChannel>(
    basePath: string,
    options?: { fallbackEmptyOnNotFound?: boolean }
  ) {
    const list = async (params: ChannelListParams = {}): Promise<ChannelListResult<T>> => {
      try {
        return normalizeListResult(
          await this.get<ChannelListResult<T>>(buildChannelListUrl(`${basePath}/channels`, params))
        );
      } catch (error) {
        if (options?.fallbackEmptyOnNotFound && isAiproxyNotFoundError(error)) {
          return { channels: [], total: 0 };
        }
        throw error;
      }
    };

    const listAll = async (
      params: Pick<ChannelListParams, 'search'> = {}
    ): Promise<AiproxyChannelListItem[]> => {
      const all: AiproxyChannelListItem[] = [];
      const seenIds = new Set<number>();
      let page = 1;
      let knownTotal: number | undefined;
      for (;;) {
        let pageResult: ChannelListResult<AiproxyChannelListItem>;
        try {
          pageResult = parseStrictListResult(
            await this.get<unknown>(
              buildChannelListUrl(`${basePath}/channels`, {
                ...params,
                page,
                perPage: AIPROXY_LIST_PAGE_SIZE
              })
            )
          );
        } catch (error) {
          // 严格全量拉取仅将真实 HTTP 404 视为不存在空分组，绝不把 HTTP 500（即使含 record not found）误判为空列表。
          if (isAiproxyHttpNotFoundError(error)) {
            if (page === 1 && options?.fallbackEmptyOnNotFound) {
              return [];
            }
            if (page > 1) {
              throw new Error(
                `AIProxy channel list pagination interrupted at page ${page} (${all.length}/${knownTotal ?? 'unknown'})`,
                { cause: error }
              );
            }
          }
          throw error;
        }
        const { channels, total } = pageResult;
        if (knownTotal !== undefined && total < knownTotal) {
          throw new Error(
            `Invalid AIProxy channel list response: inconsistent total count across pages (${total} < ${knownTotal})`
          );
        }
        knownTotal = knownTotal === undefined ? total : Math.max(knownTotal, total);
        for (const channel of channels) {
          if (seenIds.has(channel.id)) {
            throw new Error(
              `Invalid AIProxy channel list response: duplicate channel id ${channel.id} across pages`
            );
          }
          seenIds.add(channel.id);
          all.push(channel);
        }
        if (all.length > total) {
          throw new Error(
            `Invalid AIProxy channel list response: inconsistent total count across pages (${all.length} > ${total})`
          );
        }
        if (all.length >= knownTotal) break;
        if (channels.length === 0) {
          throw new Error(
            `Invalid AIProxy channel list response: empty page before reaching total (${all.length}/${knownTotal})`
          );
        }
        if (page >= MAX_AIPROXY_LIST_ALL_PAGES) {
          throw new Error(
            `AIProxy channel list exceeded maximum page limit (${MAX_AIPROXY_LIST_ALL_PAGES})`
          );
        }
        page += 1;
      }
      return all;
    };

    return {
      list,
      listAll,
      get: (id: number): Promise<T> => this.get<T>(`${basePath}/channel/${id}`),
      getModelCatalog: async (id: number): Promise<AiproxyChannelModel[]> =>
        AiproxyChannelModelsSchema.parse(
          await this.get<unknown>(`${basePath}/channel/${id}/models`)
        ),
      /** 上游旧版创建返回空 data；在同一分组内分页精确查名补齐资源 ID，协议差异不泄露到 UI。 */
      create: async (data: AddChannelData): Promise<{ id: number }> => {
        const result = await this.post<{ id: number } | null>(`${basePath}/channel/`, data);
        if (result && Number.isInteger(result.id) && result.id > 0) return { id: result.id };
        const matches = (await listAll({ search: data.name.trim() })).filter(
          (channel) => channel.name.trim() === data.name.trim()
        );
        if (matches.length !== 1) {
          throw new Error('Channel was created but its ID could not be resolved uniquely');
        }
        return { id: matches[0].id };
      },
      update: (id: number, data: UpdateChannelData): Promise<void> =>
        this.put<void>(`${basePath}/channel/${id}`, data),
      delete: (id: number): Promise<void> => this.del<void>(`${basePath}/channel/${id}`),
      batchDelete: async (ids: number[]): Promise<void> => {
        if (ids.length === 0) return;
        await this.post<void>(`${basePath}/channels/batch_delete`, ids);
      },
      updateStatus: (id: number, status: ChannelStatus): Promise<void> =>
        this.post<void>(`${basePath}/channel/${id}/status`, { status }),
      batchUpdateStatus: async (
        ids: number[],
        status: ChannelStatus
      ): Promise<BatchChannelStatusResult> => {
        const uniqueIds = Array.from(new Set(ids));
        if (uniqueIds.length === 0) return { succeededIds: [], failures: [] };
        const limit = pLimit(AIPROXY_BATCH_STATUS_CONCURRENCY);
        const settled = await Promise.allSettled(
          uniqueIds.map((id) =>
            limit(() => this.post<void>(`${basePath}/channel/${id}/status`, { status }))
          )
        );
        const succeededIds: number[] = [];
        const failures: BatchChannelStatusResult['failures'] = [];
        settled.forEach((result, index) => {
          const id = uniqueIds[index];
          if (result.status === 'fulfilled') {
            succeededIds.push(id);
          } else {
            failures.push({ id, error: result.reason });
          }
        });
        return { succeededIds, failures };
      },
      test: (id: number, model: string): Promise<void> =>
        this.get<void>(`${basePath}/channel/${id}/test/${encodeURIComponent(model)}`)
    };
  }

  private createLogOperations(basePath: string) {
    return {
      search: async (params: AiproxyLogSearchParams = {}): Promise<AiproxyLogSearchResult> => {
        const query = toQueryString({
          result_only: true,
          request_id: params.requestId,
          channel: params.channelId,
          model_name: params.modelName,
          code_type: params.codeType,
          start_timestamp: params.startTimestamp,
          end_timestamp: params.endTimestamp,
          p: params.pageNum ?? 1,
          per_page: params.pageSize
        });
        const result = await this.get<{ logs?: AiproxyLogItem[]; total?: number }>(
          `${basePath}/search${query}`
        );
        return {
          list: (result.logs ?? []).map((item) => ({
            ...item,
            channel: item.channel ?? item.group_channel_id ?? 0
          })),
          total: result.total ?? 0
        };
      },
      detail: (id: number): Promise<AiproxyLogDetail> => {
        return this.get<AiproxyLogDetail>(`${basePath}/detail/${id}`);
      }
    };
  }

  private createDashboardOperations(
    urlGetter: (query: string) => string,
    options?: { isGroup?: boolean }
  ) {
    return {
      get: async (params: AiproxyDashboardParams = {}): Promise<AiproxyDashboardPoint[]> => {
        const query = toQueryString({
          ...(options?.isGroup
            ? { group_channel: params.channelId }
            : { channel: params.channelId }),
          model: params.model,
          start_timestamp: params.startTimestamp,
          end_timestamp: params.endTimestamp,
          timezone: params.timezone,
          timespan: params.timespan
        });
        const result = await this.get<AiproxyDashboardPoint[]>(urlGetter(query));
        return (result ?? []).map((point) => ({
          ...point,
          summary: (point.summary ?? []).map((item) => ({
            ...item,
            channel_id: item.channel_id ?? item.group_channel_id ?? 0,
            max_rpm: item.max_rpm ?? 0,
            max_tpm: item.max_tpm ?? 0,
            // 旧版监控响应没有缓存数量时保持普通输入计价。
            cached_tokens: item.cached_tokens ?? 0,
            cache_creation_tokens: item.cache_creation_tokens ?? 0,
            cache_hit_count: item.cache_hit_count ?? 0
          }))
        }));
      }
    };
  }

  /* ═══ System Scope Operations ═══ */

  public readonly system = {
    channels: this.createChannelOperations<AiproxyChannel>('/api'),
    logs: this.createLogOperations('/api/logs'),
    dashboard: this.createDashboardOperations((query) => `/api/dashboardv2/${query}`)
  };

  /* ═══ Group Scope Operations ═══ */

  public group(groupId: string) {
    const encodedGroupId = encodeURIComponent(groupId);
    const basePath = `/api/group/${encodedGroupId}`;

    return {
      channels: this.createChannelOperations<AiproxyGroupChannel>(basePath, {
        fallbackEmptyOnNotFound: true
      }),
      logs: this.createLogOperations(`/api/log/${encodedGroupId}/group_channel`),
      dashboard: this.createDashboardOperations(
        (query) => `${basePath}/channel-dashboardv2${query}`,
        { isGroup: true }
      )
    };
  }

  /* ═══ Provider Type Metas ═══ */

  public getTypeMetas(): Promise<Record<number, AiproxyTypeMetaItem>> {
    return this.get<Record<number, AiproxyTypeMetaItem>>('/api/channels/type_metas');
  }
}

/** 默认的 AI Proxy 客户端单例 */
export const aiProxyClient = new AIProxyClient();
