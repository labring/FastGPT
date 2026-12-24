import { NextAPI } from '@/service/middleware/entry';
import { normalizeParentId } from '@fastgpt/global/common/parentFolder/depth';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { AppListSortEnum } from '@fastgpt/global/core/app/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  GetDatasetListV2BodySchema,
  GetDatasetListV2ResponseSchema,
  type GetDatasetListV2Body,
  type GetDatasetListV2Response
} from '@fastgpt/global/openapi/core/dataset/api';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { DatasetPermission } from '@fastgpt/global/support/permission/dataset/controller';
import { isPrivateResourceByCollaborators, sumPer } from '@fastgpt/global/support/permission/utils';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getEntityIdTimestamp } from '@fastgpt/global/common/string/entityId';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { desensitizeModel } from '@fastgpt/service/core/ai/model/transform';
import { countTeamAppsByPublishedResourceGroups } from '@fastgpt/service/core/app/resourceLookup';
import { countDatasetCollectionsByDatasetIds } from '@fastgpt/service/core/dataset/collection/entity';
import { resolveExternalDatasetPluginDisplayMap } from '@fastgpt/service/core/dataset/externalDataset/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type {
  DatasetAccessScope,
  DatasetListItemDTO,
  DatasetListParentScope,
  DatasetListSort
} from '@fastgpt/dal/db/repos/dataset/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { resourcePermissionService } from '@fastgpt/service/support/permission/resourcePermissionService';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { addSourceMember } from '@fastgpt/service/support/user/utils';
import { getVisibleChildren } from '@fastgpt/global/common/parentFolder/visibleChildren';
import {
  getDatasetFolderListScope,
  hasReadableDatasetFolderChild
} from '@/service/core/dataset/visibleList';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  isDisableSuperAdmin,
  isSuperAdminBypassDisabled
} from '@fastgpt/service/support/permission/dataset/disableSuperAdmin';

/**
 * 分页或按 ID 列出可读知识库，仍受团队、权限及公共筛选条件约束。
 * 仅为返回的资源按需计算文件数和应用引用数；文件数不按集合权限过滤，引用数仅返回给 Owner。
 */
async function handler(
  req: ApiRequestProps<GetDatasetListV2Body>
): Promise<GetDatasetListV2Response> {
  const body = parseApiInput({ req, bodySchema: GetDatasetListV2BodySchema }).body;
  const { datasetIds, type, searchKey, sort, tmbIds, withAppCount, withFileCount } = body;
  const pagination = body.datasetIds === undefined ? body : undefined;
  const parentId = pagination?.parentId;
  const { pageSize, offset } = normalizePagination(pagination ?? {});
  const isDatasetIdsQuery = datasetIds !== undefined;

  const currentFolderId = normalizeParentId(parentId);

  const {
    tmbId,
    teamId,
    permission: teamPer
  } = await authUserPer({
    req,
    authToken: true,
    authApiKey: true,
    per: ReadPermissionVal
  });

  if (Array.isArray(tmbIds) && tmbIds.length === 0) {
    return GetDatasetListV2ResponseSchema.parse({ list: [], total: 0 });
  }

  // 部署开关只收紧 API 文件库：普通知识库仍按团队 owner 旁路，API 文件库改走 ACL 可读范围。
  const teamOwnerFullAccess = teamPer.isOwner && !isSuperAdminBypassDisabled();

  const { readableResourceIds, groupIds, orgIds } = await (async () => {
    if (teamOwnerFullAccess) return { readableResourceIds: [], groupIds: [], orgIds: [] };
    const [groups, orgSet] = await Promise.all([
      getGroupsByTmbId({ tmbId, teamId }),
      getOrgIdSetWithParentByTmbId({ teamId, tmbId })
    ]);
    const groupIds = groups.map((item) => String(item._id));
    const orgIds = Array.from(orgSet).map(String);
    const readableResourceIds =
      await resourcePermissionService.findResourceKeysByCollaboratorsPermission({
        resourceType: PerResourceTypeEnum.dataset,
        teamId,
        tmbId,
        groupIds,
        orgIds,
        permission: ReadPermissionVal,
        matchLogic: 'or',
        personalPermissionPriority: true
      });
    return { readableResourceIds, groupIds, orgIds };
  })();

  const folderScope =
    !isDatasetIdsQuery && (parentId || !teamOwnerFullAccess || searchKey)
      ? await getDatasetFolderListScope({ teamId, currentFolderId })
      : { folders: [], folderIds: [] };
  if (parentId) {
    const currentFolder = folderScope.folders.find(({ _id }) => _id === parentId);
    if (!currentFolder) {
      await authDataset({
        req,
        authToken: true,
        authApiKey: true,
        per: ReadPermissionVal,
        datasetId: parentId
      });
      throw CommonErrEnum.invalidParams;
    }
    if (
      !teamOwnerFullAccess &&
      !readableResourceIds.some((id) => String(id) === parentId) &&
      !(await hasReadableDatasetFolderChild({
        teamId,
        folderIds: folderScope.folderIds,
        readableResourceIds
      }))
    ) {
      await authDataset({
        req,
        authToken: true,
        authApiKey: true,
        per: ReadPermissionVal,
        datasetId: parentId
      });
    }
  }

  const datasetRepo = injectRepo(DatasetRepoToken);
  const access: DatasetAccessScope = teamOwnerFullAccess
    ? { kind: 'all' }
    : teamPer.isOwner
      ? {
          kind: 'teamOwnerWithoutApiDataset',
          ownerTmbId: String(tmbId),
          datasetIds: readableResourceIds.map(String)
        }
      : { kind: 'ids', datasetIds: readableResourceIds.map(String) };
  const types = type ? (Array.isArray(type) ? type : [type]) : undefined;
  const creatorTmbIds = tmbIds ? tmbIds.map(String) : undefined;
  const isMergedList = !isDatasetIdsQuery && !teamOwnerFullAccess && !searchKey;
  const parentScope: DatasetListParentScope = (() => {
    // ID 查询不参与目录导航，保留 ACL 与请求 ID 的交集。
    if (isDatasetIdsQuery) return { kind: 'ids', datasetIds: datasetIds.map(String) };
    if (!searchKey && teamOwnerFullAccess) {
      return parentId === undefined
        ? { kind: 'any' }
        : { kind: 'exact', parentId: parentId ? String(parentId) : null };
    }
    if (parentId) return { kind: 'inFolders', folderIds: folderScope.folderIds };
    return { kind: 'inFolders', folderIds: folderScope.folderIds, includeRoot: true };
  })();

  const datasetSort: DatasetListSort =
    sort === AppListSortEnum.createTimeAsc
      ? 'createTimeAsc'
      : sort === AppListSortEnum.createTimeDesc
        ? 'createTimeDesc'
        : 'updateTimeDesc';
  const [sortField, direction] =
    sort === AppListSortEnum.createTimeAsc
      ? (['_id', 1] as const)
      : sort === AppListSortEnum.createTimeDesc
        ? (['_id', -1] as const)
        : (['updateTime', -1] as const);
  let myDatasets: DatasetListItemDTO[];
  let total: number;
  const folderAccessModeMap = new Map<string, 'read' | 'navigate'>();
  if (isMergedList) {
    const readableResources = await datasetRepo.listActiveVisibleLinks({
      teamId: String(teamId),
      access,
      parentScope,
      ...(types ? { types } : {}),
      ...(creatorTmbIds ? { creatorTmbIds } : {})
    });
    const includedFolderTypes = types
      ? types.filter((item) => item === DatasetTypeEnum.folder)
      : [DatasetTypeEnum.folder];
    const visibleChildren = getVisibleChildren({
      currentFolderId,
      readableResources: readableResources.map((dataset) => ({
        _id: String(dataset._id),
        parentId: dataset.parentId ? String(dataset.parentId) : null,
        type: dataset.type
      })),
      folders: folderScope.folders,
      folderTypes: [DatasetTypeEnum.folder],
      includedFolderTypes
    });
    visibleChildren.forEach(({ id, folderAccessMode }) => {
      if (folderAccessMode) folderAccessModeMap.set(id, folderAccessMode);
    });
    const visibleIds = visibleChildren.map(({ id }) => id);
    const visibleDatasets = visibleIds.length
      ? await datasetRepo.listActiveListItemsByIds({
          teamId: String(teamId),
          ids: visibleIds
        })
      : [];
    visibleDatasets.sort((a, b) => {
      const leftValue = a[sortField];
      const rightValue = b[sortField];
      const left = leftValue instanceof Date ? leftValue.getTime() : String(leftValue ?? '');
      const right = rightValue instanceof Date ? rightValue.getTime() : String(rightValue ?? '');
      const comparison =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : String(left).localeCompare(String(right), undefined, { numeric: true });
      return comparison ? comparison * direction : String(a._id).localeCompare(String(b._id));
    });
    total = visibleDatasets.length;
    myDatasets = visibleDatasets.slice(offset, offset + pageSize);
  } else {
    const page = await datasetRepo.findActivePageForList({
      teamId: String(teamId),
      access,
      parentScope,
      ...(types ? { types } : {}),
      ...(creatorTmbIds ? { creatorTmbIds } : {}),
      ...(searchKey ? { searchKey } : {}),
      sort: datasetSort,
      offset,
      limit: isDatasetIdsQuery ? datasetIds.length : pageSize
    });
    myDatasets = page.list;
    total = page.total;
  }
  for (const dataset of myDatasets) {
    if (dataset.type === DatasetTypeEnum.folder && !folderAccessModeMap.has(String(dataset._id))) {
      folderAccessModeMap.set(String(dataset._id), 'read');
    }
  }
  const pageRoleList = await injectRepo(ResourcePermissionRepoToken).findByResourceIds({
    resourceType: PerResourceTypeEnum.dataset,
    teamId: String(teamId),
    resourceIds: myDatasets.map((dataset) => String(dataset._id))
  });
  const roleListMap = new Map<string, (typeof pageRoleList)[number][]>();
  pageRoleList.forEach((item) => {
    const resourceId = String(item.resourceId);
    const list = roleListMap.get(resourceId) ?? [];
    list.push(item);
    roleListMap.set(resourceId, list);
  });

  const lang = req.headers ? getLocale(req) : undefined;
  const externalPluginIds = myDatasets
    .filter((dataset) => dataset.type === DatasetTypeEnum.externalDataset)
    .map((dataset) => dataset.externalDatasetConfig?.pluginId)
    .filter((id): id is string => Boolean(id));
  const [modelHandle, externalPluginDisplayMap] = await Promise.all([
    getTeamModelHandle({ teamId }),
    resolveExternalDatasetPluginDisplayMap({ pluginIds: externalPluginIds, lang })
  ]);
  const formatDatasets = myDatasets.map((dataset) => {
    const externalPluginId =
      dataset.type === DatasetTypeEnum.externalDataset
        ? dataset.externalDatasetConfig?.pluginId
        : undefined;
    const externalPluginDisplay = externalPluginId
      ? externalPluginDisplayMap.get(externalPluginId)
      : undefined;
    const { Per, privateDataset } = (() => {
      const resourceClbs = roleListMap.get(String(dataset._id)) ?? [];
      const getPer = () => {
        const tmbRole = resourceClbs.find(
          (item) => String(item.tmbId) === String(tmbId)
        )?.permission;
        const groupAndOrgRole = sumPer(
          ...resourceClbs
            .filter(
              (item) =>
                (item.groupId && groupIds.includes(String(item.groupId))) ||
                (item.orgId && orgIds.includes(String(item.orgId)))
            )
            .map((item) => item.permission)
        );
        return new DatasetPermission({
          role: tmbRole ?? groupAndOrgRole,
          isOwner:
            String(dataset.tmbId) === String(tmbId) ||
            (teamPer.isOwner && !isDisableSuperAdmin(dataset.apiDatasetServer))
        });
      };
      return {
        Per: getPer(),
        privateDataset: isPrivateResourceByCollaborators({ resourceClbs })
      };
    })();
    return {
      _id: dataset._id,
      avatar: dataset.avatar,
      name: dataset.name,
      intro: dataset.intro ?? '',
      type: dataset.type,
      vectorModel: (() => {
        const vectorModel = modelHandle.findModelData(
          getDatasetModelReference(dataset, 'embedding'),
          { type: 'embedding' }
        );
        return vectorModel ? desensitizeModel(vectorModel) : undefined;
      })(),
      inheritPermission: dataset.inheritPermission,
      tmbId: dataset.tmbId,
      createTime: dataset.createTime ?? getEntityIdTimestamp(String(dataset._id)),
      updateTime: dataset.updateTime,
      permission: Per,
      private: privateDataset,
      ...(folderAccessModeMap.has(String(dataset._id))
        ? { folderAccessMode: folderAccessModeMap.get(String(dataset._id)) }
        : {}),
      ...(externalPluginId
        ? {
            externalDatasetPluginName: externalPluginDisplay?.name || externalPluginId,
            ...(externalPluginDisplay?.avatar
              ? { externalDatasetPluginAvatar: externalPluginDisplay.avatar }
              : {})
          }
        : {})
    };
  });

  const nonFolderDatasets = formatDatasets.filter(
    (dataset) => dataset.type !== DatasetTypeEnum.folder
  );
  // 文件数需要扫描库内 collection，仅在调用方显式请求时计算。
  const [fileCountMap, appCountMap] = await Promise.all([
    withFileCount
      ? countDatasetCollectionsByDatasetIds({
          teamId,
          datasetIds: nonFolderDatasets.map((dataset) => String(dataset._id))
        })
      : undefined,
    withAppCount
      ? countTeamAppsByPublishedResourceGroups({
          teamId,
          resourceGroups: nonFolderDatasets.map((dataset) => {
            const id = String(dataset._id);
            return {
              id,
              isOwner: dataset.permission.isOwner,
              resources: [{ type: 'dataset', id }]
            };
          })
        })
      : undefined
  ]);
  const list = await addSourceMember({
    list: formatDatasets.map((dataset) => ({
      ...dataset,
      ...(dataset.type !== DatasetTypeEnum.folder && fileCountMap
        ? { fileCount: fileCountMap.get(String(dataset._id)) ?? 0 }
        : {}),
      ...(dataset.permission.isOwner && appCountMap?.has(String(dataset._id))
        ? { appCount: appCountMap.get(String(dataset._id)) ?? 0 }
        : {})
    }))
  });
  return GetDatasetListV2ResponseSchema.parse({ list, total });
}

export default NextAPI(handler);
