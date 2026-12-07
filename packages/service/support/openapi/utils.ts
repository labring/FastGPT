import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ApiKeyScopeSchema } from '@fastgpt/global/support/openapi/schema';
import type { ApiKeyScope } from '@fastgpt/global/support/openapi/schema';

const normalizeAppIdRecordInput = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'toHexString' in value &&
    typeof value.toHexString === 'function'
  ) {
    return String(value.toHexString());
  }
  throw new Error('Invalid API Key application ID');
};

/**
 * 显式类型优先；缺 type 的历史 Key 统一沿用个人权限，旧 appId 仅规范化为默认应用。
 * null/空 appId 表示无默认目标；非法类型或应用绑定抛错，绝不把显式 app 降级为个人权限。
 */
export const resolveApiKeyScope = (record: { type?: unknown; appId?: unknown }): ApiKeyScope => {
  const hasAppId = record.appId !== undefined && record.appId !== null && record.appId !== '';
  const normalizedAppId = hasAppId ? normalizeAppIdRecordInput(record.appId) : undefined;
  const type = record.type === undefined ? ApiKeyTypeEnum.personal : record.type;
  const scope = ApiKeyScopeSchema.parse({
    type,
    ...(normalizedAppId !== undefined
      ? type === ApiKeyTypeEnum.personal
        ? { defaultAppId: normalizedAppId }
        : { appId: normalizedAppId }
      : {})
  });
  if (scope.type === ApiKeyTypeEnum.app) return { ...scope, appId: scope.appId.toLowerCase() };
  return scope.defaultAppId ? { ...scope, defaultAppId: scope.defaultAppId.toLowerCase() } : scope;
};
