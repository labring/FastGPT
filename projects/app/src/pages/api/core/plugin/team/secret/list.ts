import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { UserError } from '@fastgpt/global/common/error/utils';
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
import { getChatSettingSelectedTools } from '@fastgpt/service/core/chat/setting/service';
import {
  findTeamSecretBindingInNodes,
  findTeamSecretBindingInSelectedTools
} from '@fastgpt/service/core/plugin/secret/nodeGuard';
import { listPluginToolSecrets } from '@fastgpt/service/core/plugin/secret/orchestration';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';

const isExpectedAuthDenial = (error: unknown): boolean =>
  error === AppErrEnum.unExist ||
  error === AppErrEnum.unAuthApp ||
  error === TeamErrEnum.unAuthTeam ||
  error === ERROR_ENUM.unAuthorization ||
  error instanceof UserError;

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
        if (appId) {
          let app: Awaited<ReturnType<typeof authApp>>['app'];
          try {
            ({ app } = await authApp({
              req,
              authToken: true,
              appId,
              per: ReadPermissionVal
            }));
          } catch (error) {
            if (isExpectedAuthDenial(error)) return { allowed: false };
            throw error;
          }
          if (String(app.teamId) !== teamId) return { allowed: false };

          const draftWorkflow = await getAppDraftWorkflow(app._id, app);
          const binding = findTeamSecretBindingInNodes({
            nodes: draftWorkflow.nodes,
            secretId,
            pluginId,
            source: normalizedSource
          });
          if (!binding) return { allowed: false };
          return {
            allowed: true,
            boundByTmbId: binding.boundByTmbId ?? String(app.tmbId)
          };
        }

        // 无 appId 时（如团队对话首页工具配置）：仅团队管理员可查看已在团队 ChatSetting 中绑定的他人私有密钥脱敏态
        try {
          await authUserPer({ req, authToken: true, per: TeamManagePermissionVal });
        } catch (error) {
          if (isExpectedAuthDenial(error)) return { allowed: false };
          throw error;
        }
        const selectedTools = await getChatSettingSelectedTools({ teamId });
        const binding = findTeamSecretBindingInSelectedTools({
          tools: selectedTools,
          secretId,
          pluginId,
          source: normalizedSource
        });
        if (!binding) return { allowed: false };
        return {
          allowed: true,
          ...(binding.boundByTmbId ? { boundByTmbId: binding.boundByTmbId } : {})
        };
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
