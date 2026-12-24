import z from 'zod';
import type { ToolListBody } from '@/pages/api/tool/list';
import {
  GetMarketplaceDownloadUrlResponseSchema,
  GetMarketplaceToolTagsResponseSchema,
  GetMarketplaceToolVersionsResponseSchema,
  MARKETPLACE_PLUGIN_VERSION_HEADER,
  MarketplaceToolDetailSchema,
  MarketplaceToolsResponseSchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';

const buildMarketplaceHeaders = (pluginVersion?: string) => ({
  [MARKETPLACE_PLUGIN_VERSION_HEADER]: pluginVersion?.trim() || '*'
});

const ApiEnvelopeSchema = z.object({
  code: z.number(),
  data: z.unknown().optional(),
  message: z.string().optional()
});

const requestMarketplaceApi = async <T>({
  url,
  init,
  schema
}: {
  url: string;
  init: RequestInit;
  schema: z.ZodType<T>;
}): Promise<T> => {
  const response = await fetch(url, init);
  const rawJson: unknown = await response.json().catch(() => null);
  const envelope = ApiEnvelopeSchema.safeParse(rawJson);

  if (response.ok === false || (envelope.success && envelope.data.code >= 400)) {
    const status = envelope.success ? envelope.data.code : response.status;
    const message =
      (envelope.success && envelope.data.message) || `Request failed (${status || 'unknown'})`;
    throw new Error(message);
  }

  if (!envelope.success) {
    throw new Error('Invalid marketplace API response');
  }

  return schema.parse(envelope.data.data);
};

export const getMarketplaceTools = async (body: ToolListBody, pluginVersion?: string) =>
  requestMarketplaceApi({
    url: 'api/tool/list',
    init: {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        ...buildMarketplaceHeaders(pluginVersion)
      }
    },
    schema: MarketplaceToolsResponseSchema
  });

export const getMarketplaceToolDetail = async ({
  toolId,
  version,
  type,
  pluginVersion
}: {
  toolId: string;
  version?: string;
  type?: 'tool' | 'moderation';
  pluginVersion?: string;
}) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  return requestMarketplaceApi({
    url: `api/tool/detail?${params.toString()}`,
    init: {
      method: 'GET',
      headers: buildMarketplaceHeaders(pluginVersion)
    },
    schema: MarketplaceToolDetailSchema
  });
};

export const getMarketplaceToolVersions = async ({
  toolId,
  type,
  pluginVersion
}: {
  toolId?: string;
  type?: 'tool' | 'moderation';
  pluginVersion?: string;
} = {}) => {
  const params = new URLSearchParams();
  if (toolId) {
    params.set('toolId', toolId);
  }
  if (type) {
    params.set('type', type);
  }
  const queryString = params.toString();

  return requestMarketplaceApi({
    url: `api/tool/versions${queryString ? `?${queryString}` : ''}`,
    init: {
      method: 'GET',
      headers: buildMarketplaceHeaders(pluginVersion)
    },
    schema: GetMarketplaceToolVersionsResponseSchema
  });
};

export const getToolTags = async () =>
  requestMarketplaceApi({
    url: 'api/tool/tags',
    init: {
      method: 'GET',
      headers: buildMarketplaceHeaders('*')
    },
    schema: GetMarketplaceToolTagsResponseSchema
  });

export const getDownloadURL = async ({
  toolId,
  version,
  type,
  pluginVersion
}: {
  toolId: string;
  version?: string;
  type?: 'tool' | 'moderation';
  pluginVersion?: string;
}) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  return requestMarketplaceApi({
    url: `api/tool/getDownloadUrl?${params.toString()}`,
    init: {
      method: 'GET',
      headers: buildMarketplaceHeaders(pluginVersion)
    },
    schema: GetMarketplaceDownloadUrlResponseSchema
  });
};
