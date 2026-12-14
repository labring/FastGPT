import { cloneDeep } from 'lodash-es';
import { getSecretReferenceValue, parseSecretValue } from '@fastgpt/global/common/secret/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { getWorkflowSecretInputKind } from '@fastgpt/global/common/workflow/input';
import { nodeInputIsReference } from '@fastgpt/global/common/workflow/reference';
import type {
  AppFormEditFormType,
  SelectedToolItemType
} from '@fastgpt/global/core/app/formEdit/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  StoredSelectedDatasetSchema,
  type InputConfigType
} from '@fastgpt/global/core/workflow/type/io';
import { agentForm2AppWorkflow } from './utils';

const storedDatasetSelectionsSchema = StoredSelectedDatasetSchema.pick({ datasetId: true })
  .array()
  .nonempty();

/** 在工具投影丢弃完整输入定义前，从表单副本生成可导出的节点图。 */
export const buildAgentExportWorkflow = ({
  appForm,
  filterSensitiveInfo,
  t
}: {
  appForm: AppFormEditFormType;
  filterSensitiveInfo: boolean;
  t: Parameters<typeof agentForm2AppWorkflow>[1];
}) => {
  const form = cloneDeep(appForm);
  if (filterSensitiveInfo) {
    form.dataset.datasets = [];
    delete form.dataset.authTmbId;
    form.selectedTools.forEach(filterToolForExport);
  }
  return agentForm2AppWorkflow(form, t);
};

const keepSecretReference = (value: unknown) => {
  const ref = getSecretReferenceValue(value);
  return ref ? { ref } : undefined;
};

const filterHeaderSecrets = (value: unknown) => {
  if (!isPlainRecord(value)) return;
  const entries = Object.entries(value).flatMap(([key, item]) => {
    const reference = keepSecretReference(item);
    return reference ? [[key, reference] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
};

const filterSystemConfig = (value: unknown, inputList?: InputConfigType[]) => {
  if (!isPlainRecord(value)) return;
  const { type, value: params } = value;
  const config = typeof type === 'string' ? { type } : {};
  if (!isPlainRecord(params)) return config;

  // 工具失效后无法区分手工配置里的普通项与凭据，已知容器内只保留有效引用。
  const publicKeys = new Set(
    inputList?.filter(({ inputType }) => inputType !== 'secret').map(({ key }) => key)
  );
  return {
    ...config,
    value: Object.fromEntries(
      Object.entries(params).flatMap(([key, item]) => {
        const filtered = publicKeys.has(key) ? item : keepSecretReference(item);
        return filtered === undefined ? [] : [[key, filtered]];
      })
    )
  };
};

/** 只在工具配置及历史工具集子项的鉴权字段中清除静态值。 */
const filterToolConfigHeaders = (toolConfig: SelectedToolItemType['toolConfig']) => {
  const filterHeaders = (config: unknown) => {
    if (!isPlainRecord(config) || !('headerSecret' in config)) return;
    const headers = filterHeaderSecrets(config.headerSecret);
    if (headers) {
      config.headerSecret = headers;
    } else {
      delete config.headerSecret;
    }
  };

  for (const key of ['mcpTool', 'httpTool', 'mcpToolSet', 'httpToolSet'] as const) {
    const config = toolConfig?.[key];
    filterHeaders(config);
    if (config && 'toolList' in config && Array.isArray(config.toolList)) {
      config.toolList.forEach(filterHeaders);
    }
  }
};

const filterToolForExport = (tool: SelectedToolItemType) => {
  filterToolConfigHeaders(tool.toolConfig);

  if (tool.pluginData?.error) {
    // 失效工具序列化使用持久化 config，不读取完整 inputs。
    const config = tool.config;
    if (!config) return;
    for (const [key, value] of Object.entries(config)) {
      if (key === NodeInputKeyEnum.systemInputConfig) {
        config[key] = filterSystemConfig(value);
      } else if (key === NodeInputKeyEnum.headerSecret) {
        config[key] = filterHeaderSecrets(value);
      } else if (isPlainRecord(value) && 'secret' in value && parseSecretValue(value)) {
        // 加密包装能确认凭据身份。缺少输入定义时，单独的 { value } 也可能是业务参数。
        delete config[key];
      } else if (storedDatasetSelectionsSchema.safeParse(value).success) {
        config[key] = [];
      }
    }
    return;
  }

  for (const input of tool.inputs) {
    const kind = getWorkflowSecretInputKind({
      flowNodeType: tool.flowNodeType,
      inputKey: input.key
    });
    if (kind === 'systemConfig') {
      input.value = filterSystemConfig(input.value, input.inputList);
    } else if (kind === 'headers') {
      input.value = filterHeaderSecrets(input.value);
    } else if (input.renderTypeList.includes(FlowNodeInputTypeEnum.password)) {
      input.value = keepSecretReference(input.value);
    } else if (
      input.renderTypeList.includes(FlowNodeInputTypeEnum.selectDataset) &&
      !nodeInputIsReference(input)
    ) {
      input.value = [];
    }
  }
};
