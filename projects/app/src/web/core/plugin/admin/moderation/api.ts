import {
  RawModerationCheckReadResponseSchema,
  type RestoreModerationPluginBodyType,
  type GetModerationPluginListQueryType,
  type GetModerationPluginListResponseType,
  type SaveModerationConfigBodyType,
  type SaveModerationConfigResponseType,
  type DeleteModerationPluginBodyType,
  type RawModerationCheckBodyType,
  type RawModerationCheckReadResponseType,
  type RawModerationCheckResponseType,
  type GetModerationPolicyResponseType,
  type UpdateModerationPolicyBodyType,
  type UpdateModerationPolicyResponseType,
  type GetModerationRecordsBodyType,
  type GetModerationRecordsResponseType
} from '@fastgpt/global/openapi/core/plugin/admin/moderation/api';
import {
  ModerationActionReadSchema,
  ModerationExceptionActionReadSchema,
  ModerationRiskActionReadSchema,
  ModerationStageReadSchema,
  ModerationVerdictReadSchema
} from '@fastgpt/global/core/plugin/moderation/type';
import { GET, POST } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';

/** 归一化全局审核策略响应中的跨版本未知动作，确保旧前端在滚动升级期间仍可保留未知动作不覆写。 */
const normalizeModerationPolicyResponse = (
  policy: GetModerationPolicyResponseType
): GetModerationPolicyResponseType => ({
  ...policy,
  strategy: {
    ...policy.strategy,
    suspectedRiskAction: ModerationRiskActionReadSchema.parse(policy.strategy?.suspectedRiskAction),
    serviceExceptionAction: ModerationExceptionActionReadSchema.parse(
      policy.strategy?.serviceExceptionAction
    )
  }
});

/** 获取内容审查插件管理列表 */
export const getAdminModerationPluginList = (data?: GetModerationPluginListQueryType) =>
  GET<GetModerationPluginListResponseType>({
    url: '/core/plugin/admin/moderation/list',
    params: data
  });

/** 保存内容审查插件配置（凭据 / 启用状态） */
export const postAdminSaveModerationConfig = (data: SaveModerationConfigBodyType) =>
  POST<SaveModerationConfigResponseType>({ url: '/core/plugin/admin/moderation/config', data });

/** 软卸载内容审查插件，保留本地配置 */
export const postAdminDeleteModerationPlugin = (data: DeleteModerationPluginBodyType) =>
  POST<void>({ url: '/core/plugin/admin/moderation/delete', data });

/** 测试调用审查插件 */
export const postAdminCheckModeration = (
  data: RawModerationCheckBodyType
): Promise<RawModerationCheckReadResponseType> =>
  POST<RawModerationCheckResponseType>({ url: '/core/plugin/admin/moderation/check', data }).then(
    (res) => ({
      ...res,
      verdict: RawModerationCheckReadResponseSchema.shape.verdict.parse(res?.verdict)
    })
  );

/** 获取全局内容审核策略 */
export const getAdminModerationPolicy = () =>
  GET<GetModerationPolicyResponseType>({ url: '/core/plugin/admin/moderation/policy' }).then(
    normalizeModerationPolicyResponse
  );

/** 更新全局内容审核策略 */
export const postAdminUpdateModerationPolicy = (data: UpdateModerationPolicyBodyType) =>
  POST<UpdateModerationPolicyResponseType>({
    url: '/core/plugin/admin/moderation/policy',
    data
  }).then(normalizeModerationPolicyResponse);

/** 分页查询内容审核记录 */
export const postAdminGetModerationRecords = (data: GetModerationRecordsBodyType) =>
  POST<GetModerationRecordsResponseType>({
    url: '/core/plugin/admin/moderation/records',
    data
  }).then((res) =>
    normalizeListResponse(res, (item) => ({
      ...item,
      stage: ModerationStageReadSchema.parse(item.stage),
      verdict: ModerationVerdictReadSchema.parse(item.verdict),
      actionTaken: ModerationActionReadSchema.parse(item.actionTaken)
    }))
  );

/** Restore an installed plugin while retaining its saved configuration. */
export const postAdminRestoreModerationPlugin = (data: RestoreModerationPluginBodyType) =>
  POST<void>({ url: '/core/plugin/admin/moderation/restore', data });
