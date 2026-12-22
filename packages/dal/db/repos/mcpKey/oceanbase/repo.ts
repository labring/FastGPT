import type { Kysely } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateMcpKeyWriteSchema,
  McpKeyDeleteImpactReadSchema,
  McpKeyNameReadSchema,
  McpKeyReadSchema,
  UpdateMcpKeyWriteSchema,
  type CreateMcpKeyWriteInput,
  type McpKeyDTO,
  type McpKeyDeleteImpactDTO,
  type McpKeyNameDTO,
  type McpKeyRepository,
  type UpdateMcpKeyWriteInput
} from '../repo.type';
import {
  McpKeyAppTableName,
  McpKeyTableName,
  type McpKeyDatabase,
  type McpKeyOceanBaseRow
} from './table';

const MCP_KEY_PARENT_SELECT_COLUMNS = [
  `${McpKeyTableName}._id`,
  `${McpKeyTableName}.name`,
  `${McpKeyTableName}.key`,
  `${McpKeyTableName}.team_id`,
  `${McpKeyTableName}.tmb_id`,
  `${McpKeyTableName}.auth_proxy`
] as const;

const MCP_KEY_APP_JOIN_SELECT_COLUMNS = [
  `${McpKeyAppTableName}._id as app_row_id`,
  `${McpKeyAppTableName}.app_id as app_id`,
  `${McpKeyAppTableName}.app_name as app_name`,
  `${McpKeyAppTableName}.tool_name as tool_name`,
  `${McpKeyAppTableName}.description as description`
] as const;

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

type McpKeyJoinedRow = McpKeyOceanBaseRow & {
  app_row_id: string | null;
  app_id: string | null;
  app_name: string | null;
  tool_name: string | null;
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

  private collectJoinedRows(
    joinedRows: readonly McpKeyJoinedRow[]
  ): Array<ReturnType<OceanBaseMcpKeyRepository['mapDomainRow']>> {
    const grouped: Array<{ parent: McpKeyOceanBaseRow; apps: MappedMcpKeyApp[] }> = [];
    const byId = new Map<string, { parent: McpKeyOceanBaseRow; apps: MappedMcpKeyApp[] }>();

    for (const row of joinedRows) {
      let entry = byId.get(row._id);
      if (entry === undefined) {
        entry = { parent: row, apps: [] };
        byId.set(row._id, entry);
        grouped.push(entry);
      }
      if (row.app_row_id !== null && row.app_id !== null) {
        entry.apps.push({
          appId: row.app_id,
          appName: row.app_name,
          toolName: row.tool_name,
          description: row.description
        });
      }
    }

    return grouped.map(({ parent, apps }) => this.mapDomainRow(parent, apps));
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

    const joinedRows = await executor
      .selectFrom(McpKeyTableName)
      .leftJoin(McpKeyAppTableName, `${McpKeyAppTableName}.mcp_key_id`, `${McpKeyTableName}._id`)
      .select([...MCP_KEY_PARENT_SELECT_COLUMNS, ...MCP_KEY_APP_JOIN_SELECT_COLUMNS])
      .where(`${McpKeyTableName}._id`, '=', normalizedId)
      .orderBy(`${McpKeyAppTableName}.seq`, 'asc')
      .orderBy(`${McpKeyAppTableName}._id`, 'asc')
      .execute();

    return this.parseNullable(this.collectJoinedRows(joinedRows)[0]);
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

    const joinedRows = await executor
      .selectFrom(McpKeyTableName)
      .leftJoin(McpKeyAppTableName, `${McpKeyAppTableName}.mcp_key_id`, `${McpKeyTableName}._id`)
      .select([...MCP_KEY_PARENT_SELECT_COLUMNS, ...MCP_KEY_APP_JOIN_SELECT_COLUMNS])
      .where(`${McpKeyTableName}.key`, '=', key)
      .orderBy(`${McpKeyAppTableName}.seq`, 'asc')
      .orderBy(`${McpKeyAppTableName}._id`, 'asc')
      .execute();

    return this.parseNullable(this.collectJoinedRows(joinedRows)[0]);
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
      .leftJoin(McpKeyAppTableName, `${McpKeyAppTableName}.mcp_key_id`, `${McpKeyTableName}._id`)
      .select([...MCP_KEY_PARENT_SELECT_COLUMNS, ...MCP_KEY_APP_JOIN_SELECT_COLUMNS])
      .where(`${McpKeyTableName}.team_id`, '=', normalizedTeamId);

    if (tmbId !== undefined) {
      const normalizedTmbId = this.tryNormalizeId(tmbId);
      if (normalizedTmbId === null) {
        return [];
      }
      query = query.where(`${McpKeyTableName}.tmb_id`, '=', normalizedTmbId);
    }

    const joinedRows = await query
      .orderBy(`${McpKeyTableName}._id`, 'desc')
      .orderBy(`${McpKeyAppTableName}.seq`, 'asc')
      .orderBy(`${McpKeyAppTableName}._id`, 'asc')
      .execute();
    if (joinedRows.length === 0) {
      return [];
    }

    return this.parseList(this.collectJoinedRows(joinedRows));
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
    const writeTx = this.prepareWriteTx(tx);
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
      await insertParent(writeTx.executor);
    } else {
      await writeTx.run(async (exec, activeTx) => {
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
    const writeTx = this.prepareWriteTx(tx);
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
      let query = writeTx.executor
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
    return writeTx.run(async (exec, activeTx) => {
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

      let appsChanged = false;
      if (nextApps.length > 0) {
        // 1:1 对齐 MongoDB 整数组替换：子文档每次重新生成 _id，因此非空 apps 总是产生 modifiedCount=1
        await exec.deleteFrom(McpKeyAppTableName).where('mcp_key_id', '=', normalizedId).execute();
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
        appsChanged = true;
      } else {
        const existingApp = await exec
          .selectFrom(McpKeyAppTableName)
          .select('_id')
          .where('mcp_key_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        if (existingApp !== undefined) {
          await exec
            .deleteFrom(McpKeyAppTableName)
            .where('mcp_key_id', '=', normalizedId)
            .execute();
          appsChanged = true;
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
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return 0;
    }
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run(async (exec) => {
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
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return 0;
    }

    return writeTx.run((exec) =>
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
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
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

  async countByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDeleteImpactDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return { keyCount: 0, appRefCount: 0 };
    }

    let keyCount = 0;
    let appRefCount = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      const keyRow = await executor
        .selectFrom(McpKeyTableName)
        .select((eb) => eb.fn.count<string>(`${McpKeyTableName}._id`).distinct().as('count'))
        .innerJoin(McpKeyAppTableName, `${McpKeyAppTableName}.mcp_key_id`, `${McpKeyTableName}._id`)
        .where(`${McpKeyTableName}.team_id`, '=', normalizedTeamId)
        .where(`${McpKeyAppTableName}.app_id`, 'in', chunk)
        .executeTakeFirstOrThrow();
      const appRow = await executor
        .selectFrom(McpKeyAppTableName)
        .innerJoin(McpKeyTableName, `${McpKeyAppTableName}.mcp_key_id`, `${McpKeyTableName}._id`)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where(`${McpKeyTableName}.team_id`, '=', normalizedTeamId)
        .where(`${McpKeyAppTableName}.app_id`, 'in', chunk)
        .executeTakeFirstOrThrow();
      keyCount += Number(keyRow.count);
      appRefCount += Number(appRow.count);
    }
    return this.parseRow({ keyCount, appRefCount }, McpKeyDeleteImpactReadSchema);
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run((exec) =>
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
