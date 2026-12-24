import { NextAPI } from '@/service/middleware/entry';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { type ApiRequestProps } from '@fastgpt/next/type';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { normalizePagination } from '@fastgpt/service/common/api/pagination';
import { addSourceMember } from '@fastgpt/service/support/user/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import {
  AppVersionListBodySchema,
  AppVersionListResponseSchema,
  type AppVersionListBodyType,
  type AppVersionListResponseType
} from '@fastgpt/global/openapi/core/app/version/api';

async function handler(
  req: ApiRequestProps<AppVersionListBodyType>
): Promise<AppVersionListResponseType> {
  const body = parseApiInput({
    req,
    bodySchema: AppVersionListBodySchema
  }).body;
  const { appId, isPublish } = body;
  const { offset, pageSize } = normalizePagination(body);

  await authApp({ appId, req, per: ReadPermissionVal, authToken: true });

  const { total, list: versions } = await injectRepo(AppVersionRepoToken).findPageByAppId({
    appId,
    isPublish,
    offset,
    limit: pageSize
  });

  const result = await addSourceMember({
    list: versions
  }).then((list) =>
    list.map((item) => ({
      ...item,
      isPublish: !!item.isPublish,
      versionName: item.versionName || formatTime2YMDHM(item.time)
    }))
  );

  return AppVersionListResponseSchema.parse({
    total,
    list: result
  });
}

export default NextAPI(handler);
