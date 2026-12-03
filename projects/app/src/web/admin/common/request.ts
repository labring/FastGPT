import {
  GET as appGET,
  POST as appPOST,
  PUT as appPUT,
  DELETE as appDELETE
} from '@/web/common/api/request';

/** app 请求实例的 ConfigType（非导出，通过参数类型推断） */
type ConfigType = NonNullable<Parameters<typeof appGET>[0]['config']>;

/** pro 服务未配置或不可达时的默认空分页降级结构 */
export type AdminProUnavailableFallback = {
  total: 0;
  list: never[];
};

type AdminFallbackConfig<TFallback> = ConfigType & {
  /** 非分页接口可声明 /proApi 不可达时的缺省返回值（如 undefined 或空图表对象） */
  fallback: TFallback;
};

type WithFallbackConfig<TArgs extends { config?: ConfigType }, TFallback> = Omit<
  TArgs,
  'config'
> & {
  config: AdminFallbackConfig<TFallback>;
};

type AdminRequestFn<TArgs extends { config?: ConfigType }> = {
  <T = undefined, TFallback = T>(
    args: WithFallbackConfig<TArgs, TFallback>
  ): Promise<T | TFallback>;
  <T = undefined>(args: TArgs): Promise<T | AdminProUnavailableFallback>;
};

const hasFallbackArgs = <TArgs extends { config?: ConfigType }, TFallback>(
  args: TArgs | WithFallbackConfig<TArgs, TFallback>
): args is WithFallbackConfig<TArgs, TFallback> =>
  typeof args.config === 'object' && args.config !== null && 'fallback' in args.config;

const createEmptyPaginationFallback = (): AdminProUnavailableFallback => ({ total: 0, list: [] });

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

/**
 * 识别 /proApi 请求的降级条件：
 * - 代理未配置商业版服务：错误体为 `{ code: 500, message: '未配置商业版链接: ...' }`；该文案仅由 app 的
 *   /api/proApi 代理产生，且错误体上没有 config/url，只能按文案判定
 * - 商业版服务未启动：ECONNREFUSED，按请求地址确认是 /proApi，避免吞掉其它服务的连接错误
 * - 接口在商业版中不存在：404
 */
const isProUnavailableError = (error: unknown): boolean => {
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

  return status === 404 || error === 'Not Found' || proUnavailable;
};

const degradeProUnavailable = <TFallback>(error: unknown, fallback: TFallback): TFallback => {
  if (isProUnavailableError(error)) {
    console.warn('[admin] pro 服务未配置或接口不可达，静默降级为空数据');
    return fallback;
  }
  throw error;
};

const createAdminRequestMethod = <TArgs extends { config?: ConfigType }>(
  method: <T = undefined>(args: TArgs) => Promise<T>
): AdminRequestFn<TArgs> => {
  function adminRequest<T = undefined, TFallback = T>(
    args: WithFallbackConfig<TArgs, TFallback>
  ): Promise<T | TFallback>;
  function adminRequest<T = undefined>(args: TArgs): Promise<T | AdminProUnavailableFallback>;
  function adminRequest<T = undefined, TFallback = AdminProUnavailableFallback>(
    args: TArgs | WithFallbackConfig<TArgs, TFallback>
  ): Promise<T | TFallback | AdminProUnavailableFallback> {
    if (hasFallbackArgs(args)) {
      const { fallback, ...requestConfig } = args.config;
      return method<T>({ ...args, config: requestConfig } as TArgs).catch((error) =>
        degradeProUnavailable(error, fallback)
      );
    }
    return method<T>(args).catch((error) =>
      degradeProUnavailable(error, createEmptyPaginationFallback())
    );
  }

  return adminRequest;
};

export const GET = createAdminRequestMethod<Parameters<typeof appGET>[0]>(appGET);
export const POST = createAdminRequestMethod<Parameters<typeof appPOST>[0]>(appPOST);
export const PUT = createAdminRequestMethod<Parameters<typeof appPUT>[0]>(appPUT);
export const DELETE = createAdminRequestMethod<Parameters<typeof appDELETE>[0]>(appDELETE);
