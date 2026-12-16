import type { ToolListBody } from '@/pages/api/tool/list';
import type { ToolDetailResponse } from '@/pages/api/tool/detail';
import type { SystemPluginToolTagType } from '@fastgpt/global/core/plugin/type';
import {
  MARKETPLACE_PLUGIN_VERSION_HEADER,
  type GetMarketplaceToolVersionsResponseType,
  type MarketplaceToolsResponseType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';

const PUBLIC_MARKETPLACE_HEADERS = {
  [MARKETPLACE_PLUGIN_VERSION_HEADER]: '*'
};

export const getMarketplaceTools = async (body: ToolListBody) => {
  const res = await fetch('api/tool/list', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      ...PUBLIC_MARKETPLACE_HEADERS
    }
  }).then((res) => res.json());
  return res.data as MarketplaceToolsResponseType;
};

export const getMarketplaceToolDetail = async ({
  toolId,
  version,
  type
}: {
  toolId: string;
  version?: string;
  type?: 'tool' | 'moderation';
}) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  const res = await fetch(`api/tool/detail?${params.toString()}`, {
    method: 'GET',
    headers: PUBLIC_MARKETPLACE_HEADERS
  }).then((res) => res.json());
  return res.data as ToolDetailResponse;
};

export const getMarketplaceToolVersions = async (
  toolId?: string,
  type?: 'tool' | 'moderation'
) => {
  const params = new URLSearchParams();
  if (toolId) {
    params.set('toolId', toolId);
  }
  if (type) {
    params.set('type', type);
  }
  const queryString = params.toString();
  const res = await fetch(`api/tool/versions${queryString ? `?${queryString}` : ''}`, {
    method: 'GET',
    headers: PUBLIC_MARKETPLACE_HEADERS
  }).then((res) => res.json());
  return res.data as GetMarketplaceToolVersionsResponseType;
};

export const getToolTags = async () => {
  const res = await fetch('api/tool/tags', {
    method: 'GET',
    headers: PUBLIC_MARKETPLACE_HEADERS
  }).then((res) => res.json());
  return res.data as Array<SystemPluginToolTagType>;
};

export const getDownloadURL = async ({
  toolId,
  version,
  type
}: {
  toolId: string;
  version?: string;
  type?: 'tool' | 'moderation';
}) => {
  const params = new URLSearchParams({ toolId });
  if (version) {
    params.set('version', version);
  }
  if (type) {
    params.set('type', type);
  }

  const res = await fetch(`api/tool/getDownloadUrl?${params.toString()}`, {
    method: 'GET',
    headers: PUBLIC_MARKETPLACE_HEADERS
  }).then((res) => res.json());
  return res.data as string;
};
