import {
  MODEL_CONTENT_SCHEMA_KIND,
  MODEL_CONTENT_SCHEMA_META_KEY
} from './tool/systemTool/constants';
import {
  WorkflowIOValueTypeEnum,
  toolValueTypeList,
  valueTypeJsonSchemaMap
} from '../workflow/constants';
import { FlowNodeInputTypeEnum, FlowNodeOutputTypeEnum } from '../workflow/node/constant';
import type { InputConfigType } from '../workflow/type/io';
import {
  InputConfigInputTypeEnum,
  type FlowNodeInputItemType,
  type FlowNodeOutputItemType
} from '../workflow/type/io';
import SwaggerParser from '@apidevtools/swagger-parser';
import type { OpenAPIV3 } from 'openapi-types';
import type { OpenApiJsonSchema } from './tool/httpTool/type';
import { i18nT, selectPluginText } from '../../common/i18n/utils';
import z from 'zod';
import { strictEnum } from '../../common/zod/enum';
import { parseOpenAPISchemaString } from '../../common/string/swagger';
import { cloneDeep, isEqual } from 'lodash-es';
import { getToolInputManualRenderType } from './formEdit/utils';
import { getSelectedInputRenderType } from '../../common/workflow/reference';
import { PluginTextSchema } from '../plugin/type';
import { isPlainRecord } from '../../common/system/utils';

const JsonSchemaNodeInputMetadataKey = 'x-fastgpt-node-input' as const;
const JsonSchemaNodeOutputMetadataKey = 'x-fastgpt-node-output' as const;
const workflowToolPreservedInputRenderTypes = new Set<FlowNodeInputTypeEnum>([
  FlowNodeInputTypeEnum.reference,
  FlowNodeInputTypeEnum.input,
  FlowNodeInputTypeEnum.password,
  FlowNodeInputTypeEnum.numberInput,
  FlowNodeInputTypeEnum.select,
  FlowNodeInputTypeEnum.multipleSelect,
  FlowNodeInputTypeEnum.switch,
  FlowNodeInputTypeEnum.timePointSelect,
  FlowNodeInputTypeEnum.timeRangeSelect,
  FlowNodeInputTypeEnum.customVariable,
  FlowNodeInputTypeEnum.selectLLMModel,
  FlowNodeInputTypeEnum.selectDataset,
  // Agent 生成由工具配置补充，也需要在工作流工具往返时保留。
  FlowNodeInputTypeEnum.agentGenerated,
  // 内部变量不对外暴露，但需要保留元数据和默认值供工作流 runtime 恢复。
  FlowNodeInputTypeEnum.hidden,
  // off 只是不在工作时界面上渲染，第三方工具入参仍需保留元数据与默认值。
  FlowNodeInputTypeEnum.off
]);

const nodeInputJsonSchemaMetadataKeys = [
  'valueType',
  'defaultValue',
  'referencePlaceholder',
  'placeholder',
  'maxLength',
  'minLength',
  'list',
  'markList',
  'step',
  'max',
  'min',
  'precision',
  'timeGranularity',
  'timeRangeStart',
  'timeRangeEnd',
  'enums',
  'selectedType',
  'renderTypeList',
  'valueDesc',
  'debugLabel',
  'description',
  'toolDescription',
  'enum',
  'isPro',
  'isToolOutput',
  'deprecated'
] as const satisfies readonly (keyof FlowNodeInputItemType)[];

const nodeOutputJsonSchemaMetadataKeys = [
  'type',
  'valueType',
  'valueDesc',
  'defaultValue',
  'customFieldConfig',
  'deprecated'
] as const satisfies readonly (keyof FlowNodeOutputItemType)[];

type JsonSchemaNodeInputMetadataType = Partial<
  Pick<FlowNodeInputItemType, (typeof nodeInputJsonSchemaMetadataKeys)[number] | 'canEdit'>
>;

type JsonSchemaNodeOutputMetadataType = Partial<
  Pick<FlowNodeOutputItemType, (typeof nodeOutputJsonSchemaMetadataKeys)[number]>
>;

const pickDefinedProperties = <T extends object, K extends keyof T>(
  value: T,
  keys: readonly K[]
): Partial<Pick<T, K>> =>
  Object.fromEntries(
    keys.flatMap((key) => (value[key] === undefined ? [] : [[key, value[key]]]))
  ) as Partial<Pick<T, K>>;

/** 只保留会影响工具配置的节点元数据，运行时值和动态函数留在工作流节点中。 */
const getNodeInputJsonSchemaMetadata = (
  input: FlowNodeInputItemType
): JsonSchemaNodeInputMetadataType | undefined => {
  const canPreserveMetadata =
    input.renderTypeList.length > 0 &&
    input.renderTypeList.every((type) => workflowToolPreservedInputRenderTypes.has(type));

  return canPreserveMetadata
    ? pickDefinedProperties(input, nodeInputJsonSchemaMetadataKeys)
    : undefined;
};

const getNodeOutputJsonSchemaMetadata = (
  output: FlowNodeOutputItemType
): JsonSchemaNodeOutputMetadataType =>
  pickDefinedProperties(output, nodeOutputJsonSchemaMetadataKeys);

export const JsonSchemaPropertiesItemSchema = z
  .object({
    // 基本类型定义
    type: z.any().optional(), // 可能不存在（使用 anyOf/oneOf 时）

    // 组合类型（JSON Schema 规范）
    anyOf: z.array(z.any()).optional(), // 任意一个匹配（联合类型，如 Optional[T]）
    oneOf: z.array(z.any()).optional(), // 只能匹配一个
    allOf: z.array(z.any()).optional(), // 必须全部匹配
    not: z.any().optional(), // 不匹配

    // 枚举和常量
    enum: z.array(z.any()).optional(), // 枚举值
    const: z.any().optional(), // 常量值

    // 字符串约束
    minLength: z.number().optional(), // 最小长度
    maxLength: z.number().optional(), // 最大长度
    pattern: z.string().optional(), // 正则表达式
    format: z.string().optional(), // 格式（email, uri, date-time 等）

    // 数字约束
    minimum: z.number().optional(), // 最小值
    maximum: z.number().optional(), // 最大值
    exclusiveMinimum: z.union([z.number(), z.boolean()]).optional(), // 排他最小值
    exclusiveMaximum: z.union([z.number(), z.boolean()]).optional(), // 排他最大值
    multipleOf: z.number().optional(), // 倍数

    // 数组约束
    items: z.any().optional(), // 数组项类型
    minItems: z.number().optional(), // 最小项数
    maxItems: z.number().optional(), // 最大项数
    uniqueItems: z.boolean().optional(), // 唯一项

    // 对象约束
    properties: z.record(z.string(), z.any()).optional(), // 对象属性
    required: z.union([z.array(z.string()), z.boolean()]).optional(), // 必填字段
    additionalProperties: z.union([z.boolean(), z.any()]).optional(), // 额外属性

    // 元数据
    title: z.string().optional(), // 标题
    description: z.string().optional(), // 描述
    default: z.any().optional(), // 默认值
    examples: z.array(z.any()).optional(), // 示例

    // 自定义扩展（FastGPT 专用）
    'x-tool-description': z.string().optional(), // 工具描述
    toolDescription: z.string().optional(), // 历史参数说明扩展；读取时优先使用 schema description 或 x-i18n
    isToolParam: z.boolean().optional(), // 工具输入默认是否由 Agent 生成
    isSecret: z.boolean().optional(), // System Tool
    'x-i18n': z
      .object({
        title: PluginTextSchema.optional(),
        description: PluginTextSchema.optional(),
        placeholder: PluginTextSchema.optional()
      })
      .optional(),
    [JsonSchemaNodeInputMetadataKey]: z.any().optional(),
    [JsonSchemaNodeOutputMetadataKey]: z.any().optional()
  })
  .catchall(z.any());
export type JsonSchemaPropertiesItemType = z.infer<typeof JsonSchemaPropertiesItemSchema>;

const ToolParamJsonSchemaTypeSchema = strictEnum(
  ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'] as const,
  {
    reason:
      '手工工具参数 JSON Schema 协议强校验，仅允许标准 JSON Schema 原始类型关键字以保证后续结构校验准确'
  }
);

/** 手工工具参数使用的严格 JSON Schema，递归校验每一层的 type 和结构关系。 */
export const ToolParamJsonSchemaSchema: z.ZodType<JsonSchemaPropertiesItemType> = z.lazy(() =>
  JsonSchemaPropertiesItemSchema.extend({
    type: ToolParamJsonSchemaTypeSchema,
    properties: z.record(z.string(), ToolParamJsonSchemaSchema).optional(),
    items: ToolParamJsonSchemaSchema.optional()
  }).superRefine((schema, ctx) => {
    if (schema.properties && schema.type !== 'object') {
      ctx.addIssue({
        code: 'custom',
        path: ['properties'],
        message: 'properties is only allowed when type is object'
      });
    }
    if (schema.required && schema.type !== 'object') {
      ctx.addIssue({
        code: 'custom',
        path: ['required'],
        message: 'required is only allowed when type is object'
      });
    }
    if (schema.items && schema.type !== 'array') {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'items is only allowed when type is array'
      });
    }
    if (schema.type === 'array' && !schema.items) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'items is required when type is array'
      });
    }

    const propertyKeys = new Set(Object.keys(schema.properties ?? {}));
    if (Array.isArray(schema.required)) {
      schema.required.forEach((key, index) => {
        if (!propertyKeys.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: ['required', index],
            message: `required field ${key} is not defined in properties`
          });
        }
      });
    }
  })
);

type JsonSchemaValue = {
  type?: unknown;
  format?: unknown;
  enum?: unknown;
  const?: unknown;
  items?: unknown;
  anyOf?: unknown;
  oneOf?: unknown;
};

const isJsonSchemaValue = (value: unknown): value is JsonSchemaValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getJsonSchemaUnionBranches = (schema: unknown): JsonSchemaValue[] => {
  if (!isJsonSchemaValue(schema)) return [];

  return [
    ...(Array.isArray(schema.anyOf) ? schema.anyOf : []),
    ...(Array.isArray(schema.oneOf) ? schema.oneOf : [])
  ].filter(isJsonSchemaValue);
};

const getJsonSchemaPrimitiveType = (value: unknown) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';

  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return 'object';
    default:
      return undefined;
  }
};

/** 读取联合 schema 的共同基础类型；不同基础类型继续交给 any 处理。 */
const getJsonSchemaType = (schema: unknown): string | undefined => {
  if (!isJsonSchemaValue(schema)) return undefined;
  if (typeof schema.type === 'string') return schema.type;
  if (Array.isArray(schema.type)) {
    const nonNullTypes = new Set(
      schema.type.filter((type): type is string => typeof type === 'string' && type !== 'null')
    );
    if (nonNullTypes.size === 1) return [...nonNullTypes][0];
  }
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    return getJsonSchemaPrimitiveType(schema.const);
  }

  const enumTypes = Array.isArray(schema.enum)
    ? new Set(schema.enum.map(getJsonSchemaPrimitiveType).filter(Boolean))
    : new Set<string>();
  if (enumTypes.size === 1) return [...enumTypes][0];

  const unionBranches = getJsonSchemaUnionBranches(schema);
  if (unionBranches.length === 0) return undefined;

  const unionTypes = unionBranches.map(getJsonSchemaType);
  if (unionTypes.some((type) => !type)) return undefined;

  const uniqueUnionTypes = new Set(unionTypes.filter((type) => type !== 'null'));
  return uniqueUnionTypes.size === 1 ? [...uniqueUnionTypes][0] : undefined;
};

/** 判断 JSON Schema property 是否能稳定投影为现有 NodeIO 手工控件。 */
const canProjectJsonSchemaToNodeInput = (schema: JsonSchemaPropertiesItemType): boolean => {
  const type = getJsonSchemaType(schema);
  if (!type || !['string', 'number', 'integer', 'boolean', 'object', 'array'].includes(type)) {
    return false;
  }

  const unionBranches = getJsonSchemaUnionBranches(schema);
  if (unionBranches.length > 0) {
    const branchTypes = unionBranches.map(getJsonSchemaType);
    if (branchTypes.some((item) => !item)) return false;

    const nonNullTypes = new Set(branchTypes.filter((item) => item !== 'null'));
    if (nonNullTypes.size !== 1) return false;
  }

  if (type !== 'array') return true;
  if (Array.isArray(schema.items)) return false;
  if (!schema.items) return true;

  const itemType = getJsonSchemaType(schema.items);
  return !!itemType && ['string', 'number', 'integer', 'boolean', 'object'].includes(itemType);
};

const getJsonSchemaEnumValues = (schema: unknown): unknown[] | undefined => {
  if (!isJsonSchemaValue(schema)) return undefined;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum;
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return [schema.const];

  const enumValues = getJsonSchemaUnionBranches(schema).flatMap(
    (branch) => getJsonSchemaEnumValues(branch) ?? []
  );
  return enumValues.length > 0 ? Array.from(new Set(enumValues)) : undefined;
};

const isJsonSchemaEnumOnly = (schema: unknown): boolean => {
  if (!isJsonSchemaValue(schema)) return false;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return true;
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) return true;

  const branches = getJsonSchemaUnionBranches(schema);
  return branches.length > 0 && branches.every(isJsonSchemaEnumOnly);
};

export const JSONSchemaInputTypeSchema = z
  .object({
    type: z.any().optional(),
    properties: z.record(z.string(), JsonSchemaPropertiesItemSchema).optional(),
    required: z.array(z.string()).optional()
  })
  .catchall(z.any());
export type JSONSchemaInputType = z.infer<typeof JSONSchemaInputTypeSchema>;

export const JSONSchemaOutputTypeSchema = z
  .object({
    type: z.any().optional(),
    properties: z.record(z.string(), JsonSchemaPropertiesItemSchema).optional(),
    required: z.array(z.string()).optional()
  })
  .catchall(z.any());
export type JSONSchemaOutputType = z.infer<typeof JSONSchemaOutputTypeSchema>;

export const getNodeInputTypeFromSchemaInputType = ({
  type,
  arrayItems,
  schema
}: {
  type: string | undefined;
  arrayItems?: unknown;
  schema?: unknown;
}) => {
  const schemaType = type ?? getJsonSchemaType(schema);

  // 无法从联合分支归一出共同类型时，交给 any 处理。
  if (!schemaType) return WorkflowIOValueTypeEnum.any;

  if (schemaType === 'string') return WorkflowIOValueTypeEnum.string;
  if (schemaType === 'number' || schemaType === 'integer') return WorkflowIOValueTypeEnum.number;
  if (schemaType === 'boolean') return WorkflowIOValueTypeEnum.boolean;
  if (schemaType === 'object') return WorkflowIOValueTypeEnum.object;

  // Array
  if (schemaType !== 'array') return WorkflowIOValueTypeEnum.any;
  const resolvedArrayItems = arrayItems ?? (isJsonSchemaValue(schema) ? schema.items : undefined);
  if (!resolvedArrayItems) return WorkflowIOValueTypeEnum.arrayAny;

  const itemType = getJsonSchemaType(resolvedArrayItems);
  if (itemType === 'string') return WorkflowIOValueTypeEnum.arrayString;
  if (itemType === 'number' || itemType === 'integer') return WorkflowIOValueTypeEnum.arrayNumber;
  if (itemType === 'boolean') return WorkflowIOValueTypeEnum.arrayBoolean;
  if (itemType === 'object') return WorkflowIOValueTypeEnum.arrayObject;

  return WorkflowIOValueTypeEnum.arrayAny;
};

/** 解析并严格校验手工工具参数 Schema，同时提取参数描述和工作流值类型。 */
export const parseToolParamJsonSchema = (schemaString: string) => {
  const schema = ToolParamJsonSchemaSchema.parse(JSON.parse(schemaString));
  const description = schema.description?.trim();
  if (!description) {
    throw new Error('JSON Schema property description is required');
  }

  return {
    description,
    schema,
    valueType: getNodeInputTypeFromSchemaInputType({
      type: schema.type,
      arrayItems: schema.items
    })
  };
};

/** 严格枚举控件的初始值优先取 schema.default 里的合法枚举值，没有时才回退到第一个枚举值。 */
const getStrictEnumInitialValue = ({
  schema,
  enumValues,
  multiple
}: {
  schema: JsonSchemaPropertiesItemType;
  enumValues: unknown[];
  multiple: boolean;
}) => {
  const findMatchingEnumValue = (value: unknown) =>
    enumValues.find((enumValue) => isEqual(enumValue, value));

  if (multiple) {
    if (!Array.isArray(schema.default)) return [];
    return schema.default.flatMap((item) => {
      const matchedValue = findMatchingEnumValue(item);
      return matchedValue === undefined ? [] : [matchedValue];
    });
  }
  return findMatchingEnumValue(schema.default) ?? enumValues[0];
};

/** 识别通过标准 JSON Schema `format: "modelId"` 声明的平台模型选择器字段（兼容可空联合）。 */
const isModelIdSchema = (schema: unknown): boolean => {
  if (!isJsonSchemaValue(schema) || getJsonSchemaType(schema) !== 'string') return false;
  if (schema.format === 'modelId') return true;

  const nonNullBranches = getJsonSchemaUnionBranches(schema).filter(
    (branch) => getJsonSchemaType(branch) !== 'null'
  );
  return nonNullBranches.length > 0 && nonNullBranches.every(isModelIdSchema);
};

/** 识别通过标准 JSON Schema `type: "array", items: { type: "string" }, format: "datasetIds"` 声明的知识库选择器字段（兼容可空联合）。 */
const isDatasetIdsSchema = (schema: unknown): boolean => {
  if (!isJsonSchemaValue(schema) || getJsonSchemaType(schema) !== 'array') return false;

  if (schema.format === 'datasetIds') {
    if (Array.isArray(schema.items)) return false;
    return getJsonSchemaType(schema.items) === 'string';
  }

  const nonNullBranches = getJsonSchemaUnionBranches(schema).filter(
    (branch) => getJsonSchemaType(branch) !== 'null'
  );
  return nonNullBranches.length > 0 && nonNullBranches.every(isDatasetIdsSchema);
};

const getNodeInputRenderTypeFromSchemaInputType = (
  schema: JsonSchemaPropertiesItemType,
  schemaType?: 'mcp' | 'http' | 'systemTool'
) => {
  const type = getJsonSchemaType(schema);
  if (isModelIdSchema(schema)) {
    return {
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
      selectedType: FlowNodeInputTypeEnum.selectLLMModel
    };
  }
  if (schemaType === 'systemTool' && isDatasetIdsSchema(schema)) {
    return {
      renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.selectDataset
    };
  }
  const enumSchema = type === 'array' ? schema.items : schema;
  const enumValues = getJsonSchemaEnumValues(enumSchema);
  const enumList = enumValues?.map(formatJsonSchemaEnumOption);
  const isStrictEnum = isJsonSchemaEnumOnly(enumSchema);
  const hasCandidateOptions = Boolean(enumList?.length) && !isStrictEnum;
  const candidateOptions = enumList?.length ? { list: enumList } : {};

  if (type === 'array' && isStrictEnum && enumValues?.length) {
    const value = getStrictEnumInitialValue({ schema, enumValues, multiple: true });
    const itemType = getJsonSchemaType(schema.items);
    if (itemType !== 'string') {
      return {
        value,
        renderTypeList: [FlowNodeInputTypeEnum.JSONEditor, FlowNodeInputTypeEnum.reference]
      };
    }
    return {
      value,
      renderTypeList: [FlowNodeInputTypeEnum.multipleSelect, FlowNodeInputTypeEnum.reference],
      list: enumList
    };
  }

  if (type === 'string' && isStrictEnum && enumValues?.length) {
    return {
      value: getStrictEnumInitialValue({ schema, enumValues, multiple: false }),
      renderTypeList: [FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.reference],
      list: enumList
    };
  }

  if (type === 'string') {
    return {
      ...candidateOptions,
      renderTypeList: [
        FlowNodeInputTypeEnum.input,
        ...(hasCandidateOptions ? [FlowNodeInputTypeEnum.select] : []),
        FlowNodeInputTypeEnum.reference
      ]
    };
  }
  if (type === 'number' || type === 'integer') {
    return {
      ...candidateOptions,
      ...(isStrictEnum && enumValues?.length
        ? { value: getStrictEnumInitialValue({ schema, enumValues, multiple: false }) }
        : {}),
      renderTypeList: [
        FlowNodeInputTypeEnum.numberInput,
        ...(hasCandidateOptions ? [FlowNodeInputTypeEnum.select] : []),
        FlowNodeInputTypeEnum.reference
      ],
      max: schema.maximum,
      min: schema.minimum
    };
  }
  if (type === 'boolean') {
    return {
      ...candidateOptions,
      ...(isStrictEnum && enumValues?.length
        ? { value: getStrictEnumInitialValue({ schema, enumValues, multiple: false }) }
        : {}),
      renderTypeList: [
        FlowNodeInputTypeEnum.switch,
        ...(hasCandidateOptions ? [FlowNodeInputTypeEnum.select] : []),
        FlowNodeInputTypeEnum.reference
      ]
    };
  }
  if (type === 'array') {
    return {
      ...candidateOptions,
      renderTypeList: [
        FlowNodeInputTypeEnum.JSONEditor,
        ...(hasCandidateOptions ? [FlowNodeInputTypeEnum.multipleSelect] : []),
        FlowNodeInputTypeEnum.reference
      ]
    };
  }
  return {
    ...candidateOptions,
    renderTypeList: [FlowNodeInputTypeEnum.JSONEditor, FlowNodeInputTypeEnum.reference]
  };
};

/** 将 JSON Schema enum 值规范成节点输入选项，避免响应 schema 因非字符串 value 解析失败。 */
const formatJsonSchemaEnumOption = (item: any) => {
  const value = String(item);
  return { label: value, value };
};

export const jsonSchema2NodeInput = ({
  jsonSchema = { type: 'Object' },
  schemaType,
  lang
}: {
  jsonSchema?: JSONSchemaInputType;
  schemaType: 'mcp' | 'http' | 'systemTool';
  lang?: string;
}): FlowNodeInputItemType[] => {
  if (!jsonSchema) return [];
  return Object.entries(jsonSchema?.properties || {}).map(([key, value]) => {
    const canProjectToNodeInput = canProjectJsonSchemaToNodeInput(value);
    const isModelId = isModelIdSchema(value);
    const isDatasetIds = schemaType === 'systemTool' && isDatasetIdsSchema(value);
    const valueType = isDatasetIds
      ? WorkflowIOValueTypeEnum.selectDataset
      : getNodeInputTypeFromSchemaInputType({
          type: getJsonSchemaType(value),
          arrayItems: value.items,
          schema: value
        });
    const rawNodeMetadata =
      schemaType === 'systemTool' ? value[JsonSchemaNodeInputMetadataKey] : undefined;
    const {
      isToolParam: _legacyIsToolParam,
      // 已发布的工具可能带有编辑器标记，配置调用参数时忽略。
      canEdit: _legacyCanEdit,
      defaultValue: metadataDefaultValue,
      ...nodeMetadata
    } = rawNodeMetadata ?? {};
    const localizedTitle = selectPluginText(value['x-i18n']?.title, lang);
    const localizedDescription =
      value['x-i18n']?.description !== undefined
        ? selectPluginText(value['x-i18n']?.description, lang)
        : (nodeMetadata?.description ?? value.description);
    const localizedPlaceholder =
      value['x-i18n']?.placeholder !== undefined
        ? selectPluginText(value['x-i18n']?.placeholder, lang)
        : (nodeMetadata?.placeholder ?? value.placeholder);

    return {
      ...(canProjectToNodeInput
        ? getNodeInputRenderTypeFromSchemaInputType(value, schemaType)
        : {
            renderTypeList: [FlowNodeInputTypeEnum.agentGenerated],
            selectedType: FlowNodeInputTypeEnum.agentGenerated
          }),
      // 模型与知识库 ID 强依赖部署实例与团队权限，不透传插件 Schema 静态默认值，必须由用户在配置中显式选择。
      ...(isModelId || isDatasetIds
        ? {}
        : {
            ...(value.default !== undefined ? { defaultValue: value.default } : {}),
            ...(metadataDefaultValue !== undefined ? { defaultValue: metadataDefaultValue } : {})
          }),
      ...nodeMetadata,
      key,
      label: localizedTitle || value.title || key,
      valueType: nodeMetadata?.valueType ?? valueType,
      description: localizedDescription,
      ...(localizedPlaceholder !== undefined ? { placeholder: localizedPlaceholder } : {}),
      // 模型与知识库选择字段严禁由 Agent 自动生成；MCP 普通参数未声明输入方式时默认交给 AI。
      ...(isModelId || isDatasetIds
        ? {
            canAgentGenerated: false,
            defaultToAgentGenerated: false
          }
        : {
            defaultToAgentGenerated: canProjectToNodeInput
              ? (value.isToolParam ?? (schemaType === 'mcp' ? true : undefined))
              : true
          }),
      customJsonSchema: cloneJsonSchemaProperty(value),
      toolDescription:
        schemaType === 'http'
          ? value['x-tool-description']
          : schemaType === 'systemTool'
            ? (nodeMetadata?.toolDescription ?? localizedDescription)
            : value.description || key,
      required:
        (Array.isArray(jsonSchema?.required) && jsonSchema.required.includes(key)) ||
        value?.required === true ||
        jsonSchema?.required?.includes(key)
    };
  });
};

/** 从系统工具 inputSchema 中提取模型与知识库选择器字段名，作为资源提取与运行时授权收窄的单一事实源。 */
export const extractSystemToolResourceKeys = (
  inputSchema: JSONSchemaInputType | undefined
): { modelKeys: string[]; datasetKeys: string[] } => {
  if (!inputSchema) return { modelKeys: [], datasetKeys: [] };

  const modelKeys: string[] = [];
  const datasetKeys: string[] = [];
  for (const schemaInput of jsonSchema2NodeInput({
    jsonSchema: inputSchema,
    schemaType: 'systemTool'
  })) {
    const renderType = getSelectedInputRenderType(schemaInput);
    if (renderType === FlowNodeInputTypeEnum.selectLLMModel) {
      modelKeys.push(schemaInput.key);
    } else if (renderType === FlowNodeInputTypeEnum.selectDataset) {
      datasetKeys.push(schemaInput.key);
    }
  }

  return { modelKeys, datasetKeys };
};

export const jsonSchema2NodeOutput = ({
  jsonSchema,
  lang
}: { jsonSchema?: JSONSchemaOutputType; lang?: string } = {}): FlowNodeOutputItemType[] => {
  if (!jsonSchema) return [];
  return Object.entries(jsonSchema?.properties || {}).map(([key, value]) => {
    // 多模态包装仅供模型使用，工作流引用直接指向其 value。
    const isModelContent = value[MODEL_CONTENT_SCHEMA_META_KEY] === MODEL_CONTENT_SCHEMA_KIND;
    const valueSchema = isModelContent && value.properties?.value ? value.properties.value : value;
    const valueType = getNodeInputTypeFromSchemaInputType({
      type: valueSchema.type,
      arrayItems: valueSchema.items,
      schema: valueSchema
    });
    const nodeMetadata = value[JsonSchemaNodeOutputMetadataKey];
    const { defaultValue: _defaultValue, ...metadataWithoutDefault } = nodeMetadata ?? {};
    const localizedTitle = selectPluginText(value['x-i18n']?.title, lang);
    const localizedDescription =
      value['x-i18n']?.description !== undefined
        ? selectPluginText(value['x-i18n']?.description, lang)
        : value.description;

    return {
      ...(!isModelContent && value.default !== undefined ? { defaultValue: value.default } : {}),
      ...(isModelContent ? metadataWithoutDefault : (nodeMetadata ?? {})),
      id: key,
      key,
      label: localizedTitle || value.title || key,
      required:
        (Array.isArray(jsonSchema?.required) && jsonSchema.required.includes(key)) ||
        value?.required === true ||
        jsonSchema?.required?.includes(key),
      type: nodeMetadata?.type ?? FlowNodeOutputTypeEnum.static,
      valueType: isModelContent ? valueType : (nodeMetadata?.valueType ?? valueType),
      description: localizedDescription
    };
  });
};

/** 从已解析的 OpenAPI 3 / Swagger 2 文档对象中同步提取首个 serverPath。 */
export const getOpenApiServerPathFromDocument = (doc: unknown): string => {
  if (!isPlainRecord(doc)) return '';
  if (Array.isArray(doc.servers) && doc.servers.length > 0) {
    const firstServer = doc.servers[0];
    if (isPlainRecord(firstServer) && typeof firstServer.url === 'string') {
      return firstServer.url.trim();
    }
    return '';
  }
  const host = typeof doc.host === 'string' ? doc.host.trim() : '';
  const basePath = typeof doc.basePath === 'string' ? doc.basePath.trim() : '';
  if (host || basePath) {
    const scheme =
      Array.isArray(doc.schemes) && typeof doc.schemes[0] === 'string' ? doc.schemes[0].trim() : '';
    return `${scheme || 'https'}://${host}${basePath}`;
  }
  return '';
};

export const str2OpenApiSchema = async (yamlStr = ''): Promise<OpenApiJsonSchema> => {
  try {
    const data = parseOpenAPISchemaString(yamlStr);
    const jsonSchema = (await SwaggerParser.dereference(data as any, {
      resolve: {
        file: false,
        http: false
      }
    })) as OpenAPIV3.Document;

    const serverPath = getOpenApiServerPathFromDocument(jsonSchema);

    const pathData = Object.keys(jsonSchema.paths)
      // OpenAPI Paths Object 允许 x-* 扩展元数据，跳过以免误解析为接口路径或在值为 null 时触发异常。
      .filter((path) => !path.startsWith('x-'))
      .map((path) => {
        const methodData: any = jsonSchema.paths[path];
        return Object.keys(methodData)
          .filter((method) =>
            ['get', 'post', 'put', 'delete', 'patch'].includes(method.toLocaleLowerCase())
          )
          .map((method) => {
            const methodInfo = methodData[method];
            if (methodInfo.deprecated) return;
            // OpenAPI 允许在路径层声明共享参数；同名同位置的操作参数覆盖路径参数。
            const parameters = [
              ...new Map(
                [...(methodData.parameters ?? []), ...(methodInfo.parameters ?? [])].map(
                  (parameter) => [`${parameter.in}:${parameter.name}`, parameter]
                )
              ).values()
            ];

            const requestBody = (() => {
              if (methodInfo?.requestBody) {
                return methodInfo.requestBody;
              }
              if (parameters.length) {
                const bodyParam = parameters.find(
                  (param: OpenAPIV3.ParameterObject) => param.in === 'body'
                );
                if (bodyParam) {
                  return {
                    content: {
                      'application/json': {
                        schema: bodyParam.schema
                      }
                    }
                  };
                }
              }
              return undefined;
            })();

            const result = {
              path,
              method,
              name: methodInfo.operationId || path,
              description: methodInfo.description || methodInfo.summary,
              params: parameters,
              request: requestBody,
              response: methodInfo.responses
            };
            return result;
          });
      })
      .flat()
      .filter(Boolean) as OpenApiJsonSchema['pathData'];
    return { pathData, serverPath };
  } catch {
    return Promise.reject(i18nT('common:plugin.Invalid Schema'));
  }
};
export const getSchemaValueType = (schema: { type: string; items?: { type: string } }) => {
  const typeMap: { [key: string]: WorkflowIOValueTypeEnum } = {
    string: WorkflowIOValueTypeEnum.arrayString,
    number: WorkflowIOValueTypeEnum.arrayNumber,
    integer: WorkflowIOValueTypeEnum.arrayNumber,
    boolean: WorkflowIOValueTypeEnum.arrayBoolean,
    object: WorkflowIOValueTypeEnum.arrayObject
  };

  if (schema?.type === 'integer') {
    return WorkflowIOValueTypeEnum.number;
  }

  if (schema?.type === 'array' && schema?.items) {
    const itemType = typeMap[schema.items.type];
    if (itemType) {
      return itemType;
    }
  }

  return schema?.type as WorkflowIOValueTypeEnum;
};

export const jsonSchema2SecretInput = ({
  jsonSchema = { type: 'Object' },
  lang
}: {
  jsonSchema?: JSONSchemaInputType;
  lang?: string;
}): InputConfigType[] | undefined => {
  if (!jsonSchema) return undefined;
  return Object.entries(jsonSchema?.properties || {}).map(([key, value]) => {
    const enumSchema = value.type === 'array' ? value.items : value;
    const enumValues = getJsonSchemaEnumValues(enumSchema);
    const isStrictEnum = isJsonSchemaEnumOnly(enumSchema);
    const workflowInputType = getNodeInputTypeFromSchemaInputType({
      type: value.type,
      arrayItems: value.items,
      schema: value
    });
    // inputType => inputConfig 里面的 inputType
    const inputType = (() => {
      if (value?.isSecret === true) return InputConfigInputTypeEnum.secret;
      if (isStrictEnum && enumValues?.length) return InputConfigInputTypeEnum.select;
      switch (workflowInputType) {
        case WorkflowIOValueTypeEnum.string:
          return InputConfigInputTypeEnum.input;
        case WorkflowIOValueTypeEnum.number:
          return InputConfigInputTypeEnum.numberInput;
        case WorkflowIOValueTypeEnum.boolean:
          return InputConfigInputTypeEnum.switch;
        case WorkflowIOValueTypeEnum.object:
          return InputConfigInputTypeEnum.input;
        case WorkflowIOValueTypeEnum.arrayString:
        case WorkflowIOValueTypeEnum.arrayNumber:
        case WorkflowIOValueTypeEnum.arrayBoolean:
        case WorkflowIOValueTypeEnum.arrayObject:
        case WorkflowIOValueTypeEnum.arrayAny:
          return InputConfigInputTypeEnum.select;
        case WorkflowIOValueTypeEnum.any:
        default:
          return InputConfigInputTypeEnum.input;
      }
    })();
    const localizedTitle = selectPluginText(value['x-i18n']?.title, lang);
    const localizedDescription =
      value['x-i18n']?.description !== undefined
        ? selectPluginText(value['x-i18n']?.description, lang)
        : value.description;
    const localizedPlaceholder =
      value['x-i18n']?.placeholder !== undefined
        ? selectPluginText(value['x-i18n']?.placeholder, lang)
        : typeof value.placeholder === 'string'
          ? value.placeholder
          : undefined;
    return {
      inputType,
      key,
      label: localizedTitle || value.title || key,
      description: localizedDescription,
      ...(localizedPlaceholder !== undefined ? { placeholder: localizedPlaceholder } : {}),
      required:
        (Array.isArray(jsonSchema?.required) && jsonSchema.required.includes(key)) ||
        value?.required === true ||
        jsonSchema?.required?.includes(key),
      ...(enumValues
        ? { list: enumValues.map((v: unknown) => ({ label: String(v), value: String(v) })) }
        : {})
    } satisfies InputConfigType;
  });
};

const cloneJsonSchemaProperty = (
  schema?: JsonSchemaPropertiesItemType
): JsonSchemaPropertiesItemType => {
  if (!schema) return { ...toolValueTypeList[0].jsonSchema };
  return cloneDeep(schema);
};

const getJsonSchemaPropertyFromValueType = (
  valueType?: WorkflowIOValueTypeEnum
): JsonSchemaPropertiesItemType => {
  // Node IO 的 valueType 混合了数据类型和编辑器/运行时语义。JSON Schema 只能表达
  // 工具调用所需的通用数据结构；这里显式处理无法无损表达的类型，避免缺失映射时
  // 默认退化成 string，误导系统工具、MCP/HTTP 工具和模型侧参数 contract。
  if (valueType === WorkflowIOValueTypeEnum.any) return {};
  if (valueType === WorkflowIOValueTypeEnum.arrayAny) return { type: 'array' };
  if (valueType === WorkflowIOValueTypeEnum.arrayObject) {
    return {
      type: 'array',
      items: {
        type: 'object'
      }
    };
  }
  if (
    valueType === WorkflowIOValueTypeEnum.chatHistory ||
    valueType === WorkflowIOValueTypeEnum.datasetQuote
  ) {
    return {
      type: 'array',
      items: {
        type: 'object'
      }
    };
  }
  if (
    valueType === WorkflowIOValueTypeEnum.dynamic ||
    valueType === WorkflowIOValueTypeEnum.selectDataset ||
    valueType === WorkflowIOValueTypeEnum.selectApp
  ) {
    return {};
  }

  return cloneJsonSchemaProperty(
    valueType ? valueTypeJsonSchemaMap[valueType] : toolValueTypeList[0].jsonSchema
  );
};

const getEnumValuesFromNodeInput = (input: FlowNodeInputItemType) => {
  // Agent 生成只改变输入来源，枚举约束仍由原始手工控件决定。
  const manualRenderType = getToolInputManualRenderType(input);
  const hasStrictEnumRenderType =
    manualRenderType !== undefined &&
    [FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.multipleSelect].includes(manualRenderType);

  return [
    hasStrictEnumRenderType ? input.list?.map((item) => item.value).filter(Boolean) : undefined,
    input.enums?.map((item) => item.value).filter(Boolean),
    input.enum?.split('\n').filter(Boolean)
  ].find((enumValues) => enumValues && enumValues.length > 0);
};

const setEnumValuesToJsonSchemaProperty = ({
  schema,
  enumValues
}: {
  schema: JsonSchemaPropertiesItemType;
  enumValues?: string[];
}) => {
  if (!enumValues?.length) return schema;

  if (schema.type === 'array') {
    return {
      ...schema,
      items: {
        ...(schema.items && typeof schema.items === 'object' ? schema.items : {}),
        enum: enumValues
      }
    };
  }

  return {
    ...schema,
    enum: enumValues
  };
};

export const nodeInput2JsonSchemaProperty = (
  input: FlowNodeInputItemType,
  { includeNodeMetadata = false }: { includeNodeMetadata?: boolean } = {}
): JsonSchemaPropertiesItemType => {
  const nodeMetadata = includeNodeMetadata ? getNodeInputJsonSchemaMetadata(input) : undefined;
  if (input.customJsonSchema) {
    const customSchema = cloneJsonSchemaProperty(input.customJsonSchema);
    return {
      ...customSchema,
      ...(input.defaultToAgentGenerated !== undefined
        ? { isToolParam: input.defaultToAgentGenerated }
        : {}),
      ...(nodeMetadata ? { [JsonSchemaNodeInputMetadataKey]: nodeMetadata } : {})
    };
  }

  const schema = setEnumValuesToJsonSchemaProperty({
    schema: getJsonSchemaPropertyFromValueType(input.valueType),
    enumValues: getEnumValuesFromNodeInput(input)
  });

  return {
    ...schema,
    title: input.label || input.key,
    description: input.toolDescription || input.description || input.label || input.key,
    ...(input.defaultValue !== undefined ? { default: input.defaultValue } : {}),
    ...(typeof input.min === 'number' ? { minimum: input.min } : {}),
    ...(typeof input.max === 'number' ? { maximum: input.max } : {}),
    ...(input.toolDescription ? { toolDescription: input.toolDescription } : {}),
    ...(input.defaultToAgentGenerated !== undefined
      ? { isToolParam: input.defaultToAgentGenerated }
      : {}),
    ...(nodeMetadata ? { [JsonSchemaNodeInputMetadataKey]: nodeMetadata } : {})
  };
};

export const nodeInputs2JsonSchema = ({
  inputs = [],
  includeNodeMetadata = false,
  filterInternalInputs = false
}: {
  inputs?: FlowNodeInputItemType[];
  includeNodeMetadata?: boolean;
  filterInternalInputs?: boolean;
}): JSONSchemaInputType => {
  const convertedInputs = filterInternalInputs
    ? inputs.filter((input) => !input.renderTypeList.includes(FlowNodeInputTypeEnum.hidden))
    : inputs;
  const properties = convertedInputs.reduce<Record<string, JsonSchemaPropertiesItemType>>(
    (acc, input) => {
      acc[input.key] = nodeInput2JsonSchemaProperty(input, { includeNodeMetadata });
      return acc;
    },
    {}
  );
  const required = convertedInputs.filter((input) => input.required).map((input) => input.key);

  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {})
  };
};

const modelSchemaIgnoredKeys = new Set(['title', 'default', 'isToolParam', 'x-i18n']);
const schemaDataKeywords = new Set(['const', 'enum', 'examples']);

/** 生成模型 schema 副本时移除不会参与工具调用协议的展示与默认值 annotation。 */
const stripModelSchemaAnnotations = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripModelSchemaAnnotations);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      if (modelSchemaIgnoredKeys.has(key)) return [];
      // enum/const/examples 是数据本身，其中可能合法包含名为 title/default 的业务字段。
      return [[key, schemaDataKeywords.has(key) ? child : stripModelSchemaAnnotations(child)]];
    })
  );
};

/**
 * 根据工具输入的最终来源过滤模型可见 JSON Schema。
 * 已知输入只允许 Agent 生成项进入模型；schema 中没有对应节点输入的扩展字段仍可通过
 * isToolParam 显式声明，兼容 HTTP 等直接提供 JSON Schema 的工具。
 */
export const buildModelVisibleToolJsonSchema = ({
  inputs,
  toolParams,
  jsonSchema
}: {
  inputs?: FlowNodeInputItemType[];
  toolParams: FlowNodeInputItemType[];
  jsonSchema?: Record<string, any>;
}) => {
  if (!jsonSchema) {
    return stripModelSchemaAnnotations(nodeInputs2JsonSchema({ inputs: toolParams }));
  }

  const inputKeys = new Set(inputs?.map((input) => input.key) ?? []);
  const modelVisibleKeys = new Set(toolParams.map((input) => input.key));
  const inputSchema = nodeInputs2JsonSchema({ inputs: toolParams });
  const hasSchemaProperties =
    !!jsonSchema.properties && Object.keys(jsonSchema.properties).length > 0;
  const properties = hasSchemaProperties ? jsonSchema.properties : inputSchema.properties;
  const isModelVisibleKey = (key: string) => {
    if (modelVisibleKeys.has(key)) return true;
    if (inputKeys.has(key)) return false;
    return (properties[key] as { isToolParam?: boolean } | undefined)?.isToolParam === true;
  };
  const required = (hasSchemaProperties ? jsonSchema.required : inputSchema.required)?.filter(
    isModelVisibleKey
  );

  return stripModelSchemaAnnotations({
    ...jsonSchema,
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(properties).filter(([key]) => isModelVisibleKey(key))
    ),
    ...(required
      ? { required }
      : hasSchemaProperties && 'required' in jsonSchema
        ? { required: jsonSchema.required }
        : {})
  });
};

export const nodeOutput2JsonSchemaProperty = (
  output: FlowNodeOutputItemType,
  { includeNodeMetadata = false }: { includeNodeMetadata?: boolean } = {}
): JsonSchemaPropertiesItemType => ({
  ...getJsonSchemaPropertyFromValueType(output.valueType),
  title: output.label || output.key,
  description: output.description || '',
  ...(output.defaultValue !== undefined ? { default: output.defaultValue } : {}),
  ...(includeNodeMetadata
    ? { [JsonSchemaNodeOutputMetadataKey]: getNodeOutputJsonSchemaMetadata(output) }
    : {})
});

export const nodeOutputs2JsonSchema = ({
  outputs = [],
  includeNodeMetadata = false
}: {
  outputs?: FlowNodeOutputItemType[];
  includeNodeMetadata?: boolean;
} = {}): JSONSchemaOutputType => {
  const properties = outputs.reduce<Record<string, JsonSchemaPropertiesItemType>>((acc, output) => {
    acc[output.key] = nodeOutput2JsonSchemaProperty(output, { includeNodeMetadata });
    return acc;
  }, {});
  const required = outputs.filter((output) => output.required).map((output) => output.key);

  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {})
  };
};

export const inputConfig2JsonSchemaProperty = (
  inputConfig: InputConfigType
): JsonSchemaPropertiesItemType => {
  const schema = (() => {
    switch (inputConfig.inputType) {
      case InputConfigInputTypeEnum.numberInput:
        return { type: 'number' };
      case InputConfigInputTypeEnum.switch:
        return { type: 'boolean' };
      case InputConfigInputTypeEnum.secret:
        return { type: 'string', isSecret: true };
      case InputConfigInputTypeEnum.select:
      case InputConfigInputTypeEnum.input:
      default:
        return { type: 'string' };
    }
  })() satisfies JsonSchemaPropertiesItemType;

  return {
    ...setEnumValuesToJsonSchemaProperty({
      schema,
      enumValues: inputConfig.list?.map((item) => item.value).filter(Boolean)
    }),
    title: inputConfig.label || inputConfig.key,
    description: inputConfig.description || ''
  };
};

export const inputConfigs2JsonSchema = ({
  inputConfigs = []
}: {
  inputConfigs?: InputConfigType[];
} = {}): JSONSchemaInputType => {
  const properties = inputConfigs.reduce<Record<string, JsonSchemaPropertiesItemType>>(
    (acc, inputConfig) => {
      acc[inputConfig.key] = inputConfig2JsonSchemaProperty(inputConfig);
      return acc;
    },
    {}
  );
  const required = inputConfigs
    .filter((inputConfig) => inputConfig.required)
    .map((item) => item.key);

  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {})
  };
};
