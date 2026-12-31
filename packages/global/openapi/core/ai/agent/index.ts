import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  CreateQuestionGuideBodySchema,
  CreateQuestionGuideResponseSchema,
  CreateQuestionGuideV2BodyRawSchema
} from './api';

export const AgentPath: OpenAPIPath = {
  '/core/ai/agent/createQuestionGuide': {
    post: {
      summary: '创建问题引导',
      description: '按已授权应用生成引导问题并记录使用量。登录用户和团队 API Key 需传 appId。',
      tags: [DevApiTagsMap.aiCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateQuestionGuideBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回推荐的引导问题列表',
          content: {
            'application/json': {
              schema: CreateQuestionGuideResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/ai/agent/v2/createQuestionGuide': {
    post: {
      summary: '创建会话问题引导',
      description: '基于指定会话历史生成推荐问题，支持普通 App、外链和 Skill Edit 调试',
      tags: [DevApiTagsMap.aiCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateQuestionGuideV2BodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回推荐的引导问题列表',
          content: {
            'application/json': {
              schema: CreateQuestionGuideResponseSchema
            }
          }
        }
      }
    }
  }
};
