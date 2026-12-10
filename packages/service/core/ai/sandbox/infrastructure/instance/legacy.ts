/**
 * 沙盒 4.17.x `v2` 跨源只读对账辅助层。
 *
 * 所有 v3 常规读写已直接经 `injectRepo(SandboxInstanceRepoToken)` 下沉至 `@fastgpt/dal`；
 * 本模块仅保留用于孤儿容器/持久卷反向对账的 3 个只读查询函数，
 * 并在纯 OceanBase 拓扑（`hasLegacyMongoSource() === false`）下零 Mongo 触达安全短路。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxOrphanReconcileSnapshotDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { hasLegacyMongoSource } from '../../../../../common/db/dialect';
import {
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
