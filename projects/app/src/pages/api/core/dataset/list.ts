/** @deprecated 使用 /api/core/dataset/listV2，旧接口仅保留兼容。 */
import { NextAPI } from '@/service/middleware/entry';
import { parseParentIdInMongo } from '@fastgpt/global/common/parentFolder/utils';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { DatasetPermission } from '@fastgpt/global/support/permission/dataset/controller';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { desensitizeModel } from '@fastgpt/service/core/ai/model/transform';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { addSourceMember } from '@fastgpt/service/support/user/utils';

import { AppListSortEnum } from '@fastgpt/global/core/app/constants';
import {
  GetDatasetListBodySchema,
  GetDatasetListResponseSchema,
  type GetDatasetListResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import { isPrivateResourceByCollaborators, sumPer } from '@fastgpt/global/support/permission/utils';
import { Types } from '@fastgpt/service/common/mongo';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  isDisableSuperAdmin,
  isSuperAdminBypassDisabled
} from '@fastgpt/service/support/permission/dataset/disableSuperAdmin';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';

async function handler(req: ApiRequestProps): Promise<GetDatasetListResponse> {
  const { parentId, type, searchKey, sort, tmbIds } = parseApiInput({
    req,
    bodySchema: GetDatasetListBodySchema
  }).body;

  const [{ tmbId, teamId, permission: teamPer }] = await Promise.all([
    authUserPer({ req, authToken: true, authApiKey: true, per: ReadPermissionVal }),
    ...(parentId
      ? [
          authDataset({
            req,
            authToken: true,
            authApiKey: true,
            per: ReadPermissionVal,
            datasetId: parentId
          })
        ]
      : [])
  ]);

  if (Array.isArray(tmbIds) && tmbIds.length === 0) {
    return GetDatasetListResponseSchema.parse([]);
  }

  // 部署开关只收紧 API 文件库：普通知识库仍按团队 owner 旁路，API 文件库改走 ACL 可读范围。
  const teamOwnerFullAccess = teamPer.isOwner && !isSuperAdminBypassDisabled();

  const [roleList, myGroupMap, myOrgSet] = await Promise.all([
    injectRepo(ResourcePermissionRepoToken).findByTeam({
      resourceType: PerResourceTypeEnum.dataset,
      teamId: String(teamId)
    }),
    getGroupsByTmbId({ tmbId, teamId }).then((item) => {
      const map = new Map<string, 1>();
      item.forEach((item) => {
        map.set(String(item._id), 1);
      });
      return map;
    }),
    getOrgIdSetWithParentByTmbId({ teamId, tmbId })
  ]);
  const roleListMap = new Map<string, (typeof roleList)[number][]>();
  roleList.forEach((item) => {
    const resourceId = String(item.resourceId);
    const list = roleListMap.get(resourceId) ?? [];
    list.push(item);
    roleListMap.set(resourceId, list);
  });
  const myRoles = roleList.filter(
    (item) =>
      String(item.tmbId) === String(tmbId) ||
      myGroupMap.has(String(item.groupId)) ||
      myOrgSet.has(String(item.orgId))
  );

  const findDatasetQuery = (() => {
    const idList = { _id: { $in: myRoles.map((item) => item.resourceId) } };
    const datasetPerQuery = teamOwnerFullAccess
      ? {}
      : teamPer.isOwner
        ? // API 文件库按 ACL 收窄，普通知识库保留团队 owner 旁路；dataset.tmbId 是库级鉴权的 owner 兜底。
          { $or: [{ apiDatasetServer: null }, { tmbId }, idList] }
        : idList;
    const searchMatch = searchKey
      ? {
          $or: [
            { name: { $regex: new RegExp(`${replaceRegChars(searchKey)}`, 'i') } },
            { intro: { $regex: new RegExp(`${replaceRegChars(searchKey)}`, 'i') } }
          ]
        }
      : {};
    const typeMatch = type ? (Array.isArray(type) ? { type: { $in: type } } : { type }) : {};
    const creatorMatch = tmbIds ? { tmbId: { $in: tmbIds } } : {};
    const baseQuery = {
      ...datasetPerQuery,
      teamId,
      deleteTime: null,
      ...typeMatch,
      ...creatorMatch
    };
    if (searchKey) return { $and: [baseQuery, searchMatch] };
    return {
      ...baseQuery,
      ...parseParentIdInMongo(parentId)
    };
  })();

  const datasetSort = ((): Record<string, 1 | -1> => {
    if (sort === AppListSortEnum.createTimeAsc) return { _id: 1 };
    if (sort === AppListSortEnum.createTimeDesc) return { _id: -1 };
    return { updateTime: -1, _id: -1 };
  })();
  const myDatasets = await MongoDataset.find(findDatasetQuery).sort(datasetSort).lean();
  const modelHandle = await getTeamModelHandle({ teamId });
  const formatDatasets = myDatasets
    .map((dataset) => {
      const vectorModel = modelHandle.findModelData(
        getDatasetModelReference(dataset, 'embedding'),
        { type: 'embedding' }
      );
      const { Per, privateDataset } = (() => {
        const getPer = (datasetId: string) => {
          const tmbRole = myRoles.find(
            (item) => String(item.resourceId) === datasetId && !!item.tmbId
          )?.permission;
          const groupAndOrgRole = sumPer(
            ...myRoles
              .filter(
                (item) => String(item.resourceId) === datasetId && (!!item.groupId || !!item.orgId)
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
        const resourceClbs = roleListMap.get(String(dataset._id)) ?? [];
        return {
          Per: getPer(String(dataset._id)),
          privateDataset: isPrivateResourceByCollaborators({ resourceClbs })
        };
      })();
      return {
        _id: dataset._id,
        avatar: dataset.avatar,
        name: dataset.name,
        intro: dataset.intro,
        type: dataset.type,
        vectorModel: vectorModel ? desensitizeModel(vectorModel) : undefined,
        inheritPermission: dataset.inheritPermission,
        tmbId: dataset.tmbId,
        createTime: dataset.createTime ?? new Types.ObjectId(String(dataset._id)).getTimestamp(),
        updateTime: dataset.updateTime,
        permission: Per,
        private: privateDataset
      };
    })
    .filter((app) => app.permission.hasReadPer);

  return GetDatasetListResponseSchema.parse(await addSourceMember({ list: formatDatasets }));
}

export default NextAPI(handler);
