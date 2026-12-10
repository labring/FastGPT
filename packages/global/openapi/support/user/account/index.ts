import type { OpenAPIPath } from '../../../type';
import { LoginPath } from './login';
import { PasswordPath } from './password';
import { CaptchaPath } from './captcha';
import { AccountCancellationPath } from './cancellation';
import { UpdateUserAccountPath } from './update';
import { WhoamiPath } from './whoami';
import { SessionPath } from './session';
import { OAuthPath } from './oauth';

export const UserAccountPath: OpenAPIPath = {
  ...LoginPath,
  ...PasswordPath,
  ...CaptchaPath,
  ...AccountCancellationPath,
  ...UpdateUserAccountPath,
  ...WhoamiPath,
  ...SessionPath,
  ...OAuthPath
};
