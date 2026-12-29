import type { z } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetModelIssueCandidateDTO } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  AppModelIssueSchema,
  DatasetModelIssueSchema,
  ReplaceableModelTypeSchema
} from '@fastgpt/global/core/ai/model/issue';
import type {
  GetModelIssuesQuery,
  GetModelIssuesResponse,
  ModelIssueResourceItem
} from '@fastgpt/global/openapi/core/ai/model/references';
import {
  ManageRoleVal,
  PerResourceTypeEnum,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { findDeletedModelSummaries } from '@fastgpt/service/core/ai/model/deleted';
import { createReferenceModelLookup } from '@fastgpt/service/core/ai/model/issue';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppModelIssueCandidateDTO } from '@fastgpt/dal/db/repos/app/repo.type';
import { findPublishedAppVersionNames } from '@fastgpt/service/core/app/resourceLookup';
import { isDisableSuperAdmin } from '@fastgpt/service/support/permission/dataset/disableSuperAdmin';
import { getGroupsByTmbId } from '@fastgpt/service/support/permission/memberGroup/controllers';
import { getOrgIdSetWithParentByTmbId } from '@fastgpt/service/support/permission/org/controllers';
import { shouldInheritResourcePermission } from '@fastgpt/service/support/permission/resourcePermissionPolicy';
import { checkIsAgentUser } from '@fastgpt/service/support/user/systemUser';
import type { authPersonalModelReferences } from './auth';

type Actor = Awaited<ReturnType<typeof authPersonalModelReferences>>;
type Candidate = DatasetModelIssueCandidateDTO | AppModelIssueCandidateDTO;
type Issue = z.infer<typeof AppModelIssueSchema> | z.infer<typeof DatasetModelIssueSchema>;

const issueSeverity: Record<Issue['status'], number> = {
  [UNKNOWN_ENUM_VALUE]: -1,
  upcoming_deprecation: 0,
  disabled: 1,
  invalid: 2
};

/** 在持久化问题候选集内鉴权、裁剪知识库槽位，并对可见结果分页。 */
export const getPersonalModelIssues = async (
  actor: Actor,
  query: GetModelIssuesQuery
): Promise<GetModelIssuesResponse> => {
  const { teamId, tmbId, teamPermission } = actor;
  const isDataset = query.category === 'dataset';
  const candidates =
    query.category === 'dataset'
      ? await injectRepo(DatasetRepoToken).listModelIssueCandidates({ teamId })
      : await injectRepo(AppRepoToken).listModelIssueCandidates({
          teamId,
          category: query.category
        });

  const owned = new Set<string>();
  const other: Candidate[] = [];
  for (const row of candidates) {
    const allowOwnerBypass = isDataset
      ? !isDisableSuperAdmin('apiDatasetServer' in row ? row.apiDatasetServer : undefined)
      : !checkIsAgentUser(row.tmbId);
    if (String(row.tmbId) === tmbId || (teamPermission.isOwner && allowOwnerBypass)) {
      owned.add(String(row._id));
    } else {
      other.push(row);
    }
  }
  const parentIdForAcl = (row: Candidate) =>
    row.parentId && shouldInheritResourcePermission(row.inheritPermission)
      ? String(row.parentId)
      : undefined;

  const matched = await (async () => {
    if (other.length === 0) return new Set<string>();
    const [groups, orgIds] = await Promise.all([
      getGroupsByTmbId({ teamId, tmbId }),
      getOrgIdSetWithParentByTmbId({ teamId, tmbId })
    ]);
    const repo = injectRepo(ResourcePermissionRepoToken);
    const permissionMask = isDataset ? ManageRoleVal : WriteRoleVal | ManageRoleVal;
    const scope = {
      teamId,
      resourceType: isDataset ? PerResourceTypeEnum.dataset : PerResourceTypeEnum.app,
      // 发版、改知识库的鉴权会补查未物化到存量子资源的父级 ACL。
      resourceIds: other.flatMap((row) => {
        const parentId = parentIdForAcl(row);
        return parentId ? [String(row._id), parentId] : [String(row._id)];
      })
    };
    // 分开查询以命中各类协作者索引。个人 ACL（含只读和 0）覆盖组和组织权限。
    const [personal, groupMatches, orgMatches] = await Promise.all([
      repo.findByResourceIdsAndCollaborators({ ...scope, collaborators: [{ tmbId }] }),
      repo.findDistinctResourceIdsWithAnyPermissionBits({
        ...scope,
        permissionMask,
        groupIds: groups.map((group) => String(group._id)),
        orgIds: []
      }),
      repo.findDistinctResourceIdsWithAnyPermissionBits({
        ...scope,
        permissionMask,
        groupIds: [],
        orgIds: [...orgIds]
      })
    ]);
    const matches = new Set([...groupMatches, ...orgMatches]);
    for (const { resourceId, permission } of personal) {
      if (permission & permissionMask) matches.add(resourceId);
      else matches.delete(resourceId);
    }
    return matches;
  })();

  let total = 0;
  let embeddingDatasetCount = 0;
  const page: { row: Candidate; issues: Issue[] }[] = [];
  const summary = new Map<string, { issue: Issue; count: number }>();
  const issuesSchema = (isDataset ? DatasetModelIssueSchema : AppModelIssueSchema).array();
  for (const row of candidates) {
    const resourceId = String(row._id);
    const isOwner = owned.has(resourceId);
    if (!isOwner && !matched.has(resourceId)) {
      const parentId = parentIdForAcl(row);
      if (!parentId || !matched.has(parentId)) continue;
    }

    const issues = issuesSchema
      .parse(row.modelIssues ?? [])
      .filter((issue) => isOwner || !('slot' in issue && issue.slot === 'embedding'));
    if (issues.some((issue) => 'slot' in issue && issue.slot === 'embedding')) {
      embeddingDatasetCount++;
    }

    // 汇总全类别可操作资源。同一知识库的两个槽位引用同一模型时只计一次。
    const seen = new Set<string>();
    for (const issue of issues) {
      const id = normalizeEntityId(issue.modelId);
      const previous = summary.get(id);
      if (previous) {
        if (!seen.has(id)) previous.count++;
        if (issueSeverity[issue.status] > issueSeverity[previous.issue.status])
          previous.issue = issue;
      } else {
        summary.set(id, { issue, count: 1 });
      }
      seen.add(id);
    }

    const matchingIssues = issues.filter(
      (issue) =>
        (!query.statuses ||
          (issue.status !== UNKNOWN_ENUM_VALUE && query.statuses.includes(issue.status))) &&
        (!query.modelId || query.modelId === normalizeEntityId(issue.modelId))
    );
    if (matchingIssues.length === 0) continue;
    if (total >= query.offset && page.length < query.pageSize)
      page.push({ row, issues: matchingIssues });
    total++;
  }

  if (summary.size === 0) return { total, list: [], models: [], embeddingDatasetCount };

  const responseIssues = [
    ...Array.from(summary.values(), ({ issue }) => issue),
    ...page.flatMap(({ issues }) => issues)
  ];
  const deletedIds = [
    ...new Set(
      responseIssues.flatMap(({ modelId, status }) =>
        status === 'invalid' || status === UNKNOWN_ENUM_VALUE ? [normalizeEntityId(modelId)] : []
      )
    )
  ];
  const [deleted, lookup, publishedVersionNames, datasetDataRows] = await Promise.all([
    deletedIds.length ? findDeletedModelSummaries({ modelIds: deletedIds, teamId }) : [],
    responseIssues.some(({ status }) => status !== 'invalid')
      ? getTeamModelHandle({ teamId }).then((handle) =>
          createReferenceModelLookup(handle.getAllModels())
        )
      : undefined,
    query.withResourceDetails && !isDataset
      ? findPublishedAppVersionNames(
          page.flatMap(({ row }) => ('publishedVersionId' in row ? [row] : []))
        )
      : undefined,
    query.withResourceDetails && isDataset && page.length > 0
      ? injectRepo(DatasetDataRepoToken).countByDatasets({
          scopes: page.map(({ row }) => ({ teamId, datasetId: String(row._id) }))
        })
      : undefined
  ]);
  const deletedById = new Map(deleted.map((model) => [model._id, model]));
  const datasetDataCounts =
    datasetDataRows && new Map(datasetDataRows.map(({ datasetId, total }) => [datasetId, total]));

  const toIssueDto = (issue: Issue): ModelIssueResourceItem['issues'][number] => {
    const modelId = normalizeEntityId(issue.modelId);
    const datasetSlot = 'slot' in issue ? issue.slot : undefined;
    const model =
      issue.status === 'invalid'
        ? deletedById.get(modelId)
        : (lookup?.byId.get(modelId) ?? deletedById.get(modelId));
    const catalogType = ReplaceableModelTypeSchema.parse(model?.type);
    const storedAppType = 'modelType' in issue ? issue.modelType : undefined;
    let type = catalogType ?? storedAppType;
    if (issue.status === 'invalid') {
      if (!datasetSlot) type = storedAppType;
      else if (datasetSlot !== UNKNOWN_ENUM_VALUE)
        type = datasetSlot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm;
    }
    return {
      modelId,
      status: issue.status,
      plannedDeprecationAt:
        issue.status === 'upcoming_deprecation'
          ? lookup?.byId.get(modelId)?.plannedDeprecationAt
          : undefined,
      slot: datasetSlot === UNKNOWN_ENUM_VALUE ? undefined : datasetSlot,
      type,
      name: model?.name,
      source: model?.scope
    };
  };

  return {
    total,
    embeddingDatasetCount,
    list: page.map(({ row, issues }) => ({
      id: String(row._id),
      name: row.name,
      avatar: row.avatar ?? undefined,
      type: row.type,
      parentId:
        row.parentId === null || row.parentId === undefined ? row.parentId : String(row.parentId),
      updateTime: row.updateTime ?? undefined,
      publishedVersionName: publishedVersionNames?.get(String(row._id)),
      datasetDataCount: datasetDataCounts
        ? (datasetDataCounts.get(String(row._id)) ?? 0)
        : undefined,
      issues: issues.map(toIssueDto)
    })),
    models: Array.from(summary.values(), ({ issue, count }) => {
      const { slot: _slot, ...model } = toIssueDto(issue);
      return { ...model, appCount: isDataset ? 0 : count, datasetCount: isDataset ? count : 0 };
    })
  };
};
