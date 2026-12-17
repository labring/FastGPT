import { cloneDeep } from 'lodash-es';
import { getPluginToolSecretList } from '@/web/core/plugin/team/api';
import { isClientSecretCipher } from '@fastgpt/global/common/secret/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { getWorkflowSecretInputKind } from '@fastgpt/global/common/workflow/input';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { createUnconfiguredSystemToolInputConfig } from '@fastgpt/global/core/app/tool/systemTool/secret';
import { isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { ListPluginToolSecretsResponseType } from '@fastgpt/global/openapi/core/plugin/team/secret/api';

const stripHeaderSecretCiphers = (store: unknown) => {
  if (!isPlainRecord(store)) return;
  for (const [key, val] of Object.entries(store)) {
    if (isClientSecretCipher(val)) {
      store[key] = { value: '' };
    }
  }
};

const stripToolConfigStaticCiphers = (toolConfig: unknown) => {
  if (!isPlainRecord(toolConfig)) return;
  for (const key of ['mcpToolSet', 'mcpTool', 'httpTool', 'httpToolSet'] as const) {
    const config = toolConfig[key];
    if (!isPlainRecord(config)) continue;
    stripHeaderSecretCiphers(config.headerSecret);
    if (key === 'httpToolSet') {
      delete config.secretOrigin;
      if (Array.isArray(config.toolList)) {
        config.toolList.forEach((tool) => {
          if (isPlainRecord(tool)) stripHeaderSecretCiphers(tool.headerSecret);
        });
      }
    }
  }
};

const stripManualConfigStaticCiphers = (value: unknown) => {
  if (!isPlainRecord(value) || value.type !== SystemToolSecretInputTypeEnum.manual) return;
  if (!isPlainRecord(value.value)) return;
  for (const [fieldKey, fieldVal] of Object.entries(value.value)) {
    if (isClientSecretCipher(fieldVal)) {
      value.value[fieldKey] = { value: '' };
    }
  }
};

type SecretListFetcher = (params: {
  pluginId: string;
  source?: string;
  version?: string;
}) => Promise<Pick<ListPluginToolSecretsResponseType, 'mySecrets' | 'teamSecrets'>>;

type ImportedTeamSecretSlot = {
  toolId?: string;
  source?: string;
  version?: string;
  secretId: string;
  clear: () => void;
};

/**
 * 导入工作流/应用 JSON 时的客户端托管密钥降级清理：
 * - 校验节点及 Agent 子工具中携带的 `type: 'team'` 密钥引用在当前团队、当前用户下是否具备使用权；
 * - 对无权访问（如跨团队未勾选过滤导出的 JSON、他人私有密钥或已删除密钥）的引用直接清空为未激活态，不阻断导入、不泄露明文；
 * - 对团队自安装插件误带的 `type: 'system'` 配置同步清空为未激活态；
 * - 对当前用户有权访问的托管密钥保留绑定。
 * 注意：后端 `assertNodesTeamSecretAccess` 仍保持严格越权拦截，防接口直调伪造绑定。
 */
export const sanitizeImportedWorkflowSecrets = async ({
  nodes,
  fetchSecretList = getPluginToolSecretList
}: {
  nodes: StoreNodeItemType[];
  fetchSecretList?: SecretListFetcher;
}): Promise<StoreNodeItemType[]> => {
  if (!Array.isArray(nodes) || nodes.length === 0) return nodes;

  const clonedNodes = cloneDeep(nodes);
  const slots: ImportedTeamSecretSlot[] = [];

  const inspectValue = ({
    value,
    toolId,
    source,
    version,
    clear
  }: {
    value: unknown;
    toolId?: string;
    source?: string;
    version?: string;
    clear: () => void;
  }) => {
    if (!isPlainRecord(value)) return;
    if (value.type === SystemToolSecretInputTypeEnum.system) {
      if (isTeamPluginSource(source)) {
        clear();
      }
      return;
    }
    if (value.type !== SystemToolSecretInputTypeEnum.team) return;

    const secretId = typeof value.secretId === 'string' ? value.secretId.trim() : '';
    if (!secretId || !toolId) {
      clear();
      return;
    }

    slots.push({
      toolId,
      source,
      version,
      secretId,
      clear
    });
  };

  for (const node of clonedNodes) {
    stripToolConfigStaticCiphers(node.toolConfig);
    if (!Array.isArray(node.inputs)) continue;

    for (const input of node.inputs) {
      if (
        input.renderTypeList?.includes(FlowNodeInputTypeEnum.password) &&
        isClientSecretCipher(input.value)
      ) {
        input.value = { value: '' };
        continue;
      }

      const kind = getWorkflowSecretInputKind({
        flowNodeType: node.flowNodeType,
        inputKey: input.key
      });
      if (kind === 'headers') {
        stripHeaderSecretCiphers(input.value);
      } else if (kind === 'systemConfig') {
        stripManualConfigStaticCiphers(input.value);
      }
    }

    // 1. 工具 / 工具集 / 插件节点自身的 system_input_config
    const secretInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.systemInputConfig
    );
    if (secretInput) {
      const toolId =
        node.toolConfig?.systemTool?.toolId ??
        node.toolConfig?.systemToolSet?.toolId ??
        node.pluginId;
      const source =
        node.toolConfig?.systemTool?.source ??
        node.toolConfig?.systemToolSet?.source ??
        node.source;
      inspectValue({
        value: secretInput.value,
        toolId,
        source,
        version: node.version,
        clear: () => {
          secretInput.value = createUnconfiguredSystemToolInputConfig();
        }
      });
    }

    // 2. Agent / 简易应用节点内 selectedTools 子工具
    const selectedToolsInput = node.inputs.find(
      (input) => input.key === NodeInputKeyEnum.selectedTools
    );
    if (Array.isArray(selectedToolsInput?.value)) {
      for (const selectedTool of selectedToolsInput.value) {
        if (!isPlainRecord(selectedTool)) continue;
        stripToolConfigStaticCiphers(selectedTool.toolConfig);
        const toolConfig = isPlainRecord(selectedTool.toolConfig)
          ? selectedTool.toolConfig
          : undefined;
        const systemTool = isPlainRecord(toolConfig?.systemTool)
          ? toolConfig.systemTool
          : undefined;
        const systemToolSet = isPlainRecord(toolConfig?.systemToolSet)
          ? toolConfig.systemToolSet
          : undefined;
        const toolId =
          (typeof systemTool?.toolId === 'string' ? systemTool.toolId : undefined) ??
          (typeof systemToolSet?.toolId === 'string' ? systemToolSet.toolId : undefined) ??
          (typeof selectedTool.pluginId === 'string' ? selectedTool.pluginId : undefined) ??
          (typeof selectedTool.id === 'string' ? selectedTool.id : undefined);
        const source =
          (typeof systemTool?.source === 'string' ? systemTool.source : undefined) ??
          (typeof systemToolSet?.source === 'string' ? systemToolSet.source : undefined) ??
          (typeof selectedTool.source === 'string' ? selectedTool.source : undefined);
        const version = typeof selectedTool.version === 'string' ? selectedTool.version : undefined;

        if (isPlainRecord(selectedTool.config)) {
          const config = selectedTool.config;
          stripManualConfigStaticCiphers(config[NodeInputKeyEnum.systemInputConfig]);
          stripHeaderSecretCiphers(config[NodeInputKeyEnum.headerSecret]);
          for (const [cfgKey, cfgVal] of Object.entries(config)) {
            if (
              cfgKey !== NodeInputKeyEnum.systemInputConfig &&
              cfgKey !== NodeInputKeyEnum.headerSecret &&
              isClientSecretCipher(cfgVal)
            ) {
              config[cfgKey] = { value: '' };
            }
          }
          inspectValue({
            value: config[NodeInputKeyEnum.systemInputConfig],
            toolId,
            source,
            version,
            clear: () => {
              config[NodeInputKeyEnum.systemInputConfig] =
                createUnconfiguredSystemToolInputConfig();
            }
          });
        }

        if (Array.isArray(selectedTool.inputs)) {
          const toolSecretInput = selectedTool.inputs.find(
            (item) => isPlainRecord(item) && item.key === NodeInputKeyEnum.systemInputConfig
          );
          if (isPlainRecord(toolSecretInput)) {
            stripManualConfigStaticCiphers(toolSecretInput.value);
            inspectValue({
              value: toolSecretInput.value,
              toolId,
              source,
              version,
              clear: () => {
                toolSecretInput.value = createUnconfiguredSystemToolInputConfig();
              }
            });
          }
        }
      }
    }
  }

  if (slots.length === 0) return clonedNodes;

  // 按 (toolId, source, version) 合并去重请求，避免重复拉取
  const accessibleIdsByQuery = new Map<string, Promise<Set<string>>>();
  const getAccessibleIds = (slot: ImportedTeamSecretSlot) => {
    const queryKey = JSON.stringify({
      toolId: slot.toolId,
      source: slot.source ?? '',
      version: slot.version ?? ''
    });
    if (!accessibleIdsByQuery.has(queryKey)) {
      accessibleIdsByQuery.set(
        queryKey,
        fetchSecretList({
          pluginId: slot.toolId!,
          source: slot.source,
          version: slot.version
        }).then(
          (res) =>
            new Set([
              ...(res?.mySecrets ?? []).map((item) => item.id),
              ...(res?.teamSecrets ?? []).map((item) => item.id)
            ])
        )
      );
    }
    return accessibleIdsByQuery.get(queryKey)!;
  };

  await Promise.all(
    slots.map(async (slot) => {
      const accessibleIds = await getAccessibleIds(slot);
      if (!accessibleIds.has(slot.secretId)) {
        slot.clear();
      }
    })
  );

  return clonedNodes;
};
