import { DatasetTypeEnum } from '../../dataset/constants';
import {
  WorkflowIOValueTypeEnum,
  WorkflowTimeGranularityValues,
  NodeInputKeyEnum,
  NodeOutputKeyEnum
} from '../constants';
import { FlowNodeInputTypeEnum, FlowNodeOutputTypeEnum } from '../node/constant';
import { SecretValueTypeSchema } from '../../../common/secret/type';
import z from 'zod';
import { BoolSchema, IntSchema, NumSchema, optionalNullToUndefined } from '../../../common/zod';
import { optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import { JsonValueOpenApiMeta } from '../../../common/zod/openapi';

/** 工作流 IO 数据类型写契约（历史非法值由上游 migration/legacy/structure 归一化为 any 后进入）。 */
export const WorkflowIOValueTypeWriteSchema = strictEnum(WorkflowIOValueTypeEnum, {
  reason: '工作流 IO 数据类型规范契约强校验，拒绝未登记值类型写入或通过校验'
});

/** 工作流节点输入渲染组件类型写契约（历史非法值由上游 migration/legacy/structure 过滤后进入）。 */
export const FlowNodeInputTypeWriteSchema = strictEnum(FlowNodeInputTypeEnum, {
  reason: '工作流节点输入渲染组件类型规范契约强校验，拒绝未登记组件类型'
});

/* Dataset node */
export const SelectedDatasetSchema = z.object({
  datasetId: z.string().meta({
    description: '可选知识库 ID'
  }),
  avatar: optionalNullToUndefined(z.string()).meta({
    description: '可选知识库头像'
  }),
  name: z.string().meta({
    description: '可选知识库名称'
  }),
  type: optionalFallbackEnum(DatasetTypeEnum).meta({
    description: '可选知识库类型快照'
  }),
  vectorModel: z.object({
    modelId: z.string().optional().meta({
      description: '知识库绑定的向量模型 ID'
    }),
    model: z.string().meta({
      description: '知识库使用的向量模型（兼容历史数据）'
    })
  }),
  /** 资源异常状态码（如 resource_missing, resource_no_permission），正常时为 undefined */
  error: z.string().optional()
});
export type SelectedDatasetType = z.infer<typeof SelectedDatasetSchema>;

export const StoredSelectedDatasetSchema = z.object({
  datasetId: z.string().meta({
    description: '知识库 ID'
  }),
  avatar: optionalNullToUndefined(z.string()).meta({
    description: '知识库头像快照'
  }),
  name: z.string().optional().meta({
    description: '知识库名称快照'
  }),
  type: optionalFallbackEnum(DatasetTypeEnum).meta({
    description: '知识库类型快照'
  }),
  vectorModel: z
    .object({
      modelId: z.string().optional(),
      model: z.string().optional()
    })
    .optional()
    .meta({
      description: '知识库向量模型快照'
    })
});
// Dynamic input field configuration
export const CustomFieldConfigTypeSchema = z.object({
  // reference
  selectValueTypeList: z.array(WorkflowIOValueTypeWriteSchema).optional().meta({
    description: '自定义输入允许选择的数据类型列表'
  }), // 可以选哪个数据类型, 只有1个的话,则默认选择
  showDefaultValue: BoolSchema.optional().meta({
    description: '是否在编辑器中展示默认值配置'
  }),
  showDescription: BoolSchema.optional().meta({
    description: '是否在编辑器中展示字段说明配置'
  }),
  hideBottomDivider: BoolSchema.optional().meta({
    description: '是否隐藏变量编辑区域底部分割线'
  })
});
export type CustomFieldConfigType = z.infer<typeof CustomFieldConfigTypeSchema>;

const InputEnumOptionSchema = z.object({
  value: z.string().meta({
    description: '枚举项实际值'
  }),
  label: z.string().optional().meta({
    description: '枚举项展示名称'
  })
});

const InputSelectOptionSchema = z.object({
  label: z.string().optional().meta({
    description: '变量选项展示名称'
  }),
  value: z.string().meta({
    description: '变量选项实际值'
  }),
  icon: z.string().optional().meta({
    description: '变量选项图标'
  }),
  description: z.string().optional().meta({
    description: '变量选项说明'
  })
});

export const InputComponentPropsTypeSchema = z.object({
  key: strictEnum(NodeInputKeyEnum, {
    reason: '输入键保留内置键枚举提示并通过 .or(z.string()) 兼容任意自定义输入键'
  })
    .or(z.string())
    .meta({
      description: '变量键名，用于在提示词或工作流中引用该输入'
    }),
  label: z.string().meta({
    description: '变量展示名称'
  }),

  valueType: WorkflowIOValueTypeWriteSchema.optional().meta({
    description: '变量值的数据类型'
  }),
  required: BoolSchema.optional().meta({
    description: '该变量是否必填'
  }),
  defaultValue: z
    .any()
    .optional()
    .meta({
      description: '变量默认值',
      ...JsonValueOpenApiMeta
    }),

  // 不同组件的配置嘻嘻
  referencePlaceholder: z.string().optional().meta({
    description: '引用变量时展示的占位提示'
  }),
  isRichText: BoolSchema.optional().meta({
    description: '是否使用富文本编辑器输入'
  }), // Prompt editor
  placeholder: z.string().optional().meta({
    description: '变量输入框占位提示'
  }), // input,textarea
  maxLength: IntSchema.optional().meta({
    description: '文本变量最大输入长度'
  }), // input,textarea
  minLength: IntSchema.optional().meta({
    description: '文本变量最小输入长度'
  }), // password
  list: z
    .array(
      InputSelectOptionSchema.transform((item) => ({
        ...item,
        label: item.label ?? item.value
      })).pipe(InputSelectOptionSchema.required({ label: true }))
    )
    .optional()
    .meta({
      description: '选择类变量的可选项'
    }), // select
  markList: z
    .array(
      z.object({
        label: z.string().meta({
          description: '刻度展示名称'
        }),
        value: NumSchema.meta({
          description: '刻度值'
        })
      })
    )
    .optional()
    .meta({
      description: '数值滑块变量的刻度配置'
    }), // slider
  step: NumSchema.optional().meta({
    description: '数值变量步进值'
  }), // slider
  max: NumSchema.optional().meta({
    description: '数值变量最大值'
  }), // slider, number input
  min: NumSchema.optional().meta({
    description: '数值变量最小值'
  }), // slider, number input
  precision: NumSchema.optional().meta({
    description: '数值变量小数精度'
  }), // number input

  canSelectFile: BoolSchema.optional().meta({
    description: '该变量是否允许选择普通文件'
  }), // file select
  canSelectImg: BoolSchema.optional().meta({
    description: '该变量是否允许选择图片'
  }), // file select
  canSelectVideo: BoolSchema.optional().meta({
    description: '该变量是否允许选择视频'
  }), // file select
  canSelectAudio: BoolSchema.optional().meta({
    description: '该变量是否允许选择音频'
  }), // file select
  canSelectCustomFileExtension: BoolSchema.optional().meta({
    description: '该变量是否允许选择自定义扩展名文件'
  }), // file select
  customFileExtensionList: z.array(z.string()).optional().meta({
    description: '该变量允许选择的自定义文件扩展名列表'
  }), // file select
  canLocalUpload: BoolSchema.optional().meta({
    description: '该变量是否允许从本地上传文件'
  }), // file select
  canUrlUpload: BoolSchema.optional().meta({
    description: '该变量是否允许通过 URL 引入文件'
  }), // file select
  maxFiles: IntSchema.optional().meta({
    description: '该变量允许选择的最大文件数量'
  }), // file select

  // Time
  timeGranularity: strictEnum(WorkflowTimeGranularityValues, {
    reason:
      '工作流时间输入与变量粒度规范契约强校验；历史非法粒度由上游 migration/legacy/structure 清理后进入'
  })
    .optional()
    .meta({
      description: '时间变量的选择粒度'
    }), // time point select, time range select
  timeRangeStart: z.string().optional().meta({
    description: '时间范围变量的起始时间'
  }), // time range select
  timeRangeEnd: z.string().optional().meta({
    description: '时间范围变量的结束时间'
  }), // time range select

  // dataset select
  datasetOptions: z.array(SelectedDatasetSchema).optional().meta({
    description: '知识库选择变量的可选知识库列表'
  }),

  // dynamic input
  customInputConfig: CustomFieldConfigTypeSchema.optional().meta({
    description: '变量在编辑器中的自定义输入配置'
  }),

  enums: z
    .array(
      InputEnumOptionSchema.transform((item) => ({
        ...item,
        label: item.label ?? item.value
      })).pipe(InputEnumOptionSchema.required({ label: true }))
    )
    .optional()
    .meta({
      description: '已废弃：旧版枚举变量选项',
      deprecated: true
    })
});
export const InputConfigInputTypeSchema = strictEnum(
  ['input', 'numberInput', 'secret', 'switch', 'select'] as const,
  {
    reason: '系统密钥输入配置控件类型强校验，供密钥迁移 safeParse 判定与配置契约共用'
  }
);

export const InputConfigInputTypeEnum = InputConfigInputTypeSchema.enum;

/** 系统密钥输入配置 */
export const InputConfigTypeSchema = z.object({
  key: z.string().meta({
    description: '输入配置键名'
  }),
  label: z.string().meta({
    description: '输入配置展示名称'
  }),
  description: z.string().optional().meta({
    description: '输入配置说明'
  }),
  placeholder: z.string().optional().meta({
    description: '输入配置占位提示'
  }),
  required: BoolSchema.optional().meta({
    description: '该输入配置是否必填'
  }),
  inputType: InputConfigInputTypeSchema.meta({
    description: '输入配置渲染组件类型'
  }),
  value: z
    .union([
      SecretValueTypeSchema,
      z.object({ value: z.union([z.number(), z.boolean()]) }).strict()
    ])
    .optional()
    .meta({
      description: '输入配置默认值或密钥值'
    }),

  // Selector
  list: z
    .array(
      z.object({
        label: z.string().meta({
          description: '配置项展示名称'
        }),
        value: z.string().meta({
          description: '配置项实际值'
        })
      })
    )
    .optional()
    .meta({
      description: '选择类输入配置的可选项'
    })
});
export type InputConfigType = z.infer<typeof InputConfigTypeSchema>;

// Workflow node input
export const FlowNodeInputItemTypeSchema = InputComponentPropsTypeSchema.extend({
  selectedType: FlowNodeInputTypeWriteSchema.optional().meta({
    description: '多类型输入当前选中的渲染组件类型'
  }),
  renderTypeList: z.array(FlowNodeInputTypeWriteSchema).meta({
    description: '该输入在编辑器中允许使用的渲染组件类型'
  }), // Node Type. Decide on a render style
  valueDesc: z.string().optional().meta({
    description: '输入值说明，通常用于展示引用值含义'
  }), // data desc
  value: z
    .any()
    .optional()
    .meta({
      description: '节点输入当前值',
      ...JsonValueOpenApiMeta
    }),

  debugLabel: z.string().optional().meta({
    description: '调试模式下展示的输入名称'
  }),

  description: z.string().optional().meta({
    description: '节点输入说明'
  }), // field desc
  toolDescription: z.string().optional().meta({
    description: '作为工具调用参数时的语义说明'
  }),
  defaultToAgentGenerated: BoolSchema.optional().meta({
    description: '工具输入缺少保存选择时，是否默认由 Agent 生成'
  }),
  canAgentGenerated: BoolSchema.optional().meta({
    description: '该输入是否允许由 Agent 生成；未设置时按输入组件类型判断'
  }),
  customJsonSchema: z.record(z.string(), z.any()).optional().meta({
    description: '工具参数自定义 JSON Schema 的 property 定义'
  }),

  enum: z.string().optional().meta({
    description: '已废弃：旧版枚举配置'
  }),
  inputList: z.array(InputConfigTypeSchema).optional().meta({
    description: '系统输入配置项列表'
  }), // when key === 'system_input_config', this field is used

  // render components params
  canEdit: BoolSchema.optional().meta({
    description: '该输入是否允许在编辑器中修改'
  }), // dynamic inputs
  isPro: BoolSchema.optional().meta({
    description: '该输入是否为商业版能力'
  }), // Pro version field
  isToolOutput: BoolSchema.optional().meta({
    description: '该输入是否来自工具输出'
  }),

  deprecated: BoolSchema.optional().meta({
    description: '该输入是否已废弃'
  }) // node deprecated
});
export type FlowNodeInputItemType = z.infer<typeof FlowNodeInputItemTypeSchema>;

/** MCP/HTTP 引用节点只保留 IO 配置；value/defaultValue 内的业务对象不做递归裁剪。 */
export const ToolReferenceNodeInputTypeSchema = FlowNodeInputItemTypeSchema.omit({
  customJsonSchema: true
});

/** 工作流输出的纯数据契约，供存储、运行时、Core、CLI 和 API 共用。 */
export const FlowNodeOutputItemTypeSchema = z.object({
  id: z.string().meta({
    description: '节点输出 ID'
  }),
  key: strictEnum(NodeOutputKeyEnum, {
    reason: '输出键保留内置键枚举提示并通过 .or(z.string()) 兼容任意自定义输出键'
  })
    .or(z.string())
    .meta({
      description: '节点输出键名，用于被下游节点引用'
    }),
  type: strictEnum(FlowNodeOutputTypeEnum, {
    reason:
      '工作流节点输出类型规范契约强校验；历史非法值由上游 migration/legacy/structure 归一化为 static'
  }).meta({
    description: '节点输出渲染和生成方式'
  }),
  valueType: WorkflowIOValueTypeWriteSchema.optional().meta({
    description: '节点输出值的数据类型'
  }),
  valueDesc: z.string().optional().meta({
    description: '输出值说明，通常用于展示引用值含义'
  }),
  value: z
    .any()
    .optional()
    .meta({
      description: '节点输出默认值或静态值',
      ...JsonValueOpenApiMeta
    }),

  label: z.string().optional().meta({
    description: '节点输出展示名称'
  }),
  description: z.string().optional().meta({
    description: '节点输出说明'
  }),
  defaultValue: z
    .any()
    .optional()
    .meta({
      description: '节点输出默认值',
      ...JsonValueOpenApiMeta
    }),
  required: BoolSchema.optional().meta({
    description: '该输出是否为必需输出'
  }),

  invalid: BoolSchema.optional().meta({
    description: '该输出当前是否不可用'
  }),
  customFieldConfig: CustomFieldConfigTypeSchema.optional().meta({
    description: '动态输出项编辑配置'
  }),
  deprecated: BoolSchema.optional().meta({
    description: '该输出是否已废弃'
  })
});
export type FlowNodeOutputItemType = z.infer<typeof FlowNodeOutputItemTypeSchema>;

/* Reference */
export const ReferenceItemValueTypeSchema = z.tuple([z.string(), z.string().optional()]);
export type ReferenceItemValueType = z.infer<typeof ReferenceItemValueTypeSchema>;
export const ReferenceArrayValueTypeSchema = z.array(ReferenceItemValueTypeSchema);
export type ReferenceArrayValueType = z.infer<typeof ReferenceArrayValueTypeSchema>;
export const ReferenceValueTypeSchema = z.union([
  ReferenceItemValueTypeSchema,
  ReferenceArrayValueTypeSchema
]);
export type ReferenceValueType = z.infer<typeof ReferenceValueTypeSchema>;

/* http node */
export const HttpParamAndHeaderItemTypeSchema = z.object({
  key: z.string(),
  type: z.string(),
  value: z.string()
});
export type HttpParamAndHeaderItemType = z.infer<typeof HttpParamAndHeaderItemTypeSchema>;

/**
 * 已删除引用来源的历史展示元数据（根级稀疏数组）。
 * 只在来源消失时捕获，导出前按「来源仍缺失且仍有 consumer」压缩，因此不是全量引用表。
 */
export const WorkflowReferenceSnapshotSchema = z.object({
  reference: z.tuple([z.string().min(1), z.string().min(1)]).meta({
    description: '[来源节点 ID, 输出 ID]，指向已消失的引用来源',
    example: ['removed-node', 'result']
  }),
  sourceLabel: z.string().optional().meta({
    description: '来源节点被删除时的展示名'
  }),
  outputLabel: z.string().optional().meta({
    description: '来源输出被删除时的展示名'
  }),
  localizeOutputLabel: z.literal(true).optional().meta({
    description: '输出名称为内置模板翻译键时设置，省略则保留原文'
  }),
  icon: z.string().optional().meta({
    description: '来源节点被删除时的图标'
  })
});
export type WorkflowReferenceSnapshot = z.infer<typeof WorkflowReferenceSnapshotSchema>;
export const WorkflowReferenceSnapshotsSchema = z.array(WorkflowReferenceSnapshotSchema).meta({
  example: [
    { reference: ['removed-node', 'result'], sourceLabel: '历史代码节点', outputLabel: '结果' }
  ]
});

export type EditorVariablePickerType = {
  key: string;
  label: string;
  required?: boolean;
  icon?: string;
  valueType?: WorkflowIOValueTypeEnum;
  valueDesc?: string;
};
