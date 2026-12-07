import { AgentToolInputModeEnum } from '../../../core/app/tool/constants';
import { normalizeAgentToolInputs } from '../../../core/workflow/migration/agentToolInput';
import { FlowNodeInputTypeEnum } from '../../../core/workflow/node/constant';
import type { FlowNodeInputItemType } from '../../../core/workflow/type/io';
import { isPlainRecord } from '../../system/utils';
import { getSelectedInputRenderType, nodeInputIsReference } from '../reference';

export type AgentSelectedToolModelEntry = {
  tool: Record<string, unknown>;
  toolIndex: number;
  inputKey: string;
  input?: FlowNodeInputItemType;
  value: unknown;
  required: boolean;
  valueSource: 'input' | 'config';
};

export type SelectedToolModelKeysResolver = (tool: Record<string, unknown>) => readonly string[];

const collectToolInputIndexes = (rawInputs: unknown) => {
  const savedModeMap = new Map<string, string>();
  const inputByKey = new Map<string, FlowNodeInputItemType>();
  if (!Array.isArray(rawInputs)) return { savedModeMap, inputByKey };

  for (const rawInput of rawInputs) {
    if (!isPlainRecord(rawInput) || typeof rawInput.key !== 'string') continue;
    if (!savedModeMap.has(rawInput.key) && typeof rawInput.mode === 'string') {
      savedModeMap.set(rawInput.key, rawInput.mode);
    }
    if (!inputByKey.has(rawInput.key)) {
      inputByKey.set(rawInput.key, rawInput as FlowNodeInputItemType);
    }
  }
  return { savedModeMap, inputByKey };
};

const resolveServerToolModelValue = ({
  key,
  config,
  normalizedConfig,
  hasToolInput
}: {
  key: string;
  config?: Record<string, unknown>;
  normalizedConfig: Record<string, unknown>;
  hasToolInput: boolean;
}): { value: unknown; valueSource: 'input' | 'config' } | undefined => {
  if (config && Object.hasOwn(config, key) && config[key] !== undefined && config[key] !== null) {
    return { value: config[key], valueSource: 'config' };
  }
  if (
    Object.hasOwn(normalizedConfig, key) &&
    normalizedConfig[key] !== undefined &&
    normalizedConfig[key] !== null
  ) {
    return { value: normalizedConfig[key], valueSource: hasToolInput ? 'input' : 'config' };
  }
  if (config && Object.hasOwn(config, key)) {
    return { value: config[key], valueSource: 'config' };
  }
  return undefined;
};

/**
 * 枚举 Agent 节点 `selectedTools` 中由手工配置的 `selectLLMModel` 模型引用。
 *
 * - 当调用方传入 `getSelectedToolModelKeys`（服务端批量写入场景）：
 *   严格以服务端工具定义返回的模型键集合为准，绝不信任历史存储里可能过时的 `tool.inputs[*].renderTypeList`，
 *   防止普通文本参数被误改写；确定合法模型键后兼容读取 `tool.config` 与旧版展开 `tool.inputs`。
 * - 当调用方未传入 `getSelectedToolModelKeys`（编辑器实时诊断场景）：
 *   读取已展开 `tool.inputs` 中的 `renderTypeList` 识别 `selectLLMModel`，跳过 `agentGenerated` 与变量引用。
 */
export const collectAgentSelectedToolModelEntries = ({
  selectedTools,
  getSelectedToolModelKeys
}: {
  selectedTools: unknown;
  getSelectedToolModelKeys?: SelectedToolModelKeysResolver;
}): AgentSelectedToolModelEntry[] => {
  if (!Array.isArray(selectedTools)) return [];

  const entries: AgentSelectedToolModelEntry[] = [];

  for (const [toolIndex, rawTool] of selectedTools.entries()) {
    if (!isPlainRecord(rawTool)) continue;

    const config = isPlainRecord(rawTool.config) ? rawTool.config : undefined;
    const { savedModeMap, inputByKey } = collectToolInputIndexes(rawTool.inputs);

    if (getSelectedToolModelKeys) {
      // 复用工作流历史归一化规则，确保 config[key] 为 null/undefined 时与运行时一致回退到旧输入值。
      const normalized = normalizeAgentToolInputs({
        rawInputs: rawTool.inputs,
        rawConfig: rawTool.config
      });
      const normalizedModeMap = new Map(normalized.inputs.map((item) => [item.key, item.mode]));
      const handledKeys = new Set<string>();

      for (const key of getSelectedToolModelKeys(rawTool)) {
        if (!key || handledKeys.has(key)) continue;
        if (
          savedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated ||
          normalizedModeMap.get(key) === AgentToolInputModeEnum.agentGenerated
        ) {
          continue;
        }

        const toolInput = inputByKey.get(key);
        if (toolInput && nodeInputIsReference(toolInput)) continue;

        handledKeys.add(key);
        const resolved = resolveServerToolModelValue({
          key,
          config,
          normalizedConfig: normalized.config,
          hasToolInput: Boolean(toolInput)
        });
        if (!resolved) continue;

        entries.push({
          tool: rawTool,
          toolIndex,
          inputKey: key,
          ...(toolInput ? { input: toolInput } : {}),
          value: resolved.value,
          required: Boolean(toolInput?.required),
          valueSource: resolved.valueSource
        });
      }
      continue;
    }

    for (const toolInput of inputByKey.values()) {
      if (
        !Array.isArray(toolInput.renderTypeList) ||
        savedModeMap.get(toolInput.key) === AgentToolInputModeEnum.agentGenerated ||
        nodeInputIsReference(toolInput) ||
        getSelectedInputRenderType(toolInput) !== FlowNodeInputTypeEnum.selectLLMModel
      ) {
        continue;
      }

      const configValue =
        config && Object.hasOwn(config, toolInput.key) ? config[toolInput.key] : undefined;
      entries.push({
        tool: rawTool,
        toolIndex,
        inputKey: toolInput.key,
        input: toolInput,
        value: toolInput.value ?? configValue ?? toolInput.defaultValue,
        required: Boolean(toolInput.required),
        valueSource: 'input'
      });
    }
  }

  return entries;
};
