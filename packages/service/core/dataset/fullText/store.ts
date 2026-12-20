import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataRecallItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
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
  const teamId = normalizeEntityId(String(props.teamId));
  const datasetIds = Array.from(
    new Set(props.datasetIds.map((id) => normalizeEntityId(String(id))))
  );
  const forbidCollectionIdList = Array.from(
    new Set(props.forbidCollectionIdList.map((id) => normalizeEntityId(String(id))))
  );
  const forbidden = new Set(forbidCollectionIdList);
  const filterCollectionIdList =
    props.filterCollectionIdList !== undefined
      ? Array.from(new Set(props.filterCollectionIdList.map((id) => normalizeEntityId(String(id)))))
      : undefined;
  const allowed = filterCollectionIdList?.filter((id) => !forbidden.has(id));
  if (allowed?.length === 0) return [];
  const allowedSet = allowed ? new Set(allowed) : undefined;
  const normalizedRecallProps: FullTextSearchProps = {
    ...props,
    teamId,
    datasetIds,
    forbidCollectionIdList,
    ...(filterCollectionIdList !== undefined ? { filterCollectionIdList } : {})
  };

  let results: VectorFullTextDocHit[] = [];
  let budget = Math.min(
    FULL_TEXT_OVER_FETCH_MAX,
    Math.max(props.limit, props.limit * FULL_TEXT_OVER_FETCH_FACTOR)
  );
  while (budget > 0) {
    const { results: hits } = await recallFullTextFromVectorStore({
      ...normalizedRecallProps,
      limit: budget
    });
    if (hits.length === 0) return [];

    const scopedHits = hits.filter((hit) => {
      const colId = normalizeEntityId(String(hit.collectionId));
      return Boolean(colId) && !forbidden.has(colId) && (!allowedSet || allowedSet.has(colId));
    });
    const hitCollectionIds = Array.from(
      new Set(scopedHits.map((hit) => normalizeEntityId(String(hit.collectionId))))
    );

    // 扩候后底层引擎（如 PG 从 AND 放宽到 OR）可能重排完整 Top-K，每轮须按当前轮有序命中重新映射与去重。
    const roundResults: VectorFullTextDocHit[] = [];
    const seen = new Set<string>();
    if (hitCollectionIds.length > 0) {
      const docs = await injectRepo(DatasetDataRepoToken).findRecallItemsByVectorIds({
        teamId,
        datasetIds,
        collectionIds: hitCollectionIds,
        vectorIds: scopedHits.map((hit) => String(hit.id)),
        useReadReplica: false
      });

      const mapping = new Map<string, DatasetDataRecallItemDTO>();
      for (const doc of docs) {
        const docCollectionId = normalizeEntityId(String(doc.collectionId));
        for (const index of doc.indexes ?? []) {
          mapping.set(`${docCollectionId}:${String(index.dataId)}`, doc);
        }
      }

      for (const hit of scopedHits) {
        const hitCollectionId = normalizeEntityId(String(hit.collectionId));
        const doc = mapping.get(`${hitCollectionId}:${String(hit.id)}`);
        if (!doc) continue;
        const dataId = String(doc._id);
        if (seen.has(dataId)) continue;
        seen.add(dataId);
        roundResults.push({
          data: doc,
          dataId,
          collectionId: hitCollectionId,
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
