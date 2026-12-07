/**
 * 4.17.x 旧版 `agent_sandbox_instances_v2` 只读 MongoDB 集合隔离层。
 *
 * 故意不在 `v2` 上注册 Mongoose Model 或 `defineIndex`，确保 `v2` 保持只读且索引不被改写，
 * 以便降级回 4.17.x 时旧版实例库零改动直接恢复运行；仅当 `hasLegacyMongoSource()` 为真时由上层调用。
 */
import {
  SandboxOrphanReconcileSnapshotReadSchema,
  type SandboxOrphanReconcileSnapshotDTO
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { dedupeNonEmptyStrings } from '@fastgpt/dal/db/parse';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { connectionMongo } from '../../../../../common/mongo';

/** 4.17.x 旧版 sandbox 实例集合名称（仅用于只读迁移、运行期门禁/对账保护及历史遗留资源清理的只读扫描，不删除旧集合及记录）。 */
export const LEGACY_SANDBOX_INSTANCE_COLLECTION_NAME = 'agent_sandbox_instances_v2' as const;

const LEGACY_IN_CHUNK_SIZE = 500;

const LEGACY_ORPHAN_RECONCILE_PROJECTION = {
  _id: 0,
  sandboxId: 1,
  status: 1,
  instanceId: 1,
  'operation.id': 1,
  'storage.volumes': 1
} as const;

const LEGACY_VOLUME_CLAIM_PROJECTION = {
  _id: 0,
  'storage.volumes.claimName': 1
} as const;

/** 返回 4.17.x 旧版 `agent_sandbox_instances_v2` 原始集合句柄。 */
export const getLegacySandboxInstanceCollection = () =>
  connectionMongo.connection.collection(LEGACY_SANDBOX_INSTANCE_COLLECTION_NAME);

const parseLegacyReconcileSnapshot = (raw: unknown): SandboxOrphanReconcileSnapshotDTO | null => {
  const parsed = SandboxOrphanReconcileSnapshotReadSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

/** 批量分片按逻辑 `sandboxId` 只读查询 v2 遗留对账快照（调用方须先经 `hasLegacyMongoSource()` 门控）。 */
export async function queryLegacySandboxReconcileSnapshotsBySandboxIds(
  sandboxIds: readonly string[]
): Promise<SandboxOrphanReconcileSnapshotDTO[]> {
  const uniqueIds = dedupeNonEmptyStrings(sandboxIds);
  if (uniqueIds.length === 0) return [];

  const collection = getLegacySandboxInstanceCollection();
  const snapshots: SandboxOrphanReconcileSnapshotDTO[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += LEGACY_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + LEGACY_IN_CHUNK_SIZE);
    const rows = await collection
      .find(
        { sandboxId: chunk.length === 1 ? chunk[0] : { $in: chunk } },
        { projection: LEGACY_ORPHAN_RECONCILE_PROJECTION }
      )
      .toArray();
    for (const row of rows) {
      const snapshot = parseLegacyReconcileSnapshot(row);
      if (snapshot) {
        snapshots.push(snapshot);
      }
    }
  }
  return snapshots;
}

/** 按逻辑 `sandboxId` 只读查询单条 v2 遗留对账快照（调用方须先经 `hasLegacyMongoSource()` 门控）。 */
export async function queryLegacySandboxReconcileSnapshotBySandboxId(params: {
  sandboxId: string;
}): Promise<SandboxOrphanReconcileSnapshotDTO | null> {
  const row = await getLegacySandboxInstanceCollection().findOne(
    { sandboxId: params.sandboxId },
    { projection: LEGACY_ORPHAN_RECONCILE_PROJECTION }
  );
  return row ? parseLegacyReconcileSnapshot(row) : null;
}

/** 判断 v2 集合中是否存在指定 source 的非 `deleting` 遗留记录（调用方须先经 `hasLegacyMongoSource()` 门控）。 */
export async function existsNonDeletingLegacySandboxInstance(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId?: string;
}): Promise<boolean> {
  const doc = await getLegacySandboxInstanceCollection().findOne(
    {
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      ...(params.userId !== undefined ? { userId: params.userId } : {}),
      status: { $ne: SandboxInstanceStatusEnum.deleting }
    },
    { projection: { _id: 1 } }
  );
  return Boolean(doc);
}

/** 分片只读查询 v2 集合中仍被引用的持久卷 `claimName`（调用方须先经 `hasLegacyMongoSource()` 门控）。 */
export async function queryLegacySandboxVolumeClaimNames(
  claimNames: readonly string[]
): Promise<string[]> {
  const uniqueClaimNames = dedupeNonEmptyStrings(claimNames);
  if (uniqueClaimNames.length === 0) return [];

  const targetSet = new Set(uniqueClaimNames);
  const matched = new Set<string>();
  const collection = getLegacySandboxInstanceCollection();

  for (let offset = 0; offset < uniqueClaimNames.length; offset += LEGACY_IN_CHUNK_SIZE) {
    const chunk = uniqueClaimNames.slice(offset, offset + LEGACY_IN_CHUNK_SIZE);
    const rows = await collection
      .find(
        { 'storage.volumes.claimName': chunk.length === 1 ? chunk[0] : { $in: chunk } },
        { projection: LEGACY_VOLUME_CLAIM_PROJECTION }
      )
      .toArray();
    for (const row of rows) {
      const storage = row.storage;
      if (typeof storage !== 'object' || storage === null || !('volumes' in storage)) continue;
      const volumes = (storage as { volumes?: unknown }).volumes;
      if (!Array.isArray(volumes)) continue;
      for (const volume of volumes) {
        if (
          typeof volume === 'object' &&
          volume !== null &&
          'claimName' in volume &&
          typeof volume.claimName === 'string' &&
          targetSet.has(volume.claimName)
        ) {
          matched.add(volume.claimName);
        }
      }
    }
  }
  return Array.from(matched);
}
