import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import type {
  UpdateSystemPluginToolChildrenWriteInput,
  UpsertSystemPluginToolWriteInput
} from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  disableSystemPlugin,
  restoreSystemPlugin
} from '@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { authSystemAdmin } from '@fastgpt/service/support/permission/user/auth';
import {
  UpdateSystemToolBodySchema,
  type UpdateSystemToolBodyType
} from '@fastgpt/global/openapi/core/plugin/admin/tool/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { splitCombineToolId } from '@fastgpt/global/core/app/tool/utils';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import {
  encryptSystemToolSecrets,
  getSystemToolSecretKeys
} from '@fastgpt/service/core/app/tool/systemTool/secrets';

export type updateToolQuery = Record<string, never>;

export type updateToolBody = UpdateSystemToolBodyType;

export type updateToolResponse = Record<string, never>;

export async function handler(
  req: ApiRequestProps<updateToolBody, updateToolQuery>,
  _res: ApiResponseType<any>
): Promise<updateToolResponse> {
  await authSystemAdmin({ req });
  const {
    body: { id: pluginId, ...updateFields }
  } = parseApiInput({
    req,
    bodySchema: UpdateSystemToolBodySchema
  });

  const systemPluginToolRepo = injectRepo(SystemPluginToolRepoToken);
  const plugin = await systemPluginToolRepo.findByPluginId({ pluginId });

  if (plugin?.customConfig?.associatedPluginId) {
    return Promise.reject('Workflow tool should be updated through app update api');
  }

  // Remote lifecycle must succeed before committing the local business status.
  // Only bundle-level system tools invoke remote lifecycle; child tools only update local state.
  const { source, pluginId: rawPluginId } = splitCombineToolId(pluginId);
  const isChildTool = rawPluginId.includes('/');
  if (source === AppToolSourceEnum.systemTool && !isChildTool) {
    const currentStatus = plugin?.status ?? PluginStatusEnum.Normal;
    if (updateFields.status === PluginStatusEnum.Offline) {
      await disableSystemPlugin(rawPluginId);
    } else if (
      updateFields.status === PluginStatusEnum.Normal &&
      currentStatus !== PluginStatusEnum.Normal
    ) {
      const currentToolDetail = await SystemToolRepo.getInstance().getSystemToolDetail({
        pluginId,
        source: 'system',
        ...(currentStatus === PluginStatusEnum.Offline ? { includeDisabled: true } : {})
      });
      if (currentToolDetail.compatible === false) {
        return Promise.reject(PluginErrEnum.incompatibleVersion);
      }
      if (currentStatus === PluginStatusEnum.Offline) {
        await restoreSystemPlugin(rawPluginId);
      }
    }
  }

  const storedSecretsVal = await (async () => {
    if (!('secretsVal' in updateFields) || updateFields.secretsVal === null) {
      return updateFields.secretsVal;
    }

    const toolDetail = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId,
      source: 'system'
    });
    const inputList = jsonSchema2SecretInput({ jsonSchema: toolDetail.secretSchema });

    return encryptSystemToolSecrets({
      secretsVal: updateFields.secretsVal,
      existingSecretsVal: SystemToolCodec.getConfiguredSecretsVal(plugin),
      secretKeys: getSystemToolSecretKeys(inputList)
    });
  })();

  const parentData: UpsertSystemPluginToolWriteInput = {
    ...(updateFields.status !== undefined ? { status: updateFields.status } : {}),
    ...(updateFields.originCost !== undefined ? { originCost: updateFields.originCost } : {}),
    ...(updateFields.currentCost !== undefined ? { currentCost: updateFields.currentCost } : {}),
    ...(updateFields.hasTokenFee !== undefined ? { hasTokenFee: updateFields.hasTokenFee } : {}),
    ...(updateFields.systemKeyCost !== undefined
      ? { systemKeyCost: updateFields.systemKeyCost }
      : {}),
    ...('promoteTags' in updateFields ? { promoteTags: updateFields.promoteTags ?? null } : {}),
    ...('hideTags' in updateFields ? { hideTags: updateFields.hideTags ?? null } : {}),
    ...('secretsVal' in updateFields ? { secretsVal: storedSecretsVal ?? null } : {}),
    // 仅在请求显式提交 tags 时局部更新 customConfig.tags，未提交时完全省略以保留历史附加配置键。
    ...(updateFields.tags !== undefined ? { customConfig: { tags: updateFields.tags } } : {})
  };

  await runInTransaction(
    async (tx) => {
      await systemPluginToolRepo.upsertByPluginId({
        pluginId,
        data: parentData,
        tx
      });

      const childPrefixPatch: UpdateSystemPluginToolChildrenWriteInput = {
        ...('secretsVal' in updateFields ? { secretsVal: storedSecretsVal ?? null } : {}),
        ...(updateFields.status !== undefined && !updateFields.children?.length
          ? { status: updateFields.status }
          : {})
      };
      if (Object.keys(childPrefixPatch).length > 0) {
        // 工具集的系统密钥与批量状态变更同步到已有子工具记录，避免子工具残留旧密钥或旧状态。
        await systemPluginToolRepo.updateChildrenByParentPrefix({
          parentPluginId: pluginId,
          data: childPrefixPatch,
          tx
        });
      }

      // 如果有子工具，更新子工具
      for (const tool of updateFields.children || []) {
        const childPluginId = tool.id.includes('/') ? tool.id : `${pluginId}/${tool.id}`;
        const childData: UpsertSystemPluginToolWriteInput = {
          ...(tool.systemKeyCost !== undefined ? { systemKeyCost: tool.systemKeyCost } : {}),
          ...(updateFields.currentCost !== undefined
            ? { currentCost: updateFields.currentCost }
            : {}),
          ...(updateFields.hasTokenFee !== undefined
            ? { hasTokenFee: updateFields.hasTokenFee }
            : {}),
          ...(updateFields.status !== undefined ? { status: updateFields.status } : {}),
          ...(updateFields.originCost !== undefined ? { originCost: updateFields.originCost } : {}),
          ...(updateFields.promoteTags !== undefined
            ? { promoteTags: updateFields.promoteTags }
            : {}),
          ...(updateFields.hideTags !== undefined ? { hideTags: updateFields.hideTags } : {}),
          ...('secretsVal' in updateFields ? { secretsVal: storedSecretsVal ?? null } : {})
        };

        await systemPluginToolRepo.upsertByPluginId({
          pluginId: childPluginId,
          data: childData,
          tx
        });
      }
    },
    { repos: [SystemPluginToolRepoToken] }
  );

  return {};
}

export default NextAPI(handler);
