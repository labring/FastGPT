import type { NativeFullTextProvider } from '@fastgpt/global/core/dataset/fullText/schema';
import { getVectorType, type VectorType } from '../constants';
import type { NativeFullTextAdapter } from './type';
import { getLogger, LogCategories } from '../../logger';
import {
  preparePgFullText,
  assertPgFullTextCapability,
  getPgFullTextMetadata,
  fillPgFullText,
  findMissingPgVectorIds,
  searchPgFullText
} from '../pg/fullText';
import { OceanBaseFullTextAdapter } from '../oceanbase/fullText';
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

/** 单层原生全文迁移/检索适配器工厂（覆盖 4 SQL + MongoDB，Milvus 无需迁移）。 */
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
    return new OceanBaseFullTextAdapter(provider);
  })();
  if (provider !== 'pg' && provider !== 'mongo') {
    // 共用后台准备任务。PG 用 SQL 会话锁串行化并响应中止信号；Mongo 建索引在 fullTextIndex 内合并去重。
    const prepare = adapter.prepare.bind(adapter);
    let preparing: ReturnType<NativeFullTextAdapter['prepare']> | undefined;
    adapter.prepare = () => {
      preparing ??= prepare().finally(() => {
        preparing = undefined;
      });
      return preparing;
    };
  }
  adapters.set(provider, adapter);
  return adapter;
};

/**
 * PG、OceanBase、SeekDB、openGauss 和 MongoDB 在基础表/集合与全文列就绪后异步准备全文索引。
 * 失败仅记录告警，迁移仍会重新准备并严格核验；索引构建不代表允许原生切读。
 * 此处仅解除应用启动等待，数据库自身的建索引锁仍由各 provider 管理。
 */
export const startFullTextIndexBuild = (provider: NativeFullTextProvider): void => {
  void getFullTextAdapter(provider)
    .prepare()
    .catch((error) => {
      getLogger(LogCategories.INFRA.VECTOR).warn('Full-text background index build failed', {
        provider,
        error
      });
    });
};
