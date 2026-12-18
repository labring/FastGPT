import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import { isSecretValueConfigured } from '@fastgpt/global/common/secret/utils';
import {
  HttpToolSetRuntimeConfigReadSchema,
  HttpToolSetRuntimeConfigSchema
} from '@fastgpt/global/core/workflow/type/node';
import type z from 'zod';

type HttpToolSetRuntimeConfigData = z.infer<typeof HttpToolSetRuntimeConfigSchema>;
type HttpToolSetRuntimeConfigReadData = z.infer<typeof HttpToolSetRuntimeConfigReadSchema>;

export type HttpToolSetEditorState =
  | {
      status: 'editable';
      toolSet?: HttpToolSetRuntimeConfigData;
    }
  | {
      status: 'unsupported';
      toolSet?: HttpToolSetRuntimeConfigReadData;
    };

/**
 * 区分“合法空/可编辑 HTTP 工具集”与“包含未知枚举或无法安全编辑的已有配置”。
 * 严禁把解析失败的已有配置回退成空列表，防止编辑器新增或保存时向服务端整份覆盖丢失原有工具。
 */
export const resolveHttpToolSetEditorState = (toolSetData: unknown): HttpToolSetEditorState => {
  if (toolSetData === undefined) {
    return { status: 'editable' };
  }
  if (
    typeof toolSetData !== 'object' ||
    toolSetData === null ||
    Array.isArray(toolSetData) ||
    'toolId' in toolSetData
  ) {
    return { status: 'unsupported' };
  }

  const strictParsed = HttpToolSetRuntimeConfigSchema.safeParse(toolSetData);
  if (strictParsed.success) {
    return { status: 'editable', toolSet: strictParsed.data };
  }

  const readParsed = HttpToolSetRuntimeConfigReadSchema.safeParse(toolSetData);
  return {
    status: 'unsupported',
    toolSet: readParsed.success ? readParsed.data : undefined
  };
};

export type CustomHeaderItem = {
  key: string;
  value: string;
  secretKey?: string;
  edited?: boolean;
};

/** 把独立 HTTP 节点的请求头值移入服务端可加密的密钥字段，并保留未修改的密文。 */
export const buildWorkflowCustomHeaders = ({
  headers,
  storedSecrets
}: {
  headers: CustomHeaderItem[];
  storedSecrets: StoreSecretValueType;
}) => {
  const customHeaderValues: Record<string, string> = {};
  const headerSecret: StoreSecretValueType = {};

  headers.forEach(({ key, value, secretKey, edited }) => {
    if (!key) return;
    customHeaderValues[key] = '';

    if (value) {
      headerSecret[key] = { value };
      return;
    }
    if (!secretKey || edited) return;

    const storedValue = storedSecrets[secretKey];
    if (isSecretValueConfigured(storedValue)) {
      headerSecret[key] = storedValue;
    }
  });

  return {
    customHeaders: JSON.stringify(customHeaderValues, null, 2),
    headerSecret
  };
};
