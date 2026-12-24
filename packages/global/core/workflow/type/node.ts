import { FlowNodeTypeEnum, NodeColorSchemaEnum } from '../node/constant';
import { WorkflowDiagnosticCodeEnum, WorkflowCheckIssueCodeEnum } from '../diagnostic/constants';
import { FlowNodeInputItemTypeSchema, FlowNodeOutputItemTypeSchema } from './io';
import { FlowNodeTemplateOutputItemTypeSchema } from '../template/output';
import { HttpToolConfigReadSchema, HttpToolConfigTypeSchema } from '../../app/tool/httpTool/type';
import { McpToolConfigSchema } from '../../app/tool/mcpTool/type';
import { ToolSetToolSummarySchema } from '../../app/tool/toolSet/type';
import { ParentIdSchema } from '../../../common/parentFolder/type';
import { ClientInteractiveCardSchema } from '../template/system/interactive/type';
import { StoreSecretValueTypeSchema } from '../../../common/secret/type';
import { PluginStatusSchema, PluginTextSchema } from '../../plugin/type';
import { SourceMemberSchema } from '../../../support/user/type';
import z from 'zod';
import { BoolSchema, NumSchema } from '../../../common/zod';
import { strictEnum } from '../../../common/zod/enum';
import { WorkflowIssueCodeSchema } from '../editor/issueCode';
import { LanguageSchema } from '../../../common/i18n/type';
import { PluginEnginesSchema } from '../../../sdk/fastgpt-plugin';

/** 工作流节点类型写契约（历史非法或已废弃节点类型由上游 migration/legacy/structure 降级为 emptyNode 后进入）。 */
export const FlowNodeTypeWriteSchema = strictEnum(FlowNodeTypeEnum, {
  reason: '工作流节点类型规范契约强校验，拒绝未登记节点类型写入或进入执行边界'
});

/** 工作流诊断码强校验写契约（对外稳定协议枚举，供诊断核心与编辑器检查共用）。 */
export const WorkflowDiagnosticCodeWriteSchema = strictEnum(WorkflowDiagnosticCodeEnum, {
  reason: '工作流诊断码为对外稳定协议枚举，拒绝未登记诊断码'
});

export const McpToolSetRuntimeConfigSchema = z.object({
  url: z.string().meta({
    description: 'MCP 服务地址'
  }),
  headerSecret: StoreSecretValueTypeSchema.nullish().meta({
    description: 'MCP 服务请求头密钥配置'
  }),
  toolList: z.array(McpToolConfigSchema).meta({
    description: 'MCP 工具集包含的工具列表'
  })
});
export type McpToolSetRuntimeConfigType = z.infer<typeof McpToolSetRuntimeConfigSchema>;

export const McpToolSetNodeConfigSchema = z
  .object({
    url: z.string().meta({
      description: 'MCP 服务地址',
      example: 'https://mcp.example.com/sse'
    }),
    headerSecret: StoreSecretValueTypeSchema.nullish().meta({
      description: 'MCP 服务请求头密钥配置'
    }),
    toolList: z.array(ToolSetToolSummarySchema.strict()).meta({
      description: 'MCP 工具名称与描述摘要'
    })
  })
  .strict();
export type McpToolSetNodeConfigType = z.infer<typeof McpToolSetNodeConfigSchema>;

export const HttpToolSetRuntimeConfigSchema = z.object({
  toolList: z.array(HttpToolConfigTypeSchema).meta({
    description: 'HTTP 工具集包含的工具列表'
  }),
  baseUrl: z.string().optional().meta({
    description: 'HTTP 工具集请求基础地址'
  }),
  apiSchemaStr: z.string().optional().meta({
    description: 'HTTP 工具集导入的 OpenAPI Schema 原始内容'
  }),
  customHeaders: z.string().optional().meta({
    description: 'HTTP 工具集公共请求头 JSON 字符串'
  }),
  headerSecret: StoreSecretValueTypeSchema.nullish().meta({
    description: 'HTTP 工具集请求头密钥配置'
  })
});

/** 持久化读边界使用的 HTTP 工具集运行时配置契约：单条工具未知 `staticBody.type` 降级为 `'unknown'`，避免阻断同组其余工具读取。 */
export const HttpToolSetRuntimeConfigReadSchema = HttpToolSetRuntimeConfigSchema.extend({
  toolList: z.array(HttpToolConfigReadSchema).meta({
    description: 'HTTP 工具集包含的工具列表'
  })
});

export const HttpToolSetNodeConfigSchema = z
  .object({
    toolList: z.array(ToolSetToolSummarySchema.strict()).meta({
      description: 'HTTP 工具名称与描述摘要'
    }),
    apiSchemaUrl: z.string().optional().meta({
      description: 'HTTP 工具集 OpenAPI 文档地址',
      example: 'https://api.example.com/openapi.json'
    }),
    baseUrl: z.string().optional().meta({
      description: 'HTTP 工具集请求基础地址',
      example: 'https://gateway.example.com/v2'
    }),
    customHeaders: z.string().optional().meta({
      description: 'HTTP 工具集公共请求头 JSON 字符串'
    }),
    headerSecret: StoreSecretValueTypeSchema.nullish().meta({
      description: 'HTTP 工具集请求头密钥配置'
    })
  })
  .strict();
export type HttpToolSetNodeConfigType = z.infer<typeof HttpToolSetNodeConfigSchema>;

export const HttpToolRuntimeConfigSchema = HttpToolConfigTypeSchema.extend({
  baseUrl: z.string().optional().meta({
    description: 'HTTP 工具集请求基础地址',
    example: 'https://api.example.com'
  }),
  apiSchemaStr: z.string().optional().meta({
    description: 'HTTP 工具集导入的 OpenAPI Schema 原始内容'
  }),
  customHeaders: z.string().optional().meta({
    description: 'HTTP 工具集公共请求头 JSON 字符串'
  })
});
export type HttpToolRuntimeConfigType = z.infer<typeof HttpToolRuntimeConfigSchema>;

const ToolSetReferenceSchema = z.object({
  toolId: z.string().min(1).meta({
    description: '工具集 ID'
  })
});

export const ToolSetPreviewReferenceSchema = ToolSetReferenceSchema.extend({
  toolList: z.array(ToolSetToolSummarySchema.strict()).optional().meta({
    description: '工具集预览展示摘要，不包含执行 Schema'
  })
})
  .strict()
  .meta({
    description: '工具集外部引用及可选展示摘要'
  });

export const McpToolRuntimeConfigSchema = McpToolConfigSchema.extend({
  url: z.string().meta({
    description: 'MCP 服务地址',
    example: 'https://mcp.example.com/sse'
  }),
  headerSecret: StoreSecretValueTypeSchema.nullish().meta({
    description: 'MCP 服务请求头密钥配置'
  })
});

const NodeToolConfigCommonSchema = z.object({
  mcpTool: z
    .union([
      z.object({
        toolId: z.string().meta({
          description: '节点引用的 MCP 工具 ID'
        }) // mcp-appId/oolname
      }),
      McpToolRuntimeConfigSchema
    ])
    .optional()
    .meta({
      description: '节点绑定的 MCP 单工具引用或运行时内联配置'
    }),
  systemTool: z
    .object({
      toolId: z.string().meta({
        description: '节点引用的系统工具 ID'
      }),
      source: z.string().optional().meta({
        description: '系统工具来源。调试工具会写入 debug source'
      })
    })
    .optional()
    .meta({
      description: '节点绑定的系统单工具配置'
    }),
  systemToolSet: z
    .object({
      toolId: z.string().meta({
        description: '系统工具集 ID'
      }),
      source: z.string().optional().meta({
        description: '系统工具集来源。调试工具会写入 debug source'
      }),
      toolList: z
        .array(
          z
            .object({
              toolId: z.string().meta({
                description: '系统工具 ID'
              }),
              name: z.string().meta({
                description: '系统工具名称'
              }),
              description: z.string().meta({
                description: '系统工具能力说明'
              })
            })
            .meta({
              description: '系统工具配置项'
            })
        )
        .meta({
          description: '系统工具集包含的工具列表'
        })
    })
    .optional()
    .meta({
      description: '节点绑定的系统工具集配置'
    }),
  httpTool: z
    .union([
      z.object({
        toolId: z.string().meta({
          description: '节点引用的 HTTP 工具 ID'
        }) // http-appId/oolname
      }),
      HttpToolRuntimeConfigSchema
    ])
    .optional()
    .meta({
      description: '节点绑定的 HTTP 单工具引用或运行时内联配置'
    })
});

/** 通用节点读取兼容 App 根完整配置；工作流持久化入参在 OpenAPI 边界限制为摘要。 */
export const NodeToolConfigTypeSchema = NodeToolConfigCommonSchema.extend({
  mcpToolSet: z
    .union([
      McpToolSetNodeConfigSchema,
      McpToolSetRuntimeConfigSchema.strict(),
      ToolSetPreviewReferenceSchema
    ])
    .optional()
    .meta({
      description: 'MCP 节点摘要、工具集 App 完整配置或外部引用摘要'
    }),
  httpToolSet: z
    .union([
      HttpToolSetNodeConfigSchema,
      HttpToolSetRuntimeConfigSchema.strict(),
      ToolSetPreviewReferenceSchema
    ])
    .optional()
    .meta({
      description: 'HTTP 节点摘要、工具集 App 完整配置或外部引用摘要'
    })
});
export type NodeToolConfigType = z.infer<typeof NodeToolConfigTypeSchema>;

/** 读边界外部工具集引用契约：自动剔除未来扩展字段，确保含 `toolId` 的引用不误落入完整根配置分支。 */
const ToolSetPreviewReferenceReadSchema = ToolSetReferenceSchema.extend({
  toolList: z.array(ToolSetToolSummarySchema).optional().meta({
    description: '工具集预览展示摘要，不包含执行 Schema'
  })
}).meta({
  description: '工具集外部引用及可选展示摘要（读契约）'
});

/** 持久化读边界使用的节点工具配置契约：显式区分含 `toolId` 的外部引用与完整根配置，允许未知 `staticBody.type` 降级并自动剔除未来扩展字段。 */
export const NodeToolConfigReadSchema = NodeToolConfigTypeSchema.extend({
  httpToolSet: z
    .union([
      ToolSetPreviewReferenceReadSchema,
      HttpToolSetNodeConfigSchema,
      HttpToolSetRuntimeConfigReadSchema.extend({
        toolId: z.never().optional()
      })
    ])
    .optional()
    .meta({
      description: 'HTTP 节点摘要、工具集 App 完整配置（读契约）或外部引用摘要'
    })
});
export type NodeToolConfigReadType = z.infer<typeof NodeToolConfigReadSchema>;

export const ToolDataSchema = z.object({
  diagram: z.string().optional().meta({
    description: '工具说明图地址'
  }),
  userGuide: z.string().optional().meta({
    description: '工具使用指引'
  }),
  courseUrl: z.string().optional().meta({
    description: '工具教程地址'
  }),
  readmeUrl: z.string().optional().meta({
    description: '工具 README 地址'
  }),
  name: z.string().optional().meta({
    description: '工具展示名称'
  }),
  avatar: z.string().optional().meta({
    description: '工具头像'
  }),
  error: z.string().optional().meta({
    description: '工具配置错误说明'
  }),
  status: PluginStatusSchema.optional().meta({
    description: '工具当前状态'
  }),
  engines: PluginEnginesSchema.optional().meta({
    description: '插件声明的运行环境版本要求'
  }),
  compatible: z.boolean().optional().meta({
    description: '当前插件版本是否兼容当前 fastgpt-plugin 服务版本'
  })
});

export const FlowNodeCommonTypeSchema = z.object({
  parentNodeId: z.string().optional(),
  flowNodeType: FlowNodeTypeWriteSchema, // render node card
  abandon: BoolSchema.optional(), // abandon node

  avatar: z.string().optional(), // avatar
  avatarLinear: z.string().optional(), // avatar linear
  colorSchema: strictEnum(NodeColorSchemaEnum, {
    reason: '工作流节点配色规范契约强校验；历史非法配色由上游 migration/legacy/structure 清理后进入'
  }).optional(), // color schema
  name: z.string(), // name
  intro: z.string().optional(), // template list intro
  showStatus: BoolSchema.optional(), // chatting response step status

  metadataLocale: LanguageSchema.optional(), // Plugin UI metadata locale captured when added
  version: z.string().optional(), // version
  versionLabel: z.string().optional(), // Just ui show
  isLatestVersion: BoolSchema.optional(), // Just ui show

  // data
  catchError: BoolSchema.optional(),
  inputs: z.array(FlowNodeInputItemTypeSchema), // inputs
  outputs: z.array(FlowNodeOutputItemTypeSchema), // outputs

  // plugin data
  pluginId: z.string().optional(), // plugin id
  source: z.string().optional(), // plugin source, e.g. debug source
  isFolder: BoolSchema.optional(),
  pluginData: ToolDataSchema.optional(),

  // tool data
  toolConfig: NodeToolConfigTypeSchema.optional(),

  // Not store, just computed
  currentCost: NumSchema.optional(),
  systemKeyCost: NumSchema.optional(),
  hasTokenFee: BoolSchema.optional(),
  hasSystemSecret: BoolSchema.optional(),
  readmeUrl: z.string().optional()
});
const HandleTypeSchema = z.object({
  left: BoolSchema,
  right: BoolSchema,
  top: BoolSchema,
  bottom: BoolSchema
});

// system template
export const FlowNodeTemplateTypeSchema = FlowNodeCommonTypeSchema.extend({
  id: z.string(),
  outputs: z.array(FlowNodeTemplateOutputItemTypeSchema),
  status: PluginStatusSchema.optional(),
  engines: PluginEnginesSchema.optional(),
  compatible: z.boolean().optional(),

  showSourceHandle: BoolSchema.optional(),
  showTargetHandle: BoolSchema.optional(),

  // Info
  isTool: BoolSchema.optional(), // can be connected by tool
  /** 是否展示可编辑的工具参数面板，与自定义变量动态输入相互独立。 */
  hasToolInput: BoolSchema.optional(),

  // Action
  forbidDelete: BoolSchema.optional(), // forbid delete
  unique: BoolSchema.optional(),

  // 声明式展示控制：声明后在无上下文（侧边栏）或上下文不匹配时不展示
  isShowInContext: z.custom<NodeTemplateContextPredicate>().optional(),

  diagram: z.string().optional(),
  courseUrl: z.string().optional(),
  readmeUrl: z.string().optional(),
  userGuide: z.string().optional(),
  tags: z.array(z.string()).nullish(),

  /** @deprecated */
  sourceHandle: HandleTypeSchema.optional(),
  /** @deprecated */
  targetHandle: HandleTypeSchema.optional(),
  /** @deprecated */
  templateType: z.string().optional()
});
export type FlowNodeTemplateType = z.infer<typeof FlowNodeTemplateTypeSchema>;

/** 模板快捷添加和侧边栏过滤使用的画布上下文。 */
export type NodeTemplateContext = {
  /** 是否来自画布左侧节点侧边栏，而不是快捷添加/连线上下文。 */
  isSidebar: boolean;
  sourceNodeId: string | null;
  sourceType: FlowNodeTypeEnum | null;
  /** 源节点是否已被 selectedTools 边挂载到工具调用（工具子流程）。 */
  isConnectedTool: boolean;
  handleId: string | null;
  /** 源节点所在容器（loopRun/parallelRun 等）的节点类型。 */
  parentType: FlowNodeTypeEnum | null;
  /** 目标父容器（root context 即文档根）的直接子节点里是否已有工具调用节点。 */
  hasToolNode: boolean;
  /** 目标父容器（root context 即文档根）的直接子节点里是否已有循环执行节点。 */
  hasLoopRunNode: boolean;
  /**
   * 目标作用域内已被占用的唯一节点类型：root context 是根级唯一节点（workflowStart/pluginInput/pluginOutput），
   * 容器 context 是容器内系统子节点（nestedStart/nestedEnd/loopRunStart）。模板目录据此过滤 unique 模板。
   */
  takenUniqueTypes: FlowNodeTypeEnum[];
};
export type NodeTemplateContextPredicate = (ctx: NodeTemplateContext | null) => boolean;

// Api response
export const NodeTemplateListItemTypeSchema = z.object({
  id: z.string(), // 系统节点-系统节点的 id， 系统插件-插件的 id，团队应用的 id
  source: z.string().optional(), // 系统插件运行来源，例如 debug source
  flowNodeType: FlowNodeTypeWriteSchema, // render node card
  parentId: ParentIdSchema.optional(),
  isFolder: BoolSchema.optional(),
  templateType: z.string().optional(),
  tags: z.array(z.string()).nullish(),
  avatar: z.string().optional(),
  name: PluginTextSchema,
  intro: PluginTextSchema.optional(), // template list intro
  isTool: BoolSchema.optional(),
  hasToolInput: BoolSchema.optional(),

  authorAvatar: z.string().optional(),
  author: z.string().optional(),

  unique: BoolSchema.optional(),

  currentCost: NumSchema.optional(), // 当前积分消耗
  systemKeyCost: NumSchema.optional(), // 系统密钥费用，统一为数字
  hasTokenFee: BoolSchema.optional(),
  status: PluginStatusSchema.optional(),
  engines: PluginEnginesSchema.optional(),
  compatible: z.boolean().optional(),
  instructions: z.string().optional(), // 使用说明
  courseUrl: z.string().optional(),
  readmeUrl: z.string().optional(),

  sourceMember: SourceMemberSchema.optional()
  // toolSource: z.enum(['uploaded', 'built-in']).optional()
});

export type NodeTemplateListItemType = z.infer<typeof NodeTemplateListItemTypeSchema>;
export const NodeTemplateListTypeSchema = z.array(
  z.object({
    type: z.string(),
    label: z.string(),
    list: z.array(NodeTemplateListItemTypeSchema)
  })
);
export type NodeTemplateListType = z.infer<typeof NodeTemplateListTypeSchema>;

export const WorkflowCheckIssueLevelSchema = strictEnum(['error', 'warning'] as const, {
  reason: '工作流检查问题与诊断严重级别协议强校验，拒绝未登记级别'
});
export type WorkflowCheckIssueLevel = z.infer<typeof WorkflowCheckIssueLevelSchema>;

/**
 * 一条工作流问题：只携带稳定标识与插值参数，不携带文案。
 * 渲染层按 code 翻译文案，按 params.inputNameKey 翻译模板字段名，直接展示 params.inputName。
 */
export const WorkflowCheckIssueSchema = z.object({
  nodeId: z.string(),
  nodeName: z.string().optional(),
  nodeType: FlowNodeTypeWriteSchema.optional(),
  level: WorkflowCheckIssueLevelSchema,
  code: z.union([
    WorkflowIssueCodeSchema,
    WorkflowDiagnosticCodeWriteSchema,
    strictEnum(WorkflowCheckIssueCodeEnum, {
      reason: '工作流编辑器检查问题码为稳定展示协议枚举，拒绝未登记问题码'
    })
  ]),
  message: z.string().optional(),
  inputKey: z.string().optional(),
  params: z.record(z.string(), z.string()).optional()
});
export type WorkflowCheckIssue = z.infer<typeof WorkflowCheckIssueSchema>;

// react flow node type
export const FlowNodeItemSchema = FlowNodeTemplateTypeSchema.extend({
  nodeId: z.string(),
  parentNodeId: z.string().optional(),
  isError: BoolSchema.optional(),
  searchedText: z.string().optional(),
  debugResult: z
    .object({
      status: strictEnum(['running', 'success', 'skipped', 'failed'] as const, {
        reason: '工作流节点单步调试状态机协议强校验，仅允许已定义运行与终态'
      }),
      message: z.string().optional(),
      showResult: BoolSchema.optional(),
      response: z.any().optional(),
      isExpired: BoolSchema.optional(),
      interactiveResponse: ClientInteractiveCardSchema.optional()
    })
    .optional(),
  isFolded: BoolSchema.optional()
});
export type FlowNodeItemType = z.infer<typeof FlowNodeItemSchema>;

// store node type
export const StoreNodeItemBaseSchema = FlowNodeCommonTypeSchema.extend({
  nodeId: z.string(),
  isFolded: BoolSchema.optional(),
  position: z
    .object({
      x: NumSchema,
      y: NumSchema
    })
    .optional()
});

const validateExclusiveToolSetConfig = (
  node: {
    flowNodeType: FlowNodeTypeEnum;
    toolConfig?: { mcpToolSet?: unknown; httpToolSet?: unknown };
  },
  ctx: z.RefinementCtx
) => {
  if (
    node.flowNodeType !== FlowNodeTypeEnum.toolSet ||
    !node.toolConfig?.mcpToolSet ||
    !node.toolConfig.httpToolSet
  ) {
    return;
  }

  ctx.addIssue({
    code: 'custom',
    path: ['toolConfig', 'httpToolSet'],
    message: '工具集节点只能配置 MCP 或 HTTP 工具集'
  });
};

export const StoreNodeItemTypeSchema = StoreNodeItemBaseSchema.superRefine(
  validateExclusiveToolSetConfig
);
export type StoreNodeItemType = z.infer<typeof StoreNodeItemTypeSchema>;

/** 持久化读边界使用的工作流节点契约：仅放宽 HTTP 工具集完整配置的未知 `staticBody.type` 降级，不向写契约扩散。 */
export const StoreNodeItemReadSchema = StoreNodeItemBaseSchema.extend({
  toolConfig: NodeToolConfigReadSchema.optional()
}).superRefine(validateExclusiveToolSetConfig);
export type StoreNodeItemReadType = z.infer<typeof StoreNodeItemReadSchema>;
