import type { NativeFullTextProvider } from '@fastgpt/global/core/dataset/fullText/schema';
import { getVectorType, type VectorType } from '../constants';
import type { NativeFullTextAdapter } from './type';
import {
  preparePgFullText,
  assertPgFullTextCapability,
  getPgFullTextMetadata,
  fillPgFullText,
  findMissingPgVectorIds,
  searchPgFullText
} from '../pg/fullText';
import { getOceanBaseFullTextAdapter } from '../oceanbase/fullText';
import {
  prepareOpenGaussFullText,
  assertOpenGaussFullTextCapability,
  getOpenGaussFullTextMetadata,
  fillOpenGaussFullText,
  findMissingOpenGaussVectorIds,
  searchOpenGaussFullText
} from '../opengauss/fullText';
import { mongoFullTextAdapter } from '../mongo/fullText';

const adapters = new Map<NativeFullTextProvider, NativeFullTextAdapter>();

/** 单向原生全文迁移/探测适配器工厂（覆盖 4 SQL + MongoDB，Milvus 无需迁移）。 */
export const getFullTextAdapter = (
  provider: VectorType = getVectorType()
): NativeFullTextAdapter => {
  if (provider === 'milvus') {
    throw new Error('milvus uses its own native full-text index without migration adapter');
  }
  const cached = adapters.get(provider);
  if (cached) return cached;
  const adapter: NativeFullTextAdapter = (() => {
    if (provider === 'mongo') return mongoFullTextAdapter;
    if (provider === 'pg')
      return {
        provider,
        prepare: preparePgFullText,
        assertCapability: assertPgFullTextCapability,
        getMetadata: getPgFullTextMetadata,
        fill: fillPgFullText,
        findMissingVectorIds: findMissingPgVectorIds,
        search: searchPgFullText
      };
    if (provider === 'opengauss')
      return {
        provider,
        prepare: prepareOpenGaussFullText,
        assertCapability: assertOpenGaussFullTextCapability,
        getMetadata: getOpenGaussFullTextMetadata,
        fill: fillOpenGaussFullText,
        findMissingVectorIds: findMissingOpenGaussVectorIds,
        search: searchOpenGaussFullText
      };
    return getOceanBaseFullTextAdapter(provider);
  })();
  adapters.set(provider, adapter);
  return adapter;
};
