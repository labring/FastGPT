import type { OpenAPIPath } from '../../../type';
import {
  ConfirmUploadPkgPluginBodySchema,
  InstallPluginFromUrlBodySchema,
  InstallPluginFromUrlResponseSchema,
  UploadPkgPluginBodySchema,
  UploadPkgPluginResponseSchema
} from './api';
import { DevApiTagsMap } from '../../../tag';
import { AdminPluginToolPath } from './tool';
import { AdminPluginModerationPath } from './moderation';
import { AdminPluginExternalDatasetPath } from './externalDataset';

export const PluginAdminPath: OpenAPIPath = {
  ...AdminPluginToolPath,
  ...AdminPluginModerationPath,
  ...AdminPluginExternalDatasetPath,

  '/core/plugin/admin/pkg/upload': {
    post: {
      summary: '批量上传系统插件包',
      description: '上传 .pkg 文件或包含多个 .pkg 的 .zip 文件，需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: UploadPkgPluginBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功上传并解析插件包',
          content: {
            'application/json': {
              schema: UploadPkgPluginResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/plugin/admin/pkg/confirm': {
    post: {
      summary: '确认上传系统插件包',
      description: '确认已上传并解析完成的系统插件包，需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: ConfirmUploadPkgPluginBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功确认插件包'
        }
      }
    }
  },

  '/core/plugin/admin/installWithUrl': {
    post: {
      summary: '从URL安装插件',
      description: '从URL安装插件，需要系统管理员权限',
      tags: [DevApiTagsMap.pluginAdmin],
      requestBody: {
        content: {
          'application/json': {
            schema: InstallPluginFromUrlBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功安装插件（批量安装允许部分成功，失败项在 failed 中返回）',
          content: {
            'application/json': {
              schema: InstallPluginFromUrlResponseSchema
            }
          }
        }
      }
    }
  }
};
