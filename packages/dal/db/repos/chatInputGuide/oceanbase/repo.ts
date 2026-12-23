import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { isDbUniqueConflictError } from '../../../errors';
import {
  OceanBaseRepositoryBase,
  sqlCaseInsensitiveContains,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  ChatInputGuideReadSchema,
  CreateChatInputGuidesWriteSchema,
  DEFAULT_CHAT_INPUT_GUIDE_PAGE_LIMIT,
  DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
  MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT,
  UpdateChatInputGuideWriteSchema,
  type ChatInputGuideDTO,
  type ChatInputGuideRepository,
  type CreateChatInputGuidesWriteInput,
  type UpdateChatInputGuideWriteInput
} from '../repo.type';
import {
  ChatInputGuideTableName,
  type ChatInputGuideDatabase,
  type ChatInputGuideOceanBaseRow
} from './table';

const buildCaseInsensitiveSearchCondition = (searchKey?: string) => {
  if (searchKey === undefined || searchKey.length === 0) {
    return undefined;
  }
  return sqlCaseInsensitiveContains('text', searchKey);
};

/** ChatInputGuide 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseChatInputGuideRepository
  extends OceanBaseRepositoryBase<
    ChatInputGuideDatabase,
    typeof ChatInputGuideTableName,
    typeof ChatInputGuideReadSchema
  >
  implements ChatInputGuideRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatInputGuideTableName,
      readSchema: ChatInputGuideReadSchema,
      runtime
    });
  }

  private mapRow(row: Pick<ChatInputGuideOceanBaseRow, '_id' | 'app_id' | 'text'>) {
    return {
      _id: row._id,
      appId: row.app_id,
      text: row.text
    };
  }

  async countByAppId({
    appId,
    tx,
    useReadReplica
  }: {
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(ChatInputGuideTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async findPage({
    appId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    appId: string;
    searchKey?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ list: ChatInputGuideDTO[]; total: number }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CHAT_INPUT_GUIDE_PAGE_LIMIT,
      maxLimit: MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT
    });
    const searchExpr = buildCaseInsensitiveSearchCondition(searchKey);

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        executor
          .selectFrom(ChatInputGuideTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where((eb) =>
            searchExpr !== undefined
              ? eb.and([eb('app_id', '=', normalizedAppId), searchExpr])
              : eb('app_id', '=', normalizedAppId)
          )
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        executor
          .selectFrom(ChatInputGuideTableName)
          .select(['_id', 'app_id', 'text'])
          .where((eb) =>
            searchExpr !== undefined
              ? eb.and([eb('app_id', '=', normalizedAppId), searchExpr])
              : eb('app_id', '=', normalizedAppId)
          )
          .orderBy('_id', 'desc')
          .offset(safeOffset)
          .limit(safeLimit)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(rows.map((row) => this.mapRow(row)))
    };
  }

  async findRecentByAppId({
    appId,
    searchKey,
    limit,
    tx,
    useReadReplica
  }: {
    appId: string;
    searchKey?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ChatInputGuideDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return [];
    }

    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
      maxLimit: MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT
    });
    const searchExpr = buildCaseInsensitiveSearchCondition(searchKey);

    let query = executor
      .selectFrom(ChatInputGuideTableName)
      .select(['_id', 'app_id', 'text'])
      .where('app_id', '=', normalizedAppId);
    if (searchExpr !== undefined) {
      query = query.where(searchExpr);
    }

    const rows = await query.orderBy('_id', 'desc').limit(normalizedLimit).execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async createManyIgnoreDuplicates({
    data,
    tx
  }: {
    data: CreateChatInputGuidesWriteInput;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const parsed = CreateChatInputGuidesWriteSchema.parse(data);
    const uniqueTexts = Array.from(new Set(parsed.textList));
    if (uniqueTexts.length === 0) {
      return 0;
    }

    const isGuideTextDuplicateError = (error: unknown): boolean =>
      isDbUniqueConflictError(error) &&
      this.isUniqueConflictOnKey({
        error,
        table: ChatInputGuideTableName,
        keyNames: ['fg_input_guide_app_text_sha']
      });

    let totalInserted = 0;
    // 禁用 INSERT IGNORE（会把 1406/1366 等严格模式错误降级为静默截断并写入错误哈希）；
    // 先按 (app_id, text_sha256) 预过滤再严格批量插入，并发撞 1062 时退回逐行仅跳过唯一冲突。
    for (const chunk of this.chunkBatch(uniqueTexts)) {
      const hashes = chunk.map((text) => hashStr(text));
      const existingRows = await executor
        .selectFrom(ChatInputGuideTableName)
        .select('text_sha256')
        .where('app_id', '=', parsed.appId)
        .where('text_sha256', 'in', hashes)
        .execute();
      const existingHashes = new Set(existingRows.map((row) => row.text_sha256));
      const rows = chunk
        .filter((_, index) => !existingHashes.has(hashes[index]))
        .map((text) => ({
          _id: createEntityId(),
          app_id: parsed.appId,
          text: sqlOceanBaseUtf8Bin(text)
        }));
      if (rows.length === 0) {
        continue;
      }

      try {
        const result = await this.withUniqueConflict(
          () => executor.insertInto(ChatInputGuideTableName).values(rows).executeTakeFirst(),
          { table: ChatInputGuideTableName }
        );
        totalInserted += Number(result?.numInsertedOrUpdatedRows ?? 0n);
      } catch (error) {
        if (!isGuideTextDuplicateError(error)) {
          throw error;
        }
        // 单条批量 INSERT 撞 1062 会整体回滚该语句（不中止外层事务），逐行严格插入精确统计新增行数。
        for (const row of rows) {
          try {
            const singleRes = await this.withUniqueConflict(
              () => executor.insertInto(ChatInputGuideTableName).values(row).executeTakeFirst(),
              { table: ChatInputGuideTableName }
            );
            totalInserted += Number(singleRes?.numInsertedOrUpdatedRows ?? 0n);
          } catch (rowError) {
            if (!isGuideTextDuplicateError(rowError)) {
              throw rowError;
            }
          }
        }
      }
    }

    return totalInserted;
  }

  async updateTextById({
    id,
    appId,
    data,
    tx
  }: {
    id: string;
    appId: string;
    data: UpdateChatInputGuideWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const executor = this.db(tx);
    const parsed = UpdateChatInputGuideWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const result = await this.withUniqueConflict(() =>
      executor
        .updateTable(ChatInputGuideTableName)
        .set({ text: sqlOceanBaseUtf8Bin(parsed.text) })
        .where('_id', '=', normalizedId)
        .where('app_id', '=', normalizedAppId)
        .executeTakeFirst()
    );

    const matchedCount = Number(result.numUpdatedRows ?? 0n);
    const modifiedCount = Number(result.numChangedRows ?? result.numUpdatedRows ?? 0n);

    return { matchedCount, modifiedCount };
  }

  async deleteByIds({
    appId,
    ids,
    tx
  }: {
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null || ids.length === 0) {
      return 0;
    }

    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const chunk of this.chunkBatch(validIds)) {
      if (chunk.length === 0) {
        continue;
      }
      const result = await executor
        .deleteFrom(ChatInputGuideTableName)
        .where('app_id', '=', normalizedAppId)
        .where('_id', 'in', chunk)
        .executeTakeFirst();
      totalDeleted += Number(result.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }

  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return 0;
    }

    return this.deleteInBoundedBatches({
      executeBatch: (limit) =>
        executor
          .deleteFrom(ChatInputGuideTableName)
          .where('app_id', '=', normalizedAppId)
          .limit(limit)
          .executeTakeFirst()
    });
  }
}
