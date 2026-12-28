import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  CancelChatInterruptBodyRawSchema,
  CancelChatInterruptResponseSchema,
  SubmitChatInterruptBodyRawSchema,
  SubmitChatInterruptResponseSchema
} from './api';

export const ChatInterruptPath: OpenAPIPath = {
  '/core/chat/interrupt/submit': {
    post: {
      summary: '提交工作流交互中断答卷',
      description:
        '按 interruptId 提交单张或多张并行交互卡片答卷；活跃运行态走原地热唤醒返回 existing，静止态入队冷恢复返回 attach。',
      tags: [DevApiTagsMap.chatController],
      requestBody: {
        content: {
          'application/json': {
            schema: SubmitChatInterruptBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功受理交互答卷并返回流消费模式',
          content: {
            'application/json': {
              schema: SubmitChatInterruptResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/chat/interrupt/cancel': {
    post: {
      summary: '放弃当前会话未决交互',
      description:
        '清理当前会话未决的 chat_checkpoints 断点，将对应 pending 交互卡片置为 expired；若会话仍在生成中同步触发停止。',
      tags: [DevApiTagsMap.chatController],
      requestBody: {
        content: {
          'application/json': {
            schema: CancelChatInterruptBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功取消未决交互',
          content: {
            'application/json': {
              schema: CancelChatInterruptResponseSchema
            }
          }
        }
      }
    }
  }
};
