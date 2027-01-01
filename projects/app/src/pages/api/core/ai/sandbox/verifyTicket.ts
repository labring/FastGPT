import { ChatIdSchema, ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { NextApiResponse } from 'next';
import { getLinkErrorPageUrl, PREVIEW_ERROR_URL_HEADER } from '@/service/common/linkError';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import { getAuthenticatedIdeAgentEndpoint } from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import { getSandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import {
  ApiRequestInputParseError,
  parseApiInput
} from '@fastgpt/service/common/zod/requestParseError';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { authAgentSandboxProxy } from '@/service/core/sandbox/auth';
import {
  SandboxChannelSchema,
  SandboxTicketPermissionSchema,
  SandboxVerifyTicketQuerySchema,
  SandboxVerifyTicketResponseSchema,
  type SandboxVerifyTicketQuery,
  type SandboxVerifyTicketResponse
} from '@fastgpt/global/openapi/core/ai/sandbox/api';
import {
  SANDBOX_WS_MAX_MESSAGE_BYTES,
  SANDBOX_WS_MAX_FRAME_BYTES
} from '@fastgpt/service/core/ai/sandbox/constants';
import {
  SANDBOX_IDE_AGENT_HTTP_PORT,
  SANDBOX_IDE_AGENT_WS_PORT
} from '@fastgpt/global/core/ai/sandbox/constants';
import {
  isSandboxPreviewSessionInvalidError,
  resolveSandboxPreviewSession
} from '@fastgpt/service/core/ai/sandbox/application/preview';
import { isSandboxSourceMissingError } from '@fastgpt/service/core/ai/sandbox/application/sourceGuard';

const SANDBOX_PREVIEW_SESSION_HEADER = 'x-sandbox-preview-session';

const SandboxPreviewSessionHeaderSchema = z.string().trim().min(1);
const SandboxRequiredTicketQuerySchema = SandboxVerifyTicketQuerySchema.extend({
  ticket: z.string().min(1)
});

const SandboxTicketClaimsSchema = z.object({
  userId: z.string(),
  chatId: ChatIdSchema,
  teamId: z.string(),
  channel: SandboxChannelSchema,
  permission: SandboxTicketPermissionSchema,
  sourceType: ChatSourceTypeSchema,
  sourceId: z.string()
});

/**
 * 校验 WebSocket ticket 或 Preview session，并返回 IDE Agent 的代理连接地址及上游数据面鉴权头。
 */
async function handler(
  req: ApiRequestProps<Record<string, never>, SandboxVerifyTicketQuery>,
  res?: NextApiResponse
): Promise<SandboxVerifyTicketResponse> {
  const secret = authAgentSandboxProxy(req);

  const attachPreviewErrorUrlHeader = () => {
    if (!res) return;
    const errorUrl = getLinkErrorPageUrl(true);
    if (errorUrl) {
      res.setHeader(PREVIEW_ERROR_URL_HEADER, errorUrl);
    }
  };

  const resolveVerifyTicketTarget = async () => {
    const headerPreviewSession = req.headers[SANDBOX_PREVIEW_SESSION_HEADER];
    if (headerPreviewSession !== undefined) {
      const { forceRefresh } = parseApiInput({
        req,
        querySchema: SandboxVerifyTicketQuerySchema
      }).query;
      // 显式传入空值或多值 preview session 请求头时按 header 入参错误处理（400）
      const parsedPreviewSession =
        SandboxPreviewSessionHeaderSchema.safeParse(headerPreviewSession);
      if (!parsedPreviewSession.success) {
        throw new ApiRequestInputParseError(parsedPreviewSession.error, { inputSource: 'header' });
      }

      try {
        return {
          targetType: 'preview' as const,
          sandboxQuery: await resolveSandboxPreviewSession(parsedPreviewSession.data),
          ideAgentPort: SANDBOX_IDE_AGENT_HTTP_PORT,
          forceRefresh
        };
      } catch (error) {
        // 仅在确认 preview session 无效/过期时附带错误页跳转头并映射为 401，
        // 避免将正常过期打成 500 System unexpected error；Redis/沙盒故障继续按 500 告警。
        if (isSandboxPreviewSessionInvalidError(error)) {
          attachPreviewErrorUrlHeader();
          throw new ApiHttpError(401, error.message);
        }
        throw error;
      }
    }

    const { ticket, forceRefresh } = parseApiInput({
      req,
      querySchema: SandboxRequiredTicketQuerySchema
    }).query;

    try {
      const { sourceType, sourceId, userId, chatId } = SandboxTicketClaimsSchema.parse(
        jwt.verify(ticket, secret, { algorithms: ['HS256'] })
      );
      return {
        targetType: 'ticket' as const,
        sandboxQuery: buildSandboxClientQueryFromChatSource({
          sourceType,
          sourceId,
          userId,
          chatId
        }),
        ideAgentPort: SANDBOX_IDE_AGENT_WS_PORT,
        forceRefresh
      };
    } catch {
      throw new ApiHttpError(401, 'Invalid ticket signature');
    }
  };

  const authContext = await resolveVerifyTicketTarget();

  const endpoint = await (async () => {
    try {
      const sandbox = await getSandboxClient(authContext.sandboxQuery);

      return await sandbox.runWithRecovery(() =>
        getAuthenticatedIdeAgentEndpoint({
          sandbox: sandbox.opensandbox,
          port: authContext.ideAgentPort,
          forceRefreshPassword: authContext.forceRefresh === 'true'
        })
      );
    } catch (error) {
      // 来源 App/Skill 已被软删除或不存在属于可预期的生命周期终止状态，映射为 404 避免误报 500；
      // 预览会话同步附带统一错误页跳转头，其余 Redis/容器/端点故障继续按 500 告警。
      if (isSandboxSourceMissingError(error)) {
        if (authContext.targetType === 'preview') {
          attachPreviewErrorUrlHeader();
        }
        throw new ApiHttpError(404, error.message);
      }
      throw error;
    }
  })();

  return SandboxVerifyTicketResponseSchema.parse({
    sandbox_url: endpoint.url,
    upstream_headers: endpoint.headers,
    ws_limits: {
      max_message_bytes: SANDBOX_WS_MAX_MESSAGE_BYTES,
      max_frame_bytes: SANDBOX_WS_MAX_FRAME_BYTES
    }
  });
}

export default NextAPI(handler);
