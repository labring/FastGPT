import type {
  ApiFileReadContentResponseType,
  APIFileReadResponseType,
  ApiDatasetDetailResponse,
  ApiDatasetResult,
  APIFileServerType
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  classifyApiDatasetError,
  toApiDatasetError,
  toApiDatasetSuccess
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

type APIFileListResponse = {
  id: string;
  parentId: ParentIdType;
  name: string;
  type: 'file' | 'folder';
  updateTime: Date;
  createTime: Date;
  hasChild?: boolean;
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
    const files = await request<APIFileListResponse>(
      `/v1/file/list`,
      {
        searchKey,
        parentId: parentId || apiServer.basePath
      },
      'POST'
    );

    if (!Array.isArray(files)) {
      return Promise.reject('Invalid file list format');
    }
    if (files.some((file) => !file.id || !file.name || typeof file.type === 'undefined')) {
      return Promise.reject('Invalid file data format');
    }

    const formattedFiles = files.map((file) => ({
      ...file,
      rawId: file.id,
      // 自定义接口特殊：folder 可以没有子级、file 也可以挂子级（语雀一类），
      // 因此只在对方没给 hasChild 时才回退到 type，不能反过来由 type 覆盖
      hasChild: file.hasChild ?? file.type === 'folder'
    }));

    return formattedFiles;
  };

  const getFileContent = async ({
    teamId,
    tmbId,
    apiFileId,
    customPdfParse,
    sangforFileParseConfig,
    datasetId,
    usageId
  }: {
    teamId: string;
    tmbId: string;
    apiFileId: string;
    customPdfParse?: boolean;
    sangforFileParseConfig?: IultmzhFileParseConfigType;
    datasetId: string;
    usageId?: string;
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

      // Get from buffer（缓存 key 已含 customPdfParse/sangforFileParseConfig 后缀，缺省会与文件解析路径错开 key、重复解析）
      const rawTextBuffer = await getS3RawTextSource().getRawTextBuffer({
        sourceId: previewUrl,
        customPdfParse,
        sangforFileParseConfig
      });
      if (rawTextBuffer) {
        return {
          title: title || rawTextBuffer.filename || fallbackTitle,
          rawText: rawTextBuffer.text,
          // 命中缓存时边界同样要透传（旧纯文本缓存无边界则保持省略）
          ...(rawTextBuffer.pageBoundaries ? { pageBoundaries: rawTextBuffer.pageBoundaries } : {})
        };
      }

      const { rawText, pageBoundaries } = await readFileRawTextByUrl({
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

      await getS3RawTextSource()
        .addRawTextBuffer({
          sourceId: previewUrl,
          sourceName,
          text: rawText,
          customPdfParse,
          sangforFileParseConfig,
          ...(pageBoundaries ? { pageBoundaries } : {})
        })
        .catch((error) => {
          // 缓存写入失败不影响本次解析（下次未命中再解析）
          logger.warn('Add api dataset raw text cache failed', { apiFileId, error });
        });

      return {
        title: fallbackTitle,
        rawText,
        ...(pageBoundaries ? { pageBoundaries } : {})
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
        return toApiDatasetSuccess({
          id: fileData.id,
          rawId: apiFileId,
          name: fileData.name,
          parentId: fileData.parentId === null ? '' : fileData.parentId,
          type: fileData.type,
          // 与 listFiles 同一口径。同步拿它当根种子：漏了 hasChild 会退化为 false，
          // 子树不再被遍历 → 后代全部落入删除集，整棵删掉
          hasChild: fileData.hasChild ?? fileData.type === 'folder',
          updateTime: fileData.updateTime,
          createTime: fileData.createTime,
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
