import { injectRepo } from '@fastgpt/dal/db/container';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import { getTmbInfoByTmbId } from '@fastgpt/service/support/user/team/controller';
import { vi } from 'vitest';

vi.mock('@fastgpt/service/common/http/entry', async (importOriginal) => {
  const mod = (await importOriginal()) as any;
  const createApiEntry = vi.fn(() => {
    return (...args: any) => {
      return async function api(req: any, res: any) {
        try {
          let response = null;
          for await (const handler of args) {
            response = await handler(req, res);
            if (res.writableFinished) {
              break;
            }
          }
          return {
            code: 200,
            data: response
          };
        } catch (error) {
          return {
            code: 500,
            error,
            url: req.url
          };
        }
      };
    };
  });

  return {
    ...mod,
    createApiEntry
  };
});

export type parseHeaderCertRet = {
  userId: string;
  teamId: string;
  tmbId: string;
  appId: string;
  legacyAppId?: string;
  parsedAppId?: string;
  authType: AuthUserTypeEnum;
  sourceName: string | undefined;
  apikey: string;
  apiKeyAuthProxy?: boolean;
  apiKeyId?: string;
  isRoot: boolean;
  sessionId: string;
};

export type MockReqType<B = any, Q = any> = {
  body?: B;
  query?: Q;
  headers?: Record<string, any>;
  auth?: parseHeaderCertRet;
  [key: string]: any;
};

vi.mock('@fastgpt/service/support/permission/auth/common', async (importOriginal) => {
  const mod = (await importOriginal()) as any;
  const parseHeaderCert = vi.fn(
    ({
      req
    }: {
      req: MockReqType;
      authToken?: boolean;
      authRoot?: boolean;
      authApiKey?: boolean;
    }) => {
      const { auth } = req;
      if (!auth) {
        return Promise.reject(Error('unAuthorization'));
      }
      return Promise.resolve(auth);
    }
  );

  const authCert = vi.fn(async (props: any) => {
    const result = await parseHeaderCert(props);

    return {
      ...result,
      isOwner: true,
      canWrite: true
    };
  });

  const setCookie = vi.fn();

  return {
    ...mod,
    parseHeaderCert,
    authCert,
    setCookie
  };
});

vi.mock('@fastgpt/service/support/permission/memberGroup/controllers', async (importOriginal) => {
  const mod = (await importOriginal()) as any;
  const parseHeaderCert = vi.fn(
    ({
      req
    }: {
      req: MockReqType;
      authToken?: boolean;
      authRoot?: boolean;
      authApiKey?: boolean;
    }) => {
      const { auth } = req;
      if (!auth) {
        return Promise.reject(Error('unAuthorization(mock)'));
      }
      return Promise.resolve(auth);
    }
  );
  const authGroupMemberRole = vi.fn(async ({ groupId, role, ...props }: any) => {
    const result = await parseHeaderCert(props);
    const teamId = String(result.teamId);
    const tmbId = String(result.tmbId);
    const { isRoot } = result;
    if (isRoot) {
      return {
        ...result,
        permission: new TeamPermission({
          isOwner: true
        }),
        teamId,
        tmbId
      };
    }
    const [groupMember, tmb] = await Promise.all([
      injectRepo(GroupMemberRepoToken).findDisplayByGroupAndTmb({
        groupId: String(groupId),
        tmbId
      }),
      getTmbInfoByTmbId({ tmbId })
    ]);

    // Team admin or role check (unknown cross-version group role fails closed with 403)
    if (
      tmb.permission.hasManagePer ||
      (groupMember && groupMember.role !== UNKNOWN_ENUM_VALUE && role.includes(groupMember.role))
    ) {
      return {
        ...result,
        permission: tmb.permission,
        teamId,
        tmbId
      };
    }
    return Promise.reject(TeamErrEnum.unAuthTeam);
  });
  return {
    ...mod,
    authGroupMemberRole
  };
});
