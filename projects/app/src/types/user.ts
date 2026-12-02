import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import type { UserModelSchema, UserType } from '@fastgpt/global/support/user/type';

export type UserUpdateParams = {
  avatar?: string;
  timezone?: string;
  language?: UserType['language'];
  /** @deprecated */
  balance?: number;
};
