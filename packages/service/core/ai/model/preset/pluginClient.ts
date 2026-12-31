import { z } from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { buildSameOriginUrl } from '../../../../common/security/network';
import { serviceEnv } from '../../../../env';
import { pluginClient } from '../../../../thirdProvider/fastgptPlugin';

const DEFAULT_PLUGIN_PRESET_TIMEOUT_MS = 15_000;

export const PluginModelPresetSourceSchema = strictEnum(['marketplace', 'upload'], {
  reason: '插件服务模型预设来源仅支持 marketplace 或 upload'
});
export type PluginModelPresetSource = z.infer<typeof PluginModelPresetSourceSchema>;

export const PluginModelPresetProviderMetaSchema = z.object({
  pluginId: z.string(),
  provider: z.string(),
  version: z.string(),
  etag: z.string(),
  source: PluginModelPresetSourceSchema,
  modelCount: z.number().int().nonnegative(),
  updatedAt: z.string()
});

export const PluginModelPresetMetaSchema = z.object({
  updatedAt: z.string().optional(),
  modelCount: z.number().int().nonnegative(),
  providerCount: z.number().int().nonnegative(),
  providers: z.array(PluginModelPresetProviderMetaSchema)
});
export type PluginModelPresetMeta = z.infer<typeof PluginModelPresetMetaSchema>;

export const PluginModelPresetInstallResultSchema = z.object({
  updatedProviders: z.array(z.string()),
  meta: PluginModelPresetMetaSchema
});
export type PluginModelPresetInstallResult = z.infer<typeof PluginModelPresetInstallResultSchema>;

export type ModelPresetUploadPayloadFile = {
  filename: string;
  buffer: Buffer;
  mimetype?: string;
};

export class PluginModelPresetError extends Error {
  readonly statusCode: number;
  readonly reason?: Record<string, string>;

  constructor({
    statusCode,
    message,
    reason
  }: {
    statusCode: number;
    message: string;
    reason?: Record<string, string>;
  }) {
    super(message);
    this.name = 'PluginModelPresetError';
    this.statusCode = statusCode;
    this.reason = reason;
  }
}

const getOptionalPluginMethod = (
  methodName: 'getModelPresetMeta' | 'installModelPresets'
): ((...args: unknown[]) => Promise<unknown>) | undefined => {
  const candidate: unknown = Reflect.get(pluginClient, methodName);
  if (typeof candidate === 'function') {
    return (...args: unknown[]) =>
      Promise.resolve(Reflect.apply(candidate, pluginClient, args));
  }
  return undefined;
};

const extractPluginErrorDetails = (
  payload: unknown
): { message?: string; reason?: Record<string, string> } => {
  if (!payload) return {};
  if (typeof payload === 'string') return { message: payload };
  if (typeof payload !== 'object') return { message: String(payload) };

  if ('error' in payload) {
    return extractPluginErrorDetails((payload as { error?: unknown }).error);
  }

  const record = payload as Record<string, unknown>;
  const rawReason =
    record.reason && typeof record.reason === 'object'
      ? (record.reason as Record<string, unknown>)
      : undefined;
  const reason = rawReason
    ? Object.fromEntries(
        Object.entries(rawReason).filter((entry): entry is [string, string] => {
          return typeof entry[1] === 'string';
        })
      )
    : undefined;

  const message =
    (typeof record.message === 'string' && record.message) ||
    (typeof record.msg === 'string' && record.msg) ||
    reason?.['zh-CN'] ||
    reason?.en ||
    (typeof record['zh-CN'] === 'string' ? record['zh-CN'] : undefined) ||
    (typeof record.en === 'string' ? record.en : undefined);

  return {
    ...(message ? { message } : {}),
    ...(reason && Object.keys(reason).length > 0 ? { reason } : {})
  };
};

const readPluginResponse = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const buildPluginRequestHeaders = (): Headers => {
  const headers = new Headers();
  if (serviceEnv.PLUGIN_TOKEN) {
    headers.set('Authorization', `Bearer ${serviceEnv.PLUGIN_TOKEN}`);
  }
  return headers;
};

/**
 * 读取 fastgpt-plugin 当前生效的模型预设元数据。
 * 优先复用 SDK 方法（待 @fastgpt-plugin/sdk-client 升级后生效），并保留同协议直连回退。
 */
export const getPluginModelPresetMeta = async ({
  signal,
  fetchImpl = globalThis.fetch
}: {
  signal?: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
} = {}): Promise<PluginModelPresetMeta> => {
  const sdkGetMeta = getOptionalPluginMethod('getModelPresetMeta');
  if (sdkGetMeta) {
    const raw = await sdkGetMeta({ signal });
    return PluginModelPresetMetaSchema.parse(raw);
  }

  const url = buildSameOriginUrl('/api/models/presets/meta', serviceEnv.PLUGIN_BASE_URL);
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: buildPluginRequestHeaders(),
    signal: signal ?? AbortSignal.timeout(DEFAULT_PLUGIN_PRESET_TIMEOUT_MS)
  });

  if (!response.ok) {
    const payload = await readPluginResponse(response).catch(() => undefined);
    const { message, reason } = extractPluginErrorDetails(payload);
    throw new PluginModelPresetError({
      statusCode: response.status,
      message: message || `Plugin preset meta request failed (${response.status})`,
      reason
    });
  }

  const payload = await readPluginResponse(response);
  const data =
    payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data: unknown }).data
      : payload;
  return PluginModelPresetMetaSchema.parse(data);
};

/**
 * 将已下载或上传的 .pkg / .zip 模型预设包原子安装到 fastgpt-plugin。
 */
export const installPluginModelPresets = async ({
  files,
  source,
  signal,
  fetchImpl = globalThis.fetch
}: {
  files: ModelPresetUploadPayloadFile[];
  source: PluginModelPresetSource;
  signal?: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<PluginModelPresetInstallResult> => {
  const sdkInstall = getOptionalPluginMethod('installModelPresets');
  if (sdkInstall) {
    const sdkFiles = files.map((item) => ({
      file: new Blob([new Uint8Array(item.buffer)], {
        type: item.mimetype || 'application/octet-stream'
      }),
      filename: item.filename
    }));
    const raw = await sdkInstall(sdkFiles, { source, signal });
    return PluginModelPresetInstallResultSchema.parse(raw);
  }

  const formData = new FormData();
  for (const item of files) {
    formData.append(
      'files',
      new Blob([new Uint8Array(item.buffer)], {
        type: item.mimetype || 'application/octet-stream'
      }),
      item.filename
    );
  }
  formData.append('source', source);

  const url = buildSameOriginUrl('/api/models/presets/install', serviceEnv.PLUGIN_BASE_URL);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: buildPluginRequestHeaders(),
    body: formData,
    signal: signal ?? AbortSignal.timeout(DEFAULT_PLUGIN_PRESET_TIMEOUT_MS * 2)
  });

  if (!response.ok) {
    const payload = await readPluginResponse(response).catch(() => undefined);
    const { message, reason } = extractPluginErrorDetails(payload);
    throw new PluginModelPresetError({
      statusCode: response.status,
      message: message || `Plugin preset install failed (${response.status})`,
      reason
    });
  }

  const payload = await readPluginResponse(response);
  const data =
    payload && typeof payload === 'object' && 'data' in payload
      ? (payload as { data: unknown }).data
      : payload;
  return PluginModelPresetInstallResultSchema.parse(data);
};
