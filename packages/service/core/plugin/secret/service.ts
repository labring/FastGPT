import { injectRepo } from '@fastgpt/dal/db/container';
import { PluginToolSecretRepoToken } from '@fastgpt/dal/db/repos/pluginToolSecret/repo';
import type {
  CreatePluginToolSecretWriteInput,
  PluginToolSecretDomainDTO,
  PluginToolSecretRepository,
  UpdatePluginToolSecretWriteInput
} from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { SecretValueReferenceResolver } from '@fastgpt/global/common/secret/utils';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { isDebugToolSource, isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import type { SystemToolInputConfigParamType } from '@fastgpt/global/core/plugin/secret/type';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import { hasToolSecretReadAccess } from '../../../support/permission/toolSecret/auth';
import { resolveToolInputValues } from '../../app/tool/secretConfig';
import { decryptSystemToolSecrets } from '../../app/tool/systemTool/secrets';
import {
  evaluateToolSecretValues,
  normalizeToolSecretPluginId,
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
    toolId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO[]> {
    return this.pluginToolSecretRepo.listAccessibleByTool({
      teamId: params.teamId,
      tmbId: params.tmbId,
      sharedSecretIds: params.sharedSecretIds,
      source: normalizeToolSecretSource(params.source),
      pluginId: normalizeToolSecretPluginId(params.toolId),
      tx: params.tx,
      useReadReplica: params.useReadReplica
    });
  }

  async create(params: {
    data: Omit<CreatePluginToolSecretWriteInput, 'pluginId' | 'source'> & {
      toolId: string;
      source?: string;
    };
    tx?: DbSession;
  }): Promise<PluginToolSecretDomainDTO> {
    const { toolId, source, ...rest } = params.data;
    return this.pluginToolSecretRepo.create({
      data: {
        ...rest,
        pluginId: normalizeToolSecretPluginId(toolId),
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
 * - team：按 (secretId, teamId, source, parentPluginId) 查库并校验绑定者（boundByTmbId 或应用所有者）仍具备有效使用权，
 *   再解密并按当前版本 secretSchema 过滤与必填校验；创建者私有密钥随应用发布快照生效，团队共享被撤回后立即失效；
 * - system：团队自安装插件禁止使用系统密钥；非 debug 来源时校验管理员系统密钥仍有效后返回，并收取系统密钥费用；
 * - 未激活（缺省）：若工具存在必填密钥字段且非 debug 来源则直接报错，防止未激活节点静默回退到系统密钥。
 */
export const resolveSystemToolInputConfig = async ({
  systemInputConfig,
  teamId,
  binderTmbId,
  toolId,
  runtimeToolSource,
  toolSecretsVal,
  inputList,
  resolveReference,
  secretService,
  checkSecretAccess = hasToolSecretReadAccess
}: {
  systemInputConfig?: SystemToolInputConfigParamType;
  teamId: string;
  /** 当 systemInputConfig 未记录 boundByTmbId 时回退使用的绑定者 tmbId（通常为应用所属 tmbId）。 */
  binderTmbId?: string;
  toolId: string;
  runtimeToolSource: string;
  toolSecretsVal?: Record<string, unknown>;
  inputList?: InputConfigType[];
  resolveReference?: SecretValueReferenceResolver;
  secretService?: PluginToolSecretService;
  checkSecretAccess?: (params: {
    teamId: string;
    tmbId: string;
    secret: Pick<PluginToolSecretDomainDTO, '_id' | 'teamId' | 'tmbId'>;
  }) => Promise<boolean>;
}): Promise<{
  inputConfigParams: Record<string, unknown>;
  useSystemKey: boolean;
}> => {
  switch (systemInputConfig?.type) {
    case SystemToolSecretInputTypeEnum.team: {
      const rawSecretId = systemInputConfig.secretId?.trim();
      if (!rawSecretId) {
        throw new UserError('Selected tool secret is missing');
      }
      const secretId = normalizeEntityId(rawSecretId);
      if (!isValidEntityId(secretId)) {
        throw new UserError('Selected tool secret does not exist or has been deleted');
      }

      const service = secretService ?? new PluginToolSecretService();
      const secret = await service.findById({
        id: secretId,
        teamId
      });

      const expectedPluginId = normalizeToolSecretPluginId(toolId);
      const expectedSource = normalizeToolSecretSource(runtimeToolSource);
      if (!secret || secret.pluginId !== expectedPluginId || secret.source !== expectedSource) {
        throw new UserError('Selected tool secret does not exist or has been deleted');
      }

      const effectiveBinderTmbId = systemInputConfig.boundByTmbId?.trim() || binderTmbId?.trim();
      if (effectiveBinderTmbId) {
        const hasAccess = await checkSecretAccess({
          teamId,
          tmbId: effectiveBinderTmbId,
          secret
        });
        if (!hasAccess) {
          throw new UserError('Selected tool secret does not exist or permission has been revoked');
        }
      }

      const decrypted = decryptSystemToolSecrets(secret.secretsVal);
      const { available, missingRequiredKeys, filteredValues } = evaluateToolSecretValues({
        decryptedValues: decrypted,
        inputList
      });

      if (!available) {
        throw new UserError(
          `Selected tool secret is missing required fields for this tool version: ${missingRequiredKeys.join(', ')}`
        );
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
        throw new UserError('Team plugins do not support system secrets');
      }
      if (isDebugToolSource(runtimeToolSource)) {
        return {
          inputConfigParams: {},
          useSystemKey: true
        };
      }
      if (inputList && inputList.length > 0) {
        if (!toolSecretsVal) {
          throw new UserError('System tool secret is not configured or has been reset');
        }
        const { available, missingRequiredKeys } = evaluateToolSecretValues({
          decryptedValues: toolSecretsVal,
          inputList
        });
        if (!available) {
          throw new UserError(
            `System tool secret is missing required fields: ${missingRequiredKeys.join(', ')}`
          );
        }
      }
      return {
        inputConfigParams: toolSecretsVal ?? {},
        useSystemKey: true
      };
    }

    default: {
      if (isDebugToolSource(runtimeToolSource)) {
        return {
          inputConfigParams: {},
          useSystemKey: true
        };
      }
      // 未激活（未配置 system_input_config）且工具存在必填密钥字段时，直接报错而不静默回退到平台系统密钥。
      if (inputList?.some((item) => item.required)) {
        throw new UserError('Tool secret is not configured');
      }
      return {
        inputConfigParams: isTeamPluginSource(runtimeToolSource) ? {} : (toolSecretsVal ?? {}),
        useSystemKey: !isTeamPluginSource(runtimeToolSource)
      };
    }
  }
};
