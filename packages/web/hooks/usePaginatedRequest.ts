import { useEffect, useRef, useState, type SetStateAction } from 'react';
import { useMemoizedFn } from 'ahooks';
import { useTranslation } from 'next-i18next';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { useToast } from './useToast';

/** 同步可读的 state：setState 调用当下立即更新 ref，供 React commit 前的异步回调读取最新值。 */
export const useSyncState = <T>(initial: T) => {
  const [state, setReactState] = useState<T>(initial);
  const ref = useRef<T>(state);
  const setState = useMemoizedFn((next: SetStateAction<T>) => {
    const value = typeof next === 'function' ? (next as (prev: T) => T)(ref.current) : next;
    ref.current = value;
    setReactState(value);
    return value;
  });
  const getState = useMemoizedFn(() => ref.current);
  return [state, setState, getState] as const;
};

/**
 * 浏览器端同步请求取消栈（模块级单例）。
 *
 * 使用栈而非单变量以支持嵌套作用域，并在 `finally` 中保证异常时也能恢复外层上下文。
 */
const requestAbortControllerStack: AbortController[] = [];

/**
 * 在同步发起 HTTP 请求的作用域内隐式关联 `AbortController`，避免业务 API wrapper 逐层透传 `cancelToken`。
 *
 * 底层请求层（如 `request.ts`、`marketplace/src/web/api.ts`）会在同步构造请求阶段调用
 * {@link getCurrentRequestAbortController} 读取栈顶控制器并绑定 `signal`；`fn` 返回或抛错后立即出栈，
 * 已发出的异步请求各自持有已绑定的 `signal`，互不干扰。
 *
 * @remarks
 * 使用约束：
 * 1. **仅限客户端**：依赖模块级状态，禁止在 SSR / 服务端并发请求路径中使用。
 * 2. **仅覆盖同步发起的请求**：`fn` 内部须同步调用 `GET`/`POST`/`fetch`。若在发起请求前先 `await`
 *    其他异步操作，栈已弹出，请求不会在网络层 abort（仅靠 `usePaginatedRequest` 的序号丢弃过期响应）；
 *    多步异步封装请显式透传 `cancelToken`。
 * 3. **避免同步附带无关请求**：作用域内同步发出的所有未显式指定 `cancelToken` 的请求都会共享该
 *    `controller` 并在取消时一并中止；无关副作用请求请移出作用域或显式传入独立 `cancelToken`。
 * 4. **显式传参优先**：底层请求显式传入 `cancelToken` 时优先级高于栈顶隐式值。
 * 5. **单模块实例前提**：分页 Hook 与底层请求层必须解析到同一份模块实例。
 */
export const withRequestAbortController = <T>(controller: AbortController, fn: () => T): T => {
  requestAbortControllerStack.push(controller);
  try {
    return fn();
  } finally {
    requestAbortControllerStack.pop();
  }
};

/**
 * 读取当前同步调用栈顶关联的 `AbortController`（由 {@link withRequestAbortController} 注入）。
 *
 * @remarks
 * 仅供底层 HTTP 请求入口在同步发起请求阶段调用，且应遵循 `explicitCancelToken ?? getCurrentRequestAbortController()`，
 * 保证调用方显式传入的 `cancelToken` 始终优先。
 */
export const getCurrentRequestAbortController = (): AbortController | undefined =>
  requestAbortControllerStack.at(-1);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 深比较查询参数（支持原始值、Date、Array 与普通对象），用于避免内联 params 每次渲染触发重查。 */
export const isPaginationParamsEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => isPaginationParamsEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) && isPaginationParamsEqual(a[key], b[key])
    );
  }
  return false;
};

/** 仅当深层值发生变化时更新引用，使内联 params 对象可作为稳定的刷新依赖。 */
export const useStablePaginationParams = <T>(params: T): T => {
  const [stable, setStable] = useState(params);
  if (!isPaginationParamsEqual(stable, params)) {
    setStable(params);
    return params;
  }
  return stable;
};

/** 一个实例只管理一个可相互替换的请求方向。同步锁覆盖 React 提交前的重复触发。 */
export function usePaginatedRequest(showErrorToast = true) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const requestIdRef = useRef(0);
  const active = useRef<AbortController>();
  const [isLoading, setLoading] = useState(false);
  const [isInitialLoading, setInitialLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const cancel = useMemoizedFn(() => {
    requestIdRef.current++;
    active.current?.abort();
    active.current = undefined;
  });
  useEffect(() => cancel, [cancel]);

  const reset = useMemoizedFn(() => {
    cancel();
    setLoading(false);
    setInitialLoading(false);
    setError(null);
  });

  const run = async <T>(
    request: (controller: AbortController) => Promise<T>,
    {
      initial = false,
      silent = false,
      onSuccess,
      onError
    }: {
      initial?: boolean;
      silent?: boolean;
      onSuccess: (response: T) => void;
      onError?: (reason: unknown) => void;
    }
  ) => {
    cancel();
    const id = requestIdRef.current;
    const controller = new AbortController();
    active.current = controller;
    setError(null);
    setInitialLoading(initial && !silent);
    setLoading(!silent);
    try {
      const response = await request(controller);
      if (requestIdRef.current !== id || controller.signal.aborted) return;
      setError(null);
      onSuccess(response);
      return response;
    } catch (reason) {
      if (
        requestIdRef.current !== id ||
        controller.signal.aborted ||
        (typeof reason === 'object' && reason && 'code' in reason && reason.code === 'ERR_CANCELED')
      )
        return;
      setError(reason instanceof Error ? reason : new Error(String(reason)));
      onError?.(reason);
      if (showErrorToast)
        toast({
          title: getErrText(reason, t('common:core.chat.error.data_error')),
          status: 'error'
        });
    } finally {
      if (requestIdRef.current === id) {
        active.current = undefined;
        setLoading(false);
        setInitialLoading(false);
      }
    }
  };

  return { run, reset, active, isLoading, isInitialLoading, error };
}
