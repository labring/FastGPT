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

  const nextName = updateFields.name ?? plugin.customConfig.name;
  const nextAvatar = updateFields.avatar ?? plugin.customConfig.avatar;
  const nextIntro = updateFields.intro ?? plugin.customConfig.intro;
  const nextAssociatedPluginId =
    updateFields.associatedPluginId ?? plugin.customConfig.associatedPluginId;
  if (nextAssociatedPluginId !== plugin.customConfig.associatedPluginId) {
    await validateSystemToolWorkflowAssociation(nextAssociatedPluginId);
  }
  const isUpdateVersion =
    plugin.customConfig.name !== nextName ||
    plugin.customConfig.avatar !== nextAvatar ||
    plugin.customConfig.intro !== nextIntro;

  const customConfigPatch = {
    ...(updateFields.name !== undefined ? { name: updateFields.name } : {}),
    ...(updateFields.avatar !== undefined ? { avatar: updateFields.avatar } : {}),
    ...(updateFields.intro !== undefined ? { intro: updateFields.intro } : {}),
    ...(isUpdateVersion || !plugin.customConfig.version ? { version: getNanoid() } : {}),
    ...(updateFields.tags !== undefined ? { tags: updateFields.tags } : {}),
    ...(updateFields.associatedPluginId !== undefined
      ? { associatedPluginId: updateFields.associatedPluginId }
      : {}),
    ...(updateFields.userGuide !== undefined && updateFields.userGuide !== null
      ? { userGuide: updateFields.userGuide }
      : {}),
    ...(updateFields.author !== undefined ? { author: updateFields.author } : {})
  };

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
      ...(Object.keys(customConfigPatch).length > 0 ? { customConfig: customConfigPatch } : {})
    }
  });

  return {};
}

export default NextAPI(handler);
