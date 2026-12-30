import { GET, POST, PUT } from '@/web/common/api/request';
import type {
  DisableExternalDatasetPluginBodyType,
  DisableExternalDatasetPluginResponseType,
  GetAdminExternalDatasetPluginListResponseType,
  RestoreExternalDatasetPluginBodyType,
  RestoreExternalDatasetPluginResponseType,
  UpdateExternalDatasetPluginOrderBodyType
} from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';

/** 获取已安装（含已停用）第三方知识库插件管理列表 */
export const getAdminExternalDatasetPluginList = () =>
  GET<GetAdminExternalDatasetPluginListResponseType>({
    url: '/core/plugin/admin/externalDataset/list'
  });

/** 软停用第三方知识库插件（不删除已有关联知识库） */
export const postAdminDisableExternalDatasetPlugin = (data: DisableExternalDatasetPluginBodyType) =>
  POST<DisableExternalDatasetPluginResponseType>({
    url: '/core/plugin/admin/externalDataset/disable',
    data
  });

/** 恢复已停用的第三方知识库插件 */
export const postAdminRestoreExternalDatasetPlugin = (data: RestoreExternalDatasetPluginBodyType) =>
  POST<RestoreExternalDatasetPluginResponseType>({
    url: '/core/plugin/admin/externalDataset/restore',
    data
  });

/** 批量更新第三方知识库插件排序 */
export const putAdminUpdateExternalDatasetPluginOrder = (
  data: UpdateExternalDatasetPluginOrderBodyType
) =>
  PUT({
    url: '/core/plugin/admin/externalDataset/updateOrder',
    data
  });
