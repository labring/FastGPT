import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataRecallItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { recallFullTextFromVectorStore } from '../../../common/vectorDB/controller';
import type { FullTextSearchProps, FullTextSearchItem } from '../../../common/vectorDB/type';

/**
 * 召回 over-fetch：单条业务块可能对应多条索引向量，按 dataId 去重前扩大候选预算（2 倍起，上限 500）。
 */
export const FULL_TEXT_OVER_FETCH_FACTOR = 2;
export const FULL_TEXT_OVER_FETCH_MAX = 500;

export type VectorFullTextDocHit = FullTextSearchItem & {
  data: DatasetDataRecallItemDTO;
};

/**
 * 全部 6 种向量库共用的原生全文检索与主库反查：
 * 底层 provider 通过 recallFullTextFromVectorStore 返回 { id: vectorId, collectionId, score }，
 * 本层一次主库查询同时完成有效引用核对、集合权限防线（NFR-8）、按 dataId 去重与正文投影，
 * 过滤孤儿向量及已替换的旧向量，避免上层二次回查 MongoDatasetData。
 */
export const searchVectorFullTextDocs = async (
  props: FullTextSearchProps
): Promise<VectorFullTextDocHit[]> => {
  if (props.limit <= 0 || !props.query.trim() || !props.datasetIds.length) return [];
  const forbidden = new Set(props.forbidCollectionIdList.map(String));
  const allowed = props.filterCollectionIdList?.map(String).filter((id) => !forbidden.has(id));
  if (allowed?.length === 0) return [];

  let results: VectorFullTextDocHit[] = [];
  let budget = Math.min(
    FULL_TEXT_OVER_FETCH_MAX,
    Math.max(props.limit, props.limit * FULL_TEXT_OVER_FETCH_FACTOR)
  );
  while (budget > 0) {
    const { results: hits } = await recallFullTextFromVectorStore({ ...props, limit: budget });
    if (hits.length === 0) return [];

    const scopedHits = hits.filter((hit) => {
      const colId = String(hit.collectionId);
      return Boolean(colId) && !forbidden.has(colId) && (!allowed || allowed.includes(colId));
    });
    const hitCollectionIds = Array.from(new Set(scopedHits.map((hit) => String(hit.collectionId))));

    // 扩候后底层引擎（如 PG 从 AND 放宽到 OR）可能重排完整 Top-K，每轮须按当前轮有序命中重新映射与去重。
    const roundResults: VectorFullTextDocHit[] = [];
    const seen = new Set<string>();
    if (hitCollectionIds.length > 0) {
      const docs = await injectRepo(DatasetDataRepoToken).findRecallItemsByVectorIds({
        teamId: String(props.teamId),
        datasetIds: props.datasetIds.map(String),
        collectionIds: hitCollectionIds,
        vectorIds: scopedHits.map((hit) => String(hit.id)),
        useReadReplica: false
      });

      const mapping = new Map<string, DatasetDataRecallItemDTO>();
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
        roundResults.push({
          data: doc,
          dataId,
          collectionId: String(hit.collectionId),
          score: hit.score
        });
        if (roundResults.length >= props.limit) return roundResults;
      }
    }

    results = roundResults;
    if (hits.length < budget || budget === FULL_TEXT_OVER_FETCH_MAX) break;
    budget = Math.min(FULL_TEXT_OVER_FETCH_MAX, budget * 2);
  }
  return results;
};
