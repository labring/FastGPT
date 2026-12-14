import { assertNumericVectorIds } from '../type';
import { ConsistencyLevelEnum, ErrorCode, LoadState, MilvusClient } from '@zilliz/milvus2-sdk-node';
import type {
  FieldType,
  FunctionObject
} from '@zilliz/milvus2-sdk-node/dist/milvus/types/Collection';
import type { CreateIndexSimpleReq } from '@zilliz/milvus2-sdk-node/dist/milvus/types/MilvusIndex';
import {
  DatasetVectorDbName,
  DatasetVectorTableNameV2,
  MILVUS_ADDRESS,
  MILVUS_TOKEN,
  getDatasetVectorTableName
} from '../constants';
import { assertFullTextCapability, assertMilvusVersion, buildCollectionFilter } from './fullText';
import { resolveMutationErrIndex } from './utils';
import {
  buildAnalyzerParams,
  createBM25Function,
  createFullTextFieldDefs,
  createFullTextIndexParams,
  getMilvusLanguageIdentifier,
  MILVUS_QUERY_MAX_LENGTH,
  MILVUS_TEXT_MAX_LENGTH,
  truncateFullTextByBytes
} from './fullTextConfig';
import type { VectorControllerType } from '../type';
import { getLogger, LogCategories } from '../../logger';
import { customNanoid } from '@fastgpt/global/common/string/tools';

const logger = getLogger(LogCategories.INFRA.VECTOR);

type EnsureCollectionOptions = {
  description: string;
  enableDynamicField?: boolean;
  fields: FieldType[];
  index_params: Omit<CreateIndexSimpleReq, 'collection_name'>[];
  functions?: FunctionObject[];
};

export class MilvusCtrl implements VectorControllerType {
  constructor() {}
  getClient = async () => {
    if (!MILVUS_ADDRESS) {
      return Promise.reject('MILVUS_ADDRESS is not set');
    }
    if (global.milvusClient) return global.milvusClient;

    global.milvusClient = new MilvusClient({
      address: MILVUS_ADDRESS,
      token: MILVUS_TOKEN
    });
    await global.milvusClient.connectPromise;

    logger.info('Milvus connected', { address: MILVUS_ADDRESS });

    return global.milvusClient;
  };

  /**
   * 幂等创建并加载集合。
   * modeldata 与 modeldata_v2 共用同一套样板:hasCollection → createCollection → getLoadState → loadCollectionSync。
   */
  private async ensureCollection(
    client: MilvusClient,
    name: string,
    options: EnsureCollectionOptions
  ) {
    const { value: hasCollection } = await client.hasCollection({
      collection_name: name
    });
    if (!hasCollection) {
      const result = await client.createCollection({
        collection_name: name,
        ...options
      });

      logger.info('Milvus collection created', {
        collection: name,
        result
      });
    }

    const { state } = await client.getLoadState({
      collection_name: name
    });

    if (state === LoadState.LoadStateNotExist || state === LoadState.LoadStateNotLoad) {
      await client.loadCollectionSync({
        collection_name: name
      });
      logger.info('Milvus collection loaded', { collection: name });
    }
  }

  init: VectorControllerType['init'] = async () => {
    const client = await this.getClient();

    // init db(zilliz cloud will error)
    try {
      const { db_names } = await client.listDatabases();

      if (!db_names.includes(DatasetVectorDbName)) {
        await client.createDatabase({
          db_name: DatasetVectorDbName
        });
      }

      await client.useDatabase({
        db_name: DatasetVectorDbName
      });
    } catch (error) {
      logger.warn('Milvus database initialization skipped or failed', { error });
    }

    await assertMilvusVersion(client);

    await this.ensureCollection(client, DatasetVectorTableNameV2, {
      description: 'Store dataset vector + BM25 full-text (single table)',
      enableDynamicField: true,
      fields: createFullTextFieldDefs(buildAnalyzerParams(getMilvusLanguageIdentifier())),
      index_params: [
        {
          field_name: 'vector',
          index_name: 'vector_HNSW',
          index_type: 'HNSW',
          metric_type: 'IP',
          params: { efConstruction: 256, M: 32 }
        },
        ...createFullTextIndexParams()
      ],
      functions: [createBM25Function()]
    });

    await assertFullTextCapability(client);
    logger.info('Milvus full-text capability verified');
  };

  insert: VectorControllerType['insert'] = async (props, beforeInsert) => {
    const client = await this.getClient();
    const { teamId, datasetId, collectionId, vectors, texts } = props;

    // 单表方案:BM25 文本随向量一并写入 modeldata_v2。texts 缺失会让全文行静默变空文本、
    // 全文检索永远命中不了,故 Milvus 分支强制要求 texts 存在且与 vectors 一一对应;
    // 数组元素允许空串(imageEmbedding 不索引文本,与迁移行为一致)。
    if (texts === undefined) {
      throw new Error('Milvus insert requires texts (per-vector BM25 text)');
    }
    if (texts.length !== vectors.length) {
      throw new Error(
        `Milvus insert texts length (${texts.length}) does not match vectors length (${vectors.length})`
      );
    }

    const generateId = () => {
      // in js, the max safe integer is 2^53 - 1: 9007199254740991
      // so we can generate a random number between 1-8 as the first digit
      // and the rest 15 digits can be random
      const firstDigit = customNanoid('12345678', 1);
      const restDigits = customNanoid('1234567890', 15);
      return Number(`${firstDigit}${restDigits}`);
    };

    const collectionName = getDatasetVectorTableName();

    const data = vectors.map((vector, index) => ({
      id: generateId(),
      vector,
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      createTime: Date.now(),
      // 单表方案:provider=milvus 时全文 text 随向量一并写入 modeldata_v2。
      // VarChar max_length 按 UTF-8 字节计,写入前按字节截断,避免中文等多字节文本超限导致插入失败
      text: truncateFullTextByBytes(texts[index] ?? '', MILVUS_TEXT_MAX_LENGTH)
    }));
    await beforeInsert?.();
    const result = await client.insert({ collection_name: collectionName, data });

    // SDK 的 insert 不校验 status.error_code:服务端失败可能 resolve 而非 reject。
    // 部分失败时抛错并保留写入登记，返回子集会与原输入错位映射 dataId。
    const errIndex = resolveMutationErrIndex(result, vectors.length);
    if (errIndex.length > 0) {
      throw new Error(
        `Milvus insert rejected ${errIndex.length}/${vectors.length} rows: ${
          result.status?.reason || 'see err_index'
        }`
      );
    }

    const insertIds = (() => {
      if ('int_id' in result.IDs) {
        return result.IDs.int_id.data.map((id) => String(id));
      }
      return result.IDs.str_id.data.map((id) => String(id));
    })();

    return {
      insertIds
    };
  };
  delete: VectorControllerType['delete'] = async (props) => {
    const { teamId } = props;
    const client = await this.getClient();

    const teamIdWhere = `(teamId=="${String(teamId)}")`;
    const where = await (() => {
      if ('collectionId' in props) {
        assertNumericVectorIds(props.idList);
        return `datasetId == ${JSON.stringify(props.datasetId)} and collectionId == ${JSON.stringify(props.collectionId)} and id in [${props.idList.join(',')}]`;
      }
      if ('id' in props && props.id) return `(id==${String(props.id)})`;

      if ('datasetIds' in props && props.datasetIds) {
        const datasetIdWhere = `(datasetId in [${props.datasetIds
          .map((id) => `"${String(id)}"`)
          .join(',')}])`;

        if ('collectionIds' in props && props.collectionIds) {
          return `${datasetIdWhere} and (collectionId in [${props.collectionIds
            .map((id) => `"${String(id)}"`)
            .join(',')}])`;
        }

        return `${datasetIdWhere}`;
      }

      if ('idList' in props && Array.isArray(props.idList)) {
        if (props.idList.length === 0) return;
        return `(id in [${props.idList.map((id) => String(id)).join(',')}])`;
      }
      return Promise.reject('deleteDatasetData: no where');
    })();

    if (!where) return;

    const concatWhere = `${teamIdWhere} and ${where}`;

    // 同上:delete 的 MutationResult 服务端失败可能 resolve 而非 reject,显式校验避免静默丢数据
    const result = await client.delete({
      collection_name: getDatasetVectorTableName(),
      filter: concatWhere
    });
    if (resolveMutationErrIndex(result, 1).length > 0) {
      throw new Error(
        `Milvus delete failed: ${result.status?.reason || result.status?.error_code}`
      );
    }
  };
  embRecall: VectorControllerType['embRecall'] = async (props) => {
    const client = await this.getClient();
    const { teamId, datasetIds, vector, limit, forbidCollectionIdList, filterCollectionIdList } =
      props;

    // collection 过滤子句(与 fullTextRecall 共用同一实现)
    const { collectionIdQuery, forbidColQuery, empty } = buildCollectionFilter({
      forbidCollectionIdList,
      filterCollectionIdList
    });
    // Empty data
    if (empty) {
      return { results: [] };
    }

    const filterStr =
      `(teamId == "${teamId}") and (datasetId in [${datasetIds.map((id) => `"${id}"`).join(',')}]) ${collectionIdQuery} ${forbidColQuery}`.trim();

    const searchResult = await client.search({
      collection_name: getDatasetVectorTableName(),
      // SDK 2.6 起 search 使用 data 字段(向量/文本)替代 vector
      data: [vector],
      // 单表含 dense vector + BM25 sparse 两个 ANN 字段,SDK 缺省取 schema 第一个(依赖字段顺序),必须显式指定 dense
      anns_field: 'vector',
      limit,
      params: { ef: props.hnswEfSearch },
      expr: filterStr,
      // SDK 不自动回填主键:search 结果只含 output_fields 指定的字段,id 需显式列出
      output_fields: ['id', 'collectionId']
    } as any);

    const rows = (searchResult.results || []) as {
      score: number;
      id: string;
      collectionId: string;
    }[];

    return {
      results: rows.map((item) => ({
        id: String(item.id),
        collectionId: item.collectionId,
        score: item.score
      }))
    };
  };

  /**
   * Milvus BM25 全文召回：仅查询 modeldata_v2 的 sparse 字段并返回向量行 ID/collectionId/score，
   * 业务块反查与去重交由上层统一召回逻辑处理（与 embRecall 完全对称）。
   */
  fullTextRecall: VectorControllerType['fullTextRecall'] = async (props) => {
    const { teamId, datasetIds, query, limit, forbidCollectionIdList, filterCollectionIdList } =
      props;
    if (!query.trim() || limit <= 0 || datasetIds.length === 0) {
      return { results: [] };
    }

    // collection 过滤子句(与 embRecall 共用同一实现)
    const { collectionIdQuery, forbidColQuery, empty } = buildCollectionFilter({
      forbidCollectionIdList,
      filterCollectionIdList
    });
    if (empty) {
      return { results: [] };
    }

    // 查询文本按 UTF-8 字节截断:Milvus 查询上限按字节计,CJK 等 3 字节字符不能用字符数 slice
    const trimmedQuery = truncateFullTextByBytes(query, MILVUS_QUERY_MAX_LENGTH);
    const filterStr =
      `(teamId == "${teamId}") and (datasetId in [${datasetIds.map((id) => `"${id}"`).join(',')}]) ${collectionIdQuery} ${forbidColQuery}`.trim();

    const client = await this.getClient();
    const searchResult = await client.search({
      collection_name: getDatasetVectorTableName(),
      data: [trimmedQuery],
      anns_field: 'sparse',
      filter: filterStr,
      limit,
      // 主键需显式 output_fields,否则 SDK 不解析 id
      output_fields: ['id', 'collectionId'],
      params: { metric_type: 'BM25' }
    } as any);

    const rows = (searchResult?.results || []) as {
      score: number;
      id: string;
      collectionId?: string;
    }[];

    return {
      results: rows.map((item) => ({
        id: String(item.id),
        collectionId: item.collectionId ?? '',
        score: item.score
      }))
    };
  };

  getVectorCount: VectorControllerType['getVectorCount'] = async (props) => {
    const { teamId, datasetId, collectionId } = props;
    const client = await this.getClient();

    // Build filter conditions dynamically (each condition wrapped in parentheses)
    const filterConditions: string[] = [];

    if (teamId) {
      filterConditions.push(`(teamId == "${String(teamId)}")`);
    }

    if (datasetId) {
      filterConditions.push(`(datasetId == "${String(datasetId)}")`);
    }

    if (collectionId) {
      filterConditions.push(`(collectionId == "${String(collectionId)}")`);
    }

    // If no conditions provided, count all (empty filter)
    const filter = filterConditions.length > 0 ? filterConditions.join(' and ') : '';

    const result = await client.query({
      collection_name: getDatasetVectorTableName(),
      output_fields: ['count(*)'],
      filter: filter || undefined
    });

    const total = result.data?.[0]?.['count(*)'];

    return Number(total);
  };

  listVectorIds: VectorControllerType['listVectorIds'] = async ({
    teamId,
    datasetId,
    collectionId,
    after,
    limit
  }) => {
    if (after !== undefined) assertNumericVectorIds([after]);
    const filter = `teamId == ${JSON.stringify(teamId)} and datasetId == ${JSON.stringify(datasetId)} and collectionId == ${JSON.stringify(collectionId)} and id > ${after ?? '0'}`;
    const rows = await this.readPage({ filter, after, limit, fields: ['id'] });
    return rows.map((row) => String(row.id));
  };

  listVectorRows: VectorControllerType['listVectorRows'] = async (query) => {
    const fields = ['id', 'teamId', 'datasetId', 'collectionId'];
    if ('ids' in query) assertNumericVectorIds(query.ids);
    else if (query.after) assertNumericVectorIds([query.after]);
    const rows = await this.readPage(
      'ids' in query
        ? {
            fields,
            filter: `id in [${query.ids.join(',')}]`,
            limit: query.ids.length,
            lookup: true
          }
        : {
            fields,
            filter: `createTime <= ${query.before.getTime()} and id > ${query.after ?? '0'}`,
            limit: query.limit,
            after: query.after
          }
    );
    return rows.map(({ id, teamId, datasetId, collectionId }) => ({
      id: String(id),
      teamId,
      datasetId,
      collectionId
    }));
  };

  private async readPage({
    filter,
    after,
    limit,
    fields,
    lookup
  }: {
    filter: string;
    after?: string;
    limit: number;
    fields: string[];
    lookup?: boolean;
  }) {
    const client = await this.getClient();
    const result = await client.query({
      collection_name: getDatasetVectorTableName(),
      output_fields: fields,
      filter,
      consistency_level: ConsistencyLevelEnum.Strong,
      limit
    });
    if (result.status?.error_code !== ErrorCode.SUCCESS)
      throw new Error('Milvus vector scan failed: ' + result.status?.reason);
    if (result.data.some(({ id }) => typeof id === 'number' && !Number.isSafeInteger(id)))
      throw new Error('Unsafe Milvus primary key');
    if (lookup) return result.data;
    const ids = result.data.map((row) => String(row.id));
    if (ids.some((id, i) => BigInt(id) <= BigInt(ids[i - 1] ?? after ?? '0')))
      throw new Error('Unordered Milvus primary key page');
    // 单页内部递增仍可能漏掉更小的主键，推进游标前验证整个区间。
    if (ids.length) {
      assertNumericVectorIds(ids);
      const count = await client.query({
        collection_name: getDatasetVectorTableName(),
        output_fields: ['count(*)'],
        filter: filter + ' and id <= ' + ids[ids.length - 1],
        consistency_level: ConsistencyLevelEnum.Strong
      });
      if (
        count.status?.error_code !== ErrorCode.SUCCESS ||
        Number(count.data?.[0]?.['count(*)']) !== ids.length
      )
        throw new Error('Incomplete Milvus primary key page');
    }
    return result.data;
  }
}
