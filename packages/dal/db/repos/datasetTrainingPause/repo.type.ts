import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import {
  DatasetCollectionTrainingPausedStatusSchema,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 团队训练暂停决定版本号（每次登记/替换单调递增）。 */
export const DatasetTrainingPauseVersionSchema = z.number().int().nonnegative();

/** 团队额度暂停训练决策：按团队持久化单条带版本的决定，供分页、恢复与 Worker 共同校验。 */
export const DatasetTrainingPauseSchema = z.object({
  status: DatasetCollectionTrainingPausedStatusSchema,
  pausedAt: PersistedDateSchema,
  version: DatasetTrainingPauseVersionSchema
});
export type DatasetTrainingPause = z.infer<typeof DatasetTrainingPauseSchema>;

/** 团队暂停决定文档读取模型。 */
export const DatasetTrainingPauseRowReadSchema = DatasetTrainingPauseSchema;

/** 团队暂停恢复扫描窄读模型。 */
export const DatasetTrainingPauseTeamRowSchema = z.object({
  teamId: EntityIdSchema
});

/** 暂停决定身份（精确匹配每轮决定，防止旧分页或旧恢复跨过终止/替换）。 */
export type DatasetTrainingPauseIdentity = {
  teamId: string;
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt: Date;
  version: number;
};

/** 团队训练暂停决定领域完整公开仓储契约（DB 无关）。 */
export type DatasetTrainingPauseRepository = {
  /**
   * 原子登记/替换团队训练暂停决定：按团队 upsert 单条带版本的决定记录（`version` 单调递增），不写任何知识库文档。
   * 返回新决定 `{ status, pausedAt, version }`；非法团队 ID 返回 null。
   */
  setTeamTrainingPause: (
    params: {
      teamId: string;
      status: DatasetCollectionTrainingPausedStatus;
      pausedAt: Date;
    } & DbWriteOptions
  ) => Promise<DatasetTrainingPause | null>;
  /**
   * 按决定精确身份（`status + pausedAt + version`）清除暂停决定；仅命中并清除本轮决定时返回 true。
   * 决定已被替换或已清除返回 false；非法团队 ID 返回 false。
   */
  clearTrainingPause: (params: DatasetTrainingPauseIdentity & DbWriteOptions) => Promise<boolean>;
  /**
   * 按决定精确身份条件写团队决定记录（递增门禁版本），用于分页/Worker 提交与恢复/替换终止在同一记录上争用。
   * 仅当本轮决定仍有效时返回 true；不改变各知识库集合状态。非法团队 ID 返回 false。
   */
  touchTeamTrainingPause: (
    params: DatasetTrainingPauseIdentity & DbWriteOptions
  ) => Promise<boolean>;
  /** 主库读取团队当前仍有效的暂停决定；无决定或非法 ID 返回 undefined。 */
  findTeamTrainingPause: (
    params: { teamId: string } & Pick<DbReadOptions, 'tx'>
  ) => Promise<DatasetTrainingPause | undefined>;
  /** 主库游标扫描仍持有暂停决定的不同团队 ID，供中断恢复（按 status + teamId 升序）。 */
  iterateTrainingPauseTeamIds: () => AsyncGenerator<string>;
  /**
   * Worker 提交前暂停门禁写锁：确认团队当前无活跃暂停决定后，在同一事务内条件 upsert/递增团队决定记录的 `gateVersion`，
   * 与暂停登记、恢复清除及分页校验争用同一记录；存在活跃暂停或非法团队 ID 返回 false。
   */
  lockTrainingGate: (params: { teamId: string } & DbWriteOptions) => Promise<boolean>;
};
