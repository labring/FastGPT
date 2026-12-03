import { useTranslation as useNextTranslation } from 'next-i18next';
import type { TFunction } from 'i18next';
import { useMemo, type ReactNode } from 'react';
import { I18N_NAMESPACES_MAP } from '../i18n/constants';

export type SafeTranslation<T extends TFunction> = T &
  ((key: string | readonly string[] | null | undefined, ...args: any[]) => string);

export type SafeNodeTranslation = (node: ReactNode) => ReactNode;

const hasExplicitNsOption = (args: unknown[]): boolean => {
  const optionArg = typeof args[0] === 'string' ? args[1] : args[0];
  if (!optionArg || typeof optionArg !== 'object' || Array.isArray(optionArg)) return false;
  const ns = (optionArg as { ns?: unknown }).ns;
  if (typeof ns === 'string') return ns.length > 0;
  if (Array.isArray(ns)) return ns.some((item) => typeof item === 'string' && item.length > 0);
  return false;
};

/**
 * 为 i18next 翻译函数增加动态 key 与候选 key 数组兜底：空值返回空字符串，
 * 未显式指定 `ns` 选项时过滤未知 namespace 避免业务数据误触发异常或渲染为空字符串。
 */
export const createSafeTranslation = <T extends TFunction>(originalT: T): SafeTranslation<T> => {
  const translate = (key: string | readonly string[], ...args: any[]): any =>
    Reflect.apply(originalT, undefined, [key, ...args]);
  const t = (key: unknown, ...args: any[]): string => {
    if (key === null || key === undefined) return '';
    const explicitNs = hasExplicitNsOption(args);
    if (Array.isArray(key)) {
      if (key.length === 0) return '';
      if (explicitNs) {
        return translate(key, ...args);
      }
      const validKeys = key.filter(
        (item): item is string =>
          typeof item === 'string' && Object.hasOwn(I18N_NAMESPACES_MAP, item.split(':')[0])
      );
      if (validKeys.length === 0) {
        return typeof key[0] === 'string' ? key[0] : '';
      }
      return translate(validKeys, ...args);
    }
    if (typeof key !== 'string') return String(key);
    if (!key) return '';

    if (!explicitNs && !Object.hasOwn(I18N_NAMESPACES_MAP, key.split(':')[0])) {
      return key;
    }

    return translate(key, ...args);
  };

  return t as SafeTranslation<T>;
};

/**
 * 用于渲染可能为 i18n key 字符串或自定义 JSX 节点的 UI 标签：字符串走安全翻译，其余 ReactNode 原样透传。
 */
export const createSafeNodeTranslation =
  <T extends TFunction>(t: SafeTranslation<T>): SafeNodeTranslation =>
  (node) =>
    typeof node === 'string' ? t(node) : node;

export function useSafeTranslation() {
  const { t: originalT, ...rest } = useNextTranslation();
  const { t, tNode } = useMemo(() => {
    const safeT = createSafeTranslation<typeof originalT>(originalT);
    return {
      t: safeT,
      tNode: createSafeNodeTranslation(safeT)
    };
  }, [originalT]);

  return {
    t,
    tNode,
    ...rest
  };
}
