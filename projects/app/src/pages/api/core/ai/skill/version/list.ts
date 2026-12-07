import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { type PaginationResponse } from '@fastgpt/global/openapi/api';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  ListSkillVersionsBodySchema,
  type ListSkillVersionsBody,
  type SkillVersionListItemType
} from '@fastgpt/global/openapi/core/ai/skill/api';
import { parsePaginationRequest } from '@fastgpt/service/common/api/pagination';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { addSourceMember } from '@fastgpt/service/support/user/utils';

export type { ListSkillVersionsBody };
export type ListSkillVersionsResponse = PaginationResponse<SkillVersionListItemType>;

async function handler(
  req: ApiRequestProps<ListSkillVersionsBody>
): Promise<ListSkillVersionsResponse> {
  const { skillId, isCurrent } = parseApiInput({
    req,
    bodySchema: ListSkillVersionsBodySchema
  }).body;
  const { offset, pageSize } = parsePaginationRequest(req);

  const { skill } = await authSkill({
    skillId,
    req,
    per: ReadPermissionVal,
    authToken: true,
    authApiKey: true
  });

  const currentVersionId = skill.currentVersionId
    ? normalizeEntityId(String(skill.currentVersionId))
    : undefined;

  if (isCurrent === true && !currentVersionId) {
    return { total: 0, list: [] };
  }

  const { list: versions, total } = await injectRepo(AgentSkillsVersionRepoToken).findPageBySkillId(
    {
      skillId,
      currentVersionId,
      isCurrent,
      offset,
      limit: pageSize
    }
  );

  const list = await addSourceMember({
    list: versions.map((item) => ({
      _id: item._id,
      skillId: item.skillId,
      tmbId: item.tmbId,
      versionName: item.versionName,
      isCurrent: currentVersionId !== undefined && item._id === currentVersionId,
      createdAt: item.createdAt.toISOString()
    }))
  });

  return { total, list };
}

export default NextAPI(handler);
