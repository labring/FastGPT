/**
 * 前端 HTTP 响应读边界归一化辅助函数。
 *
 * 所有响应包含 ReadSchema 枚举的客户端接口统一在 web api 层通过本组函数收口，
 * 确保在「旧前端 + 新服务端」滚动升级窗口下未知枚举值仍稳定回退为 `'unknown'` 或 `undefined`，
 * 避免各处重复手写 `.then` 样板或漏判 `Array.isArray`。
 */
type ListItemOf<TRes> = TRes extends { list?: readonly (infer TItem)[] } ? TItem : never;

export const normalizeListResponse = <TRes extends { list?: readonly unknown[] }>(
  response: TRes,
  normalizeItem: (item: ListItemOf<TRes>) => ListItemOf<TRes>
): Omit<TRes, 'list'> & { list: ListItemOf<TRes>[] } => ({
  ...response,
  list: Array.isArray(response?.list)
    ? response.list.map((item) => normalizeItem(item as ListItemOf<TRes>))
    : []
});

/**
 * 归一化数组型 HTTP 响应体；非数组响应安全降级为空数组。
 */
export const normalizeArrayResponse = <TItem>(
  response: readonly TItem[] | undefined | null,
  normalizeItem: (item: TItem) => TItem
): TItem[] => (Array.isArray(response) ? response.map(normalizeItem) : []);
