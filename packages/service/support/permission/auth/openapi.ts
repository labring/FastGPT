import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import type { OpenApiDomainDTO } from '@fastgpt/dal/db/repos/openApi/repo.type';
import { type AuthModeType, type AuthResponseType } from '../type';
import type { AppSchemaType } from '@fastgpt/global/core/app/type';
import { getTmbInfoByTmbId } from '../../user/team/controller';
import { OpenApiErrEnum } from '@fastgpt/global/common/error/code/openapi';
import { parseHeaderCert } from './common';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { resolveApiKeyScope } from '../../openapi/utils';
import { authAppByTmbId } from '../app/auth';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';

/**
 * 校验当前登录成员是否可以管理指定 APIKey。
 *
 * 个人密钥仅本人；应用 Key 要求绑定应用的管理权限，可跨归属成员管理。
 * 此入口仅接受登录态，Key 自身不能管理其他密钥。团队权限仅用于个人 authProxy 开关。
 */
export async function authOpenApiKeyCrud({
  id,
  ...props
}: AuthModeType & {
  id: string;
}): Promise<
  AuthResponseType & {
    openapi: OpenApiDomainDTO;
    app?: AppSchemaType;
  }
> {
  const result = await parseHeaderCert({ req: props.req, authToken: true });
  const { tmbId, teamId } = result;
  const { permission: tmbPer } = await getTmbInfoByTmbId({ tmbId });

  const { openapi, permission, app } = await (async () => {
    const openapi = await injectRepo(OpenApiRepoToken).findByIdInTeam({ id, teamId });
    if (!openapi) {
      return Promise.reject(OpenApiErrEnum.unExist);
    }

    if (String(openapi.teamId) !== teamId) {
      return Promise.reject(OpenApiErrEnum.unAuth);
    }

    const scope = resolveApiKeyScope(openapi);
    let boundApp: AppSchemaType | undefined;
    if (scope.type === ApiKeyTypeEnum.app) {
      boundApp = (await authAppByTmbId({ tmbId, appId: scope.appId, per: ManagePermissionVal }))
        .app;
    } else if (String(openapi.tmbId) !== tmbId) {
      return Promise.reject(OpenApiErrEnum.unAuth);
    }

    return {
      openapi,
      permission: tmbPer,
      app: boundApp
    };
  })();

  return {
    ...result,
    openapi,
    permission,
    app
  };
}
