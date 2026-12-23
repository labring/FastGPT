import type { UserType } from '@fastgpt/global/support/user/type';

export type UserUpdateParams = {
  avatar?: string;
  timezone?: string;
  language?: UserType['language'];
};
