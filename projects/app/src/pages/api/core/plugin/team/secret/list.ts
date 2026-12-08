import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import {
  ListPluginToolSecretsQuerySchema,
  ListPluginToolSecretsResponseSchema,
  type ListPluginToolSecretsQueryType,
  type ListPluginToolSecretsResponseType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { TeamManagePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getAppDraftWorkflow } from '@fastgpt/service/core/app/version/controller';
import { MongoChatSetting } from '@fastgpt/service/core/chat/setting/schema';
import {
  hasTeamSecretBindingInNodes,
  hasTeamSecretBindingInSelectedTools
} from '@fastgpt/service/core/plugin/secret/nodeGuard';
import { listPluginToolSecrets } from '@fastgpt/service/core/plugin/secret/orchestration';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';

async function handler(
  req: ApiRequestProps<Record<string, never>, ListPluginToolSecretsQueryType>
): Promise<ListPluginToolSecretsResponseType> {
  const {
    query: { toolId, source, version, selectedSecretId, appId }
  } = parseApiInput({
    req,
    querySchema: ListPluginToolSecretsQuerySchema
  });

  const { teamId, tmbId } = await authCert({ req, authToken: true });

  const canInspectSelectedSecret = selectedSecretId
    ? async ({
        secretId,
        pluginId,
        source: normalizedSource
      }: {
        secretId: string;
        pluginId: string;
        source: string;
      }) => {
        try {
          if (appId) {
            const { app } = await authApp({
              req,
              authToken: true,
              appId,
              per: ReadPermissionVal
            });
            if (String(app.teamId) !== teamId) return false;

            const draftWorkflow = await getAppDraftWorkflow(app._id, app);
            return hasTeamSecretBindingInNodes({
              nodes: draftWorkflow.nodes,
              secretId,
              pluginId,
              source: normalizedSource
            });
          }

          // 无 appId 时（如团队对话首页工具配置）：仅团队管理员可查看已在团队 ChatSetting 中绑定的他人私有密钥脱敏态
          await authUserPer({ req, authToken: true, per: TeamManagePermissionVal });
          const chatSetting = await MongoChatSetting.findOne({ teamId }, 'selectedTools').lean();
          return hasTeamSecretBindingInSelectedTools({
            tools: chatSetting?.selectedTools,
            secretId,
            pluginId,
            source: normalizedSource
          });
        } catch {
          return false;
        }
      }
    : undefined;

  const result = await listPluginToolSecrets({
    teamId,
    tmbId,
    toolId,
    source,
    version,
    selectedSecretId,
    canInspectSelectedSecret
  });

  return ListPluginToolSecretsResponseSchema.parse(result);
}

export default NextAPI(handler);
