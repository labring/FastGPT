import type {
  ApiFileReadContentResponseType,
  APIFileReadResponseType,
  ApiDatasetDetailResponse,
  ApiDatasetResult,
  APIFileItemType,
  APIFileServerType
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  classifyApiDatasetError,
  toApiDatasetError,
  toApiDatasetSuccess,
  toValidApiFileDate
} from '@fastgpt/global/core/dataset/apiDataset/utils';
import type { IultmzhFileParseConfigType } from '@fastgpt/global/core/dataset/type';
import { type Method } from 'axios';
import { createProxyAxios } from '../../../../common/api/axios';
import { readFileRawTextByUrl } from '../../read';
import { type ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { type RequireOnlyOne } from '@fastgpt/global/common/type/utils';
import { getS3RawTextSource } from '../../../../common/s3/sources/rawText';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ensureHttpProtocol } from '@fastgpt/global/common/string/url';
import { getLogger, LogCategories } from '../../../../common/logger';

type ResponseDataType = {
  success: boolean;
  message: string;
  data: any;
};

/** 元素守卫已校验的形状；时间字段未经校验，统一在归一化阶段收窄。 */
type ApiFileRawItem = {
  id: string;
  parentId: ParentIdType;
  name: string;
  type: 'file' | 'folder';
  hasChild?: boolean;
  updateTime?: unknown;
  createTime?: unknown;
};

/**
 * 文件条目类型守卫：列表归一化前逐项校验，未知 type 直接拒绝。
 * 非 file/folder 的节点没有本地记录，其子树会因父记录不存在被整棵跳过，不能放行进建树。
 * 时间字段不在守卫内校验：缺时间/非法时间由归一化阶段按「无时间」处理。
 */
const isApiFileItem = (value: unknown): value is ApiFileRawItem => {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    'name' in value &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    'type' in value &&
    (value.type === 'file' || value.type === 'folder') &&
    (!('parentId' in value) ||
      value.parentId === undefined ||
      value.parentId === null ||
      typeof value.parentId === 'string') &&
    (!('hasChild' in value) || value.hasChild === undefined || typeof value.hasChild === 'boolean')
  );
};

export const useApiDatasetRequest = ({ apiServer }: { apiServer: APIFileServerType }) => {
  const logger = getLogger(LogCategories.MODULE.DATASET.API_DATASET);
  const instance = createProxyAxios({
    // 兜底未经过 schema 解析的历史配置（如后台任务直接读库），补齐协议后再交给 axios，
    // 避免请求阶段直接抛 ERR_INVALID_URL。
    baseURL: ensureHttpProtocol(apiServer.baseUrl),
    timeout: 60000, // 超时时间
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${apiServer.authorization}`
    }
  });

  /**
   * 响应数据检查
   */
  const checkRes = (data: ResponseDataType) => {
    if (data === undefined) {
      logger.warn('API dataset response data is empty');
      return Promise.reject('服务器异常');
    } else if (!data.success) {
      return Promise.reject(data);
    }
    return data.data;
  };
  const responseError = (err: any) => {
    logger.error('API dataset request failed', { error: err });

    if (!err) {
      return Promise.reject({ message: '未知错误' });
    }
    if (typeof err === 'string') {
      return Promise.reject({ message: err });
    }
    // 保留 HTTP 状态、网络错误码和响应体，详情层统一分类时不能丢失删除判断依据。
    return Promise.reject(err);
  };

  const request = <T>(url: string, data: any, method: Method): Promise<T> => {
    /* 去空 */
    for (const key in data) {
      if (data[key] === undefined) {
        delete data[key];
      }
    }

    return instance
      .request({
        url,
        method,
        data: ['POST', 'PUT'].includes(method) ? data : undefined,
        params: !['POST', 'PUT'].includes(method) ? data : undefined
      })
      .then((res) => checkRes(res.data))
      .catch((err) => responseError(err));
  };

  const getPreviewUrlFilename = (previewUrl: string) => {
    const parseFilename = (pathname: string) => {
      const filename = pathname.split('/').pop() || '';
      if (!filename) return '';

      try {
        return decodeURIComponent(filename);
      } catch {
        return filename;
      }
    };

    try {
      return parseFilename(new URL(previewUrl).pathname);
    } catch {
      return parseFilename(previewUrl.split('?')[0].split('#')[0]);
    }
  };

  const getFallbackTitle = async ({
    apiFileId,
    previewUrl
  }: {
    apiFileId: string;
    previewUrl: string;
  }) => {
    try {
      const fileDetailRes = await getFileDetail({ apiFileId });
      if (fileDetailRes.success && fileDetailRes.data.name) {
        return fileDetailRes.data.name;
      }
    } catch (error) {
      logger.warn('Get api dataset file detail for title fallback failed', {
        apiFileId,
        error
      });
    }

    return getPreviewUrlFilename(previewUrl) || getNanoid();
  };

  const listFiles = async ({
    searchKey,
    parentId
  }: {
    searchKey?: string;
    parentId?: ParentIdType;
  }) => {
    // 协议约定：一次请求返回该目录的完整列表，缺项会被同步侧当作删除
    const files = await request<unknown>(
      `/v1/file/list`,
      {
        searchKey,
        parentId: parentId || apiServer.basePath
      },
      'POST'
    );
    if (!Array.isArray(files)) return Promise.reject('Invalid file list format');

    // 先用元素守卫收窄，再剔除非法时间，避免守卫声称未校验的字段
    const formattedFiles: APIFileItemType[] = [];
    for (const file of files) {
      if (!isApiFileItem(file)) {
        return Promise.reject('Invalid file data format');
      }
      // 非法时间直接剔除（含 null/'' 这类仅在展开时才露出的已剔除字段），由下游按「无时间」走全量 MD5
      const { hasChild, updateTime, createTime, ...rest } = file;
      const validUpdateTime = toValidApiFileDate(updateTime);
      const validCreateTime = toValidApiFileDate(createTime);
      formattedFiles.push({
        ...rest,
        rawId: file.id,
        // 自定义接口特殊：folder 可以没有子级、file 也可以挂子级（语雀一类），
        // 因此只在对方没给 hasChild 时才回退到 type，不能反过来由 type 覆盖
        hasChild: typeof hasChild === 'boolean' ? hasChild : file.type === 'folder',
        // 不能写成 updateTime: undefined：键存在会让 APIFileItemSchema 的可选字段被当作「有值」再校验
        ...(validUpdateTime ? { updateTime: validUpdateTime } : {}),
        ...(validCreateTime ? { createTime: validCreateTime } : {})
      });
    }

    return formattedFiles;
  };

  const getFileContent = async ({
    teamId,
    tmbId,
    apiFileId,
    customPdfParse,
    sangforFileParseConfig,
    datasetId,
    usageId,
    // 默认读缓存；同步必须传 false，预览链接不变但内容可能已换，命中旧缓存会把新版本当成未变化
    allowRawTextCache = true
  }: {
    teamId: string;
    tmbId: string;
    apiFileId: string;
    customPdfParse?: boolean;
    sangforFileParseConfig?: IultmzhFileParseConfigType;
    datasetId: string;
    usageId?: string;
    allowRawTextCache?: boolean;
  }): Promise<ApiFileReadContentResponseType> => {
    const data = await request<
      {
        title?: string;
      } & RequireOnlyOne<{
        content: string;
        previewUrl: string;
      }>
    >(`/v1/file/content`, { id: apiFileId }, 'GET');
    const title = data.title;
    const content = data.content;
    const previewUrl = data.previewUrl;

    if (content) {
      return {
        title,
        rawText: content
      };
    }
    if (previewUrl) {
      const fallbackTitle = title || (await getFallbackTitle({ apiFileId, previewUrl }));

      // Get from buffer
      const rawTextBuffer = allowRawTextCache
        ? await getS3RawTextSource().getRawTextBuffer({
            sourceId: previewUrl,
            customPdfParse,
            sangforFileParseConfig
          })
        : undefined;
      if (rawTextBuffer) {
        return {
          title: title || rawTextBuffer.filename || fallbackTitle,
          rawText: rawTextBuffer.text
        };
      }

      const { rawText } = await readFileRawTextByUrl({
        teamId,
        tmbId,
        url: previewUrl,
        relatedId: apiFileId,
        datasetId,
        customPdfParse,
        sangforFileParseConfig,
        usageId,
        getFormatText: true
      });

      const sourceName = fallbackTitle;

      getS3RawTextSource().addRawTextBuffer({
        sourceId: previewUrl,
        sourceName,
        text: rawText,
        customPdfParse,
        sangforFileParseConfig
      });

      return {
        title: fallbackTitle,
        rawText
      };
    }
    return Promise.reject('Invalid content type: content or previewUrl is required');
  };

  const getFilePreviewUrl = async ({ apiFileId }: { apiFileId: string }) => {
    const { url } = await request<APIFileReadResponseType>(
      `/v1/file/read`,
      { id: apiFileId },
      'GET'
    );

    if (!url || typeof url !== 'string') {
      return Promise.reject('Invalid response url');
    }

    return url;
  };

  const getFileDetail = async ({
    apiFileId
  }: {
    apiFileId: string;
  }): Promise<ApiDatasetResult<ApiDatasetDetailResponse>> => {
    try {
      const fileData = await request<ApiDatasetDetailResponse>(
        `/v1/file/detail`,
        {
          id: apiFileId
        },
        'GET'
      );

      if (fileData) {
        const updateTime = toValidApiFileDate(fileData.updateTime);
        const createTime = toValidApiFileDate(fileData.createTime);
        return toApiDatasetSuccess({
          id: fileData.id,
          rawId: apiFileId,
          name: fileData.name,
          parentId: fileData.parentId === null ? '' : fileData.parentId,
          type: fileData.type,
          // 与 listFiles 同一口径。同步拿它当根种子：漏了 hasChild 会退化为 false，
          // 子树不再被遍历 → 后代全部落入删除集，整棵删掉
          hasChild:
            typeof fileData.hasChild === 'boolean' ? fileData.hasChild : fileData.type === 'folder',
          // 非法/缺失时间直接省略，调用方按「无时间」处理
          ...(updateTime ? { updateTime } : {}),
          ...(createTime ? { createTime } : {}),
          // 原样透出，由权限同步层做逐项校验；缺失即外部未提供权限
          ...(Array.isArray(fileData.permissions) ? { permissions: fileData.permissions } : {})
        });
      }

      return toApiDatasetError({ code: 'NOT_FOUND', message: 'File not found', status: 404 });
    } catch (err: any) {
      return classifyApiDatasetError(err);
    }
  };

  const getFileRawId = (fileId: string) => {
    return fileId;
  };

  return {
    getFileContent,
    listFiles,
    getFilePreviewUrl,
    getFileDetail,
    getFileRawId
  };
};
