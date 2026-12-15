import { injectRepo } from '@fastgpt/dal/db/container';
import { PluginToolSecretRepoToken } from '@fastgpt/dal/db/repos/pluginToolSecret/repo';
import type {
  CreatePluginToolSecretWriteInput,
  PluginToolSecretDomainDTO,
  PluginToolSecretRepository,
  UpdatePluginToolSecretWriteInput
} from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { SecretValueReferenceResolver } from '@fastgpt/global/common/secret/utils';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { isUnconfiguredSystemToolInputConfig } from '@fastgpt/global/core/app/tool/systemTool/secret';
import { isDebugToolSource, isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import type { SystemToolInputConfigParamType } from '@fastgpt/global/core/plugin/secret/type';
import { normalizeToolSecretPluginId } from '@fastgpt/global/core/plugin/secret/utils';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import { resolveToolInputValues } from '../../app/tool/secretConfig';
import { decryptSystemToolSecrets } from '../../app/tool/systemTool/secrets';
import {
  createToolSecretUserError,
  evaluateToolSecretValues,
  normalizeToolSecretSource
} from './utils';

export type PluginToolSecretServiceDeps = {
  pluginToolSecretRepo?: PluginToolSecretRepository;
};

/** 工具托管命名密钥领域服务，通过构造函数注入仓储。 */
export class PluginToolSecretService {
  private readonly pluginToolSecretRepo: PluginToolSecretRepository;

  constructor(deps: PluginToolSecretServiceDeps = {}) {
    this.pluginToolSecretRepo = deps.pluginToolSecretRepo ?? injectRepo(PluginToolSecretRepoToken);
  }

  async findById(params: {
    id: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO | null> {
    return this.pluginToolSecretRepo.findById(params);
  }

  async findByIds(params: {
    ids: readonly string[];
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO[]> {
    return this.pluginToolSecretRepo.findByIds(params);
  }

  async listAccessibleByTool(params: {
    teamId: string;
    tmbId: string;
    sharedSecretIds?: readonly string[];
    source?: string;
    pluginId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO[]> {
    return this.pluginToolSecretRepo.listAccessibleByTool({
      teamId: params.teamId,
      tmbId: params.tmbId,
      sharedSecretIds: params.sharedSecretIds,
      source: normalizeToolSecretSource(params.source),
      pluginId: params.pluginId.trim(),
      tx: params.tx,
      useReadReplica: params.useReadReplica
    });
  }

  async create(params: {
    data: Omit<CreatePluginToolSecretWriteInput, 'pluginId' | 'source'> & {
      pluginId: string;
      source?: string;
    };
    tx?: DbSession;
  }): Promise<PluginToolSecretDomainDTO> {
    const { pluginId, source, ...rest } = params.data;
    return this.pluginToolSecretRepo.create({
      data: {
        ...rest,
        pluginId: pluginId.trim(),
        source: normalizeToolSecretSource(source)
      },
      tx: params.tx
    });
  }

  async updateByOwner(params: {
    id: string;
    teamId: string;
    tmbId: string;
    data: UpdatePluginToolSecretWriteInput;
    tx?: DbSession;
  }): Promise<PluginToolSecretDomainDTO | null> {
    return this.pluginToolSecretRepo.updateByOwner(params);
  }

  async deleteByOwner(params: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.pluginToolSecretRepo.deleteByOwner(params);
  }
}

/**
 * 统一系统工具运行时密钥解析器（收口 runTool 与 Agent sub tool 两处调度）：
 * - manual：走手工临时密钥与工作流变量引用解析，不收取系统密钥费用；
 * - team：按 (secretId, teamId, source, parentPluginId) 查库并解密，按当前版本 secretSchema 过滤与必填校验，随应用生效；
 * - system：团队自安装插件禁止使用系统密钥；非 debug 来源时校验管理员系统密钥仍有效后返回，并收取系统密钥费用；
 * - unconfigured：显式未激活/已清除态，绝不回退平台系统密钥与计费，存在必填项时直接报错；
 * - 历史兼容（真正缺省 type === undefined）：非 debug、非团队自安装插件若平台系统密钥已配置且满足当前版本必填项，按系统密钥兜底兼容 v4.18.0 历史节点；未知非空模式直接报错，绝不降级到平台密钥。
 */
export const resolveSystemToolInputConfig = async ({
  systemInputConfig,
  teamId,
  toolId,
  runtimeToolSource,
  toolSecretsVal,
  inputList,
  resolveReference,
  secretService
}: {
  systemInputConfig?: SystemToolInputConfigParamType;
  teamId: string;
  toolId: string;
  runtimeToolSource: string;
  toolSecretsVal?: Record<string, unknown>;
  inputList?: InputConfigType[];
  resolveReference?: SecretValueReferenceResolver;
  secretService?: PluginToolSecretService;
}): Promise<{
  inputConfigParams: Record<string, unknown>;
  useSystemKey: boolean;
}> => {
  if (isUnconfiguredSystemToolInputConfig(systemInputConfig)) {
    // 复制/导入/脱敏导出显式清除后的未激活态，绝不回退平台系统密钥或产生系统密钥费用。
    if (inputList?.some((item) => item.required)) {
      throw createToolSecretUserError({
        message: 'Tool secret is not configured',
        displayKey: i18nT('app:tool_secret_error_not_configured')
      });
    }
    return {
      inputConfigParams: {},
      useSystemKey: false
    };
  }

  switch (systemInputConfig?.type) {
    case SystemToolSecretInputTypeEnum.team: {
      const rawSecretId = systemInputConfig.secretId?.trim();
      if (!rawSecretId) {
        throw createToolSecretUserError({
          message: 'Selected tool secret is missing',
          displayKey: i18nT('app:tool_secret_error_missing_selected')
        });
      }
      const secretId = normalizeEntityId(rawSecretId);
      if (!isValidEntityId(secretId)) {
        throw createToolSecretUserError({
          message: 'Selected tool secret does not exist or has been deleted',
          displayKey: i18nT('app:tool_secret_error_not_found')
        });
      }

      const service = secretService ?? new PluginToolSecretService();
      const secret = await service.findById({
        id: secretId,
        teamId
      });

      const expectedSource = normalizeToolSecretSource(runtimeToolSource);
      const expectedPluginId = normalizeToolSecretPluginId(toolId, expectedSource);
      if (!secret || secret.pluginId !== expectedPluginId || secret.source !== expectedSource) {
        throw createToolSecretUserError({
          message: 'Selected tool secret does not exist or has been deleted',
          displayKey: i18nT('app:tool_secret_error_not_found')
        });
      }

      const decrypted = decryptSystemToolSecrets(secret.secretsVal);
      const { available, missingRequiredKeys, filteredValues } = evaluateToolSecretValues({
        decryptedValues: decrypted,
        inputList
      });

      if (!available) {
        throw createToolSecretUserError({
          message: `Selected tool secret is missing required fields for this tool version: ${missingRequiredKeys.join(', ')}`,
          displayKey: i18nT('app:tool_secret_error_selected_missing_fields'),
          params: { fields: missingRequiredKeys.join(', ') }
        });
      }

      return {
        inputConfigParams: filteredValues,
        useSystemKey: false
      };
    }

    case SystemToolSecretInputTypeEnum.manual: {
      const resolved =
        resolveToolInputValues({
          value: systemInputConfig.value || {},
          inputList,
          resolveReference
        }) ?? {};
      return {
        inputConfigParams: resolved,
        useSystemKey: false
      };
    }

    case SystemToolSecretInputTypeEnum.system: {
      if (isTeamPluginSource(runtimeToolSource)) {
        throw createToolSecretUserError({
          message: 'Team plugins do not support system secrets',
          displayKey: i18nT('app:tool_secret_error_team_plugin_no_system')
        });
      }
      if (isDebugToolSource(runtimeToolSource)) {
        return {
          inputConfigParams: {},
          useSystemKey: true
        };
      }
      if (inputList && inputList.length > 0) {
        if (!toolSecretsVal) {
          throw createToolSecretUserError({
            message: 'System tool secret is not configured or has been reset',
            displayKey: i18nT('app:tool_secret_error_system_not_configured')
          });
        }
        const { available, missingRequiredKeys } = evaluateToolSecretValues({
          decryptedValues: toolSecretsVal,
          inputList
        });
        if (!available) {
          throw createToolSecretUserError({
            message: `System tool secret is missing required fields: ${missingRequiredKeys.join(', ')}`,
            displayKey: i18nT('app:tool_secret_error_system_missing_fields'),
            params: { fields: missingRequiredKeys.join(', ') }
          });
        }
      }
      return {
        inputConfigParams: toolSecretsVal ?? {},
        useSystemKey: true
      };
    }

    default: {
      // 未知非空模式不可静默归约为历史缺省并启用平台系统密钥。
      if (systemInputConfig?.type !== undefined) {
        throw createToolSecretUserError({
          message: 'Tool secret is not configured',
          displayKey: i18nT('app:tool_secret_error_not_configured')
        });
      }

      if (isDebugToolSource(runtimeToolSource)) {
        return {
          inputConfigParams: {},
          useSystemKey: true
        };
      }

      const teamPlugin = isTeamPluginSource(runtimeToolSource);
      // 兼容 v4.18.0 升级存量：未显式写入 system_input_config 的已发布节点，若系统密钥已配置且满足当前版本必填项则沿用系统密钥。
      if (
        !teamPlugin &&
        toolSecretsVal &&
        (!inputList ||
          inputList.length === 0 ||
          evaluateToolSecretValues({ decryptedValues: toolSecretsVal, inputList }).available)
      ) {
        return {
          inputConfigParams: toolSecretsVal,
          useSystemKey: true
        };
      }

      if (inputList?.some((item) => item.required)) {
        throw createToolSecretUserError({
          message: 'Tool secret is not configured',
          displayKey: i18nT('app:tool_secret_error_not_configured')
        });
      }
      return {
        inputConfigParams: teamPlugin ? {} : (toolSecretsVal ?? {}),
        useSystemKey: !teamPlugin
      };
    }
  }
};
