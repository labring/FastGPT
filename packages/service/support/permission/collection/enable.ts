import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { createHash, randomUUID } from 'node:crypto';
import { getCollaboratorId } from '@fastgpt/global/support/permission/utils';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import type { CollectionPermissionTask } from '@fastgpt/dal/db/repos/dataset/repo.type';
import type { DatasetCollectionPermissionItemDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { ResourcePermissionUpsertEntryWriteInput } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { toInheritedCollaborators, toInheritedPermissionValue } from '../resourcePermissionPolicy';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { DatasetConfigAuditItemEnum } from '@fastgpt/global/core/dataset/audit/constants/config';
import { writeDatasetConfigAuditLogs } from '../../../core/dataset/audit/config';
import { buildDatasetConfigAuditChanges } from '../../../core/dataset/audit/utils';
import { buildDatasetConfigUpdatePatch } from '../../../core/dataset/audit/patch';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.PERMISSION.INHERIT);

type CollectionForEnable = {
  _id: unknown;
  tmbId: unknown;
  parentId?: unknown;
  inheritPermission?: boolean;
  type: string;
};

const toId = (value: unknown) =>
  value === null || value === undefined ? undefined : String(value);

const isFolder = (collection: CollectionForEnable) =>
  collection.type === DatasetCollectionTypeEnum.folder;

export type CollectionTreeAnalysis = {
  /** parentId 指向不存在或非 folder 的 collection。 */
  orphans: string[];
  /** 参与 parentId 循环的 folder。 */
  cycles: string[];
};

/**
 * 分析一个 Dataset 下 collection 的 parentId 图：
 *  - 孤儿：parentId 无效（父不存在 / 父不是 folder）；
 *  - 循环：folder 图用 Kahn 拓扑排序，剩余未处理节点即循环成员。
 *
 * 供启用前校验使用：图损坏时不应静默降级（否则会生成错误的继承快照）。
 */
export const analyzeCollectionTree = (
  collections: CollectionForEnable[]
): CollectionTreeAnalysis => {
  const idToCollection = new Map(
    collections.map((collection) => [String(collection._id), collection])
  );

  // 孤儿检测
  const orphans: string[] = [];
  for (const collection of collections) {
    const parentId = toId(collection.parentId);
    if (!parentId) continue;
    const parent = idToCollection.get(parentId);
    if (!parent || !isFolder(parent)) orphans.push(String(collection._id));
  }

  // 循环检测（仅 folder 参与 folder-parent 图）
  const childrenMap = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const collection of collections) {
    if (!isFolder(collection)) continue;
    inDegree.set(String(collection._id), 0);
  }
  for (const collection of collections) {
    const id = String(collection._id);
    const parentId = toId(collection.parentId);
    if (!parentId || !isFolder(collection)) continue;
    const parent = idToCollection.get(parentId);
    if (!parent || !isFolder(parent)) continue;
    const siblings = childrenMap.get(parentId) ?? [];
    siblings.push(id);
    childrenMap.set(parentId, siblings);
    inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
  }

  const queue = Array.from(inDegree.keys()).filter((id) => (inDegree.get(id) ?? 0) === 0);
  const processed = new Set<string>();
  while (queue.length) {
    const id = queue.pop()!;
    if (processed.has(id)) continue;
    processed.add(id);
    for (const childId of childrenMap.get(id) ?? []) {
      if (!inDegree.has(childId)) continue;
      const degree = (inDegree.get(childId) ?? 0) - 1;
      inDegree.set(childId, degree);
      if (degree === 0) queue.push(childId);
    }
  }
  const cycles = Array.from(inDegree.keys()).filter((id) => !processed.has(id));

  return { orphans, cycles };
};

/** 校验 parentId 图；孤儿 / 循环即数据损坏，直接抛错（不静默修复）。 */
const assertValidCollectionTree = (collections: CollectionForEnable[], datasetId: string) => {
  const { orphans, cycles } = analyzeCollectionTree(collections);
  if (orphans.length === 0 && cycles.length === 0) return;
  throw new Error(
    `Dataset ${datasetId} collection tree is invalid: ` +
      `${orphans.length} orphan(s) [${orphans.join(', ')}], ` +
      `${cycles.length} cycle(s) [${cycles.join(', ')}]`
  );
};

export type EnableDatasetCollectionResult = {
  /** 该 dataset 下参与物化的 collection 数量。 */
  collectionCount: number;
};

type Scope = { teamId: string; datasetId: string };
type Progress = CollectionPermissionTask['progress'];
type PermissionNode = DatasetCollectionPermissionItemDTO;

const repos = [DatasetRepoToken, DatasetCollectionRepoToken, ResourcePermissionRepoToken];
const nodeLimit = 500;
const rowLimit = 1000;
const resourceType = PerResourceTypeEnum.collection;

// 首次构建只保留一份共享的继承权限，发布事务只逐页复核摘要。顺序与断点都以 ACL 主键为准。
async function readSource({ teamId, datasetId }: Scope, tx?: DbSession) {
  const acl = injectRepo(ResourcePermissionRepoToken);
  const digest = createHash('sha256');
  const inherited: CollaboratorItemType[] = [];
  let afterId: string | undefined;
  do {
    const page = await acl.listResourcePage({
      teamId,
      resourceType: PerResourceTypeEnum.dataset,
      resourceId: datasetId,
      afterId,
      limit: rowLimit,
      tx,
      useReadReplica: false
    });
    for (const c of toInheritedCollaborators(page.items)) {
      digest.update(JSON.stringify([getCollaboratorId(c), c.permission]));
      if (!tx) inherited.push(c);
    }
    afterId = page.nextCursor;
  } while (afterId);
  return { inherited, source: digest.digest('hex') };
}

/** offset=0 从文档 owner 开始，后续偏移按共享来源的位置推进，跳过的角色也占一个位置。 */
function* permissionsFor(
  node: PermissionNode,
  nodes: Map<string, PermissionNode>,
  inherited: CollaboratorItemType[],
  offset: number
) {
  if (!offset) yield { collaborator: { tmbId: node.tmbId }, permission: OwnerRoleVal, offset: 1 };
  if (node.inheritPermission === false) return;
  const folderOwners = new Set<string>();
  let root = node;
  while (root.parentId) {
    const parent = nodes.get(root.parentId);
    if (!parent) throw new Error('Missing permission parent');
    if (parent.inheritPermission === false) return;
    folderOwners.add(parent.tmbId);
    root = parent;
  }
  // 根目录自己的 owner 保持不变，不向下传播该项。
  for (let i = Math.max(offset - 1, 0); i < inherited.length; i++) {
    const { permission, ...collaborator } = inherited[i];
    const { tmbId } = collaborator;
    if (!permission || tmbId === node.tmbId || tmbId === root.tmbId) continue;
    yield {
      collaborator,
      permission:
        tmbId && folderOwners.has(tmbId) ? toInheritedPermissionValue(OwnerRoleVal) : permission,
      offset: i + 2
    };
  }
}

// 只在开关或清理结果生效的事务登记回调。断点被其他执行者抢先推进时，回滚不会留下日志。
async function auditPermissionSwitch(
  { teamId, datasetId }: Scope,
  { actorTmbId, managed }: Progress,
  action: 'enable' | 'disable' | 'cleanup',
  tx: DbSession
) {
  if (!actorTmbId) return;
  const dataset = await injectRepo(DatasetRepoToken).findById({ id: datasetId, teamId, tx });
  if (!dataset) throw DatasetErrEnum.unExist;
  const changes = buildDatasetConfigAuditChanges({
    item:
      action === 'cleanup'
        ? DatasetConfigAuditItemEnum.COLLECTION_PERMISSION_CLEANUP
        : DatasetConfigAuditItemEnum.COLLECTION_PERMISSION,
    oldValue: action === 'disable',
    newValue: action !== 'disable'
  });
  if (managed) {
    const oldValue = dataset.apiDatasetServer;
    const { effectiveValue } = buildDatasetConfigUpdatePatch({
      currentValue: oldValue,
      patchValue: managed.patch,
      rootPath: 'apiDatasetServer'
    });
    changes.push(
      ...buildDatasetConfigAuditChanges({
        item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
        oldValue,
        newValue: effectiveValue
      })
    );
  }
  tx.afterCommit(() => writeDatasetConfigAuditLogs({ tmbId: actorTmbId, dataset, changes }));
}

/** 在业务配置事务中登记，关闭时立即改读知识库权限。校验错误不会留下锁。 */
export async function beginPermissionSwitch(
  scope: Scope,
  {
    enable,
    tx,
    managed,
    actorTmbId
  }: { enable: boolean; tx: DbSession; managed?: Progress['managed']; actorTmbId?: string }
) {
  const repo = injectRepo(DatasetRepoToken);
  const dataset = await repo.findCollectionPermissionFlag({ ...scope, tx });
  if (!dataset) throw DatasetErrEnum.unExist;
  if (dataset.collectionPermissionTask) throw DatasetErrEnum.collectionPermissionBusy;
  const collections = injectRepo(DatasetCollectionRepoToken);
  if (enable && dataset.collectionPermissionEnabled) {
    return { collectionCount: await collections.countByDataset({ ...scope, tx }) };
  }
  if (!enable) {
    const config = await repo.findApiServerById({ ...scope, tx });
    if (isPermissionSyncDataset(config?.apiDatasetServer))
      throw DatasetErrEnum.permissionSyncManaged;
  }
  const { items, skippedCount } = enable
    ? await collections.listPermissionItems({ ...scope, tx })
    : { items: undefined, skippedCount: 0 };
  const collectionCount = items?.length ?? (await collections.countByDataset({ ...scope, tx }));
  if (skippedCount)
    throw new Error(
      `Cannot materialize collection permissions for dataset ${scope.datasetId}: ${skippedCount} collection record(s) failed validation`
    );
  if (items) assertValidCollectionTree(items, scope.datasetId);
  const task: CollectionPermissionTask = {
    enable,
    progress: { runId: randomUUID(), step: 0, managed, actorTmbId }
  };
  if (!(await repo.advancePermissionTask({ ...scope, next: task, tx })))
    throw DatasetErrEnum.collectionPermissionBusy;
  if (!enable && dataset.collectionPermissionEnabled)
    await auditPermissionSwitch(scope, task.progress, 'disable', tx);
  return { collectionCount, task, items };
}

/** 仅以最后一笔已提交的游标续跑。权限和游标在同一事务写入，另一执行者先推进会使本批回滚。 */
export async function runPermissionSwitch(
  scope: Scope,
  {
    task: initial,
    items: initialItems,
    assertValid
  }: { task: CollectionPermissionTask; items?: PermissionNode[]; assertValid?: () => void }
) {
  const repo = injectRepo(DatasetRepoToken);
  const collections = injectRepo(DatasetCollectionRepoToken);
  const acl = injectRepo(ResourcePermissionRepoToken);
  const { teamId, datasetId } = scope;
  let items = initialItems;
  if (initial.enable && !items) {
    const page = await collections.listPermissionItems({ ...scope, useReadReplica: false });
    if (page.skippedCount) throw new Error('Invalid collection permission data');
    items = page.items;
    assertValidCollectionTree(items, datasetId);
  }
  const nodes = new Map(items?.map((node) => [node._id, node]));
  // 关闭仅依赖 ID，历史文档其他字段异常不影响清理。
  const ids = (
    initial.enable
      ? Array.from(nodes.keys())
      : await collections.listIdsByDatasets({
          teamId,
          datasetIds: [datasetId],
          useReadReplica: false
        })
  ).sort();
  let task = initial;
  let source = task.enable ? await readSource(scope) : undefined;
  let index = 0;
  while (true) {
    assertValid?.();
    const p: Progress = task.progress;
    const building = Boolean(p.building);
    const stale = building && p.source !== source?.source;
    if (p.cursor) {
      while (
        index < ids.length &&
        (ids[index] < p.cursor || (ids[index] === p.cursor && !p.offset))
      )
        index++;
    }
    const page = ids.slice(index, index + nodeLimit);
    const next = await runInTransaction(
      async (tx): Promise<CollectionPermissionTask | undefined> => {
        const advance = async (progress?: Partial<Progress>) => {
          const nextTask = progress
            ? {
                enable: task.enable,
                progress: {
                  runId: p.runId,
                  step: p.step + 1,
                  managed: p.managed,
                  actorTmbId: p.actorTmbId,
                  ...progress
                }
              }
            : undefined;
          if (
            !(await repo.advancePermissionTask({ ...scope, expected: task, next: nextTask, tx }))
          ) {
            throw DatasetErrEnum.collectionPermissionBusy;
          }
          return nextTask;
        };
        if (stale) return advance({});
        if (!page.length) {
          if (task.enable && !building) return advance({ building: true, source: source?.source });
          if (task.enable) {
            // 组织变动等也能影响上级 ACL。旧来源不可发布，清掉本轮继承行后自动按新来源重建。
            const latest = await readSource(scope, tx);
            if (latest.source !== p.source) return advance({});
            await auditPermissionSwitch(scope, p, 'enable', tx);
            if (p.managed?.patch) {
              await repo.updateConfigById({
                id: datasetId,
                data: { apiDatasetServerPatch: p.managed.patch },
                tx
              });
            }
          } else {
            await auditPermissionSwitch(scope, p, 'cleanup', tx);
          }
          return advance();
        }
        if (!building) {
          const resourceIds = task.enable
            ? page.filter((id) => nodes.get(id)?.inheritPermission !== false)
            : page;
          const deleted = await acl.deleteByResources({
            teamId,
            resourceType,
            resourceIds,
            limit: rowLimit,
            tx
          });
          // 以尚未删除的行作为页内断点。未清空时保留原文档游标。
          if (deleted === rowLimit) return advance({ cursor: p.cursor });
          await collections.resetInheritPermissionByDataset({
            ...scope,
            ids: resourceIds,
            onlyInheriting: task.enable,
            tx
          });
          return advance({ cursor: page[page.length - 1] });
        }
        // 删除仍然允许。以事务内当前存活集合为准，不能为已删除的文档补回权限。
        const live = new Set(
          (await collections.listPermissionItemsByIds({ ...scope, ids: page, tx })).map(
            (row) => row._id
          )
        );
        const entries: ResourcePermissionUpsertEntryWriteInput[] = [];
        let cursor = p.cursor;
        let offset = 0;
        for (const id of page) {
          cursor = id;
          const node = nodes.get(id);
          if (!node || !live.has(id)) continue;
          const start = id === p.cursor ? (p.offset ?? 0) : 0;
          for (const row of permissionsFor(node, nodes, source?.inherited ?? [], start)) {
            entries.push({
              resourceId: id,
              collaborator: row.collaborator,
              permission: row.permission
            });
            if (entries.length === rowLimit) {
              offset = row.offset;
              break;
            }
          }
          if (entries.length === rowLimit) break;
        }
        if (entries.length)
          await acl.upsertResourceCollaborators({ teamId, resourceType, entries, tx });
        return advance({ building: true, source: p.source, cursor, offset });
      },
      withMongoCommitTimeout(repos)
    );
    if (!next) return;
    task = next;
    if (!task.progress.cursor) {
      index = 0;
      if (stale || building) source = await readSource(scope);
    }
  }
}

type SwitchRequest = Scope & { actorTmbId?: string };
async function switchPermissions({ actorTmbId, ...scope }: SwitchRequest, enable: boolean) {
  const result = await runInTransaction(
    (tx) => beginPermissionSwitch(scope, { enable, tx, actorTmbId }),
    withMongoCommitTimeout(repos)
  );
  if (result.task) await runPermissionSwitch(scope, { task: result.task, items: result.items });
  return { collectionCount: result.collectionCount };
}

export const enableDatasetCollectionPermissions = (
  scope: SwitchRequest
): Promise<EnableDatasetCollectionResult> => switchPermissions(scope, true);
export type DisableDatasetCollectionResult = EnableDatasetCollectionResult;
export const disableDatasetCollectionPermissions = (
  scope: SwitchRequest
): Promise<DisableDatasetCollectionResult> => switchPermissions(scope, false);

/** 复用应用补偿轮次。任务异常不影响其他库，提交结果未知时留待下轮按持久状态判断。 */
export async function recoverPermissionSwitches(
  assertValid: () => void,
  enqueueSync: (args: { datasetId: string }) => Promise<unknown>
) {
  for await (const row of injectRepo(DatasetRepoToken).iteratePermissionTasks(10 * 60 * 1000)) {
    assertValid();
    const { teamId, _id: datasetId, collectionPermissionTask } = row;
    try {
      await runPermissionSwitch(
        { teamId, datasetId },
        { task: collectionPermissionTask, assertValid }
      );
      if (collectionPermissionTask.progress.managed) await enqueueSync({ datasetId });
    } catch (error) {
      assertValid();
      if (isDbTransactionOutcomeUnknownError(error)) throw error;
      if (error !== DatasetErrEnum.collectionPermissionBusy)
        logger.error('Permission switch recovery failed', { datasetId, error });
    }
  }
}
