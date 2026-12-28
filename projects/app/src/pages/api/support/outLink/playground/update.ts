import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  PlaygroundUpdateResponseSchema,
  UpdatePlaygroundVisibilityConfigParamsSchema,
  type UpdatePlaygroundVisibilityConfigParamsType,
  type PlaygroundUpdateResponseType
} from '@fastgpt/global/openapi/core/app/publishChannel/playground/api';

async function handler(
  req: ApiRequestProps<UpdatePlaygroundVisibilityConfigParamsType, Record<string, never>>
): Promise<PlaygroundUpdateResponseType> {
  const {
    appId,
    showRunningStatus,
    showSkillReferences,
    showCite,
    showFullText,
    canDownloadSource,
    showWholeResponse
  } = parseApiInput({
    req,
    bodySchema: UpdatePlaygroundVisibilityConfigParamsSchema
  }).body;

  const { teamId, tmbId, authType } = await authApp({
    req,
    authToken: true,
    appId,
    per: WritePermissionVal
  });

  const memberWriteCheckMode = resolveMemberWriteCheckModeFromAuthType(authType);
  // 首次保存配置会通过 upsert 新建归属于 tmbId 的 Playground OutLink，必须纳入成员写屏障并原子校验，
  // 防止与离职交接竞态产生旧成员归属残留；已有配置更新仍只写展示字段、保留原所有者。
  await withMemberResourceWriteBarrier({
    teamId,
    tmbId,
    fn: (barrier) =>
      runInTransaction(
        async (tx) => {
          await assertActiveMemberInTx({
            teamId,
            tmbId,
            tx,
            mode: memberWriteCheckMode
          });
          await injectRepo(OutLinkRepoToken).upsertPlaygroundConfig({
            data: {
              teamId,
              tmbId,
              appId,
              showRunningStatus,
              showSkillReferences,
              showCite,
              showFullText,
              canDownloadSource,
              showWholeResponse
            },
            tx
          });
          await barrier.verifyValid();
        },
        {
          repos: [TeamMemberRepoToken, OutLinkRepoToken]
        }
      )
  });

  return PlaygroundUpdateResponseSchema.parse(undefined);
}

export default NextAPI(handler);
