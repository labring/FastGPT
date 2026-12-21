import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  verification,
  VerificationMaterialError,
  type VerificationConsumeOptions
} from '../../../../tmpData/verification';
import { getPasswordLoginMinuteLimitCount } from '../../../../../common/system/constants';
import {
  assertPasswordVerificationConsumeRateLimit,
  assertPasswordVerificationCreateRateLimit
} from '../../../../../common/rateLimit/interface/accountVerification';
import type {
  IssuePreLoginCodeParams,
  IssuePreLoginCodeResult,
  PasswordVerificationDependencies,
  PasswordVerificationHandler,
  VerifyPasswordCredentialsParams
} from './type';

const defaultDependencies: PasswordVerificationDependencies = {
  generateCode: getNanoid,
  assertCreateFrequency: ({ account, scene }) =>
    assertPasswordVerificationCreateRateLimit({
      account,
      scene,
      limit: getPasswordLoginMinuteLimitCount()
    }),
  assertConsumeFrequency: ({ account, scene }) =>
    assertPasswordVerificationConsumeRateLimit({
      account,
      scene,
      limit: getPasswordLoginMinuteLimitCount()
    }),
  savePreLoginCode: ({ purpose, username, code, ttlPreset }) =>
    verification.upsert({
      scene: purpose,
      type: 'password',
      key: username,
      data: { preLoginCode: code },
      ttlPreset
    }),
  findUserByCredentials: ({ username, password, tx }) =>
    injectRepo(UserRepoToken).findLoginByCredentials({
      username,
      password,
      tx
    }),
  consumeInTransaction: verification.consumeInTransaction
};

/**
 * 只负责预登录验证码和用户名密码匹配，并返回匹配到的用户。
 * forbidden、WeCom 账号限制以及团队、Session、Cookie 等登录策略由业务层负责。
 */
export class PasswordVerificationService {
  private readonly dependencies: PasswordVerificationDependencies;

  constructor(dependencies: Partial<PasswordVerificationDependencies> = {}) {
    this.dependencies = {
      ...defaultDependencies,
      ...dependencies
    };
  }

  async issuePreLoginCode({
    username,
    purpose
  }: IssuePreLoginCodeParams): Promise<IssuePreLoginCodeResult> {
    await this.dependencies.assertCreateFrequency({ account: username, scene: purpose });

    const code = this.dependencies.generateCode(6);

    await this.dependencies.savePreLoginCode({
      username,
      code,
      purpose,
      ttlPreset: 'short'
    });

    return { code };
  }

  /** 在同一事务内完成凭据校验、业务回调和预登录材料消费。 */
  async withVerifiedCredentials<T>(
    params: VerifyPasswordCredentialsParams,
    handler: PasswordVerificationHandler<T>,
    options?: VerificationConsumeOptions
  ) {
    await this.dependencies.assertConsumeFrequency({
      account: params.username,
      scene: params.purpose
    });

    // findUserByCredentials 恒定访问 UserRepoToken；合并调用方额外声明的仓储以便混合模式在回调前拒绝。
    const repos = options?.repos?.length
      ? Array.from(new Set([UserRepoToken, ...options.repos]))
      : [UserRepoToken];

    try {
      return await this.dependencies.consumeInTransaction(
        {
          scene: params.purpose,
          type: 'password',
          key: params.username,
          match: { preLoginCode: params.code }
        },
        async ({ tx }) => {
          if (!tx) {
            throw new Error('Verification transaction missing DbSession');
          }
          await params.beforeFindUserByCredentials?.({
            username: params.username,
            tx
          });

          const user = await this.dependencies.findUserByCredentials({
            username: params.username,
            password: params.password,
            tx
          });
          if (!user) {
            return Promise.reject(UserErrEnum.account_psw_error);
          }

          return handler({ user, tx });
        },
        { repos }
      );
    } catch (error) {
      if (error instanceof VerificationMaterialError) {
        return Promise.reject(new UserError(UserErrEnum.invalidVerificationCode));
      }
      throw error;
    }
  }
}

export const passwordVerificationService = new PasswordVerificationService();
