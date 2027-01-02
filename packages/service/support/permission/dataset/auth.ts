import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getPublicDatasetDataIndexStatus } from '@fastgpt/global/core/dataset/data/utils';
import { type PermissionValueType } from '@fastgpt/global/support/permission/type';
import { getTmbPermission } from '../controller';
import {
  type CollectionWithDatasetEntityType,
  type DatasetDataItemType,
  type DatasetEntityType
} from '@fastgpt/global/core/dataset/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import {
  AuthUserTypeEnum,
  ManageRoleVal,
  NullPermissionVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { sumPer } from '@fastgpt/global/support/permission/utils';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetPermission } from '@fastgpt/global/support/permission/dataset/controller';
import { CollectionPermission } from '@fastgpt/global/support/permission/collection/controller';
import { getCollectionWithDataset } from '../../../core/dataset/controller';
import { assertDatasetDataWritable } from '../../../core/dataset/data/utils';
import { assertWritableDataset } from '../../../core/dataset/externalDataset/service';
import {
  assertDatasetCollectionWritableDuringSync,
  assertDatasetNotRebuilding
} from '../../../core/dataset/training/orchestration';
import { type AuthModeType, type AuthResponseType } from '../type';
import { type ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { parseHeaderCert } from '../auth/common';
import { getS3DatasetSource } from '../../../common/s3/sources/dataset';
import { isS3ObjectKey } from '../../../common/s3/utils';
import { isAuthorizedDatasetFileS3Key } from '../../../common/s3/sources/dataset/key';
import {
  shouldInheritResourcePermission,
  toInheritedPermissionValue
} from '../resourcePermissionPolicy';
import { resolveCollectionPermission } from '../collection/auth';
import { isPermissionSyncDataset } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { isDisableSuperAdmin } from './disableSuperAdmin';
import { assertDatasetPermission } from './utils';
import type { TeamTmbItemType } from '@fastgpt/global/support/user/team/type';

/** 逐库校验归属和资源权限；可复用已解析成员或其 Promise，保持成员与知识库读取并行。 */
export const authDatasetByTmbId = async ({
  tmbId,
  datasetId,
  per,
  isRoot = false,
  tmbInfo,
  allowPendingLeave = true
}: {
  tmbId: string;
  datasetId: string;
  per: PermissionValueType;
  isRoot?: boolean;
  tmbInfo?:
    | Pick<TeamTmbItemType, 'teamId' | 'permission'>
    | Promise<Pick<TeamTmbItemType, 'teamId' | 'permission'>>;
  allowPendingLeave?: boolean;
}): Promise<{
  dataset: DatasetEntityType & {
    permission: DatasetPermission;
  };
}> => {
  const dataset = await (async () => {
    const [{ teamId, permission: tmbPer }, dataset] = await Promise.all([
      tmbInfo ?? getTmbInfoByTmbId({ tmbId, allowPendingLeave }),
      injectRepo(DatasetRepoToken).findById({ id: String(datasetId), activeOnly: true })
    ]);

    if (!dataset) {
      return Promise.reject(DatasetErrEnum.unExist);
    }

    // 全局开关 DISABLE_APIDATASET_SUPER_ADMIN 对 API 文件库生效时，超管也遵守本地 ACL：root 和团队 owner 都不再旁路，
    // Dataset 级权限与其他成员一样只来自 ACL 行（dataset owner 仍由 assertDatasetPermission 兜底）。
    const disableSuperAdmin = isDisableSuperAdmin(dataset.apiDatasetServer);
    const effectiveIsRoot = isRoot && !disableSuperAdmin;

    if (effectiveIsRoot) {
      return {
        ...dataset,
        permission: new DatasetPermission({
          isOwner: true
        })
      };
    }

    if (String(dataset.teamId) !== teamId) {
      return Promise.reject(DatasetErrEnum.unAuthDataset);
    }

    const isGetParentClb =
      shouldInheritResourcePermission(dataset.inheritPermission) &&
      dataset.type !== DatasetTypeEnum.folder &&
      !!dataset.parentId;
    const [folderPer = 0, myPer = 0] = await Promise.all([
      isGetParentClb
        ? getTmbPermission({
            teamId,
            tmbId,
            resourceId: dataset.parentId!,
            resourceType: PerResourceTypeEnum.dataset
          })
        : 0,
      getTmbPermission({
        teamId,
        tmbId,
        resourceId: datasetId,
        resourceType: PerResourceTypeEnum.dataset
      })
    ]);

    return assertDatasetPermission({
      dataset,
      teamId,
      tmbId,
      isTeamOwner: tmbPer.isOwner && !disableSuperAdmin,
      isRoot: effectiveIsRoot,
      // 父级 owner 在子级只能是 manage；物化快照已含父级贡献，这里只兜底历史缺失快照。
      role: sumPer(toInheritedPermissionValue(folderPer), myPer) ?? 0,
      per
    });
  })();

  return { dataset };
};

export type ParsedHeaderCert = Awaited<ReturnType<typeof parseHeaderCert>>;

export const authDataset = async ({
  datasetId,
  per,
  cert,
  ...props
}: AuthModeType & {
  datasetId: ParentIdType;
  per: PermissionValueType;
  cert?: ParsedHeaderCert;
}): Promise<
  AuthResponseType & {
    dataset: DatasetEntityType & {
      permission: DatasetPermission;
    };
  }
> => {
  const result = cert ?? (await parseHeaderCert(props));
  const { tmbId } = result;

  if (!datasetId) {
    return Promise.reject(DatasetErrEnum.unExist);
  }

  const { dataset } = await authDatasetByTmbId({
    tmbId,
    datasetId,
    per,
    isRoot: result.isRoot,
    allowPendingLeave: result.authType === AuthUserTypeEnum.apikey
  });

  return {
    ...result,
    // 全局开关对 API 文件库要求超管也遵守 ACL 时，向下游返回有效 root 语义，避免调用方拿 header 原值旁路。
    isRoot: result.isRoot && !isDisableSuperAdmin(dataset.apiDatasetServer),
    permission: dataset.permission,
    dataset
  };
};

/**
 * Collection 创建入口的统一鉴权：根目录要求 Dataset write，非根目录要求目标 Folder write。
 * 非根目录同时校验父 Collection 确实属于请求中的 Dataset，避免跨 Dataset 注入 parentId。
 */
export const authDatasetCollectionCreate = async ({
  datasetId,
  parentId,
  cert,
  ...props
}: AuthModeType & {
  datasetId: string;
  parentId?: ParentIdType;
  cert?: ParsedHeaderCert;
}) => {
  if (!parentId) {
    const auth = await authDataset({
      ...props,
      cert,
      datasetId,
      per: WritePermissionVal
    });
    // 外部只读知识库在模型校验、上传限流和 S3 写入前立即拒绝，避免误报模型不存在或白耗限流额度。
    assertWritableDataset(auth.dataset);
    await assertDatasetNotRebuilding({ teamId: auth.dataset.teamId, datasetId });
    return auth;
  }

  const result = await authDatasetCollection({
    ...props,
    cert,
    collectionId: parentId,
    per: WritePermissionVal
  });
  if (String(result.collection.datasetId) !== String(datasetId)) {
    return Promise.reject(DatasetErrEnum.unAuthDatasetCollection);
  }
  if (result.collection.type !== DatasetCollectionTypeEnum.folder) {
    throw CommonErrEnum.invalidParams;
  }
  const { dataset } = await authDatasetByTmbId({
    tmbId: result.tmbId,
    datasetId,
    per: ReadPermissionVal,
    isRoot: result.isRoot
  });

  assertWritableDataset(dataset);
  await assertDatasetNotRebuilding({ teamId: dataset.teamId, datasetId });
  return {
    ...result,
    dataset
  };
};

async function authDatasetCollectionWithCert({
  cert,
  collectionId,
  per = NullPermissionVal
}: {
  cert: ParsedHeaderCert;
  collectionId: string;
  per?: PermissionValueType;
}): Promise<
  AuthResponseType<CollectionPermission> & {
    collection: CollectionWithDatasetEntityType;
  }
> {
  // 保留认证来源，调用方可区分站内登录操作与 API Key 请求。
  const { teamId, tmbId, userId, authType, isRoot: isRootFromHeader } = cert;
  const rawCollection = await getCollectionWithDataset(collectionId);

  if (!rawCollection) {
    return Promise.reject(DatasetErrEnum.unExist);
  }

  // 全局开关对 API 文件库要求超管也按文件权限走：root 与团队 owner 的短路全部关闭。
  // Dataset read 门槛保留（否则连知识库都不可见），只在 Collection 维度取消旁路。
  const disableSuperAdmin = isDisableSuperAdmin(rawCollection.dataset?.apiDatasetServer);
  const isRoot = isRootFromHeader && !disableSuperAdmin;

  const tmbInfo = await getTmbInfoByTmbId({
    tmbId,
    allowPendingLeave: authType === AuthUserTypeEnum.apikey
  });

  // 1. Dataset read 门槛：Collection 权限不能绕过 Dataset 权限。
  //    `disableSuperAdmin` 在 authDatasetByTmbId 内同样生效：超管没有 dataset ACL 时这一层就会被拒。
  const { dataset } = await authDatasetByTmbId({
    tmbId,
    datasetId: rawCollection.datasetId,
    per: ReadPermissionVal,
    isRoot: isRootFromHeader,
    tmbInfo
  });

  const collection = {
    ...rawCollection,
    dataset: rawCollection.dataset ?? dataset
  };

  // collection 与 dataset 必须属于同一团队；否则说明对象归属已经损坏，不能继续按 datasetId 授权。
  if (String(collection.teamId) !== String(dataset.teamId)) {
    return Promise.reject(DatasetErrEnum.unAuthDataset);
  }

  // 系统 root 用户：与 Dataset 级 isRoot 语义一致，跳过 Collection 级权限解析。
  if (isRoot) {
    return {
      userId,
      teamId,
      tmbId,
      authType,
      collection,
      permission: new CollectionPermission({ isOwner: true }),
      isRoot
    };
  }

  // 2. 团队 owner 旁路（短路语义）：
  //    Dataset read 门槛已通过。团队 owner 拥有团队内全部资源，对该 Dataset 下所有 Collection
  //    视为 owner（含 owner 专属操作），与 listV2/RAG 短路保持一致。
  //    团队管理员（hasManagePer）不在此列：团队级 manage 只覆盖团队自身资源（成员组/组织），
  //    Dataset / Collection 等业务资源仍以各自 ACL 为准，与 authDatasetByTmbId、dataset list 一致。
  //    全局开关 disableSuperAdmin 时同样关闭：这是「外部权限连管理员也必须遵守」的唯一实现点。
  const isTeamOwner =
    !disableSuperAdmin && String(tmbInfo.teamId) === String(teamId) && tmbInfo.permission.isOwner;

  // 3. 短路：Dataset 处于关闭态（默认，含全部存量数据）→ Collection 有效权限直接等于
  //    Dataset 有效权限（父 owner 不透传，cap 为 manage）。关闭态由「开关是唯一入口」保证不存
  //    在自定义 collection 权限，与 listV2/RAG 短路语义一致（避免列表可见但详情拒绝）。
  const datasetCollectionPermissionEnabled = dataset.collectionPermissionEnabled;
  // 托管模式的 ACL 是唯一授权来源：创建者身份（tmbId）不再升格为 owner。
  const permissionSync = isPermissionSyncDataset(collection.dataset?.apiDatasetServer);

  // 4. Collection 维度解析：物化快照直读（无父链递归）。
  let role: PermissionValueType;
  if (isTeamOwner) {
    // 团队 owner 短路为 owner：团队 owner 拥有团队内全部资源，与设计「root / team owner →
    // isOwner: true」一致。cap 为 manage 会让「转移 owner」等 owner 专属操作被误拒。
    role = OwnerRoleVal;
  } else if (datasetCollectionPermissionEnabled !== true) {
    const isCollectionOwner = !permissionSync && String(collection.tmbId) === String(tmbId);
    const datasetRole = dataset.permission.role;
    // Collection owner 优先：owner 由创建/changeOwner 产生，owner 记录在全量快照中始终为
    // OwnerRoleVal（merge 时与父级降级后的 manage 按位 OR 后保留全位）。短路分支必须与
    // 物化快照直读语义一致（flag 仅作性能短路，不改变正确性），故先判 isCollectionOwner；
    // 否则「同时是 dataset owner 与 collection owner」的用户会拿到 manage 而非 owner。
    role = isCollectionOwner
      ? OwnerRoleVal
      : datasetRole === OwnerRoleVal
        ? ManageRoleVal
        : datasetRole;
  } else {
    role = await resolveCollectionPermission({
      collection,
      tmbId,
      teamId
    });
  }

  const isOwner = !permissionSync && String(collection.tmbId) === String(tmbId);

  const permission = new CollectionPermission({
    role,
    isOwner
  });

  if (!permission.checkPer(per)) {
    return Promise.reject(DatasetErrEnum.unAuthDatasetCollection);
  }

  return {
    userId,
    teamId,
    tmbId,
    authType,
    collection,
    permission,
    isRoot
  };
}

// 先校验 Dataset read 门槛，再按 Collection 维度解析有效权限并校验 per。
export async function authDatasetCollection({
  collectionId,
  per = NullPermissionVal,
  cert: preParsedCert,
  ...props
}: AuthModeType & {
  collectionId: string;
  isRoot?: boolean;
  cert?: ParsedHeaderCert;
}): Promise<
  AuthResponseType<CollectionPermission> & {
    collection: CollectionWithDatasetEntityType;
  }
> {
  const cert = preParsedCert ?? (await parseHeaderCert(props));
  return authDatasetCollectionWithCert({
    cert,
    collectionId,
    per
  });
}

/*
  DatasetData permission is inherited from collection.
  assertWritable 只在数据级写接口开启，读取接口传 false 以保留待索引数据的查看能力。
*/
export async function authDatasetData({
  dataId,
  assertWritable = false,
  ...props
}: AuthModeType & {
  dataId: string;
  assertWritable?: boolean;
}) {
  // 先校验请求凭证，避免未认证请求探测分块是否存在或触发无谓的数据库查询。
  const cert = await parseHeaderCert(props);
  const datasetData = await injectRepo(DatasetDataRepoToken).findById({
    id: String(dataId)
  });

  if (!datasetData) {
    return Promise.reject(DatasetErrEnum.unExistData);
  }

  const result = await authDatasetCollectionWithCert({
    cert,
    collectionId: datasetData.collectionId,
    per: props.per
  });

  const authorizedDatasetId = String(result.collection.datasetId);

  // 数据块记录中的 datasetId 若与已鉴权的 collection.datasetId 不一致，说明数据存在脏数据或越权关联，拒绝访问
  if (datasetData.datasetId && String(datasetData.datasetId) !== authorizedDatasetId) {
    return Promise.reject(DatasetErrEnum.unAuthDatasetData);
  }

  if (assertWritable) {
    await assertDatasetDataWritable(datasetData);
    await assertDatasetCollectionWritableDuringSync({
      teamId: String(result.teamId),
      datasetId: authorizedDatasetId,
      collectionId: String(datasetData.collectionId)
    });
  }

  const data: DatasetDataItemType = {
    id: String(datasetData._id),
    teamId: String(datasetData.teamId),
    updateTime: datasetData.updateTime ?? new Date(0),
    q: datasetData.q,
    a: datasetData.a,
    imageId: datasetData.imageId,
    imagePreivewUrl:
      // imageId 必须绑定到已通过权限校验的集合所属 dataset，避免脏数据导致跨库签发。
      datasetData.imageId &&
      isS3ObjectKey(datasetData.imageId, 'dataset') &&
      isAuthorizedDatasetFileS3Key({
        key: datasetData.imageId,
        datasetId: authorizedDatasetId
      })
        ? (
            await getS3DatasetSource().createGetDatasetFileURL({
              key: datasetData.imageId,
              datasetId: authorizedDatasetId,
              expiredHours: 1,
              external: true
            })
          ).url
        : undefined,
    chunkIndex: datasetData.chunkIndex,
    indexes: datasetData.indexes,
    indexStatus: getPublicDatasetDataIndexStatus(datasetData),
    indexErrorMsg: datasetData.indexErrorMsg,
    datasetId: authorizedDatasetId,
    collectionId: String(datasetData.collectionId),
    metadata: datasetData.metadata,
    sourceName: result.collection.name || '',
    sourceId: result.collection?.fileId || result.collection?.rawLink,
    isOwner: String(datasetData.tmbId) === String(result.tmbId)
    // permission: result.permission
  };

  return {
    ...result,
    datasetData: data,
    collection: result.collection
  };
}
