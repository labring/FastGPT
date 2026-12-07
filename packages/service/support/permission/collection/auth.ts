import {
  NullRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { Permission } from '@fastgpt/global/support/permission/controller';
import type { PermissionValueType } from '@fastgpt/global/support/permission/type';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { MongoDataset } from '../../../core/dataset/schema';
import { MongoDatasetCollection } from '../../../core/dataset/collection/schema';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getGroupsByTmbId } from '../memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '../org/controllers';
import { MongoResourcePermission } from '../schema';
import { getTmbPermission } from '../controller';
import type { DatasetCollectionSchemaType } from '@fastgpt/global/core/dataset/type';
import type { TeamTmbItemType } from '@fastgpt/global/support/user/team/type';
import { sumPer } from '@fastgpt/global/support/permission/utils';

/**
 * The minimal fields of a `dataset_collections` document that are required to
 * resolve collection-level permissions.
 */
export type CollectionPermissionItemType = Pick<
  DatasetCollectionSchemaType,
  '_id' | 'tmbId' | 'parentId' | 'inheritPermission' | 'type' | 'datasetId'
>;

/**
 * Resolve the effective permission of a single Collection for a team member.
 *
 * 全快照模型下，Collection 的 `resource_permissions` 已存完整有效协作者快照（父级贡献已并入），
 * 因此直接读自身快照即可，无需向上递归合并父级。`getTmbPermission` 内部解析个人/用户组/组织记录。
 */
export async function resolveCollectionPermission({
  collection,
  tmbId,
  teamId
}: {
  collection: CollectionPermissionItemType;
  tmbId: string;
  teamId: string;
}): Promise<PermissionValueType> {
  return (
    (await getTmbPermission({
      resourceType: PerResourceTypeEnum.collection,
      teamId,
      tmbId,
      resourceId: String(collection._id)
    })) ?? NullRoleVal
  );
}

/**
 * Construct the MongoResourcePermission query that matches the current member's
 * records for a batch of collection resourceIds.
 *
 * It filters by `resourceId: { $in }` + `$or` (tmbId / groupId / orgId), and uses
 * `permission: { $bitsAnySet: 0b111 }` so only readable ACL rows are returned.
 */
export function buildPermissionQuery({
  teamId,
  resourceIds,
  tmbId,
  groupIds,
  orgIds
}: {
  teamId: string;
  resourceIds: string[];
  tmbId: string;
  groupIds: string[];
  orgIds: string[];
}): Record<string, unknown> {
  return {
    resourceType: PerResourceTypeEnum.collection,
    teamId,
    resourceId: { $in: resourceIds },
    permission: { $bitsAnySet: 0b111 },
    $or: [
      { tmbId },
      ...(groupIds.length ? [{ groupId: { $in: groupIds } }] : []),
      ...(orgIds.length ? [{ orgId: { $in: orgIds } }] : [])
    ]
  };
}

/**
 * 批量解析成员对候选 Collection 的有效 role。
 *
 * 个人 ACL 优先；无个人记录时合并命中的用户组和组织 role。调用方应以分页后的
 * Collection 作为候选集，保持一次 `$in` 查询并避免逐 Collection N+1。
 */
export async function getCollectionPermissionMap({
  collections,
  tmbId,
  teamId,
  groupIds,
  orgIds
}: {
  collections: CollectionPermissionItemType[];
  tmbId: string;
  teamId: string;
  groupIds: string[];
  orgIds: string[];
}): Promise<Map<string, PermissionValueType>> {
  if (collections.length === 0) return new Map();

  const permissionRows = await MongoResourcePermission.find(
    buildPermissionQuery({
      teamId,
      resourceIds: collections.map((item) => String(item._id)),
      tmbId,
      groupIds,
      orgIds
    }),
    'resourceId permission tmbId groupId orgId'
  ).lean();

  const personalPermissions = new Map<string, PermissionValueType>();
  const inheritedPermissions = new Map<string, PermissionValueType[]>();
  for (const row of permissionRows) {
    const resourceId = String(row.resourceId);
    if (String(row.tmbId ?? '') === tmbId) {
      personalPermissions.set(resourceId, row.permission);
      continue;
    }
    const permissions = inheritedPermissions.get(resourceId) ?? [];
    permissions.push(row.permission);
    inheritedPermissions.set(resourceId, permissions);
  }

  return new Map(
    collections.map((collection) => {
      const resourceId = String(collection._id);
      const personalPermission = personalPermissions.get(resourceId);
      const role =
        personalPermission !== undefined
          ? personalPermission
          : (sumPer(...(inheritedPermissions.get(resourceId) ?? [])) ?? NullRoleVal);
      return [resourceId, role];
    })
  );
}

/**
 * Batch-compute the readable (effective permission >= read) Collection IDs, shared
 * by list, detail and RAG recall.
 *
 * 全快照模型下，每个 Collection 的快照都是完整有效权限，因此可读性判定只需查询目标
 * Collection 自身的 `resource_permissions`。查询通过 `$bitsAnySet` 在数据库侧筛出可读记录，
 * 再以 `distinct resourceId` 返回可读集合，无需加载完整 ACL 或递归父 Folder / Dataset。
 * 查询以候选集合 `$in` 限定，
 * 查询范围与候选集合同量级，不做团队全量扫描。
 *
 * `collectionPermissionEnabled !== true`（关闭态，含全部存量数据）时短路为 Dataset 级鉴权（全部可读）。
 */
export async function getReadableCollectionIds({
  collections,
  tmbId,
  teamId,
  groupIds,
  orgIds,
  datasetPermission,
  collectionPermissionEnabled
}: {
  collections: CollectionPermissionItemType[];
  tmbId: string;
  teamId: string;
  groupIds: string[];
  orgIds: string[];
  /** Dataset 有效角色（role 位掩码），仅用于关闭态短路。 */
  datasetPermission: PermissionValueType;
  /** 所属 Dataset 是否已启用 Collection 级权限：非 `true`（关闭态）时短路为 Dataset 级鉴权。 */
  collectionPermissionEnabled?: boolean;
}): Promise<string[]> {
  if (collections.length === 0) return [];

  const datasetHasRead =
    datasetPermission !== null &&
    datasetPermission !== undefined &&
    new Permission({ role: datasetPermission, isOwner: false }).checkPer(ReadRoleVal);

  // 短路：Dataset 处于关闭态（默认，含全部存量数据）→ 调用方已通过 Dataset read 门槛，
  // 全部 Collection 可读，无需批量权限查询。关闭态 ⇒ 不存在自定义 collection 权限，
  // 由「开关是唯一入口」保证：未启用时所有 collection 写路径都会拒绝。
  if (collectionPermissionEnabled !== true) {
    return datasetHasRead ? collections.map((item) => String(item._id)) : [];
  }

  const readableResourceIds = new Set(
    (
      await MongoResourcePermission.distinct(
        'resourceId',
        buildPermissionQuery({
          teamId,
          resourceIds: collections.map((item) => String(item._id)),
          tmbId,
          groupIds,
          orgIds
        })
      )
    ).map(String)
  );

  return collections
    .filter((item) => readableResourceIds.has(String(item._id)))
    .map((item) => String(item._id));
}

/**
 * 判断 Collection 级权限是否可整体短路（无需逐 collection 解析）：
 * - 团队 owner：拥有团队内全部资源；
 * - 普通成员：所有目标 Dataset 均处于**关闭态**（`collectionPermissionEnabled` 非 true，含全部
 *   存量数据），此时每个 Collection 有效权限 = Dataset 有效权限。
 *
 * 团队管理员（`hasManagePer`）不短路：团队级 manage 只覆盖团队自身资源，Dataset / Collection
 * 仍以各自 ACL 为准，因此必须逐 collection 解析。
 *
 * 满足时返回 `true`，调用方（RAG 检索 / Collection 列表）可跳过 collection 权限过滤。
 * 前置条件：调用方已按 Dataset read 过滤 `datasetIds`；本函数不做 Dataset read 鉴权。
 */
export async function canShortCircuitCollectionPermission({
  teamId,
  datasetIds,
  tmbId,
  tmbInfo,
  ignoreTeamOwner = false
}: {
  teamId: string;
  datasetIds: string[];
  tmbId: string;
  /** 可选：已解析的 tmb 信息，避免重复查询。 */
  tmbInfo?: TeamTmbItemType;
  /** 外部权限同步要求管理员同样遵守文件 ACL 时置 true：团队 owner 不再短路。 */
  ignoreTeamOwner?: boolean;
}): Promise<boolean> {
  if (datasetIds.length === 0) return true;

  const info = tmbInfo ?? (await getTmbInfoByTmbId({ tmbId, allowPendingLeave: true }));
  if (String(info.teamId) !== String(teamId)) return false;
  if (!ignoreTeamOwner && info.permission.isOwner) return true;

  // 普通成员（含团队管理员）：全部 Dataset 均处于关闭态才短路。关闭态 ⇒ 不存在自定义
  // collection 权限，由「开关是唯一入口」保证：未启用时所有 collection 写路径都会拒绝。
  const datasets = await MongoDataset.find(
    { _id: { $in: datasetIds } },
    'collectionPermissionEnabled'
  ).lean();
  const flags = new Map<string, boolean | undefined>(
    datasets.map((ds) => [String(ds._id), ds.collectionPermissionEnabled])
  );
  return datasetIds.every((id) => flags.get(id) !== true);
}

/**
 * 多 Dataset 可读 Collection 解析（检索 / 列表共用）。
 *
 * 语义：返回 `undefined` 表示「无需 collection 级过滤」（短路 / 全部可读），
 * 返回字符串数组表示「仅这些 file collection 可读」的真子集。
 *  - 团队 owner（`ignoreTeamOwner !== true` 时）：`undefined`（无 collection 级过滤，按 dataset 召回）；
 *  - 全部目标 dataset 处于关闭态（`collectionPermissionEnabled` 非 true，含全部存量数据）：
 *    `undefined`（短路）；
 *  - 否则：加载目标 dataset 下 file collection 最小字段，逐 dataset 并行
 *    `getReadableCollectionIds`（候选 `$in` 限定，无 N+1）取并集；并集覆盖全部 file
 *    collection 时仍返回 `undefined`（避免上万 ID 长过滤条件），真子集才返回可读 ID 列表。
 *
 * 前置条件：调用方已按 Dataset read 过滤 `datasetIds`；
 * 关闭态 dataset 在 `getReadableCollectionIds` 内以 ReadRoleVal 短路为「全部可读」。
 */
export async function resolveReadableCollectionIds({
  teamId,
  datasetIds,
  tmbId,
  tmbInfo,
  ignoreTeamOwner = false
}: {
  teamId: string;
  datasetIds: string[];
  tmbId: string;
  /** 可选：已解析的 tmb 信息，避免重复查询。 */
  tmbInfo?: TeamTmbItemType;
  /** 外部权限同步要求管理员同样遵守文件 ACL 时置 true：团队 owner 不再短路。 */
  ignoreTeamOwner?: boolean;
}): Promise<string[] | undefined> {
  if (datasetIds.length === 0) return undefined;

  // 团队 owner（除非要求遵守文件 ACL）或全部关闭态 → 短路，无需 collection 级过滤
  if (
    await canShortCircuitCollectionPermission({
      teamId,
      datasetIds,
      tmbId,
      tmbInfo,
      ignoreTeamOwner
    })
  ) {
    return undefined;
  }

  // 加载目标 dataset 下全部 file collection 最小字段（folder 无 chunk，不参与召回过滤）
  const collections = await MongoDatasetCollection.find(
    { teamId, datasetId: { $in: datasetIds }, type: { $ne: DatasetCollectionTypeEnum.folder } },
    '_id datasetId tmbId parentId inheritPermission type'
  ).lean<CollectionPermissionItemType[]>();
  if (collections.length === 0) return undefined;

  const datasets = await MongoDataset.find(
    { _id: { $in: datasetIds } },
    'collectionPermissionEnabled'
  ).lean();
  const flagMap = new Map<string, boolean | undefined>(
    datasets.map((ds) => [String(ds._id), ds.collectionPermissionEnabled])
  );

  // 按 datasetId 分组，逐 dataset 并行解析可读 ID（各 dataset 独立、候选 `$in` 限定）
  const byDataset = new Map<string, CollectionPermissionItemType[]>();
  for (const collection of collections) {
    const datasetId = String(collection.datasetId);
    const list = byDataset.get(datasetId) ?? [];
    list.push(collection);
    byDataset.set(datasetId, list);
  }

  const [groupIds, orgIds] = await Promise.all([
    getGroupsByTmbId({ tmbId, teamId }).then((list) => list.map((item) => String(item._id))),
    getOrgIdSetWithParentByTmbId({ tmbId, teamId })
  ]);

  const readableNested = await Promise.all(
    Array.from(byDataset.entries()).map(([datasetId, datasetCollections]) =>
      getReadableCollectionIds({
        collections: datasetCollections,
        tmbId,
        teamId,
        groupIds,
        orgIds: Array.from(orgIds),
        // 前置条件已保证 dataset read 通过；关闭态 dataset 在此短路为全部可读
        datasetPermission: ReadRoleVal,
        collectionPermissionEnabled: flagMap.get(datasetId)
      })
    )
  );

  const readableIds = Array.from(new Set(readableNested.flat()));
  // 可读并集覆盖全部 file collection → 不设过滤（避免上万 ID 长过滤条件）
  if (readableIds.length === collections.length) return undefined;

  return readableIds;
}
