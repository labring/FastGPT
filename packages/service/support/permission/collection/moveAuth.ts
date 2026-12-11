import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  CollectionWithDatasetEntityType,
  DatasetCollectionSchemaType
} from '@fastgpt/global/core/dataset/type';
import {
  AuthUserTypeEnum,
  ManagePermissionVal,
  ManageRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { CollectionPermission } from '@fastgpt/global/support/permission/collection/controller';
import type { PermissionValueType } from '@fastgpt/global/support/permission/type';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { parseHeaderCert } from '../auth/common';
import { getTmbPermissionMap } from '../controller';
import { assertDatasetPermission } from '../dataset/utils';
import { getGroupsByTmbId } from '../memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '../org/controllers';
import {
  shouldInheritResourcePermission,
  toInheritedPermissionValue
} from '../resourcePermissionPolicy';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { isDisableSuperAdmin } from '../dataset/disableSuperAdmin';
import type { AuthModeType } from '../type';

export type CollectionMoveAuthItem = { collectionId: string; targetParentId: string | null };

/**
 * 批量移动鉴权：从真实源节点推导旧父级，合并源 read、源/目标 manage 和根目录团队权限。
 * 同一请求只解析一次身份，知识库和成员上下文复用；节点和 ACL 按唯一 ID 分批查询。
 * 创建及普通字段写校验可并入同一上下文。newFolderIds 仅接受服务端已授权创建计划中的 ID，
 * 新目录归调用者所有，无需查询尚未落库的目录；不能直接接受 HTTP 提供的豁免列表。
 */
export const authDatasetCollectionMoves = async ({
  datasetId: requestedDatasetId,
  moves: requestedMoves,
  collectionChecks: requestedCollectionChecks = [],
  creationParentIds: requestedCreationParentIds = [],
  newFolderIds: requestedNewFolderIds = new Set<string>(),
  ...auth
}: AuthModeType & {
  datasetId?: string;
  moves: CollectionMoveAuthItem[];
  collectionChecks?: { collectionId: string; per: PermissionValueType }[];
  creationParentIds?: (string | null)[];
  newFolderIds?: Set<string>;
}) => {
  // Mongoose 文档的 _id 运行时可能是 ObjectId；统一 Map、豁免列表和 Mongo 查询的 24 位小写实体 ID 形式。
  const idOf = (id: string) => EntityIdSchema.parse(id);
  // HTTP 层 SelectCollections 用空串表示根目录，校验前统一收敛为 null。
  const parentIdOf = (id: string | null) => (id ? idOf(id) : null);
  const moves = requestedMoves.map((item) => ({
    collectionId: idOf(item.collectionId),
    targetParentId: parentIdOf(item.targetParentId)
  }));
  const collectionChecks = requestedCollectionChecks.map((item) => ({
    ...item,
    collectionId: idOf(item.collectionId)
  }));
  const creationParentIds = requestedCreationParentIds.map(parentIdOf);
  const newFolderIds = new Set([...requestedNewFolderIds].map(idOf));
  const identity = await parseHeaderCert(auth);
  const { teamId, tmbId, isRoot } = identity;
  const collections = new Map<string, DatasetCollectionSchemaType>();
  /** 只读本轮唯一节点；第二轮补查源父级，绝不信任计划中的 oldParentId。 */
  const loadCollections = async (ids: string[]) => {
    const missing = [...new Set(ids)].filter((id) => !collections.has(id));
    for (let offset = 0; offset < missing.length; offset += 1000) {
      const batch = missing.slice(offset, offset + 1000);
      const rows = await injectRepo(DatasetCollectionRepoToken).findByIds({ ids: batch });
      for (const row of rows) collections.set(String(row._id), row);
      if (batch.some((id) => !collections.has(id))) throw DatasetErrEnum.unExist;
    }
  };
  await loadCollections([
    ...moves.map((item) => item.collectionId),
    ...collectionChecks.map((item) => item.collectionId)
  ]);
  const datasetId = requestedDatasetId ?? collections.values().next().value?.datasetId;
  if (!datasetId) throw DatasetErrEnum.unExist;

  const [dataset, tmbInfo] = await Promise.all([
    injectRepo(DatasetRepoToken).findById({ id: String(datasetId), activeOnly: true }),
    getTmbInfoByTmbId({
      tmbId,
      allowPendingLeave: identity.authType === AuthUserTypeEnum.apikey
    })
  ]);
  if (!dataset) throw DatasetErrEnum.unExist;
  // API 文件库在全局开关要求超管也遵守文件 ACL 时，root 与团队 owner 的旁路同时关闭。
  const disableSuperAdmin = isDisableSuperAdmin(dataset.apiDatasetServer);
  const effectiveIsRoot = isRoot && !disableSuperAdmin;
  const permissionSync = isPermissionSyncDataset(dataset.apiDatasetServer);
  if (!effectiveIsRoot && String(tmbInfo.teamId) !== teamId) {
    throw DatasetErrEnum.unAuthDataset;
  }
  const isTeamOwner =
    !disableSuperAdmin && String(tmbInfo.teamId) === teamId && tmbInfo.permission.isOwner;

  // 将所有检查归并成资源所需权限；显式移动即使父级相同，也保持普通移动的 manage 契约。
  const requirements = new Map<string, PermissionValueType>();
  const requireCollection = (id: string, per: PermissionValueType) =>
    requirements.set(id, sumPer(requirements.get(id) ?? 0, per) ?? 0);
  for (const check of collectionChecks) requireCollection(check.collectionId, check.per);
  for (const parentId of creationParentIds) {
    if (parentId) requireCollection(parentId, WritePermissionVal);
  }
  let requiresRootMove = false;
  for (const move of moves) {
    const collection = collections.get(move.collectionId)!;
    const oldParentId = collection.parentId ? String(collection.parentId) : null;
    requireCollection(move.collectionId, oldParentId ? ReadPermissionVal : ManagePermissionVal);
    if (oldParentId) requireCollection(oldParentId, ManagePermissionVal);
    if (move.targetParentId && !newFolderIds.has(move.targetParentId)) {
      requireCollection(move.targetParentId, ManagePermissionVal);
    }
    requiresRootMove ||= oldParentId === null || move.targetParentId === null;
  }
  await loadCollections([...requirements.keys()]);
  for (const collection of collections.values()) {
    if (
      String(collection.datasetId) !== String(dataset._id) ||
      String(collection.teamId) !== String(dataset.teamId)
    ) {
      throw DatasetErrEnum.unAuthDatasetCollection;
    }
  }

  // 个人 ACL 为 0 也必须保留；列表的 readable 查询不能用于变更鉴权。
  const [groupIds, orgIds] =
    effectiveIsRoot || isTeamOwner
      ? [[], []]
      : await Promise.all([
          getGroupsByTmbId({ teamId, tmbId }).then((groups) =>
            groups.map((group) => String(group._id))
          ),
          getOrgIdSetWithParentByTmbId({ teamId, tmbId }).then((ids) => [...ids])
        ]);
  const context = { teamId: String(dataset.teamId), tmbId, groupIds, orgIds };
  const inheritedDatasetParent =
    shouldInheritResourcePermission(dataset.inheritPermission) &&
    dataset.type !== DatasetTypeEnum.folder &&
    dataset.parentId
      ? String(dataset.parentId)
      : undefined;
  const datasetPermissions =
    effectiveIsRoot || isTeamOwner
      ? new Map<string, number>()
      : await getTmbPermissionMap({
          ...context,
          resourceType: PerResourceTypeEnum.dataset,
          resourceIds: [
            String(dataset._id),
            ...(inheritedDatasetParent ? [inheritedDatasetParent] : [])
          ]
        });
  const authorizedDataset = assertDatasetPermission({
    dataset,
    teamId,
    tmbId,
    isRoot: effectiveIsRoot,
    isTeamOwner,
    // 父级 owner 在子级只能是 manage：不能用父目录的原始 owner role 通过 owner 级校验。
    role:
      sumPer(
        datasetPermissions.get(String(dataset._id)) ?? 0,
        inheritedDatasetParent
          ? toInheritedPermissionValue(datasetPermissions.get(inheritedDatasetParent) ?? 0)
          : 0
      ) ?? 0,
    per: creationParentIds.includes(null) ? WritePermissionVal : ReadPermissionVal
  });
  if (
    requiresRootMove &&
    !effectiveIsRoot &&
    !tmbInfo.permission.checkPer(TeamDatasetCreatePermissionVal)
  ) {
    throw TeamErrEnum.unAuthTeam;
  }

  // 托管模式下创建者身份不是授权来源，必须把创建者也送进 ACL 查询。
  const aclIds = [...requirements.keys()].filter(
    (id) => permissionSync || String(collections.get(id)!.tmbId) !== tmbId
  );
  const roles =
    dataset.collectionPermissionEnabled === true && !effectiveIsRoot && !isTeamOwner
      ? await getTmbPermissionMap({
          ...context,
          resourceType: PerResourceTypeEnum.collection,
          resourceIds: aclIds
        })
      : new Map<string, number>();
  for (const [id, per] of requirements) {
    const isOwner =
      effectiveIsRoot ||
      isTeamOwner ||
      (!permissionSync && String(collections.get(id)!.tmbId) === tmbId);
    const role =
      dataset.collectionPermissionEnabled === true
        ? (roles.get(id) ?? 0)
        : authorizedDataset.permission.role === OwnerRoleVal
          ? ManageRoleVal
          : authorizedDataset.permission.role;
    if (!new CollectionPermission({ role, isOwner }).checkPer(per)) {
      throw DatasetErrEnum.unAuthDatasetCollection;
    }
  }
  // 获得父级写/管理权限并不代表它是目录；导入规划与普通移动均须保证目标类型。
  const targetParentIds = [
    ...creationParentIds,
    ...moves.map(({ targetParentId }) => targetParentId)
  ];
  for (const parentId of targetParentIds) {
    if (!parentId || newFolderIds.has(parentId)) continue;
    if (collections.get(parentId)?.type !== DatasetCollectionTypeEnum.folder) {
      throw CommonErrEnum.invalidParams;
    }
  }
  return { ...identity, dataset: authorizedDataset, collections };
};

/** 单节点移动沿用同一批量鉴权实现，返回完整源节点供后续事务及审计使用。 */
export const authDatasetCollectionMove = async ({
  collectionId,
  targetParentId,
  ...auth
}: AuthModeType & CollectionMoveAuthItem) => {
  const result = await authDatasetCollectionMoves({
    ...auth,
    moves: [{ collectionId, targetParentId }]
  });
  const collection: CollectionWithDatasetEntityType = {
    ...result.collections.get(EntityIdSchema.parse(collectionId))!,
    dataset: result.dataset
  };
  return { ...result, collection };
};
