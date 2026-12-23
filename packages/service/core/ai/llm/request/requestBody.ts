import type { ChatCompletionCreateParams } from 'openai/resources';
import type { ChatCompletionTool } from '@fastgpt/global/core/ai/llm/type';
import {
  getLLMSupportParams,
  normalizeModelReasoningEffort
} from '@fastgpt/global/core/ai/llm/utils';
import { sanitizeToolParametersForModel } from '@fastgpt/global/common/jsonSchema/utils';
import json5 from 'json5';
import { computedMaxToken, computedTemperature } from '../../utils';
import type { InferCompletionsBody, LLMRequestBodyType } from './types';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';

/**
 * 在模型请求出口统一转换旧版 required 标记并清理内部元数据。
 * 只处理 Schema 位置，保留同名业务属性和字面量数据；不修改工具原始定义。
 * 避免 OpenAI-compatible SDK 转成 Gemini 原生 function declaration 时透传不支持的字段。
 */
const sanitizeCompletionTools = (tools?: ChatCompletionTool[]): ChatCompletionTool[] | undefined =>
  tools?.map((tool) => ({
    ...tool,
    function: {
      ...tool.function,
      parameters: sanitizeToolParametersForModel(
        tool.function.parameters
      ) as ChatCompletionTool['function']['parameters']
    }
  }));

/**
 * 把 FastGPT 内部 LLM body 转成 OpenAI SDK 可请求的 completions body。
 *
 * 这个函数只做“请求体格式化”：
 * - 移除 FastGPT 内部字段。
 * - 应用模型配置中的真实 model/defaultConfig/fieldMap。
 * - 根据模型能力裁剪不支持的参数。
 * - prompt tool 模式下不把 tools 直接传给模型。
 */
export async function llmCompletionsBodyFormat<T extends ChatCompletionCreateParams>(
  input: LLMRequestBodyType<T>
): Promise<{
  requestBody: InferCompletionsBody<T>;
  modelData: LLMModelDataType;
}>;
export async function llmCompletionsBodyFormat(
  input: LLMRequestBodyType<ChatCompletionCreateParams>
): Promise<{
  requestBody: ChatCompletionCreateParams | Record<string, unknown>;
  modelData: LLMModelDataType;
}> {
  // 内部模型对象只参与配置计算，不能进入后续请求字段映射的数据源。
  const {
    model: modelData,
    tools,
    tool_choice,
    parallel_tool_calls,
    toolCallMode,
    max_tokens,
    max_completion_tokens,
    ...body
  } = input;
  const sanitizedTools = sanitizeCompletionTools(tools);
  // 这些字段只影响 FastGPT 自身逻辑，不能透传给模型供应商。
  delete body.retainDatasetCite;
  delete body.useVision;
  delete body.useAudio;
  delete body.useVideo;
  delete body.extractFiles;
  delete body.requestOrigin;

  const response_format = (() => {
    if (!body.response_format?.type) return undefined;
    if (body.response_format.type === 'json_schema') {
      const rawJsonSchema = body.response_format.json_schema;
      if (typeof rawJsonSchema !== 'string') {
        throw new Error('Json schema error');
      }
      try {
        // json_schema 从配置/接口传入时是字符串，真正请求前需要恢复为 JSON 对象。
        return {
          type: 'json_schema' as const,
          json_schema: json5.parse(rawJsonSchema)
        };
      } catch {
        throw new Error('Json schema error');
      }
    }
    if (body.response_format.type) {
      return {
        type: body.response_format.type
      };
    }
    return undefined;
  })();
  const stop = body.stop ?? undefined;

  const defaultConfig = modelData.config.defaultConfig ?? {};
  const mappedMaxTokensKey = modelData.config.fieldMap?.max_tokens;
  const hasDefaultMaxCompletionTokens = Object.hasOwn(defaultConfig, 'max_completion_tokens');
  const hasDefaultMaxTokens = Object.hasOwn(defaultConfig, 'max_tokens');
  const maxTokens = computedMaxToken({
    model: modelData,
    maxToken: (max_tokens ?? max_completion_tokens) || undefined
  });
  // 按模型上游契约确定唯一的补全预算字段，避免 max_tokens 与 max_completion_tokens 同时发给上游。
  const tokenLimitField: 'max_tokens' | 'max_completion_tokens' = mappedMaxTokensKey
    ? 'max_tokens'
    : hasDefaultMaxCompletionTokens && !hasDefaultMaxTokens
      ? 'max_completion_tokens'
      : hasDefaultMaxTokens && !hasDefaultMaxCompletionTokens
        ? 'max_tokens'
        : max_tokens === undefined && max_completion_tokens !== undefined
          ? 'max_completion_tokens'
          : 'max_tokens';

  const formatStop = stop?.split('|').filter((item) => !!item.trim());
  const rawRequestBody: Record<string, unknown> = {
    ...body,
    [tokenLimitField]: maxTokens,
    model: modelData.model,
    temperature:
      typeof body.temperature === 'number'
        ? computedTemperature({
            model: modelData,
            temperature: body.temperature
          })
        : undefined,
    response_format,
    stop: formatStop?.length ? formatStop : undefined,
    // prompt tool 模式通过 prompt 描述工具，直接传 tools 会让部分模型同时触发两套协议。
    ...(toolCallMode === 'toolChoice' &&
      sanitizedTools?.length && {
        tools: sanitizedTools,
        tool_choice,
        parallel_tool_calls
      })
  };

  let requestBody: Record<string, unknown> = Object.fromEntries(
    Object.entries(rawRequestBody).filter(([, value]) => value !== null && value !== undefined)
  );

  // 按模型能力删除不支持的字段，避免不同供应商因为未知参数直接报错。
  const supportParams = getLLMSupportParams(modelData);
  if (!supportParams.temperature) {
    delete requestBody.temperature;
  }
  if (!supportParams.topP) {
    delete requestBody.top_p;
  }
  if (!supportParams.stop) {
    delete requestBody.stop;
  }
  if (!supportParams.responseFormat) {
    delete requestBody.response_format;
  }
  if (!normalizeModelReasoningEffort(body.reasoning_effort, supportParams.reasoningEffortList)) {
    delete requestBody.reasoning_effort;
  }

  if (modelData.config.fieldMap) {
    // 从归一化且经过能力裁剪的快照取值；先统一移除源字段再写目标，
    // 让同名、交换及链式映射不受配置声明顺序影响，也不恢复已裁剪字段。
    const snapshot: Record<string, unknown> = { ...requestBody };
    const mappings = Object.entries(modelData.config.fieldMap).filter(([sourceKey]) =>
      Object.hasOwn(snapshot, sourceKey)
    );
    const sourceKeys = new Set(mappings.map(([sourceKey]) => sourceKey));
    const targetKeys = new Set<string>();
    for (const [, targetKey] of mappings) {
      if (targetKeys.has(targetKey)) {
        throw new Error(`Duplicate model fieldMap target: ${targetKey}`);
      }
      targetKeys.add(targetKey);
    }
    requestBody = Object.fromEntries([
      ...Object.entries(snapshot).filter(([key]) => !sourceKeys.has(key)),
      ...mappings.map(([sourceKey, targetKey]) => [targetKey, snapshot[sourceKey]])
    ]);
  }

  // defaultConfig 作为模型配置的最终兜底，允许覆盖上面计算出的默认值。
  requestBody = {
    ...requestBody,
    ...modelData.config.defaultConfig
  };

  return {
    requestBody,
    modelData
  };
}
