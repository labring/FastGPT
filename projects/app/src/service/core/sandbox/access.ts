import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getChatPublishSourceType } from '@fastgpt/global/common/chat/publishSource';
import {
  APP_SANDBOX_ENABLED_CHAT_METADATA_KEY,
  SandboxUnavailableReasonEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { isAppSandboxEnabledInNodes } from '@fastgpt/global/common/app/workflow';
import {
  assertSandboxAvailable,
  resolveAppSandboxAvailability,
  type AppSandboxAvailability
} from '@fastgpt/service/core/ai/sandbox/application/availability';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { createAgentSandboxPermissionDeniedError } from '@fastgpt/service/core/ai/sandbox/error';
import {
  getAppLatestVersion,
  getAppDraftWorkflow
} from '@fastgpt/service/core/app/version/controller';
import {
  authSandboxSession,
  type AuthSandboxSessionParams,
  type SandboxSessionAuthResult
} from './auth';

/**
 * 解析已鉴权 Sandbox Session 的产品可用性。
 *
 * App Chat 以根应用自身的沙盒配置为唯一事实源：Chat Test 优先读取本轮落库的调试开关，
 * 旧测试会话回退到草稿节点，其他 App Chat 使用已发布版本。
 * Skill Edit 和辅助调试属于强依赖场景，不返回静默降级原因。
 */
export async function resolveSandboxSessionAvailability(
  session: SandboxSessionAuthResult
): Promise<AppSandboxAvailability> {
  if (session.sourceType !== ChatSourceTypeEnum.app) {
    await assertSandboxAvailable(session.teamId);
    return { available: true };
  }

  if (!getSystemInstanceConfig().subservice.agentSandbox.enabled) {
    return {
      available: false,
      reason: SandboxUnavailableReasonEnum.systemDisabled
    };
  }

  const isChatTest = getChatPublishSourceType(session.chat ?? {}) === ChatSourceEnum.test;
  const chatTestEnabled = session.chat?.metadata?.[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY];
  if (isChatTest && typeof chatTestEnabled === 'boolean') {
    return resolveAppSandboxAvailability({
      appEnabled: chatTestEnabled,
      teamId: session.teamId
    });
  }

  const app = await injectRepo(AppRepoToken).findById({ id: session.sourceId });
  const workflow = isChatTest
    ? await getAppDraftWorkflow(session.sourceId, app ?? undefined)
    : await getAppLatestVersion(session.sourceId, app ?? undefined);
  const appEnabled = isAppSandboxEnabledInNodes(workflow.nodes);

  return resolveAppSandboxAvailability({ appEnabled, teamId: session.teamId });
}

/**
 * 鉴权并断言 Sandbox 文件/runtime API 可以访问目标 Session。
 *
 * 普通 App 的三种产品态关闭统一在创建或连接 Sandbox 前拒绝；Skill Edit 保留强阻断语义。
 */
export type SandboxRuntimeSessionAuthResult = SandboxSessionAuthResult & { uid: string };

export async function authSandboxRuntimeSession(
  authParams: AuthSandboxSessionParams
): Promise<SandboxRuntimeSessionAuthResult> {
  const session = await authSandboxSession(authParams);
  const availability = await resolveSandboxSessionAvailability(session);
  if (!availability.available) {
    throw createAgentSandboxPermissionDeniedError();
  }
  // 仅在进入沙盒实例访问边界时要求可信 UID，避免在系统/应用关闭态掩盖不可用原因。
  if (!session.uid) {
    throw ChatErrEnum.unAuthChat;
  }

  return {
    ...session,
    uid: session.uid
  };
}
