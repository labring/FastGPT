import { createExportPaths, exportPaths } from '../../../download';
import { createChatTargetQueryParameters } from '../../chat/api';
import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  SandboxDownloadBodyRawSchema,
  SandboxDownloadResponseSchema,
  SandboxUploadFileSchema,
  SandboxUploadQueryRawSchema,
  SandboxUploadResponseSchema,
  SandboxCheckExistBodyRawSchema,
  SandboxCheckExistResponseSchema,
  SandboxGetTicketBodyRawSchema,
  SandboxGetTicketResponseSchema,
  SandboxGetHtmlPreviewLinkBodyRawSchema,
  SandboxGetHtmlPreviewLinkResponseSchema,
  SandboxExtractZipBodyRawSchema,
  SandboxExtractZipResponseSchema,
  SandboxKeepaliveBodySchema,
  SandboxProxyHeaderSchema,
  SandboxVerifyTicketHeaderSchema,
  SandboxVerifyTicketQuerySchema,
  SandboxVerifyTicketResponseSchema
} from './api';

export const SandboxPath: OpenAPIPath = {
  '/core/ai/sandbox/keepalive': {
    post: {
      summary: '刷新沙盒会话活跃时间',
      description:
        '仅供 agent-sandbox-proxy 内部调用，刷新指定沙盒实例的活跃时间；若来源（应用/Skill）已不存在或已软删除则返回 404',
      tags: [DevApiTagsMap.reverseInvokeSandbox],
      requestParams: {
        header: SandboxProxyHeaderSchema
      },
      requestBody: {
        content: {
          'application/json': {
            schema: SandboxKeepaliveBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功刷新沙盒会话活跃时间'
        }
      }
    }
  },

  '/core/ai/sandbox/verifyTicket': {
    get: {
      'x-required-parameter-alternatives': [
        [{ in: 'query', name: 'ticket' }],
        [{ in: 'header', name: 'x-sandbox-preview-session' }]
      ],
      summary: '校验沙盒访问凭证',
      description:
        '仅供 agent-sandbox-proxy 内部调用。ticket 查询参数与 x-sandbox-preview-session 请求头二选一，并且必须携带 x-proxy-token。仅当 Preview session 确认无效/过期，或所指向来源（应用/Skill）已不存在/软删除且已配置合法 site.publicUrl 时，错误响应会附带 x-preview-error-url 响应头供代理引导浏览器跳转；有效会话遇到沙盒/端点故障时不附带该头。',
      tags: [DevApiTagsMap.reverseInvokeSandbox],
      requestParams: {
        query: SandboxVerifyTicketQuerySchema,
        header: SandboxVerifyTicketHeaderSchema
      },
      responses: {
        200: {
          description: '成功返回沙盒连接信息和 WebSocket 限制',
          content: {
            'application/json': {
              schema: SandboxVerifyTicketResponseSchema
            }
          }
        }
      }
    }
  },

  ...createExportPaths({
    path: exportPaths.sandbox,
    summary: '导出沙盒目录',
    description: '校验会话及目录后申请 ZIP 下载凭证',
    tags: [DevApiTagsMap.sandbox],
    body: SandboxDownloadBodyRawSchema,
    zip: true
  }),
  '/core/ai/sandbox/download': {
    post: {
      summary: '下载沙盒单文件',
      description: '下载当前 Chat Session 中的指定文件（目录请使用导出接口）',
      tags: [DevApiTagsMap.sandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: SandboxDownloadBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          content: {
            'application/octet-stream': {
              schema: SandboxDownloadResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/sandbox/upload': {
    post: {
      summary: '上传文件到沙盒',
      description:
        '将原始二进制请求流直接写入当前 Chat Session 路径，不在 FastGPT 节点生成临时文件',
      tags: [DevApiTagsMap.sandbox],
      parameters: createChatTargetQueryParameters(SandboxUploadQueryRawSchema),
      requestBody: {
        content: {
          'application/octet-stream': {
            schema: SandboxUploadFileSchema
          }
        }
      },
      responses: {
        200: {
          description: '上传结果',
          content: {
            'application/json': {
              schema: SandboxUploadResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/sandbox/getHtmlPreviewLink': {
    post: {
      summary: '获取 HTML 文件预览链接',
      description:
        '校验文件后签发短期只读链接，由 agent-proxy 直接转发 sandbox workspace 内容，不复制到对象存储',
      tags: [DevApiTagsMap.sandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: SandboxGetHtmlPreviewLinkBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: 'HTML 预览链接',
          content: {
            'application/json': {
              schema: SandboxGetHtmlPreviewLinkResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/sandbox/extractZip': {
    post: {
      summary: '解压沙盒工作区内的 .zip 文件',
      description:
        '鉴权后通过 OpenSandbox execd 在当前会话目录下将指定 .zip 文件解压到不冲突同名目录',
      tags: [DevApiTagsMap.sandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: SandboxExtractZipBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '解压后的目标目录路径',
          content: {
            'application/json': {
              schema: SandboxExtractZipResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/sandbox/checkExist': {
    post: {
      summary: '检查沙盒是否存在',
      description: '根据 Chat 目标和有效用户检查对应的用户级沙盒实例是否存在',
      tags: [DevApiTagsMap.sandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: SandboxCheckExistBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '返回沙盒是否存在',
          content: {
            'application/json': {
              schema: SandboxCheckExistResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/sandbox/getTicket': {
    post: {
      summary: '获取沙盒 WebSocket 临时凭证',
      description: '鉴权并返回包含短期 ticket 的完整 WebSocket 地址、文件大小限制和当前会话目录',
      tags: [DevApiTagsMap.sandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: SandboxGetTicketBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '返回沙盒 WebSocket 连接地址、文件大小限制和运行时目录',
          content: {
            'application/json': {
              schema: SandboxGetTicketResponseSchema
            }
          }
        }
      }
    }
  }
};
