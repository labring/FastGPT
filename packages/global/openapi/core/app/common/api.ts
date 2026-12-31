import { ObjectIdSchema } from '../../../../common/type/mongo';
import { FolderAccessModeSchema, ParentIdSchema } from '../../../../common/parentFolder/type';
import { AppListSortEnum, AppListSortSchema, AppTypeEnum } from '../../../../core/app/constants';
import {
  AppChatConfigTypeSchema,
  AppStorageVersionOptionalReadSchema,
  AppTTSConfigReadSchema,
  AppTTSConfigTypeSchema,
  AppScheduledTriggerConfigTypeSchema,
  AppSchemaTypeSchema,
  AppTypeReadSchema,
  AppTypeWriteSchema,
  isKnownAppType,
  type AppDetailType,
  type AppListItemType
} from '../../../../core/app/type';
import { VariableItemTypeSchema } from '../../../../core/app/variable/type';
import { ShortUrlSchema } from '../../../../support/marketing/type';
import { AppPermissionSchema } from '../../../../support/permission/app/controller.schema';
import { InheritPermissionSchema } from '../../../../support/permission/inheritPermission';
import { SourceMemberSchema } from '../../../../support/user/type';
import {
  HttpToolRuntimeConfigSchema,
  HttpToolSetRuntimeConfigSchema,
  McpToolRuntimeConfigSchema,
  McpToolSetRuntimeConfigSchema,
  type StoreNodeItemType
} from '../../../../core/workflow/type/node';
import { FlowNodeTypeEnum } from '../../../../core/workflow/node/constant';
import {
  OpenAPIFlowNodeInputItemTypeSchema,
  OpenAPIFlowNodeOutputItemTypeSchema,
  OpenAPIToolRefSchema,
  OpenAPIStoreNodeItemReadSchema,
  OpenAPIStoreNodeItemTypeSchema,
  PersistedOpenAPIStoreNodeItemTypeSchema
} from '../../workflow/node';
import { StoreEdgeItemTypeSchema } from '../../../../core/workflow/type/edge';
import { WorkflowReferenceSnapshotsSchema } from '../../../../core/workflow/type/io';
import { ScheduledTaskClientItemSchema } from '../../../../core/app/scheduledTask/type';
import { BoolSchema, IntSchema, NumSchema, optionalNullToUndefined } from '../../../../common/zod';
import { strictEnum } from '../../../../common/zod/enum';
import {
  createPaginationSchema,
  PaginationPageSizeLimit,
  PaginationResponseSchema
} from '../../../api';
import { migrateWorkflowToCurrent } from '../../../../common/workflow/migration';
import { cronParser2Fields, parseCronNextTime } from '../../../../common/string/time';
import z from 'zod';

const AppIdSchema = ObjectIdSchema.meta({
  example: '68ad85a7463006c963799a05',
  description: '应用 ID'
});

const emptyObjectToUndefined = (value: unknown) => {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  ) {
    return undefined;
  }

  return value;
};

const preprocessListAppType = (value: unknown) => {
  if (value === '') {
    return undefined;
  }

  if (Array.isArray(value)) {
    const validTypes = value.filter(isKnownAppType);
    return validTypes.length > 0 ? validTypes : undefined;
  }

  return isKnownAppType(value) ? value : undefined;
};

export const OpenAPIAppScheduledTriggerConfigSchema = optionalNullToUndefined(
  z.preprocess(emptyObjectToUndefined, AppScheduledTriggerConfigTypeSchema.optional())
).meta({
  description: '应用定时触发配置'
});

/** 写入边界校验定时触发配置：空 cronString 表示关闭，非空时校验 Cron 表达式与时区合法性。 */
const AppScheduledTriggerConfigInputSchema = optionalNullToUndefined(
  z.preprocess(
    emptyObjectToUndefined,
    AppScheduledTriggerConfigTypeSchema.extend({
      cronString: z.string().trim().meta({
        description: '定时触发表达式；留空表示关闭定时触发'
      }),
      timezone: z.string().trim().meta({
        description: '定时触发使用的时区'
      })
    })
      .superRefine((config, ctx) => {
        if (!config.cronString) return;

        if (!cronParser2Fields(config.cronString)) {
          ctx.addIssue({
            code: 'custom',
            path: ['cronString'],
            message: 'Invalid cron expression'
          });
          return;
        }

        if (!parseCronNextTime(config)) {
          ctx.addIssue({
            code: 'custom',
            path: ['timezone'],
            message: 'Invalid timezone'
          });
        }
      })
      .optional()
  )
).meta({
  description: '应用定时触发配置'
});

const OpenAPIAppQGConfigSchema = z.object({
  open: BoolSchema.meta({
    description: '是否开启问题引导'
  }),
  modelId: z.string().optional().meta({
    description: '生成问题引导时使用的模型 ID'
  }),
  model: z.string().optional().meta({
    description: '生成问题引导时使用的旧模型标识',
    deprecated: true
  }),
  customPrompt: z.string().optional().meta({
    description: '生成问题引导时追加的自定义提示词'
  })
});

// 上线回填完成前，客户端仍可能携带旧 model；接口接收后由业务层按 modelId 优先解析。
// 可选模型的 null 表示未填写；在请求边界归一化，存储结构仍只保存 string/undefined。
// transform 外层保留 optional，确保推导出的对象字段仍可省略，而非必填的 string | undefined。
const OptionalAppModelIdInputSchema = z
  .string()
  .nullable()
  .transform((value) => value ?? undefined)
  .optional();
export const AppQuestionGuideInputSchema = OpenAPIAppQGConfigSchema.extend({
  modelId: OptionalAppModelIdInputSchema.meta({
    description: '猜你想问模型 ID；开启但未填写时，发布使用默认 LLM'
  })
}).strict();
export const AppTTSConfigInputSchema = AppTTSConfigTypeSchema.extend({
  modelId: OptionalAppModelIdInputSchema.meta({
    description: '语音播放模型 ID；模型播报开启但未填写时，发布使用默认 TTS'
  })
}).strict();

const OpenAPIVariableItemSchema = VariableItemTypeSchema.omit({
  list: true,
  enums: true
})
  .extend({
    // 运行时 schema 会通过 transform 为旧版选项补齐 label；OpenAPI 响应 schema 不能包含 transform。
    list: z
      .array(
        z.object({
          label: z.string().meta({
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
        })
      )
      .optional()
      .meta({
        description: '选择类变量的可选项'
      }),
    enums: z
      .array(
        z.object({
          value: z.string().meta({
            description: '枚举项实际值'
          }),
          label: z.string().meta({
            description: '枚举项展示名称'
          })
        })
      )
      .optional()
      .meta({
        description: '已废弃：旧版枚举变量选项',
        deprecated: true
      })
  })
  .meta({
    description: '应用对话变量配置项'
  });

export const OpenAPIAppChatConfigSchema = AppChatConfigTypeSchema.extend({
  variables: optionalNullToUndefined(z.array(OpenAPIVariableItemSchema)).meta({
    description: '应用启动对话前需要用户填写的变量列表'
  }),
  questionGuide: optionalNullToUndefined(OpenAPIAppQGConfigSchema).meta({
    description: '问题引导配置'
  }),
  scheduledTriggerConfig: OpenAPIAppScheduledTriggerConfigSchema.meta({
    description: '定时触发配置'
  })
}).meta({
  description: '应用对话运行配置，例如欢迎语、变量、语音和定时触发配置'
});

/** 读响应专用对话配置：未知语音播报模式安全降级为 none，避免误启用播报。 */
export const OpenAPIAppChatConfigReadSchema = OpenAPIAppChatConfigSchema.extend({
  ttsConfig: optionalNullToUndefined(AppTTSConfigReadSchema).meta({
    description: '语音播报配置'
  })
}).meta({
  description: '应用对话运行配置（读响应归一化）'
});

/** 普通客户端新写入稳定 modelId，同时在迁移期接收存量 model 配置。 */
export const AppChatConfigInputSchema = OpenAPIAppChatConfigSchema.extend({
  questionGuide: optionalNullToUndefined(AppQuestionGuideInputSchema).meta({
    description: '问题引导配置'
  }),
  ttsConfig: optionalNullToUndefined(AppTTSConfigInputSchema).meta({
    description: '语音播报配置'
  }),
  scheduledTriggerConfig: AppScheduledTriggerConfigInputSchema.meta({
    description: '定时触发配置'
  })
});

/* Create app */
/**
 * 在校验前迁移创建请求中的工作流。
 *
 * 模板市场和 JSON 新建都可能提交历史结构，因此创建 API 是 canonical 写入边界；
 * 迁移失败时保留原始值，让后续 Schema 返回标准请求校验错误。
 */
const migrateCreateAppBodyWorkflow = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;

  const body = value as Record<string, unknown>;
  if (!Array.isArray(body.modules)) return value;

  try {
    const workflow = migrateWorkflowToCurrent({
      nodes: body.modules,
      edges: body.edges,
      chatConfig: body.chatConfig,
      referenceSnapshots: body.referenceSnapshots
    });

    const migratedBody: Record<string, unknown> = {
      ...body,
      nodes: workflow.nodes,
      edges: workflow.edges,
      chatConfig: workflow.chatConfig,
      ...(body.referenceSnapshots !== undefined
        ? { referenceSnapshots: workflow.referenceSnapshots }
        : {})
    };
    delete migratedBody.modules;
    return migratedBody;
  } catch {
    return value;
  }
};

const CreateAppPersistedNodeSchema = PersistedOpenAPIStoreNodeItemTypeSchema.safeExtend({
  inputs: z.array(OpenAPIFlowNodeInputItemTypeSchema),
  outputs: z.array(OpenAPIFlowNodeOutputItemTypeSchema)
});

const CreateAppToolReferenceSchema = OpenAPIToolRefSchema.strict();

const OpenAPINodeToolConfigSchema = OpenAPIStoreNodeItemTypeSchema.shape.toolConfig.unwrap();
const CreateAppRuntimeToolConfigSchema = OpenAPINodeToolConfigSchema.safeExtend({
  mcpTool: z.union([CreateAppToolReferenceSchema, McpToolRuntimeConfigSchema]).optional(),
  httpTool: z.union([CreateAppToolReferenceSchema, HttpToolRuntimeConfigSchema]).optional(),
  mcpToolSet: z
    .union([OpenAPINodeToolConfigSchema.shape.mcpToolSet.unwrap(), McpToolSetRuntimeConfigSchema])
    .optional(),
  httpToolSet: z
    .union([OpenAPINodeToolConfigSchema.shape.httpToolSet.unwrap(), HttpToolSetRuntimeConfigSchema])
    .optional()
});

const CreateAppRuntimeNodeSchema = z.preprocess(
  (node, ctx) => {
    if (
      typeof node === 'object' &&
      node !== null &&
      !Array.isArray(node) &&
      'pluginId' in node &&
      typeof node.pluginId === 'string' &&
      !PersistedOpenAPIStoreNodeItemTypeSchema.safeParse(node).success
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['toolConfig'],
        message: '外部工具节点必须使用引用配置'
      });
      return z.NEVER;
    }

    return node;
  },
  OpenAPIStoreNodeItemTypeSchema.safeExtend({
    toolConfig: CreateAppRuntimeToolConfigSchema.optional()
  })
);

const CreateAppNodeSchema = z.union([CreateAppPersistedNodeSchema, CreateAppRuntimeNodeSchema]);

const CreateAppEdgesSchema = z.array(StoreEdgeItemTypeSchema);

export const CreateAppBodyBaseSchema = z.object({
  parentId: ParentIdSchema.optional().meta({
    example: '68ad85a7463006c963799a05',
    description: '父级应用/文件夹 ID'
  }),
  inheritPermission: InheritPermissionSchema,
  name: z.string().min(1).meta({
    example: '新应用',
    description: '应用名称'
  }),
  avatar: z.string().nullish().meta({
    example: 'https://example.com/avatar.png',
    description: '应用头像'
  }),
  intro: z.string().nullish().meta({
    example: '应用介绍',
    description: '应用介绍'
  }),
  type: AppTypeWriteSchema.meta({
    example: AppTypeEnum.workflow,
    description: '应用类型'
  }),
  nodes: z.array(CreateAppNodeSchema).optional().meta({
    example: [],
    description:
      '应用节点配置。普通工作流仅传工具摘要；MCP/HTTP 工具集 App 的首个根节点可按 App 类型传入对应完整配置'
  }),
  // 旧 modules 只能在 preprocess 成功后被删除；残留时必须拒绝，避免静默创建空应用。
  modules: z.never().optional().meta({
    description: '已废弃：旧版节点配置，建议使用 nodes',
    deprecated: true
  }),
  edges: CreateAppEdgesSchema.optional().meta({
    example: [],
    description: '应用连线'
  }),
  chatConfig: AppChatConfigInputSchema.optional().meta({
    description: '聊天配置'
  }),
  referenceSnapshots: WorkflowReferenceSnapshotsSchema.optional().meta({
    description: '已删除引用来源的历史展示元数据'
  }),
  templateId: z.string().optional().meta({
    example: 'template-123',
    description: '模板 ID'
  }),
  utmParams: ShortUrlSchema.optional().meta({
    description: 'UTM 参数'
  })
});

export const CreateAppBodySchema = CreateAppBodyBaseSchema.superRefine(({ type, nodes }, ctx) => {
  // 只有匹配类型的工具集 App 根节点保留完整 Schema；工作流节点继续使用持久化摘要。
  nodes?.forEach((node, index) => {
    if (PersistedOpenAPIStoreNodeItemTypeSchema.safeParse(node).success) return;

    const isMcpToolSetRoot =
      type === AppTypeEnum.mcpToolSet &&
      index === 0 &&
      node.flowNodeType === FlowNodeTypeEnum.toolSet &&
      !node.pluginId &&
      node.toolConfig?.httpToolSet === undefined &&
      McpToolSetRuntimeConfigSchema.safeParse(node.toolConfig?.mcpToolSet).success;
    const isHttpToolSetRoot =
      type === AppTypeEnum.httpToolSet &&
      index === 0 &&
      node.flowNodeType === FlowNodeTypeEnum.toolSet &&
      !node.pluginId &&
      node.toolConfig?.mcpToolSet === undefined &&
      HttpToolSetRuntimeConfigSchema.safeParse(node.toolConfig?.httpToolSet).success;

    if (!isMcpToolSetRoot && !isHttpToolSetRoot) {
      ctx.addIssue({
        code: 'custom',
        path: ['nodes', index],
        message: '完整工具集配置只允许匹配类型的工具集 App 根节点'
      });
    }
  });
}).meta({
  example: {
    name: '新应用',
    type: AppTypeEnum.simple,
    nodes: [],
    edges: [],
    parentId: '68ad85a7463006c963799a05'
  }
});

export const CreateAppRequestBodySchema = z.preprocess(
  migrateCreateAppBodyWorkflow,
  CreateAppBodySchema
);
export type CreateAppBodyType = Omit<z.input<typeof CreateAppBodySchema>, 'nodes'> & {
  nodes?: StoreNodeItemType[];
};

export const CreateAppResponseSchema = ObjectIdSchema.meta({
  example: '68ad85a7463006c963799a05',
  description: '应用 ID'
});
export type CreateAppResponseType = z.infer<typeof CreateAppResponseSchema>;

/* ============================================================================
 * API: 获取应用列表
 * Route: POST /api/core/app/list
 * Method: POST
 * Description: 已弃用，使用 POST /api/core/app/listV2；旧接口保留数组响应兼容。
 * Tags: ['基础管理']
 * ============================================================================ */

export const ListAppBodySchema = z
  .object({
    parentId: ParentIdSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '父级应用/文件夹 ID，为空时查询根目录'
    }),
    type: z
      .preprocess(
        preprocessListAppType,
        z.union([AppTypeWriteSchema, z.array(AppTypeWriteSchema)]).optional()
      )
      .optional()
      .meta({
        example: AppTypeEnum.workflow,
        description: '应用类型筛选，支持单个类型或类型数组；空字符串按全部类型处理'
      }),
    searchKey: z.string().optional().meta({
      example: '客服',
      description: '应用名称或介绍搜索关键词'
    }),
    sort: AppListSortSchema.optional(),
    tmbIds: z
      .array(ObjectIdSchema)
      .optional()
      .meta({
        example: ['68ad85a7463006c963799a06'],
        description: '按创建者筛选。缺省不过滤；空数组表示无选中创建者，返回空列表'
      }),
    pinnedFirst: BoolSchema.optional().meta({
      example: true,
      description:
        '是否启用置顶排序。仅应用工作台列表使用；缺省时置顶不参与排序，返回结构也不含置顶状态'
    })
  })
  .meta({
    example: {
      parentId: '68ad85a7463006c963799a05',
      type: AppTypeEnum.workflow,
      searchKey: '客服',
      sort: AppListSortEnum.updateTimeDesc,
      tmbIds: ['68ad85a7463006c963799a06']
    }
  });
export type ListAppBodyType = z.infer<typeof ListAppBodySchema>;

/* ============================================================================
 * API: 获取应用列表 V2
 * Route: POST /api/core/app/listV2
 * Method: POST
 * Description: 分页或按 ID 列表获取当前团队下当前用户可读的应用或文件夹，优先按 ID 查询并过滤目录和分页字段。
 * Tags: ['基础管理']
 * ============================================================================ */
const ListAppV2FiltersSchema = ListAppBodySchema.omit({ parentId: true }).extend({
  excludeAppId: ObjectIdSchema.optional().meta({
    description: '排除指定应用，适用于不允许选择当前编辑应用的场景'
  }),
  withRelatedAppCount: BoolSchema.optional().meta({
    example: true,
    description: '是否返回非文件夹 App 和工具被正式应用引用的数量'
  })
});

// ID 分支优先匹配，由 Zod 过滤目录和分页字段；分页分支拒绝已有但无效的 ID，避免意外扩大查询范围。
export const ListAppV2BodySchema = z.union([
  z
    .object({
      appIds: z
        .array(ObjectIdSchema)
        .min(1)
        .max(PaginationPageSizeLimit)
        .meta({
          example: ['68ad85a7463006c963799a05'],
          description: `按应用或文件夹 ID 精确查询，最多 ${PaginationPageSizeLimit} 个；优先匹配该分支，解析时过滤 parentId 和分页参数，保留公共筛选字段`
        }),
      ...ListAppV2FiltersSchema.shape
    })
    .meta({ title: '按 IDs 获取' }),
  createPaginationSchema({
    ...ListAppV2FiltersSchema.shape,
    parentId: ListAppBodySchema.shape.parentId.meta({
      example: null,
      description:
        '父级应用/文件夹 ID；null 或空字符串表示根目录；搜索时限定在指定目录及其子树，不传则搜索全部可读资源'
    }),
    appIds: z.never().optional()
  }).meta({ title: '分页获取' })
]);
export type ListAppV2BodyType = z.infer<typeof ListAppV2BodySchema>;

export const AppListItemSchema = z
  .object({
    _id: ObjectIdSchema.meta({ description: '应用 ID' }),
    parentId: ParentIdSchema.meta({ description: '父级应用/文件夹 ID' }),
    tmbId: ObjectIdSchema.meta({ description: '创建者团队成员 ID' }),
    name: z.string().meta({ example: '客服应用', description: '应用名称' }),
    avatar: AppSchemaTypeSchema.shape.avatar.meta({ description: '应用头像' }),
    intro: z.string().meta({ description: '应用介绍' }),
    type: AppTypeReadSchema.meta({ example: AppTypeEnum.workflow, description: '应用类型' }),
    createTime: z.coerce.date().meta({ description: '创建时间' }),
    updateTime: z.coerce.date().meta({ description: '更新时间' }),
    pluginData: AppSchemaTypeSchema.shape.pluginData,
    permission: AppPermissionSchema,
    inheritPermission: BoolSchema.optional().meta({ description: '是否继承父级权限' }),
    private: BoolSchema.optional().meta({ description: '是否仅自己可见' }),
    sourceMember: SourceMemberSchema.meta({ description: '创建者信息' }),
    hasInteractiveNode: BoolSchema.optional().meta({ description: '是否包含交互节点' }),
    relatedAppCount: IntSchema.optional().meta({
      example: 0,
      description: '被正式应用引用的 App 或工具数量，仅非文件夹资源 Owner 且显式请求时返回'
    }),
    isPinned: BoolSchema.optional().meta({
      description: '是否置顶。仅在请求启用置顶排序时返回'
    }),
    folderAccessMode: FolderAccessModeSchema.optional().meta({
      example: 'navigate',
      description: '文件夹访问方式；navigate 仅允许浏览可读后代，不授予真实读取权限'
    })
  })
  .meta({
    description: '应用列表项'
  }) as z.ZodType<AppListItemType>;

export const ListAppResponseSchema = z.array(AppListItemSchema).meta({
  description: '应用列表'
});
export type ListAppResponseType = z.infer<typeof ListAppResponseSchema>;

export const ListAppV2ResponseSchema = PaginationResponseSchema(AppListItemSchema).meta({
  description: '应用列表(分页)'
});
export type ListAppV2ResponseType = z.infer<typeof ListAppV2ResponseSchema>;

export const GetReferencedAppsQuerySchema = z.object({
  resourceType: strictEnum(['agent', 'tool', 'dataset', 'skill'] as const, {
    reason: '资源反查查询入参决定权限鉴权与引用反查分支，仅允许已知资源类型'
  }).meta({
    description: '目标资源类型: agent (应用), tool (工具), dataset (知识库), skill (技能)'
  }),
  resourceId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '目标资源 ID 或包含该类资源的文件夹 ID'
  }),
  offset: IntSchema.nonnegative().optional().meta({
    description: '可读引用应用的分页偏移量，传入时启用分页，默认从 0 开始',
    example: 0
  }),
  pageSize: IntSchema.positive().max(100).optional().meta({
    description: '启用分页时每页条数，默认 20，最大 100',
    example: 20
  })
});
export type GetReferencedAppsQuery = z.infer<typeof GetReferencedAppsQuerySchema>;

/* ============================================================================
 * API: 获取应用详情
 * Route: GET /api/core/app/detail
 * Method: GET
 * Description: 获取应用完整详情。无写权限时会隐藏编排节点和边。
 * Tags: ['基础管理']
 * ============================================================================ */

export const GetAppDetailQuerySchema = z.object({
  appId: AppIdSchema,
  version: z.literal('published').optional().meta({
    example: 'published',
    description: '读取当前发布版本的编排内容，省略时读取草稿'
  })
});
export type GetAppDetailQueryType = z.infer<typeof GetAppDetailQuerySchema>;

export const GetAppDetailResponseSchema = AppSchemaTypeSchema.extend({
  _id: AppIdSchema,
  parentId: ParentIdSchema.optional().meta({
    example: '68ad85a7463006c963799a05',
    description: '父级应用或文件夹 ID，根目录应用为空'
  }),
  teamId: ObjectIdSchema.meta({ description: '应用所属团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '创建应用的团队成员 ID' }),
  type: AppTypeReadSchema.meta({ example: AppTypeEnum.workflow, description: '应用类型' }),
  version: AppStorageVersionOptionalReadSchema.meta({
    example: 'v2',
    description: '应用编排版本，v2 表示当前工作流编排结构'
  }),
  name: z.string().meta({ example: '客服应用', description: '应用名称' }),
  avatar: AppSchemaTypeSchema.shape.avatar.meta({ description: '应用头像' }),
  intro: z.string().meta({ description: '应用介绍' }),
  templateId: z.string().optional().meta({
    example: 'template-simple-chat',
    description: '创建应用时使用的模板 ID'
  }),
  updateTime: z.coerce.date().meta({ description: '最后更新时间' }),
  nodes: z.array(OpenAPIStoreNodeItemReadSchema).default([]).meta({ description: '应用节点配置' }),
  edges: z.array(StoreEdgeItemTypeSchema).default([]).meta({
    description: '应用连线'
  }),
  pluginData: AppSchemaTypeSchema.shape.pluginData,
  chatConfig: OpenAPIAppChatConfigReadSchema.default({}).meta({
    description: '应用对话运行配置'
  }),
  referenceSnapshots: WorkflowReferenceSnapshotsSchema.default([]).meta({
    description: '已删除引用来源的历史展示元数据'
  }),
  scheduledTasks: z
    .array(ScheduledTaskClientItemSchema)
    .default([])
    .meta({ description: '本次载入版本的定时任务列表' }),
  scheduledTriggerConfig: OpenAPIAppScheduledTriggerConfigSchema.optional().meta({
    description: '应用级定时触发配置；发布后由定时任务使用'
  }),
  scheduledTriggerNextTime: z.coerce.date().optional().meta({
    description: '下一次定时触发时间'
  }),
  publishedVersionId: ObjectIdSchema.optional().meta({
    description: '当前最新正式发布 Version ID'
  }),
  versionId: ObjectIdSchema.optional().meta({
    description: '本次详情实际载入的编排版本 ID；历史未迁移应用或无写权限时省略'
  }),
  inheritPermission: BoolSchema.optional().meta({
    description: '是否继承父级文件夹权限'
  }),
  favourite: BoolSchema.optional().meta({
    description: '当前用户是否收藏该应用'
  }),
  quick: BoolSchema.optional().meta({
    description: '当前用户是否将该应用设为快捷入口'
  }),
  deleteTime: z.coerce.date().nullish().meta({
    description: '软删除时间；未删除时为空'
  }),
  defaultPermission: NumSchema.optional().meta({
    description: '旧版默认权限值',
    deprecated: true
  }),
  inited: BoolSchema.optional().meta({
    description: '旧版初始化状态',
    deprecated: true
  }),
  permission: AppPermissionSchema
}).meta({ description: '应用详情' }) as z.ZodType<AppDetailType>;
export type GetAppDetailResponseType = z.infer<typeof GetAppDetailResponseSchema>;

/* ============================================================================
 * API: 更新应用
 * Route: PUT /api/core/app/update
 * Method: PUT
 * Description: 更新应用基础信息或移动应用位置。
 * Tags: ['基础管理']
 * ============================================================================ */

export const UpdateAppQuerySchema = z.object({
  appId: AppIdSchema
});
export type UpdateAppQueryType = z.infer<typeof UpdateAppQuerySchema>;

export const UpdateAppBodySchema = z
  .object({
    parentId: ParentIdSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '新的父级应用/文件夹 ID；传入该字段表示移动应用'
    }),
    name: z.string().optional().meta({ example: '客服应用', description: '应用名称' }),
    type: AppTypeWriteSchema.optional().meta({
      example: AppTypeEnum.workflow,
      description: '应用类型'
    }),
    avatar: z.string().nullish().meta({ description: '应用头像' }),
    intro: z.string().nullish().meta({ description: '应用介绍' }),
    nodes: z.never().optional(),
    modules: z.never().optional(),
    edges: z.never().optional(),
    chatConfig: z.never().optional(),
    // 工作流内容只能走 publish 入口，更新应用基础信息时同样拒绝写入。
    referenceSnapshots: z.never().optional()
  })
  .meta({
    example: {
      name: '客服应用',
      intro: '新的应用介绍'
    }
  });
export type UpdateAppBodyType = z.infer<typeof UpdateAppBodySchema>;

export type UpdateAppResponseType = void;

/* ============================================================================
 * API: 置顶应用
 * Route: PUT /api/core/app/pin
 * Method: PUT
 * Description: 置顶或取消置顶应用、文件夹。置顶只影响列表排序，不计入审计行为。
 * Tags: ['基础管理']
 * ============================================================================ */

export const PinAppQuerySchema = z.object({
  appId: AppIdSchema
});
export type PinAppQueryType = z.infer<typeof PinAppQuerySchema>;

export const PinAppBodySchema = z.object({
  isPinned: BoolSchema.meta({
    example: true,
    description: '是否置顶。置顶状态按团队共享，团队间隔离'
  })
});
export type PinAppBodyType = z.infer<typeof PinAppBodySchema>;

export const PinAppResponseSchema = z.object({
  isPinned: BoolSchema.meta({
    example: true,
    description: '操作后的置顶状态'
  })
});
export type PinAppResponseType = z.infer<typeof PinAppResponseSchema>;

/* ============================================================================
 * API: 删除应用
 * Route: DELETE /api/core/app/del
 * Method: DELETE
 * Description: 删除应用或文件夹，并返回被删除的非文件夹应用 ID 列表。
 * Tags: ['基础管理']
 * ============================================================================ */

export const DeleteAppQuerySchema = z.object({
  appId: AppIdSchema
});
export type DeleteAppQueryType = z.infer<typeof DeleteAppQuerySchema>;

export const DeleteAppResponseSchema = z.array(ObjectIdSchema).meta({
  description: '被删除的非文件夹应用 ID 列表'
});
export type DeleteAppResponseType = z.infer<typeof DeleteAppResponseSchema>;

/* ============================================================================
 * API: 复制应用
 * Route: POST /api/core/app/copy
 * Method: POST
 * Description: 复制指定应用并返回新应用 ID。
 * Tags: ['基础管理']
 * ============================================================================ */

export const CopyAppBodySchema = z.object({
  appId: AppIdSchema
});
export type CopyAppBodyType = z.infer<typeof CopyAppBodySchema>;

export const CopyAppResponseSchema = z.object({
  appId: ObjectIdSchema.meta({ description: '新应用 ID' })
});
export type CopyAppResponseType = z.infer<typeof CopyAppResponseSchema>;

/* ============================================================================
 * API: 批量获取应用基础信息
 * Route: POST /api/core/app/getBasicInfo
 * Method: POST
 * Description: 根据应用 ID 列表批量获取应用名称和头像。
 * Tags: ['基础管理']
 * ============================================================================ */

export const GetAppBasicInfoBodySchema = z.object({
  ids: z.array(ObjectIdSchema).meta({
    example: ['68ad85a7463006c963799a05'],
    description: '应用 ID 列表'
  })
});
export type GetAppBasicInfoBodyType = z.infer<typeof GetAppBasicInfoBodySchema>;

export const AppBasicInfoSchema = z.object({
  id: ObjectIdSchema.meta({ description: '应用 ID' }),
  name: z.string().meta({ description: '应用名称' }),
  avatar: z.string().optional().meta({ description: '应用头像' })
});
export const GetAppBasicInfoResponseSchema = z.array(AppBasicInfoSchema).meta({
  description: '应用基础信息列表'
});
export type GetAppBasicInfoResponseType = z.infer<typeof GetAppBasicInfoResponseSchema>;

/* ============================================================================
 * API: 转换为工作流应用
 * Route: POST /api/core/app/transitionWorkflow
 * Method: POST
 * Description: 将简易应用转换为工作流应用，可选择复制为新应用。
 * Tags: ['基础管理']
 * ============================================================================ */

export const TransitionWorkflowBodySchema = z.object({
  appId: AppIdSchema,
  createNew: BoolSchema.optional().meta({
    example: true,
    description: '是否复制为新的工作流应用'
  })
});
export type TransitionWorkflowBodyType = z.infer<typeof TransitionWorkflowBodySchema>;

export const TransitionWorkflowResponseSchema = z
  .object({
    id: ObjectIdSchema.meta({ description: '复制生成的新应用 ID' })
  })
  .optional()
  .meta({
    description: '复制为新应用时返回新应用 ID；原地转换无返回数据'
  });
export type TransitionWorkflowResponseType = z.infer<typeof TransitionWorkflowResponseSchema>;
