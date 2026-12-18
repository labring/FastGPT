import type { Kysely } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { DbConfigurationError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbSession } from '../../../types';
import {
  CreateMcpKeyWriteSchema,
  McpKeyNameReadSchema,
  McpKeyReadSchema,
  UpdateMcpKeyWriteSchema,
  type CreateMcpKeyWriteInput,
  type McpKeyDTO,
  type McpKeyNameDTO,
  type McpKeyRepository,
  type UpdateMcpKeyWriteInput
} from '../repo.type';
import {
  McpKeyAppTableName,
  McpKeyTableName,
  type McpKeyAppOceanBaseRow,
  type McpKeyDatabase,
  type McpKeyOceanBaseRow
} from './table';

type McpKeyUpdateFields = {
  name?: string;
  auth_proxy?: number;
};

type MappedMcpKeyApp = {
  appId: string;
  appName: string | null;
  toolName: string | null;
  description: string | null;
};

/** McpKey 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseMcpKeyRepository
  extends OceanBaseRepositoryBase<McpKeyDatabase, typeof McpKeyTableName, typeof McpKeyReadSchema>
  implements McpKeyRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: McpKeyTableName,
      readSchema: McpKeyReadSchema,
      runtime
    });
  }

  private async runWithTx<T>(
    tx: DbSession | undefined,
    boundExecutor: Kysely<McpKeyDatabase>,
    fn: (executor: Kysely<McpKeyDatabase>, activeTx: DbSession) => Promise<T>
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

  private mapAppRow(row: McpKeyAppOceanBaseRow): MappedMcpKeyApp {
    return {
      appId: row.app_id,
      appName: row.app_name,
      toolName: row.tool_name,
      description: row.description
    };
  }

  private mapDomainRow(row: McpKeyOceanBaseRow, apps: readonly MappedMcpKeyApp[]) {
    return {
      _id: row._id,
      name: row.name,
      key: row.key,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      authProxy: row.auth_proxy === null ? null : Boolean(row.auth_proxy),
      apps
    };
  }

  private async fetchAppsByKeyIds(
    executor: Kysely<McpKeyDatabase>,
    keyIds: readonly string[]
  ): Promise<Map<string, MappedMcpKeyApp[]>> {
    const appMap = new Map<string, MappedMcpKeyApp[]>();
    if (keyIds.length === 0) {
      return appMap;
    }

    for (const chunk of this.chunkBatch(keyIds)) {
      const appRows = await executor
        .selectFrom(McpKeyAppTableName)
        .selectAll()
        .where('mcp_key_id', 'in', chunk)
        .orderBy('mcp_key_id', 'asc')
        .orderBy('seq', 'asc')
        .orderBy('_id', 'asc')
        .execute();

      for (const appRow of appRows) {
        const mapped = this.mapAppRow(appRow);
        const list = appMap.get(appRow.mcp_key_id);
        if (list === undefined) {
          appMap.set(appRow.mcp_key_id, [mapped]);
        } else {
          list.push(mapped);
        }
      }
    }

    return appMap;
  }

  private async deleteKeysInBatches({
    executor,
    selectBatchIds
  }: {
    executor: Kysely<McpKeyDatabase>;
    selectBatchIds: (batchSize: number) => Promise<string[]>;
  }): Promise<number> {
    let deleted = 0;
    const batchSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

    while (true) {
      const keyIds = await selectBatchIds(batchSize);
      if (keyIds.length === 0) {
        break;
      }
      await executor.deleteFrom(McpKeyAppTableName).where('mcp_key_id', 'in', keyIds).execute();
      const res = await executor
        .deleteFrom(McpKeyTableName)
        .where('_id', 'in', keyIds)
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
      if (keyIds.length < batchSize) {
        break;
      }
    }

    return deleted;
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(McpKeyTableName)
      .selectAll()
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      return null;
    }

    const appMap = await this.fetchAppsByKeyIds(executor, [row._id]);
    return this.parseNullable(this.mapDomainRow(row, appMap.get(row._id) ?? []));
  }

  async findByKey({
    key,
    tx,
    useReadReplica
  }: {
    key: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (key.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(McpKeyTableName)
      .selectAll()
      .where('key', '=', key)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      return null;
    }

    const appMap = await this.fetchAppsByKeyIds(executor, [row._id]);
    return this.parseNullable(this.mapDomainRow(row, appMap.get(row._id) ?? []));
  }

  async listByScope({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    let query = executor
      .selectFrom(McpKeyTableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId);

    if (tmbId !== undefined) {
      const normalizedTmbId = this.tryNormalizeId(tmbId);
      if (normalizedTmbId === null) {
        return [];
      }
      query = query.where('tmb_id', '=', normalizedTmbId);
    }

    const rows = await query.orderBy('_id', 'desc').execute();
    if (rows.length === 0) {
      return [];
    }

    const appMap = await this.fetchAppsByKeyIds(
      executor,
      rows.map((row) => row._id)
    );
    return this.parseList(rows.map((row) => this.mapDomainRow(row, appMap.get(row._id) ?? [])));
  }

  async findNamesByTeamAppAndIds({
    teamId,
    appId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedAppId === null || validIds.length === 0) {
      return [];
    }

    const results: McpKeyNameDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      const rows = await executor
        .selectFrom(McpKeyTableName)
        .select(['_id', 'name'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom(McpKeyAppTableName)
              .select('_id')
              .whereRef(`${McpKeyAppTableName}.mcp_key_id`, '=', `${McpKeyTableName}._id`)
              .where(`${McpKeyAppTableName}.app_id`, '=', normalizedAppId)
          )
        )
        .execute();

      for (const item of this.parseList(rows, McpKeyNameReadSchema)) {
        results.push(item);
      }
    }
    return results;
  }

  async countByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(McpKeyTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async create({ data, tx }: { data: CreateMcpKeyWriteInput; tx?: DbSession }): Promise<McpKeyDTO> {
    const executor = this.db(tx);
    const parsed = CreateMcpKeyWriteSchema.parse(data);
    const id = createEntityId();
    const key = parsed.key ?? getNanoid(24);

    const insertParent = async (exec: Kysely<McpKeyDatabase>) => {
      await this.withUniqueConflict(() =>
        exec
          .insertInto(McpKeyTableName)
          .values({
            _id: id,
            name: parsed.name,
            key,
            team_id: parsed.teamId,
            tmb_id: parsed.tmbId,
            auth_proxy: parsed.authProxy ? 1 : 0
          })
          .execute()
      );
    };

    if (parsed.apps.length === 0) {
      await insertParent(executor);
    } else {
      await this.runWithTx(tx, executor, async (exec, activeTx) => {
        await insertParent(exec);
        await this.insertChunked({
          table: McpKeyAppTableName,
          rows: parsed.apps.map((app, seq) => ({
            _id: createEntityId(),
            mcp_key_id: id,
            app_id: app.appId,
            seq,
            app_name: app.appName ?? null,
            tool_name: app.toolName,
            description: app.description
          })),
          tx: activeTx
        });
      });
    }

    return this.parseRow({
      _id: id,
      name: parsed.name,
      key,
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      authProxy: parsed.authProxy,
      apps: parsed.apps
    });
  }

  async updateById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId?: string;
    data: UpdateMcpKeyWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const executor = this.db(tx);
    const parsed = UpdateMcpKeyWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const updateFields: McpKeyUpdateFields = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.authProxy !== undefined ? { auth_proxy: parsed.authProxy ? 1 : 0 } : {})
    };
    const hasScalarUpdate = Object.keys(updateFields).length > 0;

    if (!hasScalarUpdate && parsed.apps === undefined) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    if (parsed.apps === undefined) {
      let query = executor
        .updateTable(McpKeyTableName)
        .set(updateFields)
        .where('_id', '=', normalizedId);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const res = await query.executeTakeFirst();
      return {
        matchedCount: Number(res.numUpdatedRows ?? 0n),
        modifiedCount: Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n)
      };
    }

    const nextApps = parsed.apps;
    return this.runWithTx(tx, executor, async (exec, activeTx) => {
      let lockQuery = exec
        .selectFrom(McpKeyTableName)
        .select('_id')
        .where('_id', '=', normalizedId);
      if (normalizedTeamId !== undefined) {
        lockQuery = lockQuery.where('team_id', '=', normalizedTeamId);
      }
      const existingParent = await lockQuery.limit(1).forUpdate().executeTakeFirst();
      if (existingParent === undefined) {
        return { matchedCount: 0, modifiedCount: 0 };
      }

      let scalarChanged = false;
      if (hasScalarUpdate) {
        let updateQuery = exec
          .updateTable(McpKeyTableName)
          .set(updateFields)
          .where('_id', '=', normalizedId);
        if (normalizedTeamId !== undefined) {
          updateQuery = updateQuery.where('team_id', '=', normalizedTeamId);
        }
        const updateRes = await updateQuery.executeTakeFirst();
        scalarChanged = Number(updateRes.numChangedRows ?? 0n) > 0;
      }

      const existingApps = await exec
        .selectFrom(McpKeyAppTableName)
        .select(['app_id', 'app_name', 'tool_name', 'description'])
        .where('mcp_key_id', '=', normalizedId)
        .orderBy('seq', 'asc')
        .orderBy('_id', 'asc')
        .execute();

      const appsChanged =
        existingApps.length !== nextApps.length ||
        existingApps.some((row, index) => {
          const candidate = nextApps[index];
          return (
            candidate === undefined ||
            row.app_id !== candidate.appId ||
            row.app_name !== (candidate.appName ?? null) ||
            row.tool_name !== candidate.toolName ||
            row.description !== candidate.description
          );
        });

      if (appsChanged) {
        await exec.deleteFrom(McpKeyAppTableName).where('mcp_key_id', '=', normalizedId).execute();
        if (nextApps.length > 0) {
          await this.insertChunked({
            table: McpKeyAppTableName,
            rows: nextApps.map((app, seq) => ({
              _id: createEntityId(),
              mcp_key_id: normalizedId,
              app_id: app.appId,
              seq,
              app_name: app.appName ?? null,
              tool_name: app.toolName,
              description: app.description
            })),
            tx: activeTx
          });
        }
      }

      return {
        matchedCount: 1,
        modifiedCount: scalarChanged || appsChanged ? 1 : 0
      };
    });
  }

  async deleteById({
    id,
    teamId,
    tx
  }: {
    id: string;
    teamId?: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return 0;
    }
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
      let checkQuery = exec
        .selectFrom(McpKeyTableName)
        .select('_id')
        .where('_id', '=', normalizedId);
      if (normalizedTeamId !== undefined) {
        checkQuery = checkQuery.where('team_id', '=', normalizedTeamId);
      }
      const existing = await checkQuery.limit(1).forUpdate().executeTakeFirst();
      if (existing === undefined) {
        return 0;
      }

      await exec.deleteFrom(McpKeyAppTableName).where('mcp_key_id', '=', normalizedId).execute();
      let deleteQuery = exec.deleteFrom(McpKeyTableName).where('_id', '=', normalizedId);
      if (normalizedTeamId !== undefined) {
        deleteQuery = deleteQuery.where('team_id', '=', normalizedTeamId);
      }
      const res = await deleteQuery.executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    });
  }

  async deleteByMember({
    teamId,
    tmbId,
    tx
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return 0;
    }

    return this.runWithTx(tx, executor, (exec) =>
      this.deleteKeysInBatches({
        executor: exec,
        selectBatchIds: async (batchSize) => {
          const rows = await exec
            .selectFrom(McpKeyTableName)
            .select('_id')
            .where('team_id', '=', normalizedTeamId)
            .where('tmb_id', '=', normalizedTmbId)
            .limit(batchSize)
            .forUpdate()
            .execute();
          return rows.map((row) => row._id);
        }
      })
    );
  }

  async removeAppsFromTeam({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
      const modifiedKeyIds = new Set<string>();

      for (const appChunk of this.chunkBatch(validAppIds)) {
        const matchedKeys = await exec
          .selectFrom(McpKeyTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom(McpKeyAppTableName)
                .select('_id')
                .whereRef(`${McpKeyAppTableName}.mcp_key_id`, '=', `${McpKeyTableName}._id`)
                .where(`${McpKeyAppTableName}.app_id`, 'in', appChunk)
            )
          )
          .forUpdate()
          .execute();

        if (matchedKeys.length === 0) {
          continue;
        }

        const keyIds = matchedKeys.map((row) => row._id);
        for (const keyChunk of this.chunkBatch(keyIds)) {
          await exec
            .deleteFrom(McpKeyAppTableName)
            .where('mcp_key_id', 'in', keyChunk)
            .where('app_id', 'in', appChunk)
            .execute();
        }
        for (const keyId of keyIds) {
          modifiedKeyIds.add(keyId);
        }
      }

      return modifiedKeyIds.size;
    });
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return this.runWithTx(tx, executor, (exec) =>
      this.deleteKeysInBatches({
        executor: exec,
        selectBatchIds: async (batchSize) => {
          const rows = await exec
            .selectFrom(McpKeyTableName)
            .select('_id')
            .where('team_id', '=', normalizedTeamId)
            .limit(batchSize)
            .forUpdate()
            .execute();
          return rows.map((row) => row._id);
        }
      })
    );
  }
}
