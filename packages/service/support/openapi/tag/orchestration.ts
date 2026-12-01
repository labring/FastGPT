import type { DbSession } from '@fastgpt/dal/db/types';
import type { OpenApiTagType } from '@fastgpt/global/openapi/support/openapi/tag';
import { countPersonalOpenApiKeysByTagIds, unbindTagFromPersonalOpenApis } from '../service';
import { openApiTagService } from './service';

/** 返回当前成员的 API Key 标签列表，可选统计绑定 Key 数量。 */
export const listOpenApiTags = ({
  teamId,
  tmbId,
  withKeyCount = false,
  tx,
  useReadReplica
}: {
  teamId: string;
  tmbId: string;
  withKeyCount?: boolean;
  tx?: DbSession;
  useReadReplica?: boolean;
}): Promise<OpenApiTagType[]> =>
  openApiTagService.listTags({
    teamId,
    tmbId,
    ...(withKeyCount ? { countKeysByTagIds: countPersonalOpenApiKeysByTagIds } : {}),
    tx,
    useReadReplica
  });

/** 删除当前成员的标签并解绑其名下的个人 API Key。 */
export const deleteOpenApiTag = ({
  teamId,
  tmbId,
  tagId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tagId: string;
  tx?: DbSession;
}): Promise<void> =>
  openApiTagService.deleteTag({
    teamId,
    tmbId,
    tagId,
    unbindFromOpenApis: unbindTagFromPersonalOpenApis,
    tx
  });
