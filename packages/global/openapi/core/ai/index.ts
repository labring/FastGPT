import { createChatTargetQueryParameters } from '../chat/api';
import type { OpenAPIPath } from '../../type';
import { ERROR_ENUM, ERROR_RESPONSE } from '../../../common/error/errorCode';
import { DevApiTagsMap } from '../../tag';
import {
  GetLLMRequestRecordParamsSchema,
  LLMRequestRecordSchema,
  OptimizePromptBodySchema,
  OptimizePromptResponseSchema,
  ResumeStreamParamsRawSchema,
  StreamNoNeedToBeResumeSchema
} from './api';
import { SandboxPath } from './sandbox';
import { AgentPath } from './agent';
import { z } from 'zod';
import { getErrorResponse } from '../../type';
import { AIModelPath } from './model';

export const AIPath: OpenAPIPath = {
  ...SandboxPath,
  ...AgentPath,
  ...AIModelPath,

  '/core/ai/optimizePrompt': {
    post: {
      summary: '优化 Prompt',
      description: '根据优化要求调用指定模型，以 SSE 流式返回结构化的优化结果',
      tags: [DevApiTagsMap.aiAuxiliary],
      requestBody: {
        content: {
          'application/json': {
            schema: OptimizePromptBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '返回 Prompt 优化结果事件流',
          content: {
            'text/event-stream': {
              schema: OptimizePromptResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/record/getRecord': {
    get: {
      summary: '获取 LLM 请求追踪记录',
      description:
        '根据 requestId 查询 LLM 请求的详细信息，包括请求体和响应内容。每位团队成员每秒最多查询 5 次。',
      tags: [DevApiTagsMap.aiCommon],
      requestParams: {
        query: GetLLMRequestRecordParamsSchema
      },
      responses: {
        200: {
          description: '成功返回 LLM 请求记录',
          content: {
            'application/json': {
              schema: LLMRequestRecordSchema
            }
          }
        },
        429: {
          description: '当前团队成员查询过于频繁',
          content: {
            'application/json': {
              schema: getErrorResponse(ERROR_RESPONSE[ERROR_ENUM.tooManyRequest])
            }
          }
        }
      }
    }
  },

  '/core/chat/resume': {
    get: {
      summary: '恢复流式响应',
      description:
        '与 /v2/chat/completions 配套；GET query 传 appId、skillId 或 outLinkAuthData（三选一）以及 chatId。已完成对话可返回 JSON；若对话仍在生成中，则必须请求 SSE，否则返回 406。',
      tags: [DevApiTagsMap.chatController],
      parameters: createChatTargetQueryParameters(ResumeStreamParamsRawSchema),
      responses: {
        200: {
          description: '成功恢复流式响应，如果不需要恢复，则返回终态事件',
          content: {
            'text/event-stream': {
              schema: z.string()
            },
            'application/json': {
              schema: StreamNoNeedToBeResumeSchema
            }
          }
        },
        406: {
          description: '对话仍在生成中，但请求未声明接受 SSE',
          content: {
            'application/json': {
              schema: getErrorResponse({
                code: 406,
                message:
                  'This chat is still generating. Retry /api/core/chat/resume with Accept: text/event-stream.'
              })
            }
          }
        }
      }
    }
  }
};
