import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';

/**
 * 前端 HTTP 响应读边界归一化辅助函数。
 *
 * 所有响应包含 ReadSchema 枚举的客户端接口统一在 web api 层通过本组函数收口：
 * - 外层必需对象或必需数组缺失/畸形时直接抛带本地化文案 key 的 `TypeError`，把损坏响应交给
 *   `usePagination` / `useRequest` 既有错误处理（保留上一页有效数据、不合成伪成功响应）；
 * - 合法空数组原样保留，仅在字段级把跨版本未知枚举安全降级为 `'unknown'` 或 `undefined`。
 */
const createInvalidResponseError = (detail: string) =>
  new TypeError(i18nT('common:core.chat.error.data_error'), { cause: detail });

/**
 * 校验 HTTP 响应外层为非空对象；若业务体为 null、原始值或数组则抛错，保留调用方既有错误处理。
 */
export const assertResponseObject = <TRes>(response: TRes, label: string): TRes => {
  if (!isPlainRecord(response)) {
    throw createInvalidResponseError(`Invalid ${label} response payload`);
  }
  return response;
};

type ListItemOf<TRes> = TRes extends { list: readonly (infer TItem)[] } ? TItem : never;

export const normalizeListResponse = <TRes extends { list: readonly unknown[] }>(
  response: TRes,
  normalizeItem: (item: ListItemOf<TRes>) => ListItemOf<TRes>
): Omit<TRes, 'list'> & { list: ListItemOf<TRes>[] } => {
  if (!isPlainRecord(response) || !Array.isArray(response.list)) {
    throw createInvalidResponseError('Invalid list response payload');
  }
  return {
    ...response,
    list: response.list.map((item) => {
      const validItem = assertResponseObject(item, 'list item');
      return normalizeItem(validItem as ListItemOf<TRes>);
    })
  };
};

/**
 * 归一化必需数组型 HTTP 响应体；非数组响应直接抛错保留失败语义，合法空数组原样保留。
 */
export const normalizeArrayResponse = <TItem>(
  response: readonly TItem[],
  normalizeItem: (item: TItem) => TItem
): TItem[] => {
  if (!Array.isArray(response)) {
    throw createInvalidResponseError('Invalid array response payload');
  }
  return response.map(normalizeItem);
};
