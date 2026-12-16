import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import {
  isDebugToolSource,
  isTeamPluginSource,
  splitCombineToolId,
  splitToolsetToolPluginId
} from '@fastgpt/global/core/app/tool/utils';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import {
  GetToolPathQuerySchema,
  GetToolPathResponseSchema,
  type GetToolPathQueryType,
  type GetToolPathResponseType
} from '@fastgpt/global/openapi/core/app/tool/api';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import {
  assertDebugToolSourceAccess,
  assertTeamPluginSourceAccess,
  getRawPluginIdFromSystemToolId
} from '@fastgpt/service/core/plugin/teamPluginPolicy';

export type pathQuery = GetToolPathQueryType;

export type pathBody = Record<string, never>;

export type pathResponse = GetToolPathResponseType;

export async function handler(req: ApiRequestProps<pathBody, pathQuery>): Promise<pathResponse> {
  const {
    query: { sourceId: pluginId, source, type = 'current' }
  } = parseApiInput({
    req,
    querySchema: GetToolPathQuerySchema
  });
  const lang = getLocale(req);
  const { teamId, tmbId } =
    isTeamPluginSource(source) || isDebugToolSource(source)
      ? await authCert({ req, authToken: true })
      : { teamId: undefined, tmbId: undefined };

  if (isDebugToolSource(source)) {
    await assertDebugToolSourceAccess({ tmbId, source });
  }

  if (!pluginId) return GetToolPathResponseSchema.parse([]);

  const parentToolId = getParentToolId({ toolId: pluginId, source });
  const pathToolIds = type === 'parent' ? (parentToolId ? [parentToolId] : []) : [];

  if (type === 'current') {
    if (parentToolId) {
      pathToolIds.push(parentToolId);
    }
    pathToolIds.push(pluginId);
  }

  return GetToolPathResponseSchema.parse(
    await Promise.all(
      pathToolIds.map((toolId) => getToolPathItem({ toolId, source, teamId, tmbId, lang }))
    )
  );
}

export default NextAPI(handler);

function getParentToolId({ toolId, source }: { toolId: string; source?: string }) {
  if (isDebugToolSource(source)) {
    const { pluginId, hasIdPrefix, idSource } = parseToolIdForPath(toolId);
    const { parentId: parentPluginId, toolName } = splitToolsetToolPluginId(pluginId);
    if (!parentPluginId || !toolName) return;
    return hasIdPrefix ? `${idSource}-${parentPluginId}` : parentPluginId;
  }

  const { source: idSource, pluginId } = splitCombineToolId(toolId);

  if (idSource !== AppToolSourceEnum.systemTool && idSource !== AppToolSourceEnum.commercial) {
    return;
  }

  const { parentId: parentPluginId, toolName } = splitToolsetToolPluginId(pluginId);
  if (!parentPluginId || !toolName) return;

  return `${idSource}-${parentPluginId}`;
}

async function getToolPathItem({
  toolId,
  source,
  teamId,
  tmbId,
  lang
}: {
  toolId: string;
  source?: string;
  teamId?: string;
  tmbId?: string;
  lang: ReturnType<typeof getLocale>;
}): Promise<GetToolPathResponseType[number]> {
  const systemToolRepo = SystemToolRepo.getInstance();
  const idSource = isDebugToolSource(source)
    ? parseToolIdForPath(toolId).idSource
    : splitCombineToolId(toolId).source;
  const toolSource = await (async () => {
    if (isTeamPluginSource(source)) {
      if (!teamId) return Promise.reject('plugin.team_id_required');

      await assertTeamPluginSourceAccess({
        teamId,
        source,
        pluginId: getRawPluginIdFromSystemToolId(toolId)
      });

      return source;
    }

    if (isDebugToolSource(source)) return assertDebugToolSourceAccess({ tmbId, source });
    return idSource === AppToolSourceEnum.commercial ? AppToolSourceEnum.commercial : 'system';
  })();
  const tool = await systemToolRepo.getSystemToolDisplayInfo({
    pluginId: toolId,
    lang,
    source: toolSource
  });

  return {
    parentId: toolId,
    parentName: selectPluginText(tool.name, lang)
  };
}

function parseToolIdForPath(toolId: string) {
  try {
    const parsed = splitCombineToolId(toolId);
    return {
      idSource: parsed.source,
      pluginId: parsed.pluginId,
      hasIdPrefix: [AppToolSourceEnum.systemTool, AppToolSourceEnum.commercial].includes(
        parsed.source as AppToolSourceEnum
      )
    };
  } catch {
    return {
      idSource: undefined,
      pluginId: toolId,
      hasIdPrefix: false
    };
  }
}
