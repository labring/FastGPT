import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { AppTypeEnum, McpPublishAppTypes } from '@fastgpt/global/core/app/constants';
import { validateToolInputValue } from '@fastgpt/global/core/app/tool/runtime';
import { getWorkflowToolInputsFromStoreNodes } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import type { AppEntityType } from '@fastgpt/global/core/app/type';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import type { McpAuthProxyType } from '@fastgpt/global/openapi/support/mcpServer/api';
import type { OutLinkMcpToolCallBodyType } from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { McpOutLinkAppSchema } from '@fastgpt/global/support/outLink/type';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import {
  LimitTypeEnum,
  assertTeamFrequencyLimit
} from '@fastgpt/service/common/api/frequencyLimit';
import { profileStage, setProfileMeta } from '@fastgpt/service/common/profiling';
import { isProVersion } from '@fastgpt/service/common/system/constants';
import { authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';
import { addOutLinkUsage } from '@fastgpt/service/support/outLink/tools';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { loadOutlinkProviderConfig } from '@fastgpt/service/support/permission/publish/authLink';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { resolveMcpEffectiveTmbId } from '../../mcp/auth';
import {
  assertMcpTeamUsable,
  getMcpAppVersion,
  nodeInputs2McpInputSchema,
  runMcpApp,
  workflow2InputSchema
} from '../../mcp/utils';

const getInputSchema = ({
  app,
  version
}: {
  app: AppEntityType;
  version: Awaited<ReturnType<typeof getMcpAppVersion>>;
}): Tool['inputSchema'] => {
  const schema =
    app.type === AppTypeEnum.workflowTool
      ? nodeInputs2McpInputSchema(getWorkflowToolInputsFromStoreNodes(version.nodes))
      : workflow2InputSchema(version.chatConfig);

  return { ...schema, additionalProperties: false };
};

const assertOutLinkApp = (app: AppEntityType | null, teamId: string): AppEntityType => {
  if (!app || String(app.teamId) !== teamId || !McpPublishAppTypes.includes(app.type)) {
    throw OutLinkErrEnum.linkUnInvalid;
  }
  return app;
};

const loadMcpOutLink = async (shareId: string) => {
  const outLink = await profileStage({ event: 'outLinkMcp.read' }, () =>
    loadOutlinkProviderConfig({
      shareId,
      channel: PublishChannelEnum.mcp,
      appSchema: McpOutLinkAppSchema
    })
  );

  await profileStage({ event: 'team.check' }, () =>
    assertMcpTeamUsable({
      teamId: String(outLink.teamId),
      tmbId: String(outLink.tmbId)
    })
  );
  return outLink;
};

/** 读取单应用已发布版本的工具契约。 */
export const getOutLinkMcpTools = async (shareId: string): Promise<Tool[]> => {
  const outLink = await loadMcpOutLink(shareId);
  const teamId = String(outLink.teamId);
  const app = assertOutLinkApp(
    await profileStage({ event: 'app.read' }, () =>
      injectRepo(AppRepoToken).findActiveById({ id: String(outLink.appId), teamId })
    ),
    teamId
  );
  const version = await getMcpAppVersion(app);

  return [
    {
      name: outLink.app.toolName,
      description: outLink.app.description,
      inputSchema: getInputSchema({ app, version })
    }
  ];
};

/** 每次校验有效运行成员的应用权限，再按正式版本执行和累计渠道用量。 */
export const callOutLinkMcpTool = async ({
  shareId,
  toolName,
  inputs,
  authProxy
}: OutLinkMcpToolCallBodyType & { authProxy?: McpAuthProxyType }): Promise<string> => {
  const outLink = await loadMcpOutLink(shareId);

  if (toolName !== outLink.app.toolName) throw CommonErrEnum.missingParams;
  setProfileMeta({ toolName: outLink.app.toolName });

  const teamId = String(outLink.teamId);
  const appId = String(outLink.appId);
  const effectiveTmbId = await profileStage({ event: 'identity.resolve' }, () =>
    resolveMcpEffectiveTmbId({
      mcp: { teamId, tmbId: String(outLink.tmbId), authProxy: outLink.app.authProxy === true },
      authProxy
    })
  );
  const { app: authorizedApp } = await profileStage({ event: 'app.auth', params: { appId } }, () =>
    authAppByTmbId({ tmbId: effectiveTmbId, appId, per: ReadPermissionVal })
  );
  const app = assertOutLinkApp(authorizedApp, teamId);
  const version = await getMcpAppVersion(app);
  const { success } = validateToolInputValue({
    schema: getInputSchema({ app, version }),
    value: inputs
  });
  if (!success) throw CommonErrEnum.invalidParams;

  // 校验权限和参数后再消耗限流额度。单应用 MCP 只支持发布链接级限额。
  if (isProVersion() && outLink.limit) {
    const { hookUrl: _ignoredHookUrl, ...limit } = outLink.limit;
    await profileStage({ event: 'outLink.limit' }, () =>
      authOutLinkLimit({
        outLink: { ...outLink, app: undefined, limit },
        outLinkUid: String(outLink._id),
        question: ''
      })
    );
  }

  await profileStage({ event: 'team.frequency' }, () =>
    assertTeamFrequencyLimit({ teamId, type: LimitTypeEnum.chat })
  );

  const { text, workflowFailed, totalPoints } = await runMcpApp({
    app,
    version,
    inputs,
    effectiveTmbId,
    publishSource: { type: ChatSourceEnum.mcpPublish, id: String(outLink._id) },
    sourceName: outLink.name,
    isAuthProxy: Boolean(authProxy)
  });
  if (totalPoints !== undefined) {
    await addOutLinkUsage({ shareId: outLink.shareId, totalPoints });
  }
  if (workflowFailed) throw OutLinkErrEnum.mcpWorkflowFailed;
  return text;
};
