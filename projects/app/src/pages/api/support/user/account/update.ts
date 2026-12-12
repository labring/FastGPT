import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { authCert } from '@fastgpt/service/support/permission/auth/common';

/* update user info */
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  UpdateUserAccountBodySchema,
  UpdateUserAccountResponseSchema,
  type UpdateUserAccountBody,
  type UpdateUserAccountResponse
} from '@fastgpt/global/openapi/support/user/account/update/api';

export type UserAccountUpdateQuery = Record<string, never>;

async function handler(
  req: ApiRequestProps<UpdateUserAccountBody, UserAccountUpdateQuery>,
  _res: ApiResponseType<any>
): Promise<UpdateUserAccountResponse> {
  const { avatar, timezone, language } = parseApiInput({
    req,
    bodySchema: UpdateUserAccountBodySchema
  }).body;

  const { tmbId } = await authCert({ req, authToken: true });
  // const user = await getUserDetail({ tmbId });

  // 更新对应的记录
  const teamMemberRepo = injectRepo(TeamMemberRepoToken);
  await runInTransaction(
    async (tx) => {
      const tmb = await teamMemberRepo.findUserAndAvatarById({
        id: String(tmbId),
        tx
      });
      if ((timezone || language) && tmb?.userId) {
        await injectRepo(UserRepoToken).updateProfileById({
          id: tmb.userId,
          data: {
            ...(timezone && { timezone }),
            ...(language && { language })
          },
          tx
        });
      }
      // if avatar, update team member avatar
      if (avatar) {
        await teamMemberRepo.updateAvatarById({
          id: String(tmbId),
          avatar,
          tx
        });

        await getS3AvatarSource().refreshAvatar(avatar, tmb?.avatar, tx);
      }
    },
    { repos: [TeamMemberRepoToken, UserRepoToken, S3TtlRepoToken], timeoutScope: 'commit' }
  );

  return UpdateUserAccountResponseSchema.parse({});
}
export default NextAPI(handler);
