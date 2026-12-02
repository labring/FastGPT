import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type z from 'zod';
import {
  buildEqOrInFilter,
  dedupeNonEmptyStrings,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  MongoRepositoryBase
} from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  FullTextMigrationFailedDomainReadSchema,
  UpsertFullTextMigrationFailedItemWriteSchema,
  type FullTextMigrationFailedDomainDTO,
  type FullTextMigrationFailedRepository,
  type UpsertFullTextMigrationFailedItemWriteInput
} from '../repo.type';
import {
  fullTextMigrationFailedMongoCollection,
  type FullTextMigrationFailedMongoDoc
} from './schema';

const FULL_TEXT_MIGRATION_FAILED_PROJECTION = {
  _id: 1,
  migrationId: 1,
  dataId: 1,
  error: 1,
  createdAt: 1
} as const;

type ParsedUpsertFailedItem = z.output<typeof UpsertFullTextMigrationFailedItemWriteSchema>;

/** 按 `(migrationId, dataId)` 对同批入参去重（后者覆盖前者），避免 `ordered: false` 并发 upsert 自撞唯一索引。 */
const dedupeUpsertItems = (items: readonly ParsedUpsertFailedItem[]): ParsedUpsertFailedItem[] => {
  const byMigration = new Map<string, Map<string, ParsedUpsertFailedItem>>();
  for (const item of items) {
    let byDataId = byMigration.get(item.migrationId);
    if (byDataId === undefined) {
      byDataId = new Map();
      byMigration.set(item.migrationId, byDataId);
    }
    byDataId.set(item.dataId, item);
  }
  const deduped: ParsedUpsertFailedItem[] = [];
  for (const byDataId of byMigration.values()) {
    for (const item of byDataId.values()) {
      deduped.push(item);
    }
  }
  return deduped;
};

/** FullTextMigrationFailed 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoFullTextMigrationFailedRepository
  extends MongoRepositoryBase<
    FullTextMigrationFailedMongoDoc,
    typeof FullTextMigrationFailedDomainReadSchema
  >
  implements FullTextMigrationFailedRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: fullTextMigrationFailedMongoCollection,
      readSchema: FullTextMigrationFailedDomainReadSchema,
      runtime
    });
  }

  async listByMigrationId({
    migrationId,
    tx,
    useReadReplica
  }: {
    migrationId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<FullTextMigrationFailedDomainDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (migrationId.length === 0) {
      return [];
    }

    // 沿存量唯一索引 `migrationId_1_dataId_1` 前缀顺序返回，确定性排序且无内存 SORT。
    const docs = await this.model
      .find({ migrationId }, FULL_TEXT_MIGRATION_FAILED_PROJECTION, {
        ...readOpts,
        sort: { dataId: 1 }
      })
      .lean();

    return this.parseList(docs);
  }

  async upsertMany({
    items,
    tx
  }: {
    items: readonly UpsertFullTextMigrationFailedItemWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return;
    }

    const parsedItems = items.map((item) =>
      UpsertFullTextMigrationFailedItemWriteSchema.parse(item)
    );
    const uniqueItems = dedupeUpsertItems(parsedItems);
    const now = new Date();

    for (let offset = 0; offset < uniqueItems.length; offset += DEFAULT_MONGO_INSERT_CHUNK_SIZE) {
      const chunk = uniqueItems.slice(offset, offset + DEFAULT_MONGO_INSERT_CHUNK_SIZE);
      await this.withUniqueConflict(() =>
        this.model.bulkWrite(
          chunk.map((item) => ({
            updateOne: {
              filter: {
                migrationId: item.migrationId,
                dataId: item.dataId
              },
              update: {
                $set: {
                  error: item.error,
                  createdAt: item.createdAt ?? now
                },
                $setOnInsert: {
                  _id: this.oid(createEntityId()),
                  migrationId: item.migrationId,
                  dataId: item.dataId
                }
              },
              upsert: true
            }
          })),
          {
            ...txOpts,
            ordered: false
          }
        )
      );
    }
  }

  async deleteByDataIds({
    migrationId,
    dataIds,
    tx
  }: {
    migrationId: string;
    dataIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (migrationId.length === 0) {
      return 0;
    }

    const uniqueDataIds = dedupeNonEmptyStrings(dataIds);
    if (uniqueDataIds.length === 0) {
      return 0;
    }

    return this.deleteManyCount(
      {
        migrationId,
        dataId: buildEqOrInFilter(uniqueDataIds)
      },
      txOpts
    );
  }
}
