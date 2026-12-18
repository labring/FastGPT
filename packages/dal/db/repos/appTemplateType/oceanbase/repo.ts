import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { isDbTransientConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { createManagedDbSession, DEFAULT_MAX_CONFLICT_RETRIES } from '../../../transaction';
import type { DbSession } from '../../../types';
import {
  AppTemplateTypeReadSchema,
  MAX_APP_TEMPLATE_TYPE_LIST_LIMIT,
  UpdateAppTemplateTypeOrdersWriteSchema,
  UpsertAppTemplateTypeWriteSchema,
  type AppTemplateTypeRecord,
  type AppTemplateTypeRepository,
  type UpdateAppTemplateTypeOrdersInput,
  type UpsertAppTemplateTypeInput
} from '../repo.type';
import {
  AppTemplateTypeTableName,
  type AppTemplateTypeDatabase,
  type AppTemplateTypeOceanBaseRow
} from './table';

const AppTemplateTypeRawOrderReadSchema = AppTemplateTypeReadSchema.extend({
  typeOrder: optionalNullToUndefined(z.number())
});

/** AppTemplateType 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAppTemplateTypeRepository
  extends OceanBaseRepositoryBase<
    AppTemplateTypeDatabase,
    typeof AppTemplateTypeTableName,
    typeof AppTemplateTypeReadSchema
  >
  implements AppTemplateTypeRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppTemplateTypeTableName,
      readSchema: AppTemplateTypeReadSchema,
      runtime
    });
  }

  private mapRow(row: AppTemplateTypeOceanBaseRow) {
    return {
      _id: row._id,
      typeId: row.type_id,
      typeName: row.type_name,
      typeOrder: row.type_order
    };
  }

  private async runInRuntimeTx<T>(
    tx: DbSession | undefined,
    fn: (session: DbSession) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(tx);
    }

    const runner = this.runtime.getTransactionRunner();
    const effectiveDatasource = this.runtime.resolveEffectiveDatasource(this.datasource);
    let retries = 0;

    while (true) {
      let managed: ReturnType<typeof createManagedDbSession> | undefined;
      try {
        const result = await runner({
          datasource: effectiveDatasource,
          timeoutMs: 60_000,
          execute: async (nativeTx) => {
            managed?.dispose('aborted');
            managed = createManagedDbSession({
              dialect: this.runtime.dialect,
              datasource: this.datasource,
              nativeTx
            });
            return fn(managed.session);
          }
        });
        await managed?.flushAfterCommit();
        return result;
      } catch (error) {
        managed?.dispose('aborted');
        if (isDbTransientConflictError(error) && retries < DEFAULT_MAX_CONFLICT_RETRIES) {
          retries += 1;
          continue;
        }
        throw error;
      }
    }
  }

  async list(
    input?: Parameters<AppTemplateTypeRepository['list']>[0]
  ): Promise<AppTemplateTypeRecord[]> {
    const executor = this.readDb({
      tx: input?.tx,
      useReadReplica: input?.useReadReplica
    });
    const batchSize = clampQueryLimit(input?.batchSize, {
      defaultLimit: MAX_APP_TEMPLATE_TYPE_LIST_LIMIT,
      maxLimit: MAX_APP_TEMPLATE_TYPE_LIST_LIMIT
    });

    const collected: Array<z.output<typeof AppTemplateTypeRawOrderReadSchema>> = [];
    let lastId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(AppTemplateTypeTableName)
        .select(['_id', 'type_id', 'type_name', 'type_order'])
        .orderBy('_id', 'asc')
        .limit(batchSize);

      if (lastId !== undefined) {
        query = query.where('_id', '>', lastId);
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }

      lastId = rows[rows.length - 1]?._id;
      collected.push(
        ...this.parseList(
          rows.map((row) => this.mapRow(row)),
          AppTemplateTypeRawOrderReadSchema
        )
      );

      if (rows.length < batchSize) {
        break;
      }
    }

    collected.sort((a, b) => {
      const aOrder =
        typeof a.typeOrder === 'number' && Number.isFinite(a.typeOrder)
          ? a.typeOrder
          : Number.NEGATIVE_INFINITY;
      const bOrder =
        typeof b.typeOrder === 'number' && Number.isFinite(b.typeOrder)
          ? b.typeOrder
          : Number.NEGATIVE_INFINITY;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return a._id.localeCompare(b._id);
    });

    return collected.map((row) => ({
      ...row,
      typeOrder: row.typeOrder ?? 0
    }));
  }

  async findByTypeId(
    input: Parameters<AppTemplateTypeRepository['findByTypeId']>[0]
  ): Promise<AppTemplateTypeRecord | null> {
    const executor = this.readDb({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const row = await executor
      .selectFrom(AppTemplateTypeTableName)
      .select(['_id', 'type_id', 'type_name', 'type_order'])
      .where('type_id', '=', input.typeId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async upsert(input: UpsertAppTemplateTypeInput): Promise<AppTemplateTypeRecord> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpsertAppTemplateTypeWriteSchema.parse(payload);

    return this.runInRuntimeTx(tx, async (activeTx) => {
      // 未显式传 typeOrder 时仅在首次插入初始化为 0，避免系统启动初始化覆盖管理员排序。
      await this.upsertRow({
        values: {
          _id: createEntityId(),
          type_id: parsed.typeId,
          type_name: parsed.typeName,
          type_order: parsed.typeOrder ?? 0
        },
        update: {
          type_name: parsed.typeName,
          ...(parsed.typeOrder !== undefined ? { type_order: parsed.typeOrder } : {})
        },
        tx: activeTx
      });

      const executor = this.db(activeTx);
      const saved = await executor
        .selectFrom(AppTemplateTypeTableName)
        .select(['_id', 'type_id', 'type_name', 'type_order'])
        .where('type_id', '=', parsed.typeId)
        .limit(1)
        .executeTakeFirstOrThrow();

      return this.parseRow(this.mapRow(saved));
    });
  }

  async updateOrders(input: UpdateAppTemplateTypeOrdersInput): Promise<void> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpdateAppTemplateTypeOrdersWriteSchema.parse(payload);
    if (parsed.types.length === 0) {
      return;
    }

    await this.runInRuntimeTx(tx, async (activeTx) => {
      const executor = this.db(activeTx);
      for (const chunk of this.chunkBatch(parsed.types)) {
        for (const item of chunk) {
          await executor
            .updateTable(AppTemplateTypeTableName)
            .set({ type_order: item.typeOrder })
            .where('type_id', '=', item.typeId)
            .executeTakeFirst();
        }
      }
    });
  }

  async deleteByTypeId(
    input: Parameters<AppTemplateTypeRepository['deleteByTypeId']>[0]
  ): Promise<number> {
    const executor = this.db(input.tx);
    const result = await executor
      .deleteFrom(AppTemplateTypeTableName)
      .where('type_id', '=', input.typeId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
