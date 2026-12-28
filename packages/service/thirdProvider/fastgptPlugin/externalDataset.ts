import { listRetainedPlugins } from './lifecycle';
import { pluginClient, withPluginClientLocale } from './index';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import type {
  ExternalDatasetDetailType,
  ExternalDatasetDownloadDocumentParamsType,
  ExternalDatasetDownloadDocumentResultType,
  ExternalDatasetGetChunkParamsType,
  ExternalDatasetGetChunkResultType,
  ExternalDatasetGetDocumentParamsType,
  ExternalDatasetGetDocumentResultType,
  ExternalDatasetListDatasetsParamsType,
  ExternalDatasetListDatasetsResultType,
  ExternalDatasetSearchParamsType,
  ExternalDatasetSearchResultType,
  ExternalDatasetValidateParamsType,
  ExternalDatasetValidateResultType
} from '@fastgpt/global/sdk/fastgpt-plugin';

/**
 * 获取第三方知识库插件列表。只请求 `types: ['externalDataset']` 并在客户端再过滤一层，
 * 防止工具插件或内容审查插件混入。
 */
export const listExternalDatasetPlugins = async ({
  lang,
  includeDisabled
}: {
  lang?: `${LangEnum}`;
  includeDisabled?: boolean;
} = {}) => {
  const plugins = await withPluginClientLocale(lang, () =>
    includeDisabled
      ? listRetainedPlugins()
      : pluginClient.listPlugins({ types: ['externalDataset'] })
  );

  return plugins.filter((plugin) => plugin.type === 'externalDataset');
};

/** 获取单个第三方知识库插件详情（含 secretSchema、inputSchema 与 supportedEvents）。 */
export const getExternalDatasetPluginDetail = ({
  pluginId,
  version,
  source,
  lang,
  fallbackLatestVersion,
  includeDisabled
}: {
  pluginId: string;
  version?: string;
  source?: string;
  lang?: `${LangEnum}`;
  fallbackLatestVersion?: boolean;
  includeDisabled?: boolean;
}): Promise<ExternalDatasetDetailType> =>
  withPluginClientLocale(lang, () =>
    pluginClient.getExternalDataset({
      pluginId,
      version,
      source,
      ...(fallbackLatestVersion ? { fallbackLatestVersion: true } : {}),
      ...(includeDisabled ? { includeDisabled: true } : {})
    })
  );

/** 执行第三方知识库同步只读检索；secrets 必须是已解密的明文配置。 */
export const searchExternalDatasetPlugin = (
  params: ExternalDatasetSearchParamsType,
  options?: { signal?: AbortSignal }
): Promise<ExternalDatasetSearchResultType> =>
  pluginClient.searchExternalDataset(
    params,
    options?.signal ? { signal: options.signal } : undefined
  );

/** 校验第三方知识库连接与凭证可达性。 */
export const validateExternalDatasetPlugin = (
  params: ExternalDatasetValidateParamsType,
  options?: { signal?: AbortSignal }
): Promise<ExternalDatasetValidateResultType> =>
  pluginClient.validateExternalDataset(
    params,
    options?.signal ? { signal: options.signal } : undefined
  );

/** 拉取多库平台的远端知识库列表。 */
export const listExternalDatasetRemoteDatasets = (
  params: ExternalDatasetListDatasetsParamsType,
  options?: { signal?: AbortSignal }
): Promise<ExternalDatasetListDatasetsResultType> =>
  pluginClient.listExternalDatasets(
    params,
    options?.signal ? { signal: options.signal } : undefined
  );

/** 按需读取第三方知识库命中引用对应的原文（分块、纯文本或安全预览链接）。 */
export const getExternalDatasetDocument = (
  params: ExternalDatasetGetDocumentParamsType,
  options?: { signal?: AbortSignal }
): Promise<ExternalDatasetGetDocumentResultType> =>
  pluginClient.getExternalDatasetDocument(
    params,
    options?.signal ? { signal: options.signal } : undefined
  );

/** 直接透传第三方知识库读取单个命中分块正文（无服务端缓存）。 */
export const getExternalDatasetChunk = (
  params: ExternalDatasetGetChunkParamsType,
  options?: { signal?: AbortSignal }
): Promise<ExternalDatasetGetChunkResultType> =>
  pluginClient.getExternalDatasetChunk(
    params,
    options?.signal ? { signal: options.signal } : undefined
  );

/** 代理下载第三方知识库文档的原始文件。 */
export const downloadExternalDatasetDocument = (
  params: ExternalDatasetDownloadDocumentParamsType,
  options?: { signal?: AbortSignal }
): Promise<ExternalDatasetDownloadDocumentResultType> =>
  pluginClient.downloadExternalDatasetDocument(
    params,
    options?.signal ? { signal: options.signal } : undefined
  );
