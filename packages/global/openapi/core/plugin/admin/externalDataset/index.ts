import type { OpenAPIPath } from '../../../../type';
import { DevApiTagsMap } from '../../../../tag';
import {
  DisableExternalDatasetPluginBodySchema,
  DisableExternalDatasetPluginResponseSchema,
  GetAdminExternalDatasetPluginListResponseSchema,
  RestoreExternalDatasetPluginBodySchema,
  RestoreExternalDatasetPluginResponseSchema,
  UpdateExternalDatasetPluginOrderBodySchema
} from './api';

export const AdminPluginExternalDatasetPath: OpenAPIPath = {
  '/core/plugin/admin/externalDataset/list': {
    get: {
      summary: '获取已安装的第三方知识库插件列表',
      description:
        '返回全部已安装（含已停用）第三方知识库插件及被引用的活跃知识库数量，需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      responses: {
        200: {
          description: '成功返回第三方知识库插件列表',
          content: {
            'application/json': {
              schema: GetAdminExternalDatasetPluginListResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/admin/externalDataset/disable': {
    post: {
      summary: '停用第三方知识库插件',
      description: '软停用指定第三方知识库插件（不级联删除已有知识库），需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: DisableExternalDatasetPluginBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功停用插件并返回受影响知识库数量',
          content: {
            'application/json': {
              schema: DisableExternalDatasetPluginResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/admin/externalDataset/restore': {
    post: {
      summary: '恢复已停用的第三方知识库插件',
      description: '恢复已停用的第三方知识库插件，已有知识库自动恢复可用，需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: RestoreExternalDatasetPluginBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功恢复插件',
          content: {
            'application/json': {
              schema: RestoreExternalDatasetPluginResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/admin/externalDataset/updateOrder': {
    put: {
      summary: '更新第三方知识库插件顺序',
      description: '按拖拽后的数组顺序批量保存第三方知识库插件的展示顺序，需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: UpdateExternalDatasetPluginOrderBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功更新第三方知识库插件顺序'
        }
      }
    }
  }
};
