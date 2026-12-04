import type { SystemPluginToolTagType } from '@fastgpt/global/core/plugin/type';
import {
  DeleteMarketplacePkgResponseSchema,
  GetMarketplaceToolTagsResponseSchema,
  type DeleteMarketplacePkgResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import {
  AdminPluginDetailResponseSchema,
  AdminPluginsListResponseSchema,
  AdminRefreshResponseSchema,
  type AdminPluginDetailResponse,
  type AdminPluginType,
  type AdminPluginsListResponse,
  type AdminRefreshResponse
} from '@/global/admin/type';
import z from 'zod';

const ApiEnvelopeSchema = z.object({
  code: z.number().optional(),
  data: z.unknown().optional(),
  message: z.string().optional()
});

export class AdminApiError extends Error {
  readonly status: number;

  constructor({ status, message }: { status: number; message: string }) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
  }
}

export const buildAdminApiUrl = ({ basePath = '', path }: { basePath?: string; path: string }) => {
  const normalizedBase = basePath.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
};

const requestAdminJson = async <T>({
  url,
  token,
  method = 'GET',
  body,
  signal,
  schema
}: {
  url: string;
  token?: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  signal?: AbortSignal;
  schema: z.ZodType<T>;
}): Promise<T> => {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal
  });

  const rawJson: unknown = await response.json().catch(() => null);
  const envelope = ApiEnvelopeSchema.safeParse(rawJson);

  if (!response.ok || (envelope.success && envelope.data.code && envelope.data.code >= 400)) {
    const status = envelope.success && envelope.data.code ? envelope.data.code : response.status;
    const message =
      (envelope.success && envelope.data.message) ||
      (status === 401 ? 'Unauthorized' : `Request failed (${status})`);
    throw new AdminApiError({ status, message });
  }

  const data = envelope.success ? envelope.data.data : rawJson;
  return schema.parse(data);
};

export const fetchAdminPlugins = async ({
  token,
  basePath,
  signal
}: {
  token: string;
  basePath?: string;
  signal?: AbortSignal;
}): Promise<AdminPluginsListResponse> =>
  requestAdminJson({
    url: buildAdminApiUrl({ basePath, path: '/api/admin/plugins' }),
    token,
    signal,
    schema: AdminPluginsListResponseSchema
  });

export const fetchAdminPluginDetail = async ({
  token,
  basePath,
  pluginId,
  type,
  version,
  signal
}: {
  token: string;
  basePath?: string;
  pluginId: string;
  type: AdminPluginType;
  version?: string;
  signal?: AbortSignal;
}): Promise<AdminPluginDetailResponse> => {
  const params = new URLSearchParams({ pluginId, type });
  if (version) {
    params.set('version', version);
  }

  return requestAdminJson({
    url: buildAdminApiUrl({ basePath, path: `/api/admin/plugin/detail?${params.toString()}` }),
    token,
    signal,
    schema: AdminPluginDetailResponseSchema
  });
};

export const deleteAdminPluginVersion = async ({
  token,
  basePath,
  pluginId,
  version,
  source,
  type
}: {
  token: string;
  basePath?: string;
  pluginId: string;
  version: string;
  source: string;
  type: AdminPluginType;
}): Promise<DeleteMarketplacePkgResponseType> =>
  requestAdminJson({
    url: buildAdminApiUrl({ basePath, path: '/api/admin/pkg/delete' }),
    token,
    method: 'POST',
    body: {
      pluginId,
      version,
      source,
      type
    },
    schema: DeleteMarketplacePkgResponseSchema
  });

export const refreshAdminCache = async ({
  token,
  basePath
}: {
  token: string;
  basePath?: string;
}): Promise<AdminRefreshResponse> =>
  requestAdminJson({
    url: buildAdminApiUrl({ basePath, path: '/api/admin/refresh' }),
    token,
    method: 'POST',
    schema: AdminRefreshResponseSchema
  });

export const fetchAdminToolTags = async ({
  basePath
}: {
  basePath?: string;
} = {}): Promise<SystemPluginToolTagType[]> =>
  requestAdminJson({
    url: buildAdminApiUrl({ basePath, path: '/api/tool/tags' }),
    schema: GetMarketplaceToolTagsResponseSchema
  });
