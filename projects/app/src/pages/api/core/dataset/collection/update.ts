import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { hasLegacyMongoSource } from '@fastgpt/service/common/db/dialect';
import {
  bumpApiDatasetSyncScopeVersionInSession,
  disableApiDatasetSyncAllInSession
} from '@fastgpt/service/core/dataset/apiDataset/service';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  createOrGetCollectionTags,
  getCollectionUpdateTime
} from '@fastgpt/service/core/dataset/collection/utils';
import {
  authDataset,
  authDatasetCollection
} from '@fastgpt/service/support/permission/dataset/auth';
import { NextAPI } from '@/service/middleware/entry';
import {
  ManagePermissionVal,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { type DatasetCollectionSchemaType } from '@fastgpt/global/core/dataset/type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { addAuditLogs, type AuditLogInput } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionAuditResource } from '@fastgpt/global/support/user/audit/type';
import { diffCollectionTags } from '@fastgpt/service/core/dataset/audit/utils';
import { UpdateDatasetCollectionBodySchema } from '@fastgpt/global/openapi/core/dataset/collection/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { checkMoveFolderDepth } from '@fastgpt/service/common/parentFolder/depth';
import { moveCollectionPermission } from '@fastgpt/service/support/permission/collection/controller';
import { authDatasetCollectionMove } from '@fastgpt/service/support/permission/collection/moveAuth';
import {
  buildCollectionTagAuditLogs,
  buildCollectionUpdateAuditChanges,
  getCollectionAuditLocation
} from '@fastgpt/service/core/dataset/audit/collection';

// Set folder collection children forbid status
const updateFolderChildrenForbid = async ({
  collection,
  forbid,
  tx
}: {
  collection: Pick<DatasetCollectionSchemaType, '_id' | 'teamId' | 'datasetId'>;
  forbid: boolean;
  tx: DbSession;
}) => {
  // 同一事务内按层批量查询后代节点，既避免同会话并发又避免叶子文件 N+1 空查
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(collection.teamId);
  const normalizedDatasetId = String(collection.datasetId);
  const allChildrenIdList: string[] = [];
  const visited = new Set<string>([String(collection._id)]);
  let pendingParentIds: string[] = [String(collection._id)];

  while (pendingParentIds.length > 0) {
    const children = await datasetCollectionRepo.listIdAndTypeByParents({
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      parentIds: pendingParentIds,
      tx
    });

    const nextParentIds: string[] = [];
    for (const child of children) {
      const id = String(child._id);
      if (visited.has(id)) continue;
      visited.add(id);
      allChildrenIdList.push(id);
      if (child.type === DatasetCollectionTypeEnum.folder) {
        nextParentIds.push(id);
      }
    }
    pendingParentIds = nextParentIds;
  }

  if (allChildrenIdList.length === 0) return;

  await datasetCollectionRepo.setForbidByIds({
    teamId: normalizedTeamId,
    datasetId: normalizedDatasetId,
    collectionIds: allChildrenIdList,
    forbid,
    tx
  });
};

async function handler(req: ApiRequestProps) {
  const {
    datasetId,
    externalFileId,
    id: parsedCollectionId,
    parentId,
    name,
    tags,
    forbid,
    syncChildren,
    createTime
  } = parseApiInput({ req, bodySchema: UpdateDatasetCollectionBodySchema }).body;
  let id = parsedCollectionId;

  // 通过 externalFileId 查找 collection：这里只做定位，更新门槛由后续 collection manage 承担
  if (datasetId && externalFileId) {
    await authDataset({
      req,
      authToken: true,
      authApiKey: true,
      datasetId,
      per: ReadPermissionVal
    });

    const collectionId = await injectRepo(DatasetCollectionRepoToken).findIdByExternalFileId({
      datasetId: String(datasetId),
      externalFileId
    });
    if (!collectionId) {
      return Promise.reject(CommonErrEnum.fileNotFound);
    }
    id = collectionId;
  }

  if (!id) {
    return Promise.reject(CommonErrEnum.missingParams);
  }

  const isMove = parentId !== undefined;
  const targetParentId = parentId || null;
  // move 只校验源父级/目标父级（根级移动校验节点自身 manage）；字段更新要求节点自身 manage。
  const hasMetaUpdate =
    !!name ||
    tags !== undefined ||
    forbid !== undefined ||
    syncChildren !== undefined ||
    createTime !== undefined;
  const auth = { req, authToken: true, authApiKey: true, collectionId: id };
  const { collection, tmbId } = isMove
    ? await authDatasetCollectionMove({ ...auth, targetParentId })
    : await authDatasetCollection({ ...auth, per: ManagePermissionVal });
  const resourceTeamId = String(collection.teamId);

  // 同请求携带字段更新时仍需节点 manage，避免借 move 绕过改名/禁用等门槛
  if (isMove && hasMetaUpdate) {
    await authDatasetCollection({ ...auth, per: ManagePermissionVal });
  }

  // syncChildren 仅对第三方 API 知识库同步目录生效，普通文件或用户自建目录不允许设置
  if (
    syncChildren !== undefined &&
    (collection.type !== DatasetCollectionTypeEnum.folder || !collection.apiFileId)
  ) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  // Move collection：parentId 显式提供时在事务前校验深度/环
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  if (isMove) {
    await checkMoveFolderDepth({
      resourceId: id,
      targetParentId,
      findResource: (targetId) =>
        datasetCollectionRepo.findParentLinkById({
          id: String(targetId),
          teamId: String(collection.teamId),
          datasetId: String(collection.datasetId)
        }),
      findChildren: (targetParent) =>
        datasetCollectionRepo.listIdAndTypeByParents({
          parentIds: [String(targetParent)],
          teamId: String(collection.teamId),
          datasetId: String(collection.datasetId)
        }),
      isFolderType: (type) => type === DatasetCollectionTypeEnum.folder
    });
  }

  // 快照标签入参并据此裁剪事务仓储声明：无标签更新不触发 DatasetCollectionTagV2RepoToken，
  // 混合模式下仍可走伴生 Mongo；带非空标签时将双引擎仓储纳入 repos 并在回调前 fail-closed。
  const requestedTags = tags?.map((tag) =>
    typeof tag === 'string'
      ? tag
      : { ...tag, value: Array.isArray(tag.value) ? [...tag.value] : tag.value }
  );
  const requiresTagV2Repo = Boolean(requestedTags && requestedTags.length > 0);
  const requiresLegacyTagRepo = Boolean(
    requestedTags?.some((tag) => typeof tag === 'string') && hasLegacyMongoSource()
  );
  const txRepos: readonly DialectAwareRepoToken[] = [
    DatasetCollectionRepoToken,
    DatasetRepoToken,
    ResourcePermissionRepoToken,
    ...(requiresTagV2Repo ? [DatasetCollectionTagV2RepoToken] : []),
    ...(requiresLegacyTagRepo ? [DatasetCollectionTagRepoToken] : [])
  ];

  const {
    previousCollection,
    auditChanges,
    tagChanges
  }: {
    previousCollection: DatasetCollectionSchemaType;
    auditChanges: ReturnType<typeof buildCollectionUpdateAuditChanges>;
    tagChanges: ReturnType<typeof diffCollectionTags>;
  } = await runInTransaction(
    async (tx) => {
      // 所有变更共用事务内旧快照；重试时重新读取，避免并发操作导致漏记或沿用已回滚的差异。
      const previousCollection = await datasetCollectionRepo.findById({
        id: String(id),
        teamId: resourceTeamId,
        tx
      });
      if (!previousCollection) {
        return Promise.reject(CommonErrEnum.fileNotFound);
      }

      const oldParentId = previousCollection.parentId ? String(previousCollection.parentId) : null;
      const actualMove = isMove && oldParentId !== targetParentId;

      /** 路径与属性共用事务快照，在移动写入前保存，避免新位置覆盖旧位置。 */
      const getCollectionPath = async (pathParentId: string | null, pathName: string) => {
        const location = await getCollectionAuditLocation({
          datasetName: collection.dataset?.name ?? '',
          teamId: String(previousCollection.teamId),
          datasetId: String(previousCollection.datasetId),
          parentId: pathParentId,
          tx
        });
        return [location, pathName].filter(Boolean).join('/');
      };
      const move = actualMove
        ? {
            oldPath: await getCollectionPath(oldParentId, previousCollection.name),
            newPath: await getCollectionPath(targetParentId, name || previousCollection.name)
          }
        : undefined;
      const auditChanges = buildCollectionUpdateAuditChanges({
        collection: previousCollection,
        update: { name, forbid },
        move
      });

      // TOCTOU 防护：仅在入参快照已声明 DatasetCollectionTagV2RepoToken 时调用标签仓储写入。
      const collectionTags = requiresTagV2Repo
        ? await createOrGetCollectionTags({
            tags: requestedTags,
            teamId: resourceTeamId,
            datasetId: collection.datasetId,
            tx
          })
        : requestedTags !== undefined
          ? []
          : undefined;

      if (isMove) {
        // Move：不接收 inheritPermission 参数，保持 Collection 自身的继承关系不变——
        // 原为继承态则继承新父级 clbs 并同步继承态子 Folder 快照；原为独立态则保持独立配置，仅更新 parentId。
        // parentId 由 moveCollectionPermission 更新，避免重复写入。
        await moveCollectionPermission({
          collection: {
            _id: String(previousCollection._id),
            type: previousCollection.type,
            teamId: String(previousCollection.teamId),
            parentId: oldParentId,
            datasetId: String(previousCollection.datasetId),
            tmbId: String(previousCollection.tmbId),
            inheritPermission: previousCollection.inheritPermission
          },
          targetParentId,
          tx
        });
      }

      const hasMetadataChanges =
        Boolean(name) ||
        collectionTags !== undefined ||
        forbid !== undefined ||
        syncChildren !== undefined ||
        createTime !== undefined;

      // 仅移动集合或没有元数据变更时，避免向数据库发送空更新。
      if (hasMetadataChanges) {
        const commonFields = {
          id: String(id),
          ...(collectionTags !== undefined ? { tags: collectionTags } : {}),
          ...(forbid !== undefined ? { forbid } : {}),
          ...(syncChildren !== undefined ? { syncChildren } : {}),
          ...(createTime !== undefined ? { createTime } : {}),
          tx
        };
        await datasetCollectionRepo.updateMetadataById(
          name
            ? {
                ...commonFields,
                name,
                nameSortKey: buildDatasetCollectionNameSortKey(name),
                updateTime: getCollectionUpdateTime({ name })
              }
            : commonFields
        );
      }

      // 单独暂停任意目录同步新增时，统一关闭知识库全量同步总开关，
      // 避免哨兵残留导致 syncState/detail/Pro 继续将其视作整库全量同步；
      // 恢复目录同步时同样递增 syncScopeVersion，使所有范围变更与在途建档在同一 Dataset 文档上串行化。
      if (syncChildren === false) {
        await disableApiDatasetSyncAllInSession({
          teamId: resourceTeamId,
          datasetId: String(collection.datasetId),
          tx
        });
      } else if (syncChildren === true) {
        await bumpApiDatasetSyncScopeVersionInSession({
          teamId: resourceTeamId,
          datasetId: String(collection.datasetId),
          tx
        });
      }

      // Folder update forbid
      if (previousCollection.type === DatasetCollectionTypeEnum.folder && forbid !== undefined) {
        await updateFolderChildrenForbid({
          collection: previousCollection,
          forbid,
          tx
        });
      }

      // 只使用最终成功提交的事务返回值，日志在事务外写入，避免重试重复记录。
      return {
        previousCollection,
        auditChanges,
        tagChanges: diffCollectionTags({
          currentTags: previousCollection.tags ?? [],
          nextTags: collectionTags ?? previousCollection.tags ?? []
        })
      };
    },
    { repos: txRepos, timeoutScope: 'commit' }
  );

  const updatedCollectionSnapshot = {
    _id: previousCollection._id,
    datasetId: collection.datasetId,
    name: name ?? previousCollection.name,
    type: previousCollection.type
  };
  const auditLogs: AuditLogInput[] = [
    ...auditChanges.map((change) => ({
      tmbId,
      teamId: resourceTeamId,
      ...change,
      resources: [buildCollectionAuditResource(updatedCollectionSnapshot)]
    })),
    ...(await buildCollectionTagAuditLogs({
      teamId: resourceTeamId,
      tmbId,
      datasetId: collection.datasetId,
      changes: [
        {
          collection: updatedCollectionSnapshot,
          addedTagIds: tagChanges.addedTagIds,
          removedTagIds: tagChanges.removedTagIds
        }
      ]
    }))
  ];

  if (auditLogs.length === 0) return;

  // 每个属性变更一条日志，标签按集合分别记录实际新增和移除的部分。
  void addAuditLogs(auditLogs);
}

export default NextAPI(handler);
