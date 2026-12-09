import type { PluginToolSecretRepository } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getAuthorizedToolSecretMap } from '../../../support/permission/toolSecret/auth';
import { normalizeToolSecretPluginId, normalizeToolSecretSource } from './utils';

type TeamSecretBindingTarget = {
  secretId: string;
  pluginId?: string;
  source: string;
  boundByTmbId?: string;
};

type TeamSecretBinding = TeamSecretBindingTarget & {
  slotKey: string;
  clear: () => void;
  setBoundByTmbId: (tmbId?: string) => void;
};

export type TeamSecretBindingMatch = {
  secretId: string;
  pluginId: string;
  source: string;
  boundByTmbId?: string;
};

export type TeamSecretInspectableNode = {
  nodeId: string;
  flowNodeType: FlowNodeTypeEnum;
  pluginId?: string;
  source?: string;
  toolConfig?: StoreNodeItemType['toolConfig'];
  inputs?: Array<{ key: string; value?: unknown }>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getTeamSecretId = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  if (value.type !== SystemToolSecretInputTypeEnum.team) return undefined;
  return typeof value.secretId === 'string' ? normalizeEntityId(value.secretId.trim()) : '';
};

const getBoundByTmbId = (value: unknown): string | undefined => {
  if (!isRecord(value)) return undefined;
  const raw = typeof value.boundByTmbId === 'string' ? value.boundByTmbId.trim() : '';
  return raw.length > 0 ? raw : undefined;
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
          throw new UserError(TEAM_PLUGIN_SYSTEM_SECRET_ERROR);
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
          throw new UserError(TEAM_PLUGIN_SYSTEM_SECRET_ERROR);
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
      throw new UserError(TEAM_PLUGIN_SYSTEM_SECRET_ERROR);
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
        bindings.push({
          slotKey: `node:${node.nodeId}`,
          secretId,
          boundByTmbId: getBoundByTmbId(configInput.value),
          pluginId: rawToolId ? normalizeToolSecretPluginId(rawToolId) : undefined,
          source: normalizeToolSecretSource(rawSource),
          clear: () => {
            configInput.value = undefined;
          },
          setBoundByTmbId: (binderTmbId?: string) => {
            if (isRecord(configInput.value)) {
              const { boundByTmbId: _ignored, ...rest } = configInput.value;
              configInput.value = binderTmbId ? { ...rest, boundByTmbId: binderTmbId } : rest;
            }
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
        const config = selectedTool.config;
        if (!isRecord(config)) continue;
        const secretId = getTeamSecretId(config[NodeInputKeyEnum.systemInputConfig]);
        if (secretId === undefined) continue;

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

        bindings.push({
          slotKey: `agent:${node.nodeId}:tool:${toolKey}:${normalizedSource}`,
          secretId,
          boundByTmbId: getBoundByTmbId(config[NodeInputKeyEnum.systemInputConfig]),
          pluginId: rawToolId ? normalizeToolSecretPluginId(rawToolId) : undefined,
          source: normalizedSource,
          clear: () => {
            delete config[NodeInputKeyEnum.systemInputConfig];
          },
          setBoundByTmbId: (binderTmbId?: string) => {
            const current = config[NodeInputKeyEnum.systemInputConfig];
            if (isRecord(current)) {
              const { boundByTmbId: _ignored, ...rest } = current;
              config[NodeInputKeyEnum.systemInputConfig] = binderTmbId
                ? { ...rest, boundByTmbId: binderTmbId }
                : rest;
            }
          }
        });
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
    throw new UserError('Selected tool secret is missing');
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
      throw new UserError('No permission to use the selected tool secret or it does not exist');
    }
    if (
      !binding.pluginId ||
      secret.pluginId !== binding.pluginId ||
      secret.source !== binding.source
    ) {
      throw new UserError('Selected tool secret does not match this tool');
    }
  }
};

/** 查找给定工作流节点中目标工具与来源的托管密钥绑定（含 boundByTmbId）。 */
export const findTeamSecretBindingInNodes = ({
  nodes,
  secretId,
  pluginId,
  source
}: {
  nodes?: TeamSecretInspectableNode[];
  secretId: string;
  pluginId: string;
  source: string;
}): TeamSecretBindingMatch | undefined => {
  const normalizedSecretId = normalizeEntityId(secretId.trim());
  const normalizedPluginId = normalizeToolSecretPluginId(pluginId);
  const normalizedSource = normalizeToolSecretSource(source);

  const matched = extractNodeTeamSecretBindings(nodes).find(
    (binding) =>
      binding.secretId === normalizedSecretId &&
      binding.source === normalizedSource &&
      binding.pluginId === normalizedPluginId
  );

  if (!matched || !matched.pluginId) return undefined;
  return {
    secretId: matched.secretId,
    pluginId: matched.pluginId,
    source: matched.source,
    ...(matched.boundByTmbId ? { boundByTmbId: matched.boundByTmbId } : {})
  };
};

/** 判断给定工作流节点中是否已合法绑定了目标工具与来源的 secretId。 */
export const hasTeamSecretBindingInNodes = (params: {
  nodes?: TeamSecretInspectableNode[];
  secretId: string;
  pluginId: string;
  source: string;
}): boolean => Boolean(findTeamSecretBindingInNodes(params));

/**
 * 节点保存防越权校验：
 * - 拒绝团队自安装插件配置 system 密钥类型；
 * - 若某节点/Agent 子工具新增或修改了托管密钥 secretId，校验当前编辑者对该新 secretId 拥有使用权且归属工具匹配，并记录 boundByTmbId；
 * - 若协作者未修改原有 secretId，则放行保存并沿用原有 boundByTmbId，保留原配置者绑定的私有密钥。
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

  const changedBindings: TeamSecretBinding[] = [];
  for (const binding of nextBindings) {
    const prev = previousMap.get(binding.slotKey);
    const isUnchanged =
      !!prev &&
      prev.secretId === binding.secretId &&
      prev.pluginId === binding.pluginId &&
      prev.source === binding.source;

    if (isUnchanged) {
      binding.setBoundByTmbId(prev.boundByTmbId);
    } else {
      changedBindings.push(binding);
    }
  }

  await assertAuthorizedTeamSecretBindings({
    bindings: changedBindings,
    teamId,
    tmbId,
    secretRepo
  });

  for (const binding of changedBindings) {
    binding.setBoundByTmbId(tmbId);
  }
};

/**
 * 同团队复制应用时的密钥权限过滤：
 * 批量校验复制者对节点（含 Agent 子工具）引用的每个 secretId 是否具有使用权；
 * 有权使用则保留并更新 boundByTmbId 为当前复制者，无权使用（如原应用作者的私有密钥或已删除）则清除绑定使其回到未激活态；
 * 同时清理团队自安装插件上误带的 system 密钥配置，避免复制出的应用无法保存。
 */
export const stripUnauthorizedTeamSecretsFromNodes = async ({
  nodes,
  teamId,
  tmbId,
  secretRepo
}: {
  nodes: StoreNodeItemType[];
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
          configInput.value = undefined;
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
          delete selectedTool.config[NodeInputKeyEnum.systemInputConfig];
        }
        if (Array.isArray(selectedTool.inputs)) {
          const toolSecretInput = selectedTool.inputs.find(
            (item) => isRecord(item) && item.key === NodeInputKeyEnum.systemInputConfig
          );
          if (isRecord(toolSecretInput) && isSystemSecretType(toolSecretInput.value)) {
            toolSecretInput.value = undefined;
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
    } else {
      binding.setBoundByTmbId(tmbId);
    }
  }
};

/**
 * 校验对话首页等工具列表配置（selectedTools）中新增或变更的托管密钥 secretId 权限，
 * 防止团队管理员在首页设置中越权绑定他人私有密钥；未变更的已有绑定保持放行并保留原 boundByTmbId。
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

  type SelectedToolBinding = TeamSecretBindingTarget & {
    setBoundByTmbId: (binderTmbId?: string) => void;
  };

  const extractMap = (
    list?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>
  ) => {
    const map = new Map<string, SelectedToolBinding>();
    for (const tool of list ?? []) {
      const secretConfig = tool.inputs?.[NodeInputKeyEnum.systemInputConfig];
      const secretId = getTeamSecretId(secretConfig);
      if (secretId === undefined) continue;
      const source = normalizeToolSecretSource(tool.source);
      const pluginId = normalizeToolSecretPluginId(tool.pluginId);
      map.set(`${source}:${tool.pluginId}`, {
        secretId,
        pluginId,
        source,
        boundByTmbId: getBoundByTmbId(secretConfig),
        setBoundByTmbId: (binderTmbId?: string) => {
          if (tool.inputs && isRecord(tool.inputs[NodeInputKeyEnum.systemInputConfig])) {
            const { boundByTmbId: _ignored, ...rest } = tool.inputs[
              NodeInputKeyEnum.systemInputConfig
            ] as Record<string, unknown>;
            tool.inputs[NodeInputKeyEnum.systemInputConfig] = binderTmbId
              ? { ...rest, boundByTmbId: binderTmbId }
              : rest;
          }
        }
      });
    }
    return map;
  };

  const nextMap = extractMap(tools);
  if (nextMap.size === 0) return;

  const prevMap = extractMap(previousTools);
  const changed: SelectedToolBinding[] = [];

  for (const [key, next] of nextMap.entries()) {
    const prev = prevMap.get(key);
    if (prev && prev.secretId === next.secretId) {
      next.setBoundByTmbId(prev.boundByTmbId);
    } else {
      changed.push(next);
    }
  }

  await assertAuthorizedTeamSecretBindings({
    bindings: changed,
    teamId,
    tmbId,
    secretRepo
  });

  for (const binding of changed) {
    binding.setBoundByTmbId(tmbId);
  }
};

/** 查找对话首页等 selectedTools 配置中持久化绑定的指定 (pluginId, source, secretId) 及其 boundByTmbId。 */
export const findTeamSecretBindingInSelectedTools = ({
  tools,
  secretId,
  pluginId,
  source
}: {
  tools?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>;
  secretId: string;
  pluginId: string;
  source: string;
}): TeamSecretBindingMatch | undefined => {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;

  const normalizedSecretId = normalizeEntityId(secretId.trim());
  const normalizedPluginId = normalizeToolSecretPluginId(pluginId);
  const normalizedSource = normalizeToolSecretSource(source);
  const matched = tools.find((tool) => {
    const boundSecretId = getTeamSecretId(tool.inputs?.[NodeInputKeyEnum.systemInputConfig]);
    if (boundSecretId !== normalizedSecretId) return false;
    return (
      normalizeToolSecretPluginId(tool.pluginId) === normalizedPluginId &&
      normalizeToolSecretSource(tool.source) === normalizedSource
    );
  });

  if (!matched) return undefined;
  const boundByTmbId = getBoundByTmbId(matched.inputs?.[NodeInputKeyEnum.systemInputConfig]);
  return {
    secretId: normalizedSecretId,
    pluginId: normalizedPluginId,
    source: normalizedSource,
    ...(boundByTmbId ? { boundByTmbId } : {})
  };
};

/**
 * 校验对话首页等 selectedTools 配置中是否持久化绑定了指定 (pluginId, source, secretId)。
 * 供团队管理员在首页设置弹窗（无 appId 上下文）查看其他管理员绑定的私有密钥脱敏状态时鉴权使用。
 */
export const hasTeamSecretBindingInSelectedTools = (params: {
  tools?: Array<{ pluginId: string; source?: string; inputs?: Record<string, unknown> }>;
  secretId: string;
  pluginId: string;
  source: string;
}): boolean => Boolean(findTeamSecretBindingInSelectedTools(params));

/**
 * 对话首页（chatHome）客户端提交节点防越权校验：
 * - 拒绝团队自安装插件配置 system 密钥类型；
 * - 已持久化在团队 ChatSetting.selectedTools 中的 (pluginId, source, secretId) 绑定随首页配置放行并继承 boundByTmbId；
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
  const unconfiguredBindings: TeamSecretBinding[] = [];

  for (const binding of bindings) {
    const matchedConfigured = binding.pluginId
      ? findTeamSecretBindingInSelectedTools({
          tools: configuredTools,
          secretId: binding.secretId,
          pluginId: binding.pluginId,
          source: binding.source
        })
      : undefined;

    if (matchedConfigured) {
      binding.setBoundByTmbId(matchedConfigured.boundByTmbId);
    } else {
      unconfiguredBindings.push(binding);
    }
  }

  await assertAuthorizedTeamSecretBindings({
    bindings: unconfiguredBindings,
    teamId,
    tmbId,
    secretRepo
  });

  for (const binding of unconfiguredBindings) {
    binding.setBoundByTmbId(tmbId);
  }
};
