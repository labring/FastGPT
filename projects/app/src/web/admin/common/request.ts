import {
  GET as appGET,
  POST as appPOST,
  PUT as appPUT,
  DELETE as appDELETE
} from '@/web/common/api/request';

/**
 * admin 前端请求封装：复用 app 的 axios 请求实例（baseURL /api、token、错误处理）。
 *
 * UI 通过 /proApi 代理调用 pro/admin 的接口（FastGPTProUrl 配置的服务）。
 * 当 pro 服务未配置或不可达时（开源版部署），对 /proApi 请求静默降级为空数据，
 * 保证管理员页面骨架可正常渲染（不依赖商业版服务）。
 */

/** 请求层错误可能是字符串，也可能是普通对象（响应体 / axios 错误）；这里只收窄形状，字段逐个判型 */
type ApiErrorShape = {
  message?: unknown;
  error?: unknown;
  status?: number;
  code?: number;
  response?: { status?: number; data?: { message?: unknown } };
  config?: { url?: string };
};
const isApiErrorShape = (value: unknown): value is ApiErrorShape =>
  typeof value === 'object' && value !== null;

/** pro 服务未配置或不可达时的统一空分页降级结构 */
export type AdminProUnavailableFallback = {
  total: 0;
  list: never[];
};

export const isAdminProUnavailableFallback = (
  value: unknown
): value is AdminProUnavailableFallback =>
  typeof value === 'object' &&
  value !== null &&
  'total' in value &&
  'list' in value &&
  value.total === 0 &&
  Array.isArray(value.list) &&
  value.list.length === 0;

/**
 * 识别 /proApi 请求的降级条件：
 * - 代理未配置商业版服务：错误体为 `{ code: 500, message: '未配置商业版链接: ...' }`；该文案仅由 app 的
 *   /api/proApi 代理产生，且错误体上没有 config/url，只能按文案判定
 * - 商业版服务未启动：ECONNREFUSED，按请求地址确认是 /proApi，避免吞掉其它服务的连接错误
 * - 接口在商业版中不存在：404
 */
const silentDegrade404 = (error: unknown): AdminProUnavailableFallback => {
  const detail = isApiErrorShape(error) ? error : undefined;
  const text = [
    typeof error === 'string' ? error : undefined,
    typeof detail?.message === 'string' ? detail.message : undefined,
    typeof detail?.error === 'string' ? detail.error : undefined,
    typeof detail?.response?.data?.message === 'string' ? detail.response.data.message : undefined
  ]
    .filter((item): item is string => Boolean(item))
    .join(' ');

  const status = detail?.response?.status ?? detail?.status ?? detail?.code;
  const url = detail?.config?.url ?? '';

  const proUnavailable =
    text.includes('未配置商业版链接') ||
    (url.includes('/proApi/') && text.includes('ECONNREFUSED'));

  if (status === 404 || error === 'Not Found' || proUnavailable) {
    console.warn('[admin] pro 服务未配置或接口不可达，静默降级为空数据');
    return { total: 0, list: [] };
  }
  throw error;
};

export const GET = <T = undefined>(
  params: Parameters<typeof appGET>[0]
): Promise<T | AdminProUnavailableFallback> => appGET<T>(params).catch(silentDegrade404);

export const POST = <T = undefined>(
  params: Parameters<typeof appPOST>[0]
): Promise<T | AdminProUnavailableFallback> => appPOST<T>(params).catch(silentDegrade404);

export const PUT = <T = undefined>(
  params: Parameters<typeof appPUT>[0]
): Promise<T | AdminProUnavailableFallback> => appPUT<T>(params).catch(silentDegrade404);

export const DELETE = <T = undefined>(
  params: Parameters<typeof appDELETE>[0]
): Promise<T | AdminProUnavailableFallback> => appDELETE<T>(params).catch(silentDegrade404);
