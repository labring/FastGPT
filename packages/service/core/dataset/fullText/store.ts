import type { DatasetDataSchemaType } from '@fastgpt/global/core/dataset/type';
import { recallFullTextFromVectorStore } from '../../../common/vectorDB/controller';
import type { FullTextSearchProps, FullTextSearchItem } from '../../../common/vectorDB/type';
import { MongoDatasetData } from '../data/schema';
import { datasetDataSelectField } from '../search/defaultRecall/constant';

/**
 * 召回 over-fetch：单条业务块可能对应多条索引向量，按 dataId 去重前扩大候选预算（2 倍起，上限 500）。
 */
export const FULL_TEXT_OVER_FETCH_FACTOR = 2;
export const FULL_TEXT_OVER_FETCH_MAX = 500;

export type VectorFullTextDocHit = FullTextSearchItem & {
  data: DatasetDataSchemaType;
};

/** 仅用于归一化映射（探针与兼容 Store）的窄投影，避免读取正文与完整索引文本。 */
const FULL_TEXT_REF_PROJECTION = {
  _id: 1,
  collectionId: 1,
  'indexes.dataId': 1
} as const;

type FullTextRefDoc = {
  _id: unknown;
  collectionId: unknown;
  indexes?: Array<{ dataId: string }>;
};

const searchVectorFullText = async <TDoc extends FullTextRefDoc>({
  props,
  projection
}: {
  props: FullTextSearchProps;
  projection: Record<string, number>;
}): Promise<Array<FullTextSearchItem & { data: TDoc }>> => {
  if (props.limit <= 0 || !props.query.trim() || !props.datasetIds.length) return [];
  const forbidden = new Set(props.forbidCollectionIdList.map(String));
  const allowed = props.filterCollectionIdList?.map(String).filter((id) => !forbidden.has(id));
  if (allowed?.length === 0) return [];

  const results: Array<FullTextSearchItem & { data: TDoc }> = [];
  const seen = new Set<string>();
  let budget = Math.min(
    FULL_TEXT_OVER_FETCH_MAX,
    Math.max(props.limit, props.limit * FULL_TEXT_OVER_FETCH_FACTOR)
  );
  while (budget > 0) {
    const { results: hits } = await recallFullTextFromVectorStore({ ...props, limit: budget });
    if (hits.length === 0) break;

    const scopedHits = hits.filter((hit) => {
      const colId = String(hit.collectionId);
      return Boolean(colId) && !forbidden.has(colId) && (!allowed || allowed.includes(colId));
    });
    const hitCollectionIds = Array.from(new Set(scopedHits.map((hit) => String(hit.collectionId))));

    if (hitCollectionIds.length > 0) {
      const docs = (await MongoDatasetData.find(
        {
          teamId: props.teamId,
          datasetId: { $in: props.datasetIds },
          collectionId: { $in: hitCollectionIds },
          'indexes.dataId': { $in: scopedHits.map((hit) => hit.id) }
        },
        projection
      )
        .read('primary')
        .lean()) as TDoc[];

      const mapping = new Map<string, TDoc>();
      for (const doc of docs) {
        for (const index of doc.indexes ?? []) {
          mapping.set(`${String(doc.collectionId)}:${String(index.dataId)}`, doc);
        }
      }

      for (const hit of scopedHits) {
        const doc = mapping.get(`${String(hit.collectionId)}:${String(hit.id)}`);
        if (!doc) continue;
        const dataId = String(doc._id);
        if (seen.has(dataId)) continue;
        seen.add(dataId);
        results.push({
          data: doc,
          dataId,
          collectionId: String(hit.collectionId),
          score: hit.score
        });
        if (results.length >= props.limit) return results;
      }
    }

    if (hits.length < budget || budget === FULL_TEXT_OVER_FETCH_MAX) break;
    budget = Math.min(FULL_TEXT_OVER_FETCH_MAX, budget * 2);
  }
  return results;
};

/**
 * 全部 6 种向量库共用的原生全文检索与主库反查：
 * 底层 provider 通过 recallFullTextFromVectorStore 返回 { id: vectorId, collectionId, score }，
 * 本层一次主库查询同时完成有效引用核对、集合权限防线（NFR-8）、按 dataId 去重与正文投影，
 * 过滤孤儿向量及已替换的旧向量，避免上层二次回查 MongoDatasetData。
 */
export const searchVectorFullTextDocs = (
  props: FullTextSearchProps
): Promise<VectorFullTextDocHit[]> =>
  searchVectorFullText<DatasetDataSchemaType>({ props, projection: datasetDataSelectField });

/** 归一化原生全文命中为 { dataId, collectionId, score }，采用窄投影仅读取引用字段。 */
export const searchNativeFullText = async (
  props: FullTextSearchProps
): Promise<FullTextSearchItem[]> =>
  (await searchVectorFullText<FullTextRefDoc>({ props, projection: FULL_TEXT_REF_PROJECTION })).map(
    ({ dataId, collectionId, score }) => ({
      dataId,
      collectionId,
      score
    })
  );
