import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { nextRunAt } from '@fastgpt/global/core/app/scheduledTask/schedule';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  ScheduledTaskRecordReadSchema,
  ScheduledTaskVersionWriteSchema,
  type ScheduledTaskRecordDTO,
  type ScheduledTaskRepository,
  type ScheduledTaskVersionWriteInput
} from '../repo.type';
import { scheduledTaskMongoCollection, type ScheduledTaskMongoDoc } from './schema';

const SCHEDULED_TASK_PROJECTION = {
  _id: 1,
  appId: 1,
  teamId: 1,
  clientId: 1,
  name: 1,
  enabled: 1,
  rule: 1,
  versionId: 1,
  isPublished: 1,
  globalVariables: 1,
  presetText: 1,
  files: 1,
  nextRunAt: 1,
  createdAt: 1,
  updatedAt: 1
} as const;

const DEFAULT_DUE_LIMIT = 100;

/** ScheduledTask 仓储的 MongoDB 策略实现。 */
export class MongoScheduledTaskRepository
  extends MongoRepositoryBase<ScheduledTaskMongoDoc, typeof ScheduledTaskRecordReadSchema>
  implements ScheduledTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: scheduledTaskMongoCollection,
      readSchema: ScheduledTaskRecordReadSchema,
      runtime
    });
  }

  async listByAppId({
    appId,
    versionId,
    tx,
    useReadReplica
  }: {
    appId: string;
    versionId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ScheduledTaskRecordDTO[]> {
    const appOid = this.tryOid(appId);
    if (appOid === null) return [];
    const docs = await this.model
      .find(
        { appId: appOid, ...(versionId !== undefined ? { versionId } : {}) },
        SCHEDULED_TASK_PROJECTION,
        this.readOpts({ tx, useReadReplica })
      )
      .sort({ createdAt: 1, _id: 1 })
      .limit(200)
      .lean();
    return this.parseList(docs);
  }

  async countByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const appOid = this.tryOid(appId);
    if (appOid === null) return 0;
    return this.model.countDocuments({ appId: appOid }, this.readOpts({ tx }));
  }

  async getById({
    appId,
    id,
    tx
  }: {
    appId: string;
    id: string;
    tx?: DbSession;
  }): Promise<ScheduledTaskRecordDTO | null> {
    const appOid = this.tryOid(appId);
    const idOid = this.tryOid(id);
    if (appOid === null || idOid === null) return null;
    const doc = await this.model
      .findOne({ _id: idOid, appId: appOid }, SCHEDULED_TASK_PROJECTION, this.readOpts({ tx }))
      .lean();
    return this.parseNullable(doc);
  }

  async replaceByVersion({
    appId,
    teamId,
    versionId,
    tasks,
    tx
  }: {
    appId: string;
    teamId: string;
    versionId: string;
    tasks: ScheduledTaskVersionWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    const appOid = this.tryOid(appId);
    const teamOid = this.tryOid(teamId);
    if (appOid === null || teamOid === null) return 0;

    const now = new Date();
    const docs = tasks.map((task) => {
      const parsed = ScheduledTaskVersionWriteSchema.parse(task);
      return {
        _id: this.oid(createEntityId()),
        appId: appOid,
        teamId: teamOid,
        clientId: parsed.id,
        name: parsed.name,
        enabled: parsed.enabled,
        rule: parsed.rule,
        versionId,
        isPublished: false,
        globalVariables: parsed.globalVariables,
        presetText: parsed.presetText,
        files: parsed.files,
        nextRunAt: null,
        createdAt: now,
        updatedAt: now
      };
    });

    await this.deleteManyCount({ appId: appOid, versionId }, this.txOpts(tx));
    if (docs.length === 0) return 0;
    await this.insertChunkedCount({ docs, txOpts: this.txOpts(tx) });
    return docs.length;
  }

  async cloneVersion({
    appId,
    fromVersionId,
    toVersionId,
    tx
  }: {
    appId: string;
    fromVersionId: string;
    toVersionId: string;
    tx?: DbSession;
  }): Promise<number> {
    const source = await this.listByAppId({ appId, versionId: fromVersionId, tx });
    if (source.length === 0) return 0;
    await this.replaceByVersion({
      appId,
      teamId: String(source[0]!.teamId),
      versionId: toVersionId,
      tasks: source.map((row) => ({
        id: row.clientId,
        name: row.name,
        enabled: row.enabled,
        rule: row.rule,
        globalVariables: row.globalVariables,
        presetText: row.presetText,
        files: row.files
      })),
      tx
    });
    return source.length;
  }

  async markVersionPublished({
    appId,
    versionId,
    now,
    tx
  }: {
    appId: string;
    versionId: string;
    now: Date;
    tx?: DbSession;
  }): Promise<void> {
    const appOid = this.tryOid(appId);
    if (appOid === null) return;

    // 该应用所有非目标版本的行一律退回未发布并清空调度时间。
    await this.model.updateMany(
      { appId: appOid, versionId: { $ne: versionId } },
      { $set: { isPublished: false, nextRunAt: null, updatedAt: now } },
      this.txOpts(tx)
    );

    // 目标版本启用行置为已发布并按规则计算下次执行时间；停用行保持未发布。
    const rows = await this.listByAppId({ appId, versionId, tx });
    for (const row of rows) {
      // 发布前已对启用任务做完整校验；此处兜底：规则无法解析时不抛错，仅不安排下次执行。
      let next: Date | null = null;
      if (row.enabled) {
        try {
          next = nextRunAt(row.rule, { from: now });
        } catch {
          next = null;
        }
      }
      // 启用即保持发布语义；没有下次执行时间（如已过期的一次性任务）只是不会被调度。
      const isPublished = row.enabled;
      const rowOid = this.tryOid(row._id);
      if (rowOid === null) continue;
      await this.model.updateOne(
        { _id: rowOid, appId: appOid },
        { $set: { isPublished, nextRunAt: next, updatedAt: now } },
        this.txOpts(tx)
      );
    }
  }

  async listVersionIdsWithData({
    appId,
    tx
  }: {
    appId: string;
    tx?: DbSession;
  }): Promise<string[]> {
    const appOid = this.tryOid(appId);
    if (appOid === null) return [];
    const rawIds: unknown[] = await this.model.distinct(
      'versionId',
      { appId: appOid },
      this.readOpts({ tx })
    );
    return rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  async listDue({
    now,
    limit = DEFAULT_DUE_LIMIT,
    tx
  }: {
    now: Date;
    limit?: number;
    tx?: DbSession;
  }): Promise<ScheduledTaskRecordDTO[]> {
    const docs = await this.model
      .find(
        { isPublished: true, enabled: true, nextRunAt: { $lte: now } },
        SCHEDULED_TASK_PROJECTION,
        this.readOpts({ tx })
      )
      .sort({ nextRunAt: 1, _id: 1 })
      .limit(limit)
      .lean();
    return this.parseList(docs);
  }

  async claimDue({
    id,
    expectedNextTime,
    nextRunAt,
    disable,
    tx
  }: {
    id: string;
    expectedNextTime: Date;
    nextRunAt: Date | null;
    disable?: boolean;
    tx?: DbSession;
  }): Promise<boolean> {
    const idOid = this.tryOid(id);
    if (idOid === null) return false;
    const update = await this.model.updateOne(
      { _id: idOid, isPublished: true, enabled: true, nextRunAt: expectedNextTime },
      {
        $set: {
          nextRunAt,
          ...(disable ? { enabled: false } : {}),
          updatedAt: new Date()
        }
      },
      this.txOpts(tx)
    );
    return update.modifiedCount > 0;
  }

  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const appOid = this.tryOid(appId);
    if (appOid === null) return 0;
    return this.deleteManyCount({ appId: appOid }, this.txOpts(tx));
  }
}
