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

/** 自定义接口文件列表分页大小；服务端未实现分页时一次返回完整数组，等价于旧协议。 */
const API_FILE_LIST_PAGE_SIZE = 1000;
/** 分页页数上限，防止服务端 total 或分页实现异常导致无限请求。 */
const API_FILE_LIST_MAX_PAGES = 1000;

type APIFileListPage = {
  list: APIFileListResponse[];
  total?: unknown;
};

const isApiFileListPage = (data: unknown): data is APIFileListPage =>
  typeof data === 'object' &&
  data !== null &&
  !Array.isArray(data) &&
  Array.isArray((data as APIFileListPage).list);

/**
 * 解析声明了 total 的页：只接受非负安全整数。
 * 字段存在但非法（负数/小数/错误类型）返回 'invalid'，调用方必须中止本轮，
 * 不能降级成"未声明 total"——否则异常响应可能被当成完整列表，缺项会被同步侧当作删除。
 */
const readPageTotal = (total: unknown): number | undefined | 'invalid' => {
  if (total === undefined) return undefined;
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : 'invalid';
};

/** 严格校验入参白名单的老服务端会用 400/422 拒绝未知分页字段。 */
const isPaginationParamRejected = (error: unknown) => {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === 400 || status === 422;
};

/**
 * 自定义接口的时间字段运行时可能是字符串/数字或缺失；存在的值统一转 Date，缺失/非法保留 Invalid Date 交给调用方判断。
 * 空值（null/''）必须视为缺失：`new Date(null)` 会得到合法的 epoch 0，
 * 一旦写入 apiFileUpdateTime，远端继续返回空值时严格相等成立，正文变化也会被永久跳过。
 */
const toApiFileDate = (value: unknown): Date => {
  if (value === null || value === '' || value === false) return new Date(NaN);
  return new Date(value as string | number);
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
    const requestPage = (pageNum?: number) =>
      request<APIFileListResponse[] | APIFileListPage>(
        `/v1/file/list`,
        {
          searchKey,
          parentId: parentId || apiServer.basePath,
          pageNum,
          pageSize: pageNum === undefined ? undefined : API_FILE_LIST_PAGE_SIZE
        },
        'POST'
      );

    /**
     * 分页结果必须是完整子列表：远端缺项会在同步侧被当成删除。
     * 因此短页未收满 total、空页、重复 id、超过页数上限或中途协议变化一律 reject，
     * 让本轮同步在写库前中止，绝不静默截断。
     * total 以首页声明为准：后续页必须返回相同 total，缺失或变化都视为协议中途变化。
     */
    const collectPagedFiles = async (firstPage: APIFileListPage) => {
      const files: APIFileListResponse[] = [];
      const seenIds = new Set<string>();
      let page = firstPage;
      let expectedTotal: number | undefined;

      for (let pageNum = 1; ; pageNum += 1) {
        const pageTotal = readPageTotal(page.total);
        // 声明了 total 却非法：无法判断列表是否完整，中止本轮而不是当作完整列表
        if (pageTotal === 'invalid') {
          return Promise.reject('Invalid paginated file list: invalid total');
        }
        if (pageNum === 1) {
          expectedTotal = pageTotal;
        } else if (pageTotal !== expectedTotal) {
          // 后续页丢失或改写 total 都可能提前结束，缺项会被同步侧当作删除
          return Promise.reject('Invalid paginated file list: total changed');
        }

        for (const file of page.list) {
          if (typeof file?.id !== 'string' || !file.id) {
            return Promise.reject('Invalid file data format');
          }
          if (seenIds.has(file.id)) {
            return Promise.reject('Invalid paginated file list: repeated file id');
          }
          seenIds.add(file.id);
          files.push(file);
        }

        // 累计数量超过声明值同样说明服务端分页实现异常
        if (expectedTotal !== undefined && files.length > expectedTotal) {
          return Promise.reject('Invalid paginated file list: total exceeded');
        }
        if (expectedTotal !== undefined && files.length === expectedTotal) return files;
        if (page.list.length === 0) {
          // 声明了 total 却提前空页：服务端数据不完整，缺项会被同步侧当作删除
          if (expectedTotal !== undefined) {
            return Promise.reject('Invalid paginated file list: total not reached');
          }
          return files;
        }
        // total 缺失时短页即末页；total 已声明时短页可能是服务端自有页大小上限，继续拉取
        if (expectedTotal === undefined && page.list.length < API_FILE_LIST_PAGE_SIZE) {
          return files;
        }
        if (pageNum >= API_FILE_LIST_MAX_PAGES) {
          return Promise.reject('Invalid paginated file list: too many pages');
        }

        const next = await requestPage(pageNum + 1);
        if (!isApiFileListPage(next)) {
          return Promise.reject('Invalid paginated file list: page format changed');
        }
        page = next;
      }
    };

    let firstPage: APIFileListResponse[] | APIFileListPage;
    try {
      firstPage = await requestPage(1);
    } catch (error) {
      // 老服务端不认识分页字段且严格校验入参时可直接拒绝首页；回退一次无分页请求，按完整数组处理。
      if (!isPaginationParamRejected(error)) return Promise.reject(error);
      firstPage = await requestPage();
    }

    let files: APIFileListResponse[];
    if (Array.isArray(firstPage)) {
      // 老服务端忽略未知字段仍返回完整数组：语义与旧协议一致
      files = firstPage;
    } else if (isApiFileListPage(firstPage)) {
      files = await collectPagedFiles(firstPage);
    } else {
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
      hasChild: file.hasChild ?? file.type === 'folder',
      // 存在的值归一化为 Date（运行时可能是字符串）；远端未返回时保持缺失，由下游按不可信处理
      ...(file.updateTime !== undefined ? { updateTime: toApiFileDate(file.updateTime) } : {}),
      ...(file.createTime !== undefined ? { createTime: toApiFileDate(file.createTime) } : {})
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

      // Get from buffer
      const rawTextBuffer = await getS3RawTextSource().getRawTextBuffer({
        sourceId: previewUrl,
        customPdfParse,
        sangforFileParseConfig
      });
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
        return toApiDatasetSuccess({
          id: fileData.id,
          rawId: apiFileId,
          name: fileData.name,
          parentId: fileData.parentId === null ? '' : fileData.parentId,
          type: fileData.type,
          // 与 listFiles 同一口径。同步拿它当根种子：漏了 hasChild 会退化为 false，
          // 子树不再被遍历 → 后代全部落入删除集，整棵删掉
          hasChild: fileData.hasChild ?? fileData.type === 'folder',
          updateTime: toApiFileDate(fileData.updateTime),
          createTime: toApiFileDate(fileData.createTime),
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
