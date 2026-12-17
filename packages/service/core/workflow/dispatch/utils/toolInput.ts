/**
 * 仅当工具或插件入参为非空键值对象时返回 `{ toolInput }`；
 * 空对象 `{}`、非对象或缺省入参时省略 `toolInput`，避免历史响应详情误渲染空参数块。
 */
export const getOptionalToolInput = <T extends Record<string, unknown>>(
  toolInput: T | null | undefined
): { toolInput?: T } =>
  toolInput &&
  typeof toolInput === 'object' &&
  !Array.isArray(toolInput) &&
  Object.keys(toolInput).length > 0
    ? { toolInput }
    : {};
