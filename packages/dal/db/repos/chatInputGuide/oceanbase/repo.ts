import { sql } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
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
  const lowered = searchKey.toLowerCase();
  return sql<boolean>`LOCATE(${lowered}, LOWER(${sql.ref('text')})) > 0`;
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
    const _executor = this.db(tx);
    const parsed = CreateChatInputGuidesWriteSchema.parse(data);
    const uniqueTexts = Array.from(new Set(parsed.textList));

    // 事务内外统一通过 INSERT IGNORE + 生成列 fg_input_guide_app_text_sha 幂等跳过重复，返回实际新插入行数；
    // 空数组仍直接进入 insertChunked，以保证首行校验 tx 方言/数据源与运行时状态。
    return this.insertChunked({
      rows: uniqueTexts.map((text) => ({
        _id: createEntityId(),
        app_id: parsed.appId,
        text
      })),
      ignore: true,
      tx
    });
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
        .set({ text: parsed.text })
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

    const result = await executor
      .deleteFrom(ChatInputGuideTableName)
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
