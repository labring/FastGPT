import { useTranslation as useNextTranslation } from 'next-i18next';
import type { TFunction } from 'i18next';
import { useMemo, type ReactNode } from 'react';
import { I18N_NAMESPACES_MAP } from '../i18n/constants';

export type SafeTranslation<T extends TFunction> = T & {
  (key: string | readonly string[] | null | undefined, ...args: any[]): string;
  (key: ReactNode, ...args: any[]): ReactNode;
};

/**
 * 为 i18next 翻译函数增加动态 key、候选 key 数组与 ReactNode 兜底：空值返回空字符串，
 * 字符串数组过滤未知 namespace 后委托 i18next 候选回退，非字符串（如 ReactElement）原样透传，
 * 未知 namespace 原样返回，避免业务数据中的未注册翻译 key 触发异常或渲染为空字符串。
 */
export const createSafeTranslation = <T extends TFunction>(originalT: T): SafeTranslation<T> => {
  const translate = originalT as unknown as (key: string | string[], ...args: any[]) => string;
  const t = (key: unknown, ...args: any[]): ReactNode => {
    if (key === null || key === undefined) return '';
    if (Array.isArray(key) && key.every((item): item is string => typeof item === 'string')) {
      const validKeys = key.filter((k) => Object.hasOwn(I18N_NAMESPACES_MAP, k.split(':')[0]));
      if (validKeys.length === 0) return key[0] ?? '';
      return translate(validKeys, ...args);
    }
    if (typeof key !== 'string') return key as ReactNode;
    if (!key) return '';

    const ns = key.split(':')[0];
    if (!Object.hasOwn(I18N_NAMESPACES_MAP, ns)) {
      return key;
    }

    return translate(key, ...args);
  };

  return t as SafeTranslation<T>;
};

export function useSafeTranslation() {
  const { t: originalT, ...rest } = useNextTranslation();
  const t = useMemo(() => createSafeTranslation<typeof originalT>(originalT), [originalT]);

  return {
    t,
    ...rest
  };
}
