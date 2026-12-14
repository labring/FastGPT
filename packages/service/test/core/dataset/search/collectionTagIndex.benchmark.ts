import { describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { getRootUser } from '@test/datas/users';

const COLLECTION_COUNT = 5_000;
const HIT_EVERY = 20;
const TAG_INDEX_KEY = { teamId: 1, datasetId: 1, 'tags.tagId': 1 } as const;
const TAG_INDEX_NAME = 'teamId_1_datasetId_1_tags.tagId_1';

const findIndexName = (stage: unknown): string | undefined => {
  if (!stage || typeof stage !== 'object') return;
  if (Reflect.get(stage, 'stage') === 'IXSCAN') return Reflect.get(stage, 'indexName');

  const inputStage = findIndexName(Reflect.get(stage, 'inputStage'));
  if (inputStage) return inputStage;

  const inputStages = Reflect.get(stage, 'inputStages');
  if (!Array.isArray(inputStages)) return;
  return inputStages.map(findIndexName).find(Boolean);
};

/** 验证新标签查询使用当前 Schema 声明的复合索引，不比较易受环境影响的墙钟时间。 */
describe('dataset collection tag index', () => {
  it('uses tags.tagId index and scans only matching collections', async () => {
    const root = await getRootUser();
    const datasetId = new Types.ObjectId();
    const targetTagId = String(new Types.ObjectId());
    const otherTagId = String(new Types.ObjectId());

    const datasetCollectionDef = coreMongoCollections.find(
      (col) => col.name === 'dataset_collections'
    );
    expect(datasetCollectionDef).toBeDefined();
    await syncMongoCollectionIndexes({
      client: connectionMongo,
      collections: [datasetCollectionDef!]
    });
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    for (let start = 0; start < COLLECTION_COUNT; start += 1_000) {
      await collectionRepo.createMany({
        items: Array.from({ length: Math.min(1_000, COLLECTION_COUNT - start) }, (_, offset) => {
          const index = start + offset;
          const name = `collection-${index}`;
          return {
            teamId: String(root.teamId),
            tmbId: String(root.tmbId),
            datasetId: String(datasetId),
            type: DatasetCollectionTypeEnum.file,
            name,
            nameSortKey: buildDatasetCollectionNameSortKey(name),
            tags: [{ tagId: index % HIT_EVERY === 0 ? targetTagId : otherTagId, value: index }]
          };
        })
      });
    }

    const rawExplain = await connectionMongo.connection
      .db!.collection('dataset_collections')
      .find(
        { teamId: new Types.ObjectId(root.teamId), datasetId, 'tags.tagId': targetTagId },
        { projection: { _id: 1 } }
      )
      .hint(TAG_INDEX_KEY)
      .explain('executionStats');
    const explain = (Array.isArray(rawExplain) ? rawExplain[0] : rawExplain) as {
      queryPlanner?: { winningPlan?: unknown };
      executionStats?: { nReturned?: number; totalDocsExamined?: number };
    };

    expect(findIndexName(explain.queryPlanner?.winningPlan)).toBe(TAG_INDEX_NAME);
    expect(explain.executionStats?.nReturned).toBe(COLLECTION_COUNT / HIT_EVERY);
    expect(explain.executionStats?.totalDocsExamined).toBeLessThanOrEqual(
      COLLECTION_COUNT / HIT_EVERY
    );
  }, 300_000);
});
