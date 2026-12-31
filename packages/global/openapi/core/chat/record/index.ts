import { createChatTargetQueryParameters } from '../api';
import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import {
  GetResDataQueryRawSchema,
  GetResDataResponseSchema,
  GetResDataSkeletonQueryRawSchema,
  GetResDataSkeletonResponseSchema,
  GetResDataNodeQueryRawSchema,
  GetResDataNodeResponseSchema,
  DeleteChatRecordBodyRawSchema,
  GetQuoteBodyRawSchema,
  GetQuoteResponseSchema,
  GetCollectionQuoteBodyRawSchema,
  GetCollectionQuoteResSchema,
  GetExternalQuoteSourceBodyRawSchema,
  GetExternalQuoteSourceResponseSchema,
  GetExternalQuoteChunksBodyRawSchema,
  GetExternalQuoteChunksResponseSchema,
  GetCollectionMediaTimelineBodyRawSchema,
  GetPaginationRecordsBodyRawSchema,
  GetPaginationRecordsResponseSchema,
  GetRecordsV2BodyRawSchema,
  GetRecordsV2ResponseSchema,
  GetChatSpeechBodySchema,
  AudioTranscriptionsFormRawSchema,
  GetSubAgentItemsQueryRawSchema,
  GetSubAgentItemsResponseSchema
} from './api';
import { GetDatasetDataMediaTimelineResponseSchema } from '../../dataset/data/api';

const lazyResDataOp = (
  query: Parameters<typeof createChatTargetQueryParameters>[0],
  spec: {
    summary: string;
    description: string;
    schema: typeof GetResDataSkeletonResponseSchema | typeof GetResDataNodeResponseSchema;
  }
) => ({
  get: {
    summary: spec.summary,
    description: spec.description,
    tags: [DevApiTagsMap.chatRecord],
    parameters: createChatTargetQueryParameters(query),
    responses: {
      200: { description: spec.summary, content: { 'application/json': { schema: spec.schema } } }
    }
  }
});

export const ChatRecordPath: OpenAPIPath = {
  '/core/chat/record/getPaginationRecords': {
    post: {
      summary: '分页获取对话',
      description: '分页获取指定会话的对话，支持多种鉴权模式',
      tags: [DevApiTagsMap.chatRecord, SystemOpenApiTagMap.chat],
      'x-fastgpt-sdk': {
        resource: 'chat.records',
        method: 'list'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetPaginationRecordsBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回对话',
          content: {
            'application/json': {
              schema: GetPaginationRecordsResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/getRecords_v2': {
    post: {
      summary: '根据锚点获取对话',
      description:
        '默认读取最新消息，按时间正序返回。prevId、nextId、initialId 三选一，也可均不传；角色由方向确定，prevId 定位 Human，nextId 和 initialId 定位 AI。将 prevCursor/nextCursor 直接传入 prevId/nextId；无对应方向的下一页时为 null。为补齐轮次边界，返回条数可能略超 pageSize。支持多种鉴权模式。',
      tags: [DevApiTagsMap.chatRecord, SystemOpenApiTagMap.chat],
      'x-fastgpt-sdk': {
        resource: 'chat.records',
        method: 'listByAnchor'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetRecordsV2BodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回对话',
          content: {
            'application/json': {
              schema: GetRecordsV2ResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/chat/record/getResData': {
    get: {
      summary: '获取对话响应详细数据',
      description: '根据 dataId 获取对话中某条 AI 回复的详细响应数据',
      tags: [DevApiTagsMap.chatRecord, SystemOpenApiTagMap.chat],
      'x-fastgpt-sdk': {
        resource: 'chat.records',
        method: 'getResponseData'
      },
      parameters: createChatTargetQueryParameters(GetResDataQueryRawSchema),
      responses: {
        200: {
          description: '成功返回响应数据',
          content: {
            'application/json': {
              schema: GetResDataResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/getResDataSkeleton': lazyResDataOp(GetResDataSkeletonQueryRawSchema, {
    summary: '获取对话响应轻量骨架树',
    description: '0-S3 读取 AI 回复的工作流节点骨架树；可选同程仅水合顶层 pluginOutput 节点',
    schema: GetResDataSkeletonResponseSchema
  }),
  '/core/chat/record/getResDataNode': lazyResDataOp(GetResDataNodeQueryRawSchema, {
    summary: '按需水合单个逻辑节点响应详情',
    description: '按逻辑节点身份 (nodeResponseId, parentId?) 仅回读对应有效 S3 对象并返回详情',
    schema: GetResDataNodeResponseSchema
  }),

  '/core/chat/record/getQuote': {
    post: {
      summary: '获取对话引用数据',
      description: '获取指定对话消息的数据集引用列表，需要对话访问权限',
      tags: [DevApiTagsMap.chatRecord, SystemOpenApiTagMap.chat],
      'x-fastgpt-sdk': {
        resource: 'chat.records',
        method: 'getQuotes'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetQuoteBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回引用数据列表',
          content: {
            'application/json': {
              schema: GetQuoteResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/getCollectionQuote': {
    post: {
      summary: '获取集合分页引用数据',
      description: '以链式分页方式获取指定集合的引用数据，支持前后翻页，需要对话访问权限',
      tags: [DevApiTagsMap.chatRecord, SystemOpenApiTagMap.chat],
      'x-fastgpt-sdk': {
        resource: 'chat.records',
        method: 'getCollectionQuotes'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetCollectionQuoteBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回分页引用数据',
          content: {
            'application/json': {
              schema: GetCollectionQuoteResSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/getExternalQuoteSource': {
    post: {
      summary: '按需获取外部知识库引用原文',
      description:
        '校验对话权限、全文展示开关及消息实际引用白名单后，由服务端解密凭证并调用外部知识库插件 getDocument 返回原文分块、纯文本或安全外链',
      tags: [DevApiTagsMap.chatRecord],
      requestBody: {
        content: {
          'application/json': {
            schema: GetExternalQuoteSourceBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回外部知识库原文内容',
          content: {
            'application/json': {
              schema: GetExternalQuoteSourceResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/getExternalQuoteChunks': {
    post: {
      summary: '按需透传获取外部知识库分块正文',
      description:
        '校验对话权限及消息引用白名单后，直接透传外部知识库插件 getChunks 批量返回分块正文（无服务端缓存）',
      tags: [DevApiTagsMap.chatRecord],
      requestBody: {
        content: {
          'application/json': {
            schema: GetExternalQuoteChunksBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回外部知识库分块读取结果',
          content: {
            'application/json': {
              schema: GetExternalQuoteChunksResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/delete': {
    delete: {
      summary: '删除对话',
      description:
        '通过 JSON Body 软删除指定消息，outLinkAuthData 传对象，contentIds 传数组。同事务清空该会话活跃断点，并将剩余末尾可见 AI 消息上未闭环的交互卡片（pending 及 agentAsk / workflowBuilderPreview）定格为 expired。',
      tags: [DevApiTagsMap.chatRecord, SystemOpenApiTagMap.chat],
      'x-fastgpt-sdk': {
        resource: 'chat.records',
        method: 'delete'
      },
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: DeleteChatRecordBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '删除成功'
        }
      }
    }
  },
  '/core/chat/record/getCollectionMediaTimeline': {
    post: {
      summary: '获取对话引用集合轻量音视频时间轴',
      description: '在 showFullText=true 鉴权范围内返回音视频集合的轻量时间轴投影',
      tags: [DevApiTagsMap.chatRecord],
      requestBody: {
        content: {
          'application/json': {
            schema: GetCollectionMediaTimelineBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回轻量音视频时间轴',
          content: {
            'application/json': {
              schema: GetDatasetDataMediaTimelineResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/record/getSpeech': {
    post: {
      summary: '获取语音合成',
      description: '将文本转换为语音，返回二进制音频数据流',
      tags: [DevApiTagsMap.chatRecord],
      requestBody: {
        content: {
          'application/json': {
            schema: GetChatSpeechBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回二进制音频数据流'
        }
      }
    }
  },
  '/core/chat/subagent/items': {
    get: {
      summary: '获取子 Agent 执行步骤记录',
      description: '按根会话权限懒加载指定子 Agent 单轮执行步骤',
      tags: [DevApiTagsMap.chatRecord],
      parameters: createChatTargetQueryParameters(GetSubAgentItemsQueryRawSchema),
      responses: {
        200: {
          description: '成功返回子 Agent 执行步骤列表',
          content: {
            'application/json': {
              schema: GetSubAgentItemsResponseSchema
            }
          }
        }
      }
    }
  },
  '/v1/audio/transcriptions': {
    post: {
      summary: '语音转文字',
      description:
        '将 multipart/form-data 表单中的音频文件转换为文本。file 为音频文件，data 为 JSON 序列化后的对话鉴权参数。',
      tags: [DevApiTagsMap.chatRecord],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: AudioTranscriptionsFormRawSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功返回识别文本'
        }
      }
    }
  }
};
