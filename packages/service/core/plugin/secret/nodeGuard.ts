import type { PluginToolSecretRepository } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { createUnconfiguredSystemToolInputConfig } from '@fastgpt/global/core/app/tool/systemTool/secret';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { normalizeToolSecretPluginId } from '@fastgpt/global/core/plugin/secret/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemReadType } from '@fastgpt/global/core/workflow/type/node';
import { getAuthorizedToolSecretMap } from '../../../support/permission/toolSecret/auth';
import { createToolSecretUserError, normalizeToolSecretSource } from './utils';

type TeamSecretBindingTarget = {
  secretId: string;
  pluginId?: string;
  source: string;
};

type TeamSecretBinding = TeamSecretBindingTarget & {
  slotKey: string;
  clear: () => void;
};

export type TeamSecretInspectableNode = {
  nodeId: string;
  flowNodeType: FlowNodeTypeEnum;
  pluginId?: string;
  source?: string;
  toolConfig?: StoreNodeItemReadType['toolConfig'];
  inputs?: Array<{ key: string; value?: unknown }>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getTeamSecretId = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  if (value.type !== SystemToolSecretInputTypeEnum.team) return undefined;
  return typeof value.secretId === 'string' ? normalizeEntityId(value.secretId.trim()) : '';
};

const isSystemSecretType = (value: unknown): boolean =>
  isRecord(value) && value.type === SystemToolSecretInputTypeEnum.system;

const TEAM_PLUGIN_SYSTEM_SECRET_ERROR = 'Team plugins do not support system secrets';

/** 校验工作流节点（含 Agent 子工具）中团队自安装插件不得配置 system 密钥类型。 */
const assertNoTeamPluginSystemSecretInNodes = (nodes?: TeamSecretInspectableNode[]): void => {
  if (!Array.isArray(nodes) || nodes.length === 0) return;

  for (const node of nodes) {
    if (
      node.flowNodeType === FlowNodeTypeEnum.tool ||
      node.flowNodeType === FlowNodeTypeEnum.toolSet ||
      node.flowNodeType === FlowNodeTypeEnum.pluginModule
    ) {
      const configInput = node.inputs?.find(
        (input) => input.key === NodeInputKeyEnum.systemInputConfig
      );
      if (configInput && isSystemSecretType(configInput.value)) {
        const rawSource =
          node.toolConfig?.systemTool?.source ??
          node.toolConfig?.systemToolSet?.source ??
          node.source;
        if (isTeamPluginSource(normalizeToolSecretSource(rawSource))) {
          throw createToolSecretUserError({
            message: TEAM_PLUGIN_SYSTEM_SECRET_ERROR,
            displayKey: i18nT('app:tool_secret_error_team_plugin_no_system')
          });
        }
      }
    }

    if (node.flowNodeType === FlowNodeTypeEnum.agent) {
      const selectedToolsInput = node.inputs?.find(
        (input) => input.key === NodeInputKeyEnum.selectedTools
      );
      if (!Array.isArray(selectedToolsInput?.value)) continue;

      for (const selectedTool of selectedToolsInput.value) {
        if (!isRecord(selectedTool)) continue;
        const config = isRecord(selectedTool.config) ? selectedTool.config : undefined;
        const toolSecretInput = Array.isArray(selectedTool.inputs)
          ? selectedTool.inputs.find(
              (item) => isRecord(item) && item.key === NodeInputKeyEnum.systemInputConfig
            )
          : undefined;
        const hasSystemType =
          isSystemSecretType(config?.[NodeInputKeyEnum.systemInputConfig]) ||
          (isRecord(toolSecretInput) && isSystemSecretType(toolSecretInput.value));
        if (!hasSystemType) continue;

        const toolConfig = isRecord(selectedTool.toolConfig) ? selectedTool.toolConfig : undefined;
        const systemTool = isRecord(toolConfig?.systemTool) ? toolConfig.systemTool : undefined;
        const systemToolSet = isRecord(toolConfig?.systemToolSet)
          ? toolConfig.systemToolSet
          : undefined;
        const rawSource =
          (typeof systemTool?.source === 'string' ? systemTool.source : undefined) ??
          (typeof systemToolSet?.source === 'string' ? systemToolSet.source : undefined) ??
          (typeof selectedTool.source === 'string' ? selectedTool.source : undefined);
        if (isTeamPluginSource(normalizeToolSecretSource(rawSource))) {
          throw createToolSecretUserError({
            message: TEAM_PLUGIN_SYSTEM_SECRET_ERROR,
            displayKey: i18nT('app:tool_secret_error_team_plugin_no_system')
          });
        }
      }
    }
  }
};

/** 校验对话首页等工具列表（selectedTools）中团队自安装插件不得配置 system 密钥类型。 */
const assertNoTeamPluginSystemSecretInSelectedTools = (
  tools?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>
): void => {
  if (!Array.isArray(tools) || tools.length === 0) return;
  for (const tool of tools) {
    if (
      isSystemSecretType(tool.inputs?.[NodeInputKeyEnum.systemInputConfig]) &&
      isTeamPluginSource(normalizeToolSecretSource(tool.source))
    ) {
      throw createToolSecretUserError({
        message: TEAM_PLUGIN_SYSTEM_SECRET_ERROR,
        displayKey: i18nT('app:tool_secret_error_team_plugin_no_system')
      });
    }
  }
};

const extractNodeTeamSecretBindings = (
  nodes?: TeamSecretInspectableNode[]
): TeamSecretBinding[] => {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];

  const bindings: TeamSecretBinding[] = [];

  for (const node of nodes) {
    if (
      node.flowNodeType === FlowNodeTypeEnum.tool ||
      node.flowNodeType === FlowNodeTypeEnum.toolSet ||
      node.flowNodeType === FlowNodeTypeEnum.pluginModule
    ) {
      const configInput = node.inputs?.find(
        (input) => input.key === NodeInputKeyEnum.systemInputConfig
      );
      const secretId = getTeamSecretId(configInput?.value);
      if (configInput && secretId !== undefined) {
        const rawToolId =
          node.toolConfig?.systemTool?.toolId ??
          node.toolConfig?.systemToolSet?.toolId ??
          node.pluginId;
        const rawSource =
          node.toolConfig?.systemTool?.source ??
          node.toolConfig?.systemToolSet?.source ??
          node.source;
        const normalizedSource = normalizeToolSecretSource(rawSource);
        bindings.push({
          slotKey: `node:${node.nodeId}`,
          secretId,
          pluginId: rawToolId
            ? normalizeToolSecretPluginId(rawToolId, normalizedSource)
            : undefined,
          source: normalizedSource,
          clear: () => {
            configInput.value = createUnconfiguredSystemToolInputConfig();
          }
        });
      }
    }

    if (node.flowNodeType === FlowNodeTypeEnum.agent) {
      const selectedToolsInput = node.inputs?.find(
        (input) => input.key === NodeInputKeyEnum.selectedTools
      );
      if (!Array.isArray(selectedToolsInput?.value)) continue;

      for (const selectedTool of selectedToolsInput.value) {
        if (!isRecord(selectedTool)) continue;
        const toolConfig = isRecord(selectedTool.toolConfig) ? selectedTool.toolConfig : undefined;
        const systemTool = isRecord(toolConfig?.systemTool) ? toolConfig.systemTool : undefined;
        const systemToolSet = isRecord(toolConfig?.systemToolSet)
          ? toolConfig.systemToolSet
          : undefined;
        const rawToolId =
          (typeof systemTool?.toolId === 'string' ? systemTool.toolId : undefined) ??
          (typeof systemToolSet?.toolId === 'string' ? systemToolSet.toolId : undefined) ??
          (typeof selectedTool.id === 'string' ? selectedTool.id : undefined);
        const rawSource =
          (typeof systemTool?.source === 'string' ? systemTool.source : undefined) ??
          (typeof systemToolSet?.source === 'string' ? systemToolSet.source : undefined) ??
          (typeof selectedTool.source === 'string' ? selectedTool.source : undefined);
        const normalizedSource = normalizeToolSecretSource(rawSource);
        const toolKey = typeof selectedTool.id === 'string' ? selectedTool.id : (rawToolId ?? '');
        const normalizedPluginId = rawToolId
          ? normalizeToolSecretPluginId(rawToolId, normalizedSource)
          : undefined;

        const config = selectedTool.config;
        if (isRecord(config)) {
          const secretId = getTeamSecretId(config[NodeInputKeyEnum.systemInputConfig]);
          if (secretId !== undefined) {
            bindings.push({
              slotKey: `agent:${node.nodeId}:tool:${toolKey}:${normalizedSource}`,
              secretId,
              pluginId: normalizedPluginId,
              source: normalizedSource,
              clear: () => {
                config[NodeInputKeyEnum.systemInputConfig] =
                  createUnconfiguredSystemToolInputConfig();
              }
            });
          }
        }

        if (Array.isArray(selectedTool.inputs)) {
          const toolSecretInput = selectedTool.inputs.find(
            (item) => isRecord(item) && item.key === NodeInputKeyEnum.systemInputConfig
          );
          if (isRecord(toolSecretInput)) {
            const secretId = getTeamSecretId(toolSecretInput.value);
            if (secretId !== undefined) {
              bindings.push({
                slotKey: `agent:${node.nodeId}:tool-input:${toolKey}:${normalizedSource}`,
                secretId,
                pluginId: normalizedPluginId,
                source: normalizedSource,
                clear: () => {
                  toolSecretInput.value = createUnconfiguredSystemToolInputConfig();
                }
              });
            }
          }
        }
      }
    }
  }

  return bindings;
};

/** 批量校验新增/变更的托管密钥绑定是否具备使用权且与目标工具来源匹配。 */
const assertAuthorizedTeamSecretBindings = async ({
  bindings,
  teamId,
  tmbId,
  secretRepo
}: {
  bindings: readonly TeamSecretBindingTarget[];
  teamId: string;
  tmbId: string;
  secretRepo?: PluginToolSecretRepository;
}): Promise<void> => {
  if (bindings.length === 0) return;

  if (bindings.some((binding) => binding.secretId.length === 0)) {
    throw createToolSecretUserError({
      message: 'Selected tool secret is missing',
      displayKey: i18nT('app:tool_secret_error_missing_selected')
    });
  }

  const authorizedMap = await getAuthorizedToolSecretMap({
    teamId,
    tmbId,
    secretIds: bindings.map((binding) => binding.secretId),
    secretRepo
  });

  for (const binding of bindings) {
    const secret = authorizedMap.get(binding.secretId);
    if (!secret) {
      throw createToolSecretUserError({
        message: 'No permission to use the selected tool secret or it does not exist',
        displayKey: i18nT('app:tool_secret_error_no_use_permission')
      });
    }
    if (
      !binding.pluginId ||
      secret.pluginId !== binding.pluginId ||
      secret.source !== binding.source
    ) {
      throw createToolSecretUserError({
        message: 'Selected tool secret does not match this tool',
        displayKey: i18nT('app:tool_secret_error_tool_mismatch')
      });
    }
  }
};

/** 判断给定工作流节点中是否已合法绑定了目标工具与来源的 secretId。 */
export const hasTeamSecretBindingInNodes = ({
  nodes,
  secretId,
  pluginId,
  source
}: {
  nodes?: TeamSecretInspectableNode[];
  secretId: string;
  pluginId: string;
  source: string;
}): boolean => {
  const normalizedSecretId = normalizeEntityId(secretId.trim());
  const normalizedPluginId = pluginId.trim();
  if (!normalizedPluginId) return false;
  const normalizedSource = normalizeToolSecretSource(source);

  return extractNodeTeamSecretBindings(nodes).some(
    (binding) =>
      binding.secretId === normalizedSecretId &&
      binding.source === normalizedSource &&
      binding.pluginId === normalizedPluginId
  );
};

/**
 * 节点保存防越权校验：
 * - 拒绝团队自安装插件配置 system 密钥类型；
 * - 若某节点/Agent 子工具新增或修改了托管密钥 secretId，校验当前编辑者对该新 secretId 拥有使用权且归属工具匹配；
 * - 若协作者未修改原有 secretId，则放行保存，保留原配置者绑定的私有密钥。
 */
export const assertNodesTeamSecretAccess = async ({
  nodes,
  previousNodes,
  loadPreviousNodes,
  teamId,
  tmbId,
  secretRepo
}: {
  nodes: TeamSecretInspectableNode[];
  previousNodes?: TeamSecretInspectableNode[];
  loadPreviousNodes?: () => Promise<TeamSecretInspectableNode[] | undefined>;
  teamId: string;
  tmbId: string;
  secretRepo?: PluginToolSecretRepository;
}): Promise<void> => {
  assertNoTeamPluginSystemSecretInNodes(nodes);

  const nextBindings = extractNodeTeamSecretBindings(nodes);
  if (nextBindings.length === 0) return;

  const resolvedPreviousNodes =
    previousNodes !== undefined ? previousNodes : await loadPreviousNodes?.();
  const previousMap = new Map(
    extractNodeTeamSecretBindings(resolvedPreviousNodes).map((binding) => [
      binding.slotKey,
      binding
    ])
  );

  const changedBindings = nextBindings.filter((binding) => {
    const prev = previousMap.get(binding.slotKey);
    return (
      !prev ||
      prev.secretId !== binding.secretId ||
      prev.pluginId !== binding.pluginId ||
      prev.source !== binding.source
    );
  });

  await assertAuthorizedTeamSecretBindings({
    bindings: changedBindings,
    teamId,
    tmbId,
    secretRepo
  });
};

/**
 * 同团队复制应用时的密钥权限过滤：
 * 批量校验复制者对节点（含 Agent 子工具）引用的每个 secretId 是否具有使用权；
 * 有权使用则保留，无权使用（如原应用作者的私有密钥或已删除）则清除绑定使其回到未激活态；
 * 同时清理团队自安装插件上误带的 system 密钥配置，避免复制出的应用无法保存。
 */
export const stripUnauthorizedTeamSecretsFromNodes = async ({
  nodes,
  teamId,
  tmbId,
  secretRepo
}: {
  nodes: StoreNodeItemReadType[];
  teamId: string;
  tmbId: string;
  secretRepo?: PluginToolSecretRepository;
}): Promise<void> => {
  // 先清理团队自安装插件上的非法 system 密钥绑定
  for (const node of nodes) {
    if (
      node.flowNodeType === FlowNodeTypeEnum.tool ||
      node.flowNodeType === FlowNodeTypeEnum.toolSet ||
      node.flowNodeType === FlowNodeTypeEnum.pluginModule
    ) {
      const configInput = node.inputs?.find(
        (input) => input.key === NodeInputKeyEnum.systemInputConfig
      );
      if (configInput && isSystemSecretType(configInput.value)) {
        const rawSource =
          node.toolConfig?.systemTool?.source ??
          node.toolConfig?.systemToolSet?.source ??
          node.source;
        if (isTeamPluginSource(normalizeToolSecretSource(rawSource))) {
          configInput.value = createUnconfiguredSystemToolInputConfig();
        }
      }
    }
    if (node.flowNodeType === FlowNodeTypeEnum.agent) {
      const selectedToolsInput = node.inputs?.find(
        (input) => input.key === NodeInputKeyEnum.selectedTools
      );
      if (!Array.isArray(selectedToolsInput?.value)) continue;
      for (const selectedTool of selectedToolsInput.value) {
        if (!isRecord(selectedTool)) continue;
        const toolConfig = isRecord(selectedTool.toolConfig) ? selectedTool.toolConfig : undefined;
        const systemTool = isRecord(toolConfig?.systemTool) ? toolConfig.systemTool : undefined;
        const systemToolSet = isRecord(toolConfig?.systemToolSet)
          ? toolConfig.systemToolSet
          : undefined;
        const rawSource =
          (typeof systemTool?.source === 'string' ? systemTool.source : undefined) ??
          (typeof systemToolSet?.source === 'string' ? systemToolSet.source : undefined) ??
          (typeof selectedTool.source === 'string' ? selectedTool.source : undefined);
        if (!isTeamPluginSource(normalizeToolSecretSource(rawSource))) continue;

        if (
          isRecord(selectedTool.config) &&
          isSystemSecretType(selectedTool.config[NodeInputKeyEnum.systemInputConfig])
        ) {
          selectedTool.config[NodeInputKeyEnum.systemInputConfig] =
            createUnconfiguredSystemToolInputConfig();
        }
        if (Array.isArray(selectedTool.inputs)) {
          const toolSecretInput = selectedTool.inputs.find(
            (item) => isRecord(item) && item.key === NodeInputKeyEnum.systemInputConfig
          );
          if (isRecord(toolSecretInput) && isSystemSecretType(toolSecretInput.value)) {
            toolSecretInput.value = createUnconfiguredSystemToolInputConfig();
          }
        }
      }
    }
  }

  const bindings = extractNodeTeamSecretBindings(nodes);
  if (bindings.length === 0) return;

  const authorizedMap = await getAuthorizedToolSecretMap({
    teamId,
    tmbId,
    secretIds: bindings.map((binding) => binding.secretId),
    secretRepo
  });

  for (const binding of bindings) {
    const secret = binding.secretId ? authorizedMap.get(binding.secretId) : undefined;
    const isMatched =
      !!secret &&
      !!binding.pluginId &&
      secret.pluginId === binding.pluginId &&
      secret.source === binding.source;

    if (!isMatched) {
      binding.clear();
    }
  }
};

/**
 * 校验对话首页等工具列表配置（selectedTools）中新增或变更的托管密钥 secretId 权限，
 * 防止团队管理员在首页设置中越权绑定他人私有密钥；未变更的已有绑定保持放行。
 */
export const assertSelectedToolsTeamSecretAccess = async ({
  tools,
  previousTools,
  teamId,
  tmbId,
  secretRepo
}: {
  tools?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>;
  previousTools?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>;
  teamId: string;
  tmbId: string;
  secretRepo?: PluginToolSecretRepository;
}): Promise<void> => {
  assertNoTeamPluginSystemSecretInSelectedTools(tools);

  if (!Array.isArray(tools) || tools.length === 0) return;

  const extractMap = (
    list?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>
  ) => {
    const map = new Map<string, TeamSecretBindingTarget>();
    for (const tool of list ?? []) {
      const secretId = getTeamSecretId(tool.inputs?.[NodeInputKeyEnum.systemInputConfig]);
      if (secretId === undefined) continue;
      const source = normalizeToolSecretSource(tool.source);
      const pluginId = normalizeToolSecretPluginId(tool.pluginId, source);
      map.set(`${source}:${tool.pluginId}`, {
        secretId,
        pluginId,
        source
      });
    }
    return map;
  };

  const nextMap = extractMap(tools);
  if (nextMap.size === 0) return;

  const prevMap = extractMap(previousTools);
  const changed = Array.from(nextMap.entries())
    .filter(([key, next]) => prevMap.get(key)?.secretId !== next.secretId)
    .map(([, next]) => next);

  await assertAuthorizedTeamSecretBindings({
    bindings: changed,
    teamId,
    tmbId,
    secretRepo
  });
};

/**
 * 校验对话首页等 selectedTools 配置中是否持久化绑定了指定 (pluginId, source, secretId)。
 * 供团队管理员在首页设置弹窗（无 appId 上下文）查看其他管理员绑定的私有密钥脱敏状态时鉴权使用。
 */
export const hasTeamSecretBindingInSelectedTools = ({
  tools,
  secretId,
  pluginId,
  source
}: {
  tools?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>;
  secretId: string;
  pluginId: string;
  source: string;
}): boolean => {
  if (!Array.isArray(tools) || tools.length === 0) return false;

  const normalizedSecretId = normalizeEntityId(secretId.trim());
  const normalizedPluginId = pluginId.trim();
  if (!normalizedPluginId) return false;
  const normalizedSource = normalizeToolSecretSource(source);
  return tools.some((tool) => {
    const boundSecretId = getTeamSecretId(tool.inputs?.[NodeInputKeyEnum.systemInputConfig]);
    if (boundSecretId !== normalizedSecretId) return false;
    const toolSource = normalizeToolSecretSource(tool.source);
    return (
      normalizeToolSecretPluginId(tool.pluginId, toolSource) === normalizedPluginId &&
      toolSource === normalizedSource
    );
  });
};

/**
 * 对话首页（chatHome）客户端提交节点防越权校验：
 * - 拒绝团队自安装插件配置 system 密钥类型；
 * - 已持久化在团队 ChatSetting.selectedTools 中的 (pluginId, source, secretId) 绑定随首页配置放行；
 * - 其余任何团队密钥绑定（含伪造节点、无 pluginId、跨工具绑定等）必须满足当前成员对目标密钥的使用权。
 */
export const assertHomeChatNodesTeamSecretAccess = async ({
  nodes,
  loadConfiguredTools,
  teamId,
  tmbId,
  secretRepo
}: {
  nodes: TeamSecretInspectableNode[];
  loadConfiguredTools: () => Promise<
    Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }> | undefined
  >;
  teamId: string;
  tmbId: string;
  secretRepo?: PluginToolSecretRepository;
}): Promise<void> => {
  assertNoTeamPluginSystemSecretInNodes(nodes);

  const bindings = extractNodeTeamSecretBindings(nodes);
  if (bindings.length === 0) return;

  const configuredTools = await loadConfiguredTools();
  const unconfiguredBindings = bindings.filter(
    (binding) =>
      !binding.pluginId ||
      !hasTeamSecretBindingInSelectedTools({
        tools: configuredTools,
        secretId: binding.secretId,
        pluginId: binding.pluginId,
        source: binding.source
      })
  );

  await assertAuthorizedTeamSecretBindings({
    bindings: unconfiguredBindings,
    teamId,
    tmbId,
    secretRepo
  });
};
