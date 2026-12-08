/**
 * 沙盒 4.17.x `v2` 跨源只读保护与迁移门禁辅助层。
 *
 * 所有 v3 常规读写已直接经 `injectRepo(SandboxInstanceRepoToken)` 下沉至 `@fastgpt/dal`；
 * 本模块仅保留必须跨 `v2`（旧只读 Mongo 集合）与 `v3` / `system_migration_states` 协调的 4 个过渡期门禁与对账函数，
 * 并在纯 OceanBase 拓扑（`hasLegacyMongoSource() === false`）下零 Mongo 触达安全短路。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxOrphanReconcileSnapshotDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { sandboxMigrationId } from '@fastgpt/global/migration/constants';
import { hasLegacyMongoSource } from '../../../../../common/db/dialect';
import {
  existsNonDeletingLegacySandboxInstance,
  queryLegacySandboxReconcileSnapshotBySandboxId,
  queryLegacySandboxReconcileSnapshotsBySandboxIds,
  queryLegacySandboxVolumeClaimNames
} from '../../legacy/mongo/v2Collection';

/** 批量按逻辑 `sandboxId` 只读查询 v2 遗留对账快照，仅用于孤儿容器反向对账保护未迁移实例。 */
export async function findLegacySandboxInstancesBySandboxIds(
  sandboxIds: readonly string[]
): Promise<SandboxOrphanReconcileSnapshotDTO[]> {
  if (sandboxIds.length === 0 || !hasLegacyMongoSource()) return [];
  return queryLegacySandboxReconcileSnapshotsBySandboxIds(sandboxIds);
}

/** 按逻辑 `sandboxId` 只读查询单条 v2 遗留对账快照，仅用于孤儿容器反向对账锁内复核。 */
export async function findLegacySandboxInstanceBySandboxId(params: {
  sandboxId: string;
}): Promise<SandboxOrphanReconcileSnapshotDTO | null> {
  if (!hasLegacyMongoSource()) return null;
  return queryLegacySandboxReconcileSnapshotBySandboxId(params);
}

/**
 * 判断 source 是否仍在 v2 中持有尚未迁移完成的遗留实例。
 *
 * - 纯 OceanBase 无伴生旧库时直接返回 `false` 放行；
 * - 若 v2 无匹配且非 `deleting` 的记录，直接放行；
 * - 若 v2 存在非 `deleting` 记录且 `20261117_migrate_sandbox_to_opensandbox` 尚未成功完成，
 *   返回 `true` 以触发 409 门禁阻断，避免在 v3 误建空白同名沙盒导致数据割裂；
 * - 一旦迁移任务已 `succeeded`（即便尚未执行 Step 8 清理 v2），若用户随后主动删除了 v3 记录，再次创建应放行。
 */
export async function hasPendingLegacySandboxInstance(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId?: string;
}): Promise<boolean> {
  if (!hasLegacyMongoSource()) return false;
  const hasLegacy = await existsNonDeletingLegacySandboxInstance(params);
  if (!hasLegacy) return false;

  const migrationSucceeded = await injectRepo(SystemMigrationStateRepoToken).isSucceeded({
    migrationId: sandboxMigrationId
  });
  return !migrationSucceeded;
}

/** 查询给定持久卷名中仍被 v3 或只读 v2 实例记录引用的集合，供孤儿持久卷反向对账 GC 保护未迁移 PVC。 */
export async function findExistingSandboxVolumeClaimNames(
  claimNames: readonly string[]
): Promise<Set<string>> {
  if (claimNames.length === 0) return new Set();

  const [v3Claims, v2Claims] = await Promise.all([
    injectRepo(SandboxInstanceRepoToken).findExistingVolumeClaimNames({ claimNames }),
    hasLegacyMongoSource() ? queryLegacySandboxVolumeClaimNames(claimNames) : Promise.resolve([])
  ]);

  return new Set([...v3Claims, ...v2Claims]);
}
