import type {
  APIFileItemType,
  ApiDatasetErrorCode,
  ApiDatasetResult,
  ApiDatasetServerType
} from './type';
import { getErrorMessage } from '../../../common/error/utils';

/** 判断远端 API 节点对象是否具有受支持的已知类型（保留合法的带子项 file 与 folder），未知类型一律按不可导入/不可展开处理。 */
export const isKnownApiFileItem = <T extends { type?: unknown }>(
  item: T
): item is T & { type: APIFileItemType['type'] } => item.type === 'file' || item.type === 'folder';

/** 构造成功结果，保留 success 判别类型，便于调用方直接读取 data。 */
export const toApiDatasetSuccess = <T>(
  data: T
): Extract<ApiDatasetResult<T>, { success: true }> => ({
  success: true,
  data
});

/** 构造失败结果；失败分支没有 data，也不会作为异常抛出。 */
export const toApiDatasetError = ({
  code,
  message,
  status
}: {
  code: ApiDatasetErrorCode;
  message: string;
  status?: number;
}): Extract<ApiDatasetResult<never>, { success: false }> => ({
  success: false,
  code,
  message,
  status
});

/**
 * HTTP 状态和结构化错误码优先于文案。只有没有结构化失败信息的旧协议才按文案兜底，
 * 避免鉴权、限流或网络故障中的 not found 文案被同步流程当作删除依据。
 */
export const classifyApiDatasetError = (
  err: unknown
): Extract<ApiDatasetResult<never>, { success: false }> => {
  if (!err) return toApiDatasetError({ code: 'UNKNOWN_ERROR', message: '未知错误' });

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;
  const error = isRecord(err) ? err : {};
  const response = isRecord(error.response) ? error.response : {};
  const body = isRecord(response.data) ? response.data : {};
  const rawStatus = response.status ?? error.status ?? error.statusCode;
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  const code = body.code ?? error.code;
  const msg = getErrorMessage(err);

  if (status !== undefined && status >= 400) {
    if (status === 404)
      return toApiDatasetError({ code: 'NOT_FOUND', message: msg || '文件不存在', status });
    if (status === 429)
      return toApiDatasetError({
        code: 'RATE_LIMIT',
        message: msg || '请求过于频繁',
        status
      });
    if (status === 401 || status === 403) {
      return toApiDatasetError({
        code: 'UNAUTHORIZED',
        message: msg || '鉴权失败或无权限',
        status
      });
    }
    if (status >= 500)
      return toApiDatasetError({
        code: 'SERVER_ERROR',
        message: msg || '服务或网络异常',
        status
      });
    return toApiDatasetError({ code: 'UNKNOWN_ERROR', message: msg, status });
  }

  if (
    typeof error.code === 'string' &&
    [
      'ECONNRESET',
      'ETIMEDOUT',
      'ECONNREFUSED',
      'EAI_AGAIN',
      'ECONNABORTED',
      'ERR_NETWORK'
    ].includes(error.code)
  ) {
    return toApiDatasetError({
      code: 'NETWORK_ERROR',
      message: msg || '服务或网络异常',
      status
    });
  }
  // 接受已归一化的失败协议；未知 provider 业务码不能仅凭文案升级为 NOT_FOUND。
  if (code !== undefined) {
    if (typeof code !== 'string')
      return toApiDatasetError({ code: 'UNKNOWN_ERROR', message: msg, status });
    switch (code) {
      case 'NOT_FOUND':
      case 'RATE_LIMIT':
      case 'UNAUTHORIZED':
      case 'NETWORK_ERROR':
      case 'SERVER_ERROR':
      case 'INVALID_PARAMS':
      case 'UNKNOWN_ERROR':
        return toApiDatasetError({ code, message: msg, status });
      default:
        return toApiDatasetError({ code: 'UNKNOWN_ERROR', message: msg, status });
    }
  }

  if (/unauthorized|forbidden|no permission|无权限/i.test(msg)) {
    return toApiDatasetError({ code: 'UNAUTHORIZED', message: msg, status: status ?? 403 });
  }
  if (/rate|limit|too many|频繁|限流/i.test(msg)) {
    return toApiDatasetError({ code: 'RATE_LIMIT', message: msg, status: status ?? 429 });
  }
  if (/timeout|network|econnreset|service unavailable/i.test(msg)) {
    return toApiDatasetError({ code: 'NETWORK_ERROR', message: msg, status });
  }
  if (/not found|文件不存在|不存在/i.test(msg)) {
    return toApiDatasetError({ code: 'NOT_FOUND', message: msg, status: status ?? 404 });
  }
  return toApiDatasetError({ code: 'UNKNOWN_ERROR', message: msg || '未知错误', status });
};

/** 外部文件权限同步是否开启。字段缺失（旧数据）视为关闭。 */
export const isPermissionSyncDataset = (
  apiDatasetServer?: ApiDatasetServerType
): apiDatasetServer is ApiDatasetServerType => apiDatasetServer?.permissionSync === true;

/** ISO 8601 扩展格式：日期必填，时间与时区可选；分组用于日历与精度校验。 */
const ISO_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$/i;

/** 按公历判断当月天数：Date.UTC 会把 0–99 年映射到 1900+，不能用它校验。 */
const daysInMonth = (year: number, month: number) => {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
};

/**
 * 严格解析远端时间：只接受合法 Date、ISO 8601 字符串或整数毫秒时间戳，其余（null/布尔/非法串/小数）一律视为缺失。
 * 宽松的 `new Date(true)` / `new Date('abc')` 会把假值或 Invalid Date 带进下游，进而被当成「已确认」时间；
 * 日历非法（2026-02-30 会被归一成 03-02）同样必须拒绝并退回正文 MD5。
 * 秒小数超过 3 位时，毫秒以下必须为零（.123000 可无损折算成 123ms）；第四位起出现非零数字
 * （.123456）会让不同版本折叠成同一时间，必须拒绝。固定输出 6 位小数的 provider 仍可享受预筛。
 */
export const toValidApiFileDate = (value: unknown): Date | undefined => {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : undefined;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return undefined;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : undefined;
  }
  if (typeof value !== 'string') return undefined;

  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, fraction, offsetHour, offsetMinute] = match;
  const monthValue = Number(month);
  const dayValue = Number(day);
  if (
    monthValue < 1 ||
    monthValue > 12 ||
    dayValue < 1 ||
    dayValue > daysInMonth(Number(year), monthValue)
  )
    return undefined;
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59)) return undefined;
  if (second !== undefined && Number(second) > 59) return undefined;
  if (fraction !== undefined && /[1-9]/.test(fraction.slice(3))) return undefined;
  if (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59))
    return undefined;

  // 已验证小数第四位起全为零，截到毫秒不丢精度；不依赖运行时对超长小数的截断行为
  const normalized =
    fraction !== undefined && fraction.length > 3
      ? value.replace(/(\.\d{3})\d+/, '$1')
      : value;
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date : undefined;
};

export const filterApiDatasetServerPublicData = (apiDatasetServer?: ApiDatasetServerType) => {
  if (!apiDatasetServer) return undefined;

  const { apiServer, yuqueServer, feishuServer, dingtalkServer, permissionSync } = apiDatasetServer;

  return {
    // 白名单重建：新增开关必须同时加在这里，否则详情接口会静默丢掉字段，
    // 前端开关永远显示 false，且下次保存时把真实配置覆盖掉。
    permissionSync: permissionSync === true,
    apiServer: apiServer
      ? {
          baseUrl: apiServer.baseUrl,
          authorization: '',
          basePath: apiServer.basePath
        }
      : undefined,
    yuqueServer: yuqueServer
      ? {
          userId: yuqueServer.userId,
          token: '',
          basePath: yuqueServer.basePath
        }
      : undefined,
    feishuServer: feishuServer
      ? {
          appId: feishuServer.appId,
          appSecret: '',
          folderToken: feishuServer.folderToken
        }
      : undefined,
    dingtalkServer: dingtalkServer
      ? {
          appKey: dingtalkServer.appKey,
          appSecret: '',
          userId: dingtalkServer.userId,
          operatorId: dingtalkServer.operatorId,
          workspaceId: dingtalkServer.workspaceId,
          rootNodeId: dingtalkServer.rootNodeId,
          workspaceName: dingtalkServer.workspaceName
        }
      : undefined
  };
};
