import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  DeleteTeamToolBodySchema,
  GetTeamPluginListResponseSchema,
  GetTeamSystemPluginListQuerySchema,
  GetTeamToolDetailQuerySchema,
  GetTeamToolVersionsQuerySchema,
  GetTeamToolVersionsResponseSchema,
  OpenAPITeamToolDetailSchema
} from './tool/api';
import {
  ConfirmTeamUploadPkgPluginBodySchema,
  InstallTeamPluginFromUrlBodySchema,
  InstallTeamPluginFromUrlResponseSchema,
  TeamPkgEmptyResponseSchema,
  UploadTeamPkgPluginBodySchema,
  UploadTeamPkgPluginResponseSchema
} from './pkg/api';
import {
  CreatePluginToolSecretBodySchema,
  CreatePluginToolSecretResponseSchema,
  DeletePluginToolSecretQuerySchema,
  GetPluginToolSecretDetailQuerySchema,
  GetPluginToolSecretDetailResponseSchema,
  ListPluginToolSecretsQuerySchema,
  ListPluginToolSecretsResponseSchema,
  UpdatePluginToolSecretBodySchema,
  UpdatePluginToolSecretResponseSchema
} from './secret/api';
import { TeamPluginEmptyResponseSchema } from './common';

export const PluginTeamPath: OpenAPIPath = {
  '/core/plugin/team/tool/list': {
    get: {
      summary: '获取团队插件列表',
      description: '获取团队插件列表',
      tags: [DevApiTagsMap.pluginTeam],
      requestParams: {
        query: GetTeamSystemPluginListQuerySchema
      },
      responses: {
        200: {
          description: '获取团队插件列表成功',
          content: {
            'application/json': {
              schema: GetTeamPluginListResponseSchema
            }
          }
        }
      }
    }
  },
  // Tool
  '/core/plugin/team/tool/detail': {
    get: {
      summary: '获取工具卡片详情',
      description: '获取工具片详情',
      tags: [DevApiTagsMap.pluginTeam],
      requestParams: {
        query: GetTeamToolDetailQuerySchema
      },
      responses: {
        200: {
          description: '获取工具卡片详情成功',
          content: {
            'application/json': {
              schema: OpenAPITeamToolDetailSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/tool/versions': {
    get: {
      summary: '获取团队工具版本列表',
      description: '获取团队工具版本列表',
      tags: [DevApiTagsMap.pluginTeam],
      requestParams: {
        query: GetTeamToolVersionsQuerySchema
      },
      responses: {
        200: {
          description: '获取团队工具版本列表成功',
          content: {
            'application/json': {
              schema: GetTeamToolVersionsResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/tool/delete': {
    post: {
      summary: '删除团队插件',
      description: '删除当前团队 source 下的插件包，并把团队账本收敛为 deleted',
      tags: [DevApiTagsMap.pluginTeam],
      requestBody: {
        content: {
          'application/json': {
            schema: DeleteTeamToolBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '删除团队插件成功',
          content: {
            'application/json': {
              schema: TeamPluginEmptyResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/pkg/upload': {
    post: {
      summary: '上传团队插件包',
      description: '上传 .pkg 或包含多个 .pkg 的 .zip 文件，需要团队管理员权限',
      tags: [DevApiTagsMap.pluginTeam],
      requestBody: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: UploadTeamPkgPluginBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功上传并解析团队插件包',
          content: {
            'application/json': {
              schema: UploadTeamPkgPluginResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/pkg/confirm': {
    post: {
      summary: '确认团队上传插件安装',
      description: '确认上传解析结果，把插件安装到当前团队 source 并写入团队账本',
      tags: [DevApiTagsMap.pluginTeam],
      requestBody: {
        content: {
          'application/json': {
            schema: ConfirmTeamUploadPkgPluginBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '确认团队上传插件安装成功',
          content: {
            'application/json': {
              schema: TeamPkgEmptyResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/pkg/installWithUrl': {
    post: {
      summary: '从 URL 安装团队插件',
      description: '从 Marketplace 下载 URL 安装插件到当前团队 source，并写入团队账本',
      tags: [DevApiTagsMap.pluginTeam],
      requestBody: {
        content: {
          'application/json': {
            schema: InstallTeamPluginFromUrlBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '从 URL 安装团队插件成功（批量安装允许部分成功，失败项在 failed 中返回）',
          content: {
            'application/json': {
              schema: InstallTeamPluginFromUrlResponseSchema
            }
          }
        }
      }
    }
  },
  // Secret
  '/core/plugin/team/secret/list': {
    get: {
      summary: '获取工具可用密钥列表',
      description: '查询当前用户在目标工具下可用的个人密钥与团队共享密钥元数据列表（不含密文）',
      tags: [DevApiTagsMap.pluginTeam],
      requestParams: {
        query: ListPluginToolSecretsQuerySchema
      },
      responses: {
        200: {
          description: '获取工具可用密钥列表成功',
          content: {
            'application/json': {
              schema: ListPluginToolSecretsResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/secret/detail': {
    get: {
      summary: '获取工具密钥编辑详情',
      description: '获取单套密钥的脱敏编辑详情（仅创建者本人可访问，密文字段返回占位符）',
      tags: [DevApiTagsMap.pluginTeam],
      requestParams: {
        query: GetPluginToolSecretDetailQuerySchema
      },
      responses: {
        200: {
          description: '获取工具密钥编辑详情成功',
          content: {
            'application/json': {
              schema: GetPluginToolSecretDetailResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/secret/create': {
    post: {
      summary: '新增工具密钥',
      description: '为指定工具创建命名密钥（任意团队成员可创建，可设为私有或团队共享）',
      tags: [DevApiTagsMap.pluginTeam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: CreatePluginToolSecretBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '新增工具密钥成功',
          content: {
            'application/json': {
              schema: CreatePluginToolSecretResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/secret/update': {
    put: {
      summary: '更新工具密钥',
      description: '更新密钥名称、描述、分享范围或加密字段（仅创建者本人可修改）',
      tags: [DevApiTagsMap.pluginTeam],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: UpdatePluginToolSecretBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '更新工具密钥成功',
          content: {
            'application/json': {
              schema: UpdatePluginToolSecretResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/plugin/team/secret/delete': {
    delete: {
      summary: '删除工具密钥',
      description: '删除指定工具密钥（仅创建者本人可删除）',
      tags: [DevApiTagsMap.pluginTeam],
      requestParams: {
        query: DeletePluginToolSecretQuerySchema
      },
      responses: {
        200: {
          description: '删除工具密钥成功',
          content: {
            'application/json': {
              schema: TeamPluginEmptyResponseSchema
            }
          }
        }
      }
    }
  }
};
