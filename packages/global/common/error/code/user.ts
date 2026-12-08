import { type ErrorHttpStatus, type ErrType } from '../errorCode';
import { i18nT } from '../../i18n/utils';
/* team: 503000 */
export enum UserErrEnum {
  notUser = 'notUser',
  userExist = 'userExist',
  unAuthRole = 'unAuthRole',
  account_psw_error = 'account_psw_error',
  unAuthSso = 'unAuthSso',
  invalidVerificationCode = 'invalidVerificationCode',
  sendVerificationCodeTooFrequently = 'sendVerificationCodeTooFrequently',
  verifyCodeTooFrequently = 'verifyCodeTooFrequently',
  invalidAccount = 'invalidAccount',
  accountCancellationPending = 'accountCancellationPending',
  registrationMethodNotSupported = 'registrationMethodNotSupported',
  passwordChangeAuthorizationInvalid = 'passwordChangeAuthorizationInvalid',
  newPasswordSameAsOld = 'newPasswordSameAsOld',
  oldPasswordError = 'oldPasswordError',
  ssoPasswordUnavailable = 'ssoPasswordUnavailable',
  verificationChannelUnavailable = 'verificationChannelUnavailable',
  captchaRenderQueueFull = 'captchaRenderQueueFull',
  captchaRenderQueueTimeout = 'captchaRenderQueueTimeout',
  verifiedAccountMismatch = 'verifiedAccountMismatch'
}
const errList: Array<{
  statusText: UserErrEnum;
  message: string;
  httpStatus: ErrorHttpStatus;
}> = [
  {
    statusText: UserErrEnum.notUser,
    message: i18nT('common:code_error.account_not_found'),
    httpStatus: 404
  },
  {
    statusText: UserErrEnum.userExist,
    message: i18nT('common:code_error.account_exist'),
    httpStatus: 409
  },
  {
    statusText: UserErrEnum.account_psw_error,
    message: i18nT('common:code_error.account_error'),
    httpStatus: 401
  },
  {
    statusText: UserErrEnum.unAuthSso,
    message: i18nT('user:sso_auth_failed'),
    httpStatus: 401
  },
  {
    statusText: UserErrEnum.invalidVerificationCode,
    message: i18nT('common:error.code_error'),
    httpStatus: 400
  },
  {
    statusText: UserErrEnum.sendVerificationCodeTooFrequently,
    message: i18nT('common:error.send_auth_code_too_frequently'),
    httpStatus: 429
  },
  {
    statusText: UserErrEnum.verifyCodeTooFrequently,
    message: i18nT('common:error.verify_code_too_frequently'),
    httpStatus: 429
  },
  {
    statusText: UserErrEnum.invalidAccount,
    message: i18nT('common:code_error.invalid_account'),
    httpStatus: 400
  },
  {
    statusText: UserErrEnum.accountCancellationPending,
    message: i18nT('common:code_error.account_cancellation_pending'),
    httpStatus: 403
  },
  {
    statusText: UserErrEnum.registrationMethodNotSupported,
    message: i18nT('common:error.registration_method_not_supported'),
    httpStatus: 403
  },
  {
    statusText: UserErrEnum.passwordChangeAuthorizationInvalid,
    message: 'Password change authorization is invalid',
    httpStatus: 403
  },
  {
    statusText: UserErrEnum.newPasswordSameAsOld,
    message: i18nT('common:user.Password has no change'),
    httpStatus: 400
  },
  {
    statusText: UserErrEnum.ssoPasswordUnavailable,
    message: i18nT('common:error.sso_password_unavailable'),
    httpStatus: 403
  },
  {
    statusText: UserErrEnum.verificationChannelUnavailable,
    message: i18nT('common:error.verification_channel_unavailable'),
    httpStatus: 403
  },
  {
    statusText: UserErrEnum.oldPasswordError,
    message: i18nT('common:user.Old password is error'),
    httpStatus: 400
  },
  {
    statusText: UserErrEnum.captchaRenderQueueFull,
    message: i18nT('common:error.captcha_queue_full'),
    httpStatus: 429
  },
  {
    statusText: UserErrEnum.captchaRenderQueueTimeout,
    message: i18nT('common:error.captcha_queue_timeout'),
    httpStatus: 503
  },
  {
    statusText: UserErrEnum.verifiedAccountMismatch,
    message: i18nT('common:error.verified_account_mismatch'),
    httpStatus: 403
  }
];
export default errList.reduce((acc, cur, index) => {
  return {
    ...acc,
    [cur.statusText]: {
      code: 503000 + index,
      statusText: cur.statusText,
      message: cur.message,
      data: null,
      httpStatus: cur.httpStatus
    }
  };
}, {} as ErrType<`${UserErrEnum}`>);
