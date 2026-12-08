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
import type { SecretValueReferenceResolver } from '@fastgpt/global/common/secret/utils';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { isDebugToolSource } from '@fastgpt/global/core/app/tool/utils';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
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

export type SystemToolInputConfigParam = {
  type?: SystemToolSecretInputTypeEnum;
  secretId?: string;
  value?: Record<string, unknown>;
};

/**
 * 统一系统工具运行时密钥解析器（收口 runTool 与 Agent sub tool 两处调度）：
 * - manual：走手工临时密钥与工作流变量引用解析，不收取系统密钥费用；
 * - team：按 (secretId, teamId, source, parentPluginId) 查库并解密，按当前版本 secretSchema 过滤与必填校验，
 *   不校验运行人 === 密钥创建者（随应用生效，支持团队成员对话/分享链接/OpenAPI/定时触发），不收取系统密钥费用；
 * - system / 默认：非 debug 来源时返回管理员配置的系统密钥，并收取系统密钥费用。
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
  systemInputConfig?: SystemToolInputConfigParam;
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
  switch (systemInputConfig?.type) {
    case SystemToolSecretInputTypeEnum.team: {
      const secretId = systemInputConfig.secretId?.trim();
      if (!secretId) {
        throw new UserError('Selected tool secret is missing');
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

    case SystemToolSecretInputTypeEnum.system:
    default: {
      return {
        inputConfigParams: isDebugToolSource(runtimeToolSource) ? {} : (toolSecretsVal ?? {}),
        useSystemKey: true
      };
    }
  }
};
