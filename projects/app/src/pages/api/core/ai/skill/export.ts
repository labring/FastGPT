import {
  assertExportScope,
  createExportTicket,
  nativeDownloadOptions
} from '@fastgpt/service/common/http/exportTicket';
import { exportPaths } from '@fastgpt/global/openapi/download';
import type { z } from 'zod';
import { ZipArchive } from 'archiver';
import { NextAPI } from '@/service/middleware/entry';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getContentDisposition } from '@fastgpt/global/common/file/tools';
import { authSkill } from '@fastgpt/service/support/permission/skill/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { ExportSkillBodySchema } from '@fastgpt/global/openapi/core/ai/skill/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { isDeployableAgentSkill } from '@fastgpt/global/core/ai/skill/utils';
import { addAuditLog, getI18nSkillType } from '@fastgpt/service/support/user/audit/util';
import { buildSkillAuditResource } from '@fastgpt/global/support/user/audit/type';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import {
  streamSkillEditWorkspaceZip,
  getSkillEditRuntimeContext
} from '@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime';

export const config = {
  api: {
    responseLimit: false
  }
};

const logger = getLogger(LogCategories.MODULE.AGENT_SKILLS.EXPORT);

const ticket = createExportTicket({ path: exportPaths.skill, schema: ExportSkillBodySchema });
async function authorize(req: ApiRequestProps, skillId: string) {
  const { teamId, tmbId, skill } = await authSkill({
    req,
    skillId,
    per: ReadPermissionVal,
    authToken: true,
    authApiKey: true
  });

  if (skill.type !== AgentSkillTypeEnum.skill)
    throw new ApiHttpError(400, 'common:api_error.validation_error');
  const skillTeamId = skill.teamId;
  if (!skillTeamId || !isDeployableAgentSkill(skill))
    throw new ApiHttpError(400, skill.creationError || SkillErrEnum.noStorage);
  // root 可跨团队读取，工作区按 Skill 的实际归属寻址。
  await getSkillEditRuntimeContext({ skillId, teamId: skillTeamId });
  return { scope: [teamId, tmbId, skillTeamId], teamId, tmbId, skill, skillTeamId };
}
export const getDownloadTicket = ticket.sign(async (req: ApiRequestProps) => {
  const { body } = parseApiInput({ req, bodySchema: ExportSkillBodySchema });
  const { scope } = await authorize(req, body.skillId);
  return { scope, data: body };
});
async function handler(
  req: ApiRequestProps,
  res: ApiResponseType,
  {
    scope,
    data: { skillId },
    consume
  }: { scope: string[]; data: z.output<typeof ExportSkillBodySchema>; consume: () => Promise<void> }
) {
  const current = await authorize(req, skillId);
  assertExportScope(scope, current.scope);
  const { teamId, tmbId, skill } = current;
  logger.debug('Exporting skill edit workspace', { skillId, skillName: skill.name });

  const filename = `${skill.name}.zip`;
  const abortController = new AbortController();
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  };
  if (res.destroyed) return;
  res.once('close', onResponseClose);

  try {
    await streamSkillEditWorkspaceZip({
      skillId,
      teamId: current.skillTeamId,
      signal: abortController.signal,
      outputStream: res,
      onLeaseAcquired: async () => {
        await consume();
        assertExportScope(scope, (await authorize(req, skillId)).scope);
      },
      createArchive: () => new ZipArchive({ highWaterMark: 64 * 1024, zlib: { level: 6 } }),
      onHeadersReady: () => {
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          getContentDisposition({ filename, type: 'attachment' })
        );
        res.status(200);
      }
    });
  } finally {
    res.off('close', onResponseClose);
  }

  void addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.EXPORT_SKILL,
    resources: [
      buildSkillAuditResource({
        _id: skillId,
        name: skill.name,
        avatar: skill.avatar,
        type: skill.type
      })
    ],
    params: {
      skillName: skill.name,
      skillType: getI18nSkillType(skill.type)
    }
  });
}

export default NextAPI(ticket.download(handler, true), nativeDownloadOptions);
