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

const requestAbortControllerStack: AbortController[] = [];

/** 在同步发起 HTTP 请求的作用域内自动关联 AbortController，避免逐层透传 cancelToken。 */
export const withRequestAbortController = <T>(controller: AbortController, fn: () => T): T => {
  requestAbortControllerStack.push(controller);
  try {
    return fn();
  } finally {
    requestAbortControllerStack.pop();
  }
};

/** 读取当前同步调用栈中关联的 AbortController（若存在）。 */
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
