import type { Kysely } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  ChatSettingReadSchema,
  ChatSettingSelectedToolsReadSchema,
  CreateChatSettingWriteSchema,
  UpdateChatSettingWriteSchema,
  type ChatSettingDTO,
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

const parseJsonColumn = (raw: unknown): unknown => {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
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

  private async runWithTx<T>(
    tx: DbSession | undefined,
    boundExecutor: Kysely<ChatSettingDatabase>,
    fn: (executor: Kysely<ChatSettingDatabase>, activeTx: DbSession) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(boundExecutor, tx);
    }
    this.assertRuntimeOpen(`execute OceanBase transaction on "${this.tableName}"`);
    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }
    return runInTransaction((activeTx) => fn(this.db(activeTx), activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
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
      selectedTools: parseJsonColumn(row.selected_tools),
      homeTabTitle: row.home_tab_title,
      wideLogoUrl: row.wide_logo_url,
      squareLogoUrl: row.square_logo_url,
      quickAppIds,
      favouriteTags: parseJsonColumn(row.favourite_tags)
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
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<ChatSettingDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ChatSettingTableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      return null;
    }

    const quickAppIds = await this.fetchQuickAppIds(executor, row._id);
    return this.parseNullable(this.mapDomainRow(row, quickAppIds));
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
            selectedTools: parseJsonColumn(row.selected_tools)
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
    const executor = this.db(tx);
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
      await insertParent(executor);
    } else {
      await this.runWithTx(tx, executor, async (exec, activeTx) => {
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
    const executor = this.db(tx);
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
      const res = await executor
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
    return this.runWithTx(tx, executor, async (exec, activeTx) => {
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || uniqueAppIds.length === 0) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
      const modifiedSettingIds = new Set<string>();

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
        for (const settingId of settingIds) {
          modifiedSettingIds.add(settingId);
        }
      }

      return modifiedSettingIds.size;
    });
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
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
