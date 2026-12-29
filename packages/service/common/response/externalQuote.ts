import type {
  SearchDataResponseItemType,
  SearchDataResponseQuoteItemType
} from '@fastgpt/global/core/dataset/type';

/** 服务端内部检索结果类型：仅在召回落库与服务端 `quoteAuth` 校验阶段携带目标身份指纹，严禁进入公开出站 DTO。 */
export type InternalSearchDataResponseItemType = SearchDataResponseItemType & {
  externalTargetFingerprint?: string;
};

export type InternalSearchDataResponseQuoteItemType = SearchDataResponseQuoteItemType & {
  externalTargetFingerprint?: string;
};

export type ExternalQuoteChunkLookupInput = {
  quoteId: string;
  datasetId: string;
  documentId?: string;
  chunkId?: string;
  expectedTargetFingerprint?: string;
  chunkIndex?: number;
  sourceName?: string;
};

/** 剥离仅限服务端使用的外部目标身份指纹字段，避免经出站响应或客户端 DTO 泄露。 */
export function stripExternalTargetFingerprint<T extends Record<string, unknown>>(
  item: T
): T extends unknown ? Omit<T, 'externalTargetFingerprint'> : never;
export function stripExternalTargetFingerprint(item: Record<string, unknown>) {
  if (!('externalTargetFingerprint' in item)) {
    return item;
  }
  const { externalTargetFingerprint: _fingerprint, ...rest } = item;
  return rest;
}

/** 从服务端持久化引用记录中读取内部外部目标指纹，仅用于后端鉴权校验。 */
export const getExternalTargetFingerprint = (item: unknown): string | undefined => {
  if (!item || typeof item !== 'object') {
    return undefined;
  }
  const value = Reflect.get(item, 'externalTargetFingerprint');
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
};
