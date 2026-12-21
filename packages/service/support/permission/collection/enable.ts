import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { randomUUID } from 'node:crypto';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { getCollaboratorId } from '@fastgpt/global/support/permission/utils';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import type { CollectionPermissionTask } from '@fastgpt/dal/db/repos/dataset/repo.type';
import type { DatasetCollectionPermissionItemDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { ResourcePermissionUpsertEntryWriteInput } from '@fastgpt/dal/db/repos/resourcePermission/repo.type';
import { toInheritedCollaborators, toInheritedPermissionValue } from '../resourcePermissionPolicy';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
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

async function readSource({ teamId, datasetId }: Scope, tx?: DbSession) {
  const collaborators = await injectRepo(ResourcePermissionRepoToken).findByResource({
    resourceType: PerResourceTypeEnum.dataset,
    teamId,
    resourceId: datasetId,
    tx,
    useReadReplica: false
  });
  const inherited = toInheritedCollaborators(collaborators).sort((a, b) =>
    getCollaboratorId(a).localeCompare(getCollaboratorId(b))
  );
  return {
    inherited,
    source: hashStr(JSON.stringify(inherited.map((c) => [getCollaboratorId(c), c.permission])))
  };
}

/** 开关关闭时只有 owner 基线。按原 syncRootCollections 的差异传播规则计算一篇，
 * 不保留整库的文档 × 协作者矩阵。根目录自身的 owner 没有发生变化，不向下传播该项。 */
function permissionsFor(
  node: PermissionNode,
  nodes: Map<string, PermissionNode>,
  inherited: CollaboratorItemType[]
) {
  const owner = { tmbId: node.tmbId, permission: OwnerRoleVal };
  if (node.inheritPermission === false) return [owner];
  const folderOwners = new Set<string>();
  let root = node;
  while (root.parentId) {
    const parent = nodes.get(root.parentId);
    if (!parent) throw new Error('Missing permission parent');
    if (parent.inheritPermission === false) return [owner];
    folderOwners.add(parent.tmbId);
    root = parent;
  }
  const result: CollaboratorItemType[] = [owner];
  for (const c of inherited) {
    if (!c.permission || c.tmbId === node.tmbId || c.tmbId === root.tmbId) continue;
    result.push(
      c.tmbId && folderOwners.has(c.tmbId)
        ? { tmbId: c.tmbId, permission: toInheritedPermissionValue(OwnerRoleVal) }
        : c
    );
  }
  return result;
}

/** 在业务配置事务中登记，关闭时立即改读知识库权限。校验错误不会留下锁。 */
export async function beginPermissionSwitch(
  scope: Scope,
  { enable, tx, managed }: { enable: boolean; tx: DbSession; managed?: Progress['managed'] }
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
    progress: { runId: randomUUID(), step: 0, managed }
  };
  if (!(await repo.advancePermissionTask({ ...scope, next: task, tx })))
    throw DatasetErrEnum.collectionPermissionBusy;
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
            if (p.managed?.patch) {
              await repo.updateConfigById({
                id: datasetId,
                data: { apiDatasetServerPatch: p.managed.patch },
                tx
              });
            }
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
          const rows = permissionsFor(node, nodes, source?.inherited ?? []);
          let i = id === p.cursor ? (p.offset ?? 0) : 0;
          for (; i < rows.length && entries.length < rowLimit; i++) {
            const { permission, ...collaborator } = rows[i];
            entries.push({ resourceId: id, collaborator, permission });
          }
          if (i < rows.length) offset = i;
          if (entries.length === rowLimit) break;
        }
        if (entries.length)
          await acl.upsertResourceCollaborators({ teamId, resourceType, entries, tx });
        return advance({ building: true, source: p.source, cursor, offset });
      },
      { repos, timeoutScope: 'commit' }
    );
    if (!next) return;
    task = next;
    if (!task.progress.cursor) {
      index = 0;
      if (stale || building) source = await readSource(scope);
    }
  }
}

async function switchPermissions(scope: Scope, enable: boolean) {
  const result = await runInTransaction((tx) => beginPermissionSwitch(scope, { enable, tx }), {
    repos,
    timeoutScope: 'commit'
  });
  if (result.task) await runPermissionSwitch(scope, { task: result.task, items: result.items });
  return { collectionCount: result.collectionCount };
}

export const enableDatasetCollectionPermissions = (
  scope: Scope
): Promise<EnableDatasetCollectionResult> => switchPermissions(scope, true);
export type DisableDatasetCollectionResult = EnableDatasetCollectionResult;
export const disableDatasetCollectionPermissions = (
  scope: Scope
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
