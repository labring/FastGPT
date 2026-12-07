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

/** 自定义接口文件列表分页大小；服务端未实现分页时一次返回完整数组，等价于旧协议。 */
const API_FILE_LIST_PAGE_SIZE = 1000;
/** 分页页数上限，防止服务端 total 或分页实现异常导致无限请求。 */
const API_FILE_LIST_MAX_PAGES = 1000;

/** 只保证外壳是对象且 list 是数组；元素是否合法由 isApiFileItem 逐项判定。 */
type APIFileListPage = {
  list: unknown[];
  total?: unknown;
};

const isApiFileListPage = (data: unknown): data is APIFileListPage => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  return 'list' in data && Array.isArray(data.list);
};

/**
 * 文件条目类型守卫：分页与最终归一化共用，未知 type 直接拒绝。
 * 非 file/folder 的节点没有本地记录，其子树会因父记录不存在被整棵跳过，不能放行进建树。
 * 时间字段不在守卫内校验：缺时间/非法时间由归一化阶段按「无时间」处理。
 */
const isApiFileItem = (value: unknown): value is ApiFileRawItem => {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.name === 'string' &&
    item.name.length > 0 &&
    (item.type === 'file' || item.type === 'folder') &&
    (item.parentId === undefined || item.parentId === null || typeof item.parentId === 'string') &&
    (item.hasChild === undefined || typeof item.hasChild === 'boolean')
  );
};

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
  if (typeof error !== 'object' || error === null) return false;
  const response = (error as { response?: unknown }).response;
  if (typeof response !== 'object' || response === null) return false;
  const status = (response as { status?: unknown }).status;
  return status === 400 || status === 422;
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
      request<unknown>(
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
      const files: ApiFileRawItem[] = [];
      const seenIds = new Set<string>();
      let page = firstPage;
      // 分页对象必须声明有效 total：缺失时无法判断列表是否完整，
      // 服务端按自身页大小截断时缺项会被同步侧当成删除，因此拒绝本轮而不是当作完整列表
      const firstTotal = readPageTotal(firstPage.total);
      if (firstTotal === 'invalid' || firstTotal === undefined) {
        return Promise.reject('Invalid paginated file list: invalid total');
      }
      const expectedTotal = firstTotal;

      for (let pageNum = 1; ; pageNum += 1) {
        const pageTotal = readPageTotal(page.total);
        if (pageTotal === 'invalid') {
          return Promise.reject('Invalid paginated file list: invalid total');
        }
        // 后续页丢失或改写 total 都可能提前结束，缺项会被同步侧当作删除
        if (pageTotal !== expectedTotal) {
          return Promise.reject('Invalid paginated file list: total changed');
        }

        for (const file of page.list) {
          if (!isApiFileItem(file)) {
            return Promise.reject('Invalid file data format');
          }
          if (seenIds.has(file.id)) {
            return Promise.reject('Invalid paginated file list: repeated file id');
          }
          seenIds.add(file.id);
          files.push(file);
        }

        // 累计数量超过声明值同样说明服务端分页实现异常
        if (files.length > expectedTotal) {
          return Promise.reject('Invalid paginated file list: total exceeded');
        }
        if (files.length === expectedTotal) return files;
        // 声明了 total 却提前空页：服务端数据不完整，缺项会被同步侧当作删除
        if (page.list.length === 0) {
          return Promise.reject('Invalid paginated file list: total not reached');
        }
        // total 已声明时短页可能是服务端自有页大小上限，继续拉取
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

    let firstPage: unknown;
    try {
      firstPage = await requestPage(1);
    } catch (error) {
      // 老服务端不认识分页字段且严格校验入参时可直接拒绝首页；回退一次无分页请求，按完整数组处理。
      if (!isPaginationParamRejected(error)) return Promise.reject(error);
      firstPage = await requestPage();
    }

    let rawFiles: unknown[];
    if (Array.isArray(firstPage)) {
      // 老服务端忽略未知字段仍返回完整数组：语义与旧协议一致，元素在下方统一收窄
      rawFiles = firstPage;
    } else if (isApiFileListPage(firstPage)) {
      rawFiles = await collectPagedFiles(firstPage);
    } else {
      return Promise.reject('Invalid file list format');
    }

    // 数组与分页共用同一次归一化：先用元素守卫收窄，再剔除非法时间，避免守卫声称未校验的字段
    const formattedFiles: APIFileItemType[] = [];
    for (const file of rawFiles) {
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
