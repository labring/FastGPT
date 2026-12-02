import { getDatasetVectorTableName } from '../constants';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '../../logger';

const logger = getLogger(LogCategories.INFRA.VECTOR);

const MIN_MILVUS_VERSION = { major: 2, minor: 5, patch: 16 };

export type MilvusVersionClient = {
  getVersion: () => Promise<{ version: string }>;
};

export type MilvusFullTextCapabilityClient = {
  describeCollection: (data: { collection_name: string }) => Promise<{
    schema?: {
      fields?: ReadonlyArray<{
        name: string;
        type_params?: ReadonlyArray<{ key: string | number; value: unknown }>;
      }>;
      functions?: ReadonlyArray<{
        type: unknown;
        input_field_names?: readonly string[];
        output_field_names?: readonly string[];
      }>;
    };
  }>;
  describeIndex: (data: { collection_name: string; index_name: string }) => Promise<{
    index_descriptions?: ReadonlyArray<{
      field_name: string;
      params?: ReadonlyArray<{ key: string; value: unknown }>;
    }>;
  }>;
};

export const parseMilvusVersion = (
  version: string
): { major: number; minor: number; patch: number } => {
  const m = version
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) throw new Error(`Unable to parse Milvus version from server: ${version}`);
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
};

export const assertMilvusVersion = async (client: MilvusVersionClient): Promise<void> => {
  let version = '';
  try {
    version = (await client.getVersion()).version;
  } catch (error) {
    throw new Error(`Failed to get Milvus version: ${getErrText(error)}`);
  }
  const { major, minor, patch } = parseMilvusVersion(version);
  const belowMin =
    major < MIN_MILVUS_VERSION.major ||
    (major === MIN_MILVUS_VERSION.major && minor < MIN_MILVUS_VERSION.minor) ||
    (major === MIN_MILVUS_VERSION.major &&
      minor === MIN_MILVUS_VERSION.minor &&
      patch < MIN_MILVUS_VERSION.patch);
  if (belowMin) {
    throw new Error(
      `Milvus version ${version} is not supported. FastGPT requires Milvus 2.5.16+. Please upgrade your Milvus instance.`
    );
  }
  logger.info('Milvus version verified', { version });
};

/**
 * collection 过滤子句构建。
 * embRecall 与 fullTextRecall 共用同一实现，避免两处漂移。
 * 交集语义:filterCollectionIdList 与 forbidCollectionIdList 的交集项从 forbid 侧剔除
 * (不追加 forbid),同时从 filter 侧剔除(不进 filter);empty=true 表示过滤集合收缩为空,
 * 调用方应短路返回空结果不查库。
 */
export const buildCollectionFilter = (props: {
  forbidCollectionIdList: string[];
  filterCollectionIdList?: string[];
}): { collectionIdQuery: string; forbidColQuery: string; empty: boolean } => {
  const { forbidCollectionIdList, filterCollectionIdList } = props;

  // Forbid collection:交集项从 forbid 中剔除
  const formatForbidCollectionIdList = (() => {
    if (!filterCollectionIdList) return forbidCollectionIdList;
    return forbidCollectionIdList
      .map((id) => String(id))
      .filter((id) => !filterCollectionIdList.includes(id));
  })();
  const forbidColQuery =
    formatForbidCollectionIdList.length > 0
      ? `and (collectionId not in [${formatForbidCollectionIdList.map((id) => `"${id}"`).join(',')}])`
      : '';

  // Filter collection id:交集项从 filter 中剔除
  const formatFilterCollectionId = (() => {
    if (!filterCollectionIdList) return;
    return filterCollectionIdList
      .map((id) => String(id))
      .filter((id) => !forbidCollectionIdList.includes(id));
  })();
  const collectionIdQuery = formatFilterCollectionId
    ? `and (collectionId in [${formatFilterCollectionId.map((id) => `"${id}"`).join(',')}])`
    : ``;

  return {
    collectionIdQuery,
    forbidColQuery,
    empty: !!formatFilterCollectionId && formatFilterCollectionId.length === 0
  };
};

/**
 * 能力探测:校验 modeldata_v2 的 BM25 全文配置完整。
 * 只查字段存在不够——已存在的集合可能缺少 BM25 function、sparse 索引或 analyzer 配置
 * (旧版本/手工建集合),检索会静默失败,这里在启动/迁移前把三类配置一并核验:
 * 1. text 字段存在且配置了 analyzer(text 带 analyzer_params 才有 BM25 分词输入)
 * 2. sparse 字段存在,且存在 text -> sparse 的 BM25 function
 * 3. sparse 索引存在且 metric 为 BM25(全文检索依赖该索引)
 */
export const assertFullTextCapability = async (
  client: MilvusFullTextCapabilityClient
): Promise<void> => {
  const collectionName = getDatasetVectorTableName();
  const desc = await client.describeCollection({ collection_name: collectionName });
  const fields = desc.schema?.fields ?? [];
  const textField = fields.find((f) => f.name === 'text');
  const sparseField = fields.find((f) => f.name === 'sparse');
  // functions 是 schema 的子对象(与 fields 平级),不在 describeCollection 顶层。
  const bm25Function = (desc.schema?.functions ?? []).find(
    (f) =>
      // proto 以 enums:String 加载,describeCollection 返回的 function type 是字符串 'BM25'
      // SDK 不同版本可能返回数值枚举 1 或字符串 'BM25',两者都兼容。
      (String(f.type) === 'BM25' || Number(f.type) === 1) &&
      f.input_field_names?.includes('text') &&
      f.output_field_names?.includes('sparse')
  );
  // analyzer 配置在字段 type_params 键值对中(与 metric_type 同理,proto 无顶层 analyzer_params 字段)。
  const analyzerParams = (textField?.type_params ?? []).find(
    (p) => p.key === 'analyzer_params'
  )?.value;
  if (!textField || !sparseField || !bm25Function || !analyzerParams) {
    throw new Error(
      `Milvus full-text unsupported: ${collectionName} missing BM25 function / text analyzer / sparse field (need Milvus 2.5.16+)`
    );
  }

  // sparse 索引必须为 BM25 指标,否则 BM25 检索无法命中。
  // IndexDescription 无 metric_type 顶层字段,指标在 params 键值对中。
  const indexRes = await client.describeIndex({
    collection_name: collectionName,
    index_name: 'sparse_BM25'
  });
  const sparseIndex = (indexRes.index_descriptions ?? []).find((i) => i.field_name === 'sparse');
  const metricType = (sparseIndex?.params ?? []).find((p) => p.key === 'metric_type')?.value;
  if (!sparseIndex || metricType !== 'BM25') {
    throw new Error(
      `Milvus full-text unsupported: ${collectionName} sparse index missing or metric is not BM25`
    );
  }
};
