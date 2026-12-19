import type { UserLoginDTO } from '@fastgpt/dal/db/repos/user/repo.type';
import type {
  PasswordVerificationPurpose,
  VerificationTtlPreset,
  VerificationType
} from '@fastgpt/global/support/user/account/verification/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type {
  VerificationConsumeContext,
  VerificationConsumeOptions,
  VerificationConsumeParams
} from '../../../../tmpData/verification';

export type PasswordVerificationUser = UserLoginDTO;

export type { PasswordVerificationPurpose } from '@fastgpt/global/support/user/account/verification/type';

export type IssuePreLoginCodeParams = {
  username: string;
  purpose: PasswordVerificationPurpose;
};

export type IssuePreLoginCodeResult = {
  code: string;
};

export type VerifyPasswordCredentialsParams = {
  username: string;
  password: string;
  code: string;
  purpose: PasswordVerificationPurpose;
  /** 在验证码材料确认后、密码查询前执行业务守卫。 */
  beforeFindUserByCredentials?: PasswordVerificationPreLookupHandler;
};

export type PasswordVerificationPreLookupHandler = (params: {
  username: string;
  tx: DbSession;
}) => unknown | Promise<unknown>;

export type PasswordVerificationHandler<T> = (params: {
  user: PasswordVerificationUser;
  tx: DbSession;
}) => Promise<T>;

export type PasswordVerificationDependencies = {
  generateCode: (length: number) => string;
  assertCreateFrequency: (params: {
    account: string;
    scene: PasswordVerificationPurpose;
  }) => Promise<unknown>;
  assertConsumeFrequency: (params: {
    account: string;
    scene: PasswordVerificationPurpose;
  }) => Promise<unknown>;
  savePreLoginCode: (params: {
    username: string;
    code: string;
    purpose: PasswordVerificationPurpose;
    ttlPreset: VerificationTtlPreset;
  }) => Promise<unknown>;
  findUserByCredentials: (params: {
    username: string;
    password: string;
    tx?: DbSession;
  }) => Promise<PasswordVerificationUser | null>;
  consumeInTransaction: <T extends VerificationType, R>(
    params: VerificationConsumeParams<T>,
    handler: (context: VerificationConsumeContext<T>) => Promise<R>,
    options?: VerificationConsumeOptions
  ) => Promise<R>;
};
