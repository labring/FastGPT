import type { Kysely } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  ChatSettingQuickAppDeleteImpactReadSchema,
  ChatSettingReadSchema,
  ChatSettingSelectedToolsReadSchema,
  CreateChatSettingWriteSchema,
  UpdateChatSettingWriteSchema,
  type ChatSettingDTO,
  type ChatSettingQuickAppDeleteImpactDTO,
  type ChatSettingRepository,
  type ChatSettingSelectedToolsDTO,
  type CreateChatSettingWriteInput,
  type UpdateChatSettingWriteInput
} from '../repo.type';
import {
  ChatSettingQuickAppTableName,
  ChatSettingTableName,
  type ChatSettingDatabase,
  type ChatSettingSelectableRow
} from './table';

const CHAT_SETTING_PARENT_SELECT_COLUMNS = [
  `${ChatSettingTableName}._id`,
  `${ChatSettingTableName}.team_id`,
  `${ChatSettingTableName}.app_id`,
  `${ChatSettingTableName}.enable_home`,
  `${ChatSettingTableName}.slogan`,
  `${ChatSettingTableName}.dialog_tips`,
  `${ChatSettingTableName}.selected_tools`,
  `${ChatSettingTableName}.home_tab_title`,
  `${ChatSettingTableName}.wide_logo_url`,
  `${ChatSettingTableName}.square_logo_url`,
  `${ChatSettingTableName}.favourite_tags`
] as const;

const CHAT_SETTING_DERIVED_SELECT_COLUMNS = [
  'p._id',
  'p.team_id',
  'p.app_id',
  'p.enable_home',
  'p.slogan',
  'p.dialog_tips',
  'p.selected_tools',
  'p.home_tab_title',
  'p.wide_logo_url',
  'p.square_logo_url',
  'p.favourite_tags'
] as const;

type ChatSettingUpdateFields = {
  enable_home?: number;
  slogan?: string;
  dialog_tips?: string;
  selected_tools?: string;
  home_tab_title?: string;
  wide_logo_url?: string;
  square_logo_url?: string;
  favourite_tags?: string;
};

/** ChatSetting 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseChatSettingRepository
  extends OceanBaseRepositoryBase<
    ChatSettingDatabase,
    typeof ChatSettingTableName,
    typeof ChatSettingReadSchema
  >
  implements ChatSettingRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatSettingTableName,
      readSchema: ChatSettingReadSchema,
      runtime
    });
  }

  private mapDomainRow(row: ChatSettingSelectableRow, quickAppIds: readonly string[]) {
    return {
      _id: row._id,
      teamId: row.team_id,
      appId: row.app_id,
      enableHome: row.enable_home === null ? null : Boolean(row.enable_home),
      slogan: row.slogan,
      dialogTips: row.dialog_tips,
      selectedTools: parseOceanBaseJsonColumn(row.selected_tools),
      homeTabTitle: row.home_tab_title,
      wideLogoUrl: row.wide_logo_url,
      squareLogoUrl: row.square_logo_url,
      quickAppIds,
      favouriteTags: parseOceanBaseJsonColumn(row.favourite_tags)
    };
  }

  private async fetchQuickAppIds(
    executor: Kysely<ChatSettingDatabase>,
    settingId: string
  ): Promise<string[]> {
    const rows = await executor
      .selectFrom(ChatSettingQuickAppTableName)
      .select('app_id')
      .where('setting_id', '=', settingId)
      .orderBy('seq', 'asc')
      .orderBy('_id', 'asc')
      .execute();

    return rows.map((row) => row.app_id);
  }

  async findByTeam({
    teamId,
    forUpdate = false,
    tx,
    useReadReplica
  }: { teamId: string; forUpdate?: boolean } & DbReadOptions): Promise<ChatSettingDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    if (tx !== undefined && forUpdate) {
      // OceanBase 默认 READ COMMITTED，仅显式请求 forUpdate 的读-改-写事务（如 Pro selectedToolsPatch 合并）
      // 先锁主行再查子表；加锁顺序固定为 chat_settings → chat_setting_quick_apps 避免死锁。
      const parentRow = await executor
        .selectFrom(ChatSettingTableName)
        .select(CHAT_SETTING_PARENT_SELECT_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (parentRow === undefined) {
        return null;
      }
      const quickAppIds = await this.fetchQuickAppIds(executor, parentRow._id);
      return this.parseNullable(this.mapDomainRow(parentRow, quickAppIds));
    }

    const joinedRows = await executor
      .selectFrom((eb) =>
        eb
          .selectFrom(ChatSettingTableName)
          .select(CHAT_SETTING_PARENT_SELECT_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .limit(1)
          .as('p')
      )
      .leftJoin(ChatSettingQuickAppTableName, `${ChatSettingQuickAppTableName}.setting_id`, 'p._id')
      .select([
        ...CHAT_SETTING_DERIVED_SELECT_COLUMNS,
        `${ChatSettingQuickAppTableName}._id as quick_app_row_id`,
        `${ChatSettingQuickAppTableName}.app_id as quick_app_id`
      ])
      .orderBy(`${ChatSettingQuickAppTableName}.seq`, 'asc')
      .orderBy(`${ChatSettingQuickAppTableName}._id`, 'asc')
      .execute();

    const firstRow = joinedRows[0];
    if (firstRow === undefined) {
      return null;
    }

    const quickAppIds: string[] = [];
    for (const row of joinedRows) {
      if (row.quick_app_row_id !== null && row.quick_app_id !== null) {
        quickAppIds.push(row.quick_app_id);
      }
    }

    return this.parseNullable(this.mapDomainRow(firstRow, quickAppIds));
  }

  async findSelectedToolsByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
  } & DbReadOptions): Promise<ChatSettingSelectedToolsDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatSettingTableName)
      .select(['_id', 'selected_tools'])
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            selectedTools: parseOceanBaseJsonColumn(row.selected_tools)
          }
        : undefined,
      ChatSettingSelectedToolsReadSchema
    );
  }

  async existsByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: { teamId: string; appId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(ChatSettingTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async create({
    data,
    tx
  }: { data: CreateChatSettingWriteInput } & DbWriteOptions): Promise<ChatSettingDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateChatSettingWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();

    const insertParent = async (exec: Kysely<ChatSettingDatabase>) => {
      await this.withUniqueConflict(() =>
        exec
          .insertInto(ChatSettingTableName)
          .values({
            _id: id,
            team_id: parsed.teamId,
            app_id: parsed.appId,
            enable_home: parsed.enableHome ? 1 : 0,
            slogan: parsed.slogan ?? null,
            dialog_tips: parsed.dialogTips ?? null,
            selected_tools: JSON.stringify(parsed.selectedTools),
            home_tab_title: parsed.homeTabTitle ?? null,
            wide_logo_url: parsed.wideLogoUrl ?? null,
            square_logo_url: parsed.squareLogoUrl ?? null,
            favourite_tags: JSON.stringify(parsed.favouriteTags)
          })
          .execute()
      );
    };

    if (parsed.quickAppIds.length === 0) {
      await insertParent(writeTx.executor);
    } else {
      await writeTx.run(async (exec, activeTx) => {
        await insertParent(exec);
        await this.insertChunked({
          table: ChatSettingQuickAppTableName,
          rows: parsed.quickAppIds.map((appId, seq) => ({
            _id: createEntityId(),
            setting_id: id,
            app_id: appId,
            seq
          })),
          tx: activeTx
        });
      });
    }

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      appId: parsed.appId,
      enableHome: parsed.enableHome,
      slogan: parsed.slogan,
      dialogTips: parsed.dialogTips,
      selectedTools: parsed.selectedTools,
      homeTabTitle: parsed.homeTabTitle,
      wideLogoUrl: parsed.wideLogoUrl,
      squareLogoUrl: parsed.squareLogoUrl,
      quickAppIds: parsed.quickAppIds,
      favouriteTags: parsed.favouriteTags
    });
  }

  async updateByTeam({
    teamId,
    data,
    tx
  }: { teamId: string; data: UpdateChatSettingWriteInput } & DbWriteOptions): Promise<{
    matchedCount: number;
    modifiedCount: number;
  }> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateChatSettingWriteSchema.parse(data);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const updateFields: ChatSettingUpdateFields = {
      ...(parsed.enableHome !== undefined ? { enable_home: parsed.enableHome ? 1 : 0 } : {}),
      ...(parsed.slogan !== undefined ? { slogan: parsed.slogan } : {}),
      ...(parsed.dialogTips !== undefined ? { dialog_tips: parsed.dialogTips } : {}),
      ...(parsed.selectedTools !== undefined
        ? { selected_tools: JSON.stringify(parsed.selectedTools) }
        : {}),
      ...(parsed.homeTabTitle !== undefined ? { home_tab_title: parsed.homeTabTitle } : {}),
      ...(parsed.wideLogoUrl !== undefined ? { wide_logo_url: parsed.wideLogoUrl } : {}),
      ...(parsed.squareLogoUrl !== undefined ? { square_logo_url: parsed.squareLogoUrl } : {}),
      ...(parsed.favouriteTags !== undefined
        ? { favourite_tags: JSON.stringify(parsed.favouriteTags) }
        : {})
    };
    const hasScalarUpdate = Object.keys(updateFields).length > 0;

    if (!hasScalarUpdate && parsed.quickAppIds === undefined) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    if (parsed.quickAppIds === undefined) {
      const res = await writeTx.executor
        .updateTable(ChatSettingTableName)
        .set(updateFields)
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .executeTakeFirst();
      return {
        matchedCount: Number(res.numUpdatedRows ?? 0n),
        modifiedCount: Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n)
      };
    }

    const nextQuickAppIds = parsed.quickAppIds;
    return writeTx.run(async (exec, activeTx) => {
      const existingParent = await exec
        .selectFrom(ChatSettingTableName)
        .select('_id')
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existingParent === undefined) {
        return { matchedCount: 0, modifiedCount: 0 };
      }

      let scalarChanged = false;
      if (hasScalarUpdate) {
        const updateRes = await exec
          .updateTable(ChatSettingTableName)
          .set(updateFields)
          .where('_id', '=', existingParent._id)
          .executeTakeFirst();
        scalarChanged = Number(updateRes.numChangedRows ?? 0n) > 0;
      }

      const existingQuickApps = await this.fetchQuickAppIds(exec, existingParent._id);
      const quickAppsChanged =
        existingQuickApps.length !== nextQuickAppIds.length ||
        existingQuickApps.some((appId, index) => appId !== nextQuickAppIds[index]);

      if (quickAppsChanged) {
        await exec
          .deleteFrom(ChatSettingQuickAppTableName)
          .where('setting_id', '=', existingParent._id)
          .execute();
        if (nextQuickAppIds.length > 0) {
          await this.insertChunked({
            table: ChatSettingQuickAppTableName,
            rows: nextQuickAppIds.map((appId, seq) => ({
              _id: createEntityId(),
              setting_id: existingParent._id,
              app_id: appId,
              seq
            })),
            tx: activeTx
          });
        }
      }

      return {
        matchedCount: 1,
        modifiedCount: scalarChanged || quickAppsChanged ? 1 : 0
      };
    });
  }

  async removeQuickAppsFromTeam({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || uniqueAppIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      // 1:1 对齐 MongoDB 按分片调用 updateMany 的 modifiedCount 累加语义
      let modified = 0;

      for (const appChunk of this.chunkBatch(uniqueAppIds)) {
        const matchedSettings = await exec
          .selectFrom(ChatSettingTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom(ChatSettingQuickAppTableName)
                .select('_id')
                .whereRef(
                  `${ChatSettingQuickAppTableName}.setting_id`,
                  '=',
                  `${ChatSettingTableName}._id`
                )
                .where(`${ChatSettingQuickAppTableName}.app_id`, 'in', appChunk)
            )
          )
          .forUpdate()
          .execute();

        if (matchedSettings.length === 0) {
          continue;
        }

        const settingIds = matchedSettings.map((row) => row._id);
        for (const settingChunk of this.chunkBatch(settingIds)) {
          await exec
            .deleteFrom(ChatSettingQuickAppTableName)
            .where('setting_id', 'in', settingChunk)
            .where('app_id', 'in', appChunk)
            .execute();
        }
        modified += settingIds.length;
      }

      return modified;
    });
  }

  async countQuickAppsByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
  } & DbReadOptions): Promise<ChatSettingQuickAppDeleteImpactDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || uniqueAppIds.length === 0) {
      return { settingCount: 0, quickAppCount: 0 };
    }

    let settingCount = 0;
    let quickAppCount = 0;
    for (const chunk of this.chunkBatch(uniqueAppIds)) {
      // 单条 SQL 同时统计父设置触达次数与子引用行数，保证 READ COMMITTED 下父子快照一致。
      const row = await executor
        .selectFrom(ChatSettingTableName)
        .innerJoin(
          ChatSettingQuickAppTableName,
          `${ChatSettingQuickAppTableName}.setting_id`,
          `${ChatSettingTableName}._id`
        )
        .select([
          (eb) => eb.fn.count<string>(`${ChatSettingTableName}._id`).distinct().as('setting_count'),
          (eb) => eb.fn.countAll<string>().as('quick_app_count')
        ])
        .where(`${ChatSettingTableName}.team_id`, '=', normalizedTeamId)
        .where(`${ChatSettingQuickAppTableName}.app_id`, 'in', chunk)
        .executeTakeFirstOrThrow();
      settingCount += Number(row.setting_count);
      quickAppCount += Number(row.quick_app_count);
    }
    return this.parseRow(
      { settingCount, quickAppCount },
      ChatSettingQuickAppDeleteImpactReadSchema
    );
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let deleted = 0;
      const batchSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

      while (true) {
        const rows = await exec
          .selectFrom(ChatSettingTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .limit(batchSize)
          .forUpdate()
          .execute();

        if (rows.length === 0) {
          break;
        }

        const settingIds = rows.map((row) => row._id);
        await exec
          .deleteFrom(ChatSettingQuickAppTableName)
          .where('setting_id', 'in', settingIds)
          .execute();
        const res = await exec
          .deleteFrom(ChatSettingTableName)
          .where('_id', 'in', settingIds)
          .executeTakeFirst();
        deleted += Number(res.numDeletedRows ?? 0n);

        if (rows.length < batchSize) {
          break;
        }
      }

      return deleted;
    });
  }
}
