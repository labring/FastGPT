import { authSandboxRuntimeSession, type SandboxRuntimeSessionAuthResult } from './access';
import type { AuthSandboxSessionParams } from './auth';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { buildSandboxClientQueryFromChatSource } from '@fastgpt/service/core/ai/sandbox/interface/runtime';
import {
  getSandboxClient,
  type SandboxClient
} from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { getSandboxStaticRuntimePaths } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile';
import {
  getSandboxRuntimePaths,
  resolveSandboxRuntimePath
} from '@fastgpt/service/core/ai/sandbox/utils';

/**
 * 在唤醒或连接远端沙盒容器之前，基于静态运行目录前置校验请求路径，
 * 阻止越界或绝对路径触发冷归档容器唤醒，并统一以 HTTP 400 拒绝。
 */
export function assertAuthorizedSandboxRequestPath({
  sourceType,
  chatId,
  path
}: {
  sourceType: ChatSourceTypeEnum;
  chatId: string;
  path: string;
}): string {
  if (path.includes('\\') || path.includes('\0')) {
    throw new ApiHttpError(400, 'Invalid sandbox path');
  }
  const runtimePaths = getSandboxRuntimePaths({
    sourceType,
    workDirectory: getSandboxStaticRuntimePaths().workDirectory,
    chatId
  });
  try {
    return resolveSandboxRuntimePath({
      path,
      runtimePaths,
      options: {
        allowAbsolutePath: sourceType !== ChatSourceTypeEnum.app,
        allowOutsideWorkspace: false
      }
    });
  } catch (error) {
    throw new ApiHttpError(400, error instanceof Error ? error.message : 'Invalid sandbox path');
  }
}

/**
 * 统一完成 Sandbox Session 鉴权、产品可用性校验，并返回目标沙盒客户端与解析后的查询上下文。
 */
export async function getAuthorizedSandboxClient(authParams: AuthSandboxSessionParams): Promise<{
  session: SandboxRuntimeSessionAuthResult;
  sandboxQuery: ReturnType<typeof buildSandboxClientQueryFromChatSource>;
  sandbox: SandboxClient;
}> {
  const session = await authSandboxRuntimeSession(authParams);
  const sandboxQuery = buildSandboxClientQueryFromChatSource({
    sourceType: session.sourceType,
    sourceId: session.sourceId,
    userId: session.uid,
    chatId: authParams.chatId
  });
  const sandbox = await getSandboxClient(sandboxQuery);

  return { session, sandboxQuery, sandbox };
}
