import { browserSession } from '@fastgpt/web/common/auth/session';
import { GET, POST, PUT } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { normalizeTeamTmbRead } from './team/readBoundary';
import { hashStr } from '@fastgpt/global/common/string/tools';
import type { UserUpdateParams } from '@/types/user';
import { TeamAccountCancellationStatusReadSchema } from '@fastgpt/global/support/user/account/cancellation/type';
import {
  UserStatusReadSchema,
  UserTagsReadSchema,
  type UserType
} from '@fastgpt/global/support/user/type';
import {
  SearchMemberStatusReadSchema,
  type SearchMembersOrgsGroupsResponseType
} from '@fastgpt/global/openapi/support/user/team/api';
import type {
  PreLoginResponseType,
  LoginByCodeRequestBodyType,
  LoginByPasswordBodyType,
  OauthLoginBodyType,
  SsoGetAuthorizationURLBodyType,
  WecomGetRedirectURLBodyType,
  FastLoginBodyType,
  WxLoginBodyType,
  GetWXLoginQRResponseType,
  LoginSuccessResponseType,
  LoginByPasswordResponseType,
  LoginVerificationCaptchaResponseType,
  LoginVerificationSendCodeResponseType,
  WxLoginResultResponseType
} from '@fastgpt/global/openapi/support/user/account/login/api';
import type {
  SendAuthCodeBodyType,
  SendAuthCodeResponseType
} from '@fastgpt/global/openapi/support/user/inform/api';
import type { UpdatePasswordByCodeBodyType } from '@fastgpt/global/openapi/support/user/account/password/api';
import type { UpdateContactBodyType } from '@fastgpt/global/openapi/support/user/account/update/api';
import {
  AccountContactChannelReadSchema,
  type CaptchaVerificationPurpose
} from '@fastgpt/global/support/user/account/verification/type';
import type {
  GetImgCaptchaResponse,
  VerifyPuzzleCaptchaBody,
  VerifyPuzzleCaptchaResponse
} from '@fastgpt/global/openapi/support/user/account/captcha/api';

export type UserVerificationPurpose = CaptchaVerificationPurpose;

/* ===== Auth code ===== */
export const sendAuthCode = (data: SendAuthCodeBodyType) =>
  POST<SendAuthCodeResponseType>({ url: '/proApi/support/user/inform/sendAuthCode', data });
/** 为服务端最长 60 秒排队及生成/传输留出余量，保留接口返回的具体超时原因。 */
export const getCaptchaPic = (username: string, purpose: UserVerificationPurpose) =>
  GET<GetImgCaptchaResponse>({
    url: '/support/user/account/captcha/getImgCaptcha',
    params: { username, purpose },
    config: { timeout: 90_000 }
  });
export const verifyPuzzleCaptcha = (data: VerifyPuzzleCaptchaBody) =>
  POST<VerifyPuzzleCaptchaResponse>({ url: '/support/user/account/captcha/verify', data });

const normalizeAccountCancellationSummary = <T extends { status: unknown }>(
  summary: T,
  label: string
) => {
  const validSummary = assertResponseObject(summary, label);
  return {
    ...validSummary,
    status: TeamAccountCancellationStatusReadSchema.parse(validSummary.status)
  };
};

/** 归一化登录/会话接口返回的用户读模型，兼容跨版本 status、tags、账号注销状态与 team 读字段。 */
const normalizeUserRead = <
  T extends {
    status: unknown;
    tags?: unknown;
    accountCancellation?: { status: unknown } | undefined;
    team: UserType['team'];
  }
>(
  user: T,
  label: string
): T => {
  const validUser = assertResponseObject(user, label);
  const normalizedTeam = normalizeTeamTmbRead(validUser.team, `${label}.team`);
  const nextTeam =
    normalizedTeam.accountCancellation !== undefined
      ? {
          ...normalizedTeam,
          accountCancellation: normalizeAccountCancellationSummary(
            normalizedTeam.accountCancellation,
            `${label}.team.accountCancellation`
          )
        }
      : normalizedTeam;

  return {
    ...validUser,
    status: UserStatusReadSchema.parse(validUser.status),
    ...(validUser.tags !== undefined ? { tags: UserTagsReadSchema.parse(validUser.tags) } : {}),
    ...(validUser.accountCancellation !== undefined
      ? {
          accountCancellation: normalizeAccountCancellationSummary(
            validUser.accountCancellation,
            `${label}.accountCancellation`
          )
        }
      : {}),
    team: nextTeam
  };
};

const normalizeLoginSuccessRead = (
  response: LoginSuccessResponseType,
  label: string
): LoginSuccessResponseType => {
  const validResponse = assertResponseObject(response, label);
  return {
    ...validResponse,
    user: normalizeUserRead(validResponse.user, `${label}.user`)
  };
};

/* ===== login ===== */
export const getPreLogin = (username: string) =>
  GET<PreLoginResponseType>({
    url: '/support/user/account/session/preLogin',
    params: { username }
  });

export const getTokenLogin = async (): Promise<UserType> =>
  normalizeUserRead(
    await GET<UserType>({
      url: '/support/user/account/tokenLogin',
      params: {},
      config: { maxQuantity: 1 }
    }),
    'tokenLogin'
  );
export const oauthLogin = async (params: OauthLoginBodyType): Promise<LoginSuccessResponseType> =>
  normalizeLoginSuccessRead(
    await POST<LoginSuccessResponseType>({
      url: '/proApi/support/user/account/session/login/oauth',
      data: params
    }),
    'oauthLogin'
  );
export const getSsoAuthURL = (params: SsoGetAuthorizationURLBodyType) =>
  POST<string>({ url: '/proApi/support/user/account/session/login/getAuthURL', data: params });
export const getWecomRedirectURL = (params: WecomGetRedirectURLBodyType) =>
  POST<string>({
    url: '/proApi/support/user/account/session/login/wecom/getRedirectUrl',
    data: params
  });
export const postFastLogin = async (params: FastLoginBodyType): Promise<LoginSuccessResponseType> =>
  normalizeLoginSuccessRead(
    await POST<LoginSuccessResponseType>({
      url: '/proApi/support/user/account/session/login/fastLogin',
      data: params
    }),
    'fastLogin'
  );
export const postLogin = async ({
  password,
  ...props
}: LoginByPasswordBodyType): Promise<LoginByPasswordResponseType> => {
  const response = assertResponseObject(
    await POST<LoginByPasswordResponseType>({
      url: '/support/user/account/session/loginByPassword',
      data: {
        ...props,
        password: hashStr(password)
      }
    }),
    'loginByPassword'
  );
  if ('status' in response) {
    return {
      ...response,
      channel: AccountContactChannelReadSchema.parse(response.channel)
    };
  }
  return normalizeLoginSuccessRead(response, 'loginByPassword');
};
export const postLoginByCode = async (
  params: LoginByCodeRequestBodyType
): Promise<LoginSuccessResponseType> =>
  normalizeLoginSuccessRead(
    await POST<LoginSuccessResponseType>({
      url: '/proApi/support/user/account/session/login/code',
      data: params
    }),
    'loginByCode'
  );
export const getLoginVerificationCaptcha = (challenge: string) =>
  POST<LoginVerificationCaptchaResponseType>({
    url: '/support/user/account/session/login/verification/captcha',
    data: {
      challenge
    }
  });
export const sendLoginVerificationCode = (params: { challenge: string; captcha: string }) =>
  POST<LoginVerificationSendCodeResponseType>({
    url: '/support/user/account/session/login/verification/sendCode',
    data: params
  });
export const verifyLoginVerificationCode = async (params: {
  challenge: string;
  code: string;
}): Promise<LoginSuccessResponseType> =>
  normalizeLoginSuccessRead(
    await POST<LoginSuccessResponseType>({
      url: '/support/user/account/session/login/verification/verify',
      data: params
    }),
    'verifyLoginVerificationCode'
  );
// wx login
export const getWXLoginQR = () =>
  GET<GetWXLoginQRResponseType>({ url: '/proApi/support/user/account/session/login/wx/getQR' });

export const getWXLoginResult = async (
  params: WxLoginBodyType
): Promise<WxLoginResultResponseType> => {
  const response = await POST<WxLoginResultResponseType>({
    url: `/proApi/support/user/account/session/login/wx/getResult`,
    data: params,
    config: {
      maxQuantity: 1
    }
  });
  if (response === null) return null;
  const valid = assertResponseObject(response, 'wxLoginResult');
  if ('expired' in valid) return valid;
  return normalizeLoginSuccessRead(valid, 'wxLoginResult');
};
export const loginOut = async () => {
  await browserSession.waitForRefresh();
  return POST({
    url: '/support/user/account/session/logout',
    data: {}
  });
};

/* =====  password ===== */
export const postFindPassword = async ({
  username,
  code,
  password,
  ...props
}: UpdatePasswordByCodeBodyType): Promise<LoginSuccessResponseType> =>
  normalizeLoginSuccessRead(
    await POST<LoginSuccessResponseType>({
      url: `/proApi/support/user/account/password/updateByCode`,
      data: {
        username,
        code,
        ...props,
        password: hashStr(password)
      }
    }),
    'findPassword'
  );
// Check the whether password has expired
export const getCheckPswExpired = () =>
  GET<boolean>({ url: '/support/user/account/password/checkPswExpired' });

/* ===== notification account ===== */
export const updateNotificationAccount = (data: { account: string; verifyCode: string }) =>
  PUT({ url: '/proApi/support/user/team/updateNotificationAccount', data });
export const updateContact = (data: UpdateContactBodyType) => {
  return PUT({ url: '/proApi/support/user/account/updateContact', data });
};

/* ===== user info ===== */
export const putUserInfo = (data: UserUpdateParams) =>
  PUT({ url: '/support/user/account/update', data });

export const postSyncMembers = () => POST({ url: '/proApi/support/user/team/sync' });

export const getSearchMembersOrgsGroups = async (
  searchKey: string,
  options?: {
    members?: boolean;
    orgs?: boolean;
    groups?: boolean;
  }
): Promise<SearchMembersOrgsGroupsResponseType> => {
  const response = assertResponseObject(
    await GET<SearchMembersOrgsGroupsResponseType>({
      url: '/proApi/support/user/team/searchMembersOrgsGroups',
      params: { searchKey, ...options },
      config: { maxQuantity: 1 }
    }),
    'searchMembersOrgsGroups'
  );
  return {
    ...response,
    ...(response.members !== undefined
      ? {
          members: normalizeArrayResponse(response.members, (member) => ({
            ...member,
            status: SearchMemberStatusReadSchema.parse(member.status)
          }))
        }
      : {})
  };
};
