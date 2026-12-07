import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { NextAPI } from '@/service/middleware/entry';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  UpdateWorkflowToolBodySchema,
  type UpdateWorkflowToolBodyType
} from '@fastgpt/global/openapi/core/plugin/admin/tool/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { validateSystemToolWorkflowAssociation } from '@fastgpt/service/core/app/tool/workflowTool/service';

export type updateWorkflowToolQuery = Record<string, never>;

export type updateWorkflowToolBody = UpdateWorkflowToolBodyType;

export type updateWorkflowToolResponse = Record<string, never>;

export async function handler(
  req: ApiRequestProps<updateWorkflowToolBody, updateWorkflowToolQuery>,
  _res: ApiResponseType<any>
): Promise<updateWorkflowToolResponse> {
  await authSystemAdmin({ req });

  const {
    body: { id: pluginId, ...updateFields }
  } = parseApiInput({
    req,
    bodySchema: UpdateWorkflowToolBodySchema
  });

  const systemPluginToolRepo = injectRepo(SystemPluginToolRepoToken);
  const plugin = await systemPluginToolRepo.findByPluginId({ pluginId });
  if (!plugin?.customConfig?.associatedPluginId) {
    return Promise.reject('Workflow tool not found');
  }

  const nextCustomConfig = {
    name: updateFields.name ?? plugin.customConfig.name,
    avatar: updateFields.avatar ?? plugin.customConfig.avatar,
    intro: updateFields.intro ?? plugin.customConfig.intro,
    tags: updateFields.tags ?? plugin.customConfig.tags,
    associatedPluginId: updateFields.associatedPluginId ?? plugin.customConfig.associatedPluginId,
    userGuide: updateFields.userGuide ?? plugin.customConfig.userGuide,
    author: updateFields.author ?? plugin.customConfig.author
  };
  if (nextCustomConfig.associatedPluginId !== plugin.customConfig.associatedPluginId) {
    await validateSystemToolWorkflowAssociation(nextCustomConfig.associatedPluginId);
  }
  const isUpdateVersion =
    plugin.customConfig.name !== nextCustomConfig.name ||
    plugin.customConfig.avatar !== nextCustomConfig.avatar ||
    plugin.customConfig.intro !== nextCustomConfig.intro;

  await systemPluginToolRepo.updateByPluginId({
    pluginId,
    data: {
      ...(updateFields.status !== undefined ? { status: updateFields.status } : {}),
      ...(updateFields.originCost !== undefined ? { originCost: updateFields.originCost } : {}),
      ...(updateFields.currentCost !== undefined ? { currentCost: updateFields.currentCost } : {}),
      ...(updateFields.hasTokenFee !== undefined ? { hasTokenFee: updateFields.hasTokenFee } : {}),
      ...(updateFields.systemKeyCost !== undefined
        ? { systemKeyCost: updateFields.systemKeyCost }
        : {}),
      ...('promoteTags' in updateFields ? { promoteTags: updateFields.promoteTags ?? null } : {}),
      ...('hideTags' in updateFields ? { hideTags: updateFields.hideTags ?? null } : {}),
      ...('secretsVal' in updateFields ? { secretsVal: updateFields.secretsVal ?? null } : {}),
      customConfig: {
        ...(nextCustomConfig.name !== undefined ? { name: nextCustomConfig.name } : {}),
        ...(nextCustomConfig.avatar !== undefined ? { avatar: nextCustomConfig.avatar } : {}),
        ...(nextCustomConfig.intro !== undefined ? { intro: nextCustomConfig.intro } : {}),
        version: isUpdateVersion ? getNanoid() : (plugin.customConfig.version ?? getNanoid()),
        ...(nextCustomConfig.tags !== undefined ? { tags: nextCustomConfig.tags } : {}),
        associatedPluginId: nextCustomConfig.associatedPluginId,
        ...(nextCustomConfig.userGuide !== undefined
          ? { userGuide: nextCustomConfig.userGuide }
          : {}),
        ...(nextCustomConfig.author !== undefined ? { author: nextCustomConfig.author } : {})
      }
    }
  });

  return {};
}

export default NextAPI(handler);
