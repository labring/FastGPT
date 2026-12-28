import { createChatTargetQueryParameters } from '../api';
import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import {
  GetHistoriesBodyRawSchema,
  GetHistoriesResponseSchema,
  GetHistoryStatusBodyRawSchema,
  GetHistoryStatusResponseSchema,
  MarkChatReadBodyRawSchema,
  UpdateHistoryBodyRawSchema,
  ChatBatchDeleteBodyRawSchema,
  DelChatHistoryRawSchema,
  ClearChatHistoriesRawSchema
} from './api';

export const ChatHistoryPath: OpenAPIPath = {
  '/core/chat/history/getHistories': {
    post: {
      summary: '获取会话列表',
      description: '分页获取会话列表',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'list'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetHistoriesBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取会话列表',
          content: {
            'application/json': {
              schema: GetHistoriesResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/history/getHistoryStatus': {
    post: {
      summary: '批量获取会话状态（生成中/已读）',
      description:
        '按 chatId 批量读取 Redis lease 运行状态，并返回 hasBeenRead、updateTime，用于侧栏轻量轮询同步。读取异常时返回错误，调用方保留上次状态并稍后重试。',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'getStatus'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetHistoryStatusBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功',
          content: {
            'application/json': {
              schema: GetHistoryStatusResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/history/markRead': {
    post: {
      summary: '标记会话已读',
      description:
        '用户在本页看完回复后调用，同步 Mongo hasBeenRead。App 来源要求应用读取权限，其他来源保留资源写权限；同时校验对应来源的会话访问范围。',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'markRead'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: MarkChatReadBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功'
        }
      }
    }
  },
  '/core/chat/history/updateHistory': {
    put: {
      summary: '修改会话',
      description: '修改会话的标题、自定义标题或置顶状态',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'update'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateHistoryBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功修改会话'
        }
      }
    }
  },
  '/core/chat/history/delHistory': {
    delete: {
      summary: '删除单个会话',
      description: '软删除指定的单个会话，不会物理删除',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'delete'
      },
      parameters: createChatTargetQueryParameters(DelChatHistoryRawSchema),
      responses: {
        200: {
          description: '成功删除会话'
        }
      }
    }
  },
  '/core/chat/history/clearHistories': {
    delete: {
      summary: '清空会话',
      description: '清空所有会话（软删除）',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'clear'
      },
      parameters: createChatTargetQueryParameters(ClearChatHistoriesRawSchema),
      responses: {
        200: {
          description: '成功清空会话'
        }
      }
    }
  },
  '/core/chat/history/batchDelete': {
    post: {
      summary: '批量删除会话',
      description:
        '物理删除选中的会话及其消息、响应和会话文件。应用 Key 可跨使用者管理绑定应用的会话，无需日志权限。个人密钥与登录成员批量删除普通应用会话仍需日志查看权限。',
      tags: [DevApiTagsMap.chatHistory, SystemOpenApiTagMap.chatHistory],
      'x-fastgpt-sdk': {
        resource: 'chat.histories',
        method: 'batchDelete'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: ChatBatchDeleteBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功删除会话'
        }
      }
    }
  }
};
