import z from 'zod';
import { VersionListItemSchema } from '../../../../core/app/version/type';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { createPaginationSchema } from '../../../api';
import {
  OpenAPIStoreNodeItemReadSchema,
  OpenAPIStoreNodeItemTypeSchema,
  PersistedOpenAPIStoreNodeItemTypeSchema
} from '../../workflow/node';
import { AppResourcesSchema } from '../../../../core/app/type';
import { StoreEdgeItemTypeSchema } from '../../../../core/workflow/type/edge';
import { WorkflowReferenceSnapshotsSchema } from '../../../../core/workflow/type/io';
import { AppChatConfigInputSchema, OpenAPIAppChatConfigSchema } from '../common/api';
import { ScheduledTaskClientItemSchema } from '../../../../core/app/scheduledTask/type';
import { BoolSchema, NumSchema } from '../../../../common/zod';
import {
  HttpToolSetRuntimeConfigSchema,
  McpToolSetRuntimeConfigSchema,
  type StoreNodeItemType
} from '../../../../core/workflow/type/node';
import { FlowNodeTypeEnum } from '../../../../core/workflow/node/constant';
import { AppTypeEnum } from '../../../../core/app/constants';

export const PublishAppQuerySchema = z.object({
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '应用 ID'
  })
});
export type PublishAppQueryType = z.infer<typeof PublishAppQuerySchema>;

const AppVersionNodesSchema = z.array(OpenAPIStoreNodeItemReadSchema).meta({
  description: '版本内保存的应用节点配置'
});

const AppVersionEdgesSchema = z.array(StoreEdgeItemTypeSchema).default([]).meta({
  description: '版本内保存的应用连线配置'
});

const AppVersionChatConfigSchema = OpenAPIAppChatConfigSchema.default({}).meta({
  description: '版本内保存的应用对话配置'
});
const AppVersionChatConfigInputSchema = AppChatConfigInputSchema.default({}).meta({
  description: '本次写入的应用对话配置'
});
/** 编辑器工作副本中的定时任务（按版本整体替换写入；未传时按继承规则克隆）。 */
const ScheduledTasksInputSchema = z
  .array(ScheduledTaskClientItemSchema)
  .max(20)
  .meta({ description: '本次保存的应用定时任务列表；未传时按继承规则保留' });
const ScheduledTasksReadSchema = z
  .array(ScheduledTaskClientItemSchema)
  .default([])
  .meta({ description: '该版本内保存的应用定时任务列表' });
const PublishAppBodyCommonShape = {
  edges: AppVersionEdgesSchema.optional().meta({
    description: '本次保存的应用连线配置；未传时按空连线保存'
  }),
  chatConfig: AppVersionChatConfigInputSchema.optional().meta({
    description: '本次保存的应用对话配置'
  }),
  referenceSnapshots: WorkflowReferenceSnapshotsSchema.optional().meta({
    example: [],
    description:
      '本次保存的已删除引用来源历史展示元数据，只保留仍被引用且来源不可解析的快照。未传时从当前草稿继承，传入空数组时清空'
  }),
  isPublish: BoolSchema.optional().meta({
    example: true,
    description:
      '是否发布为线上运行版本；重排、问题优化、猜你想问和模型语音播放关闭时不校验模型，开启且未填模型时补默认值，已填模型不可用时拒绝发布'
  }),
  versionName: z.string().optional().meta({
    example: '正式发布版',
    description: '版本名称；自动保存时服务端会使用自动保存文案'
  }),
  autoSave: BoolSchema.optional().meta({
    example: false,
    description:
      '自动保存会覆盖当前自动保存记录，即使同时传入 isPublish 也只保存草稿。手动和自动保存草稿会清理悬空连线，拒绝空白或重复的节点 ID 和循环父级关系'
  }),
  returnWorkflow: BoolSchema.optional().meta({
    example: true,
    description: '是否返回本次保存后的工作流快照，用于建立同步基线；默认不返回'
  }),
  sourceVersionId: ObjectIdSchema.optional().meta({
    example: '68ad85a7463006c963799a05',
    description:
      '编辑器本次载入的来源版本 ID；用于跨版本保护未登记语音配置，避免草稿与正式版串味或覆盖'
  }),
  scheduledTasks: ScheduledTasksInputSchema.optional()
};

const PublishAppNodesDescription = '本次保存的应用节点配置；未传时按空节点保存';

// Workflow App 发布时以摘要保存 ToolSet 引用；完整配置校验只用于独立 ToolSet App 根节点。
const PublishAppNodesSchema = z.array(PersistedOpenAPIStoreNodeItemTypeSchema).meta({
  description: '本次保存的应用节点配置'
});

const createPublishToolSetAppBodySchema = (type: AppTypeEnum) => {
  const PublishedToolSetRootNodeSchema = OpenAPIStoreNodeItemTypeSchema.superRefine((node, ctx) => {
    const runtimeConfig =
      type === AppTypeEnum.mcpToolSet
        ? McpToolSetRuntimeConfigSchema
        : HttpToolSetRuntimeConfigSchema;
    const configKey = type === AppTypeEnum.mcpToolSet ? 'mcpToolSet' : 'httpToolSet';
    const otherConfigKey = type === AppTypeEnum.mcpToolSet ? 'httpToolSet' : 'mcpToolSet';
    const isValidRoot =
      node.flowNodeType === FlowNodeTypeEnum.toolSet &&
      !node.pluginId &&
      runtimeConfig.safeParse(node.toolConfig?.[configKey]).success &&
      node.toolConfig?.[otherConfigKey] === undefined;
    if (isValidRoot) return;

    ctx.addIssue({
      code: 'custom',
      path: ['toolConfig'],
      message: '完整工具集配置只允许匹配类型的工具集 App 根节点'
    });
  });
  const nodesSchema = z
    .array(z.union([PersistedOpenAPIStoreNodeItemTypeSchema, PublishedToolSetRootNodeSchema]))
    .superRefine((nodes, ctx) => {
      nodes.forEach((node, index) => {
        if (PersistedOpenAPIStoreNodeItemTypeSchema.safeParse(node).success) return;
        if (
          index === 0 &&
          nodes.length === 1 &&
          PublishedToolSetRootNodeSchema.safeParse(node).success
        ) {
          return;
        }

        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: '完整工具集配置只允许匹配类型的工具集 App 唯一根节点'
        });
      });
    });

  return z.object({
    ...PublishAppBodyCommonShape,
    nodes: nodesSchema.optional().meta({
      description: PublishAppNodesDescription
    })
  });
};

const AppVersionResourcesSchema = AppResourcesSchema.meta({
  description: '该版本引用的资源集合'
});

const AppVersionReferenceSnapshotsSchema = WorkflowReferenceSnapshotsSchema.default([]).meta({
  description: '该版本内已删除引用来源的历史展示元数据'
});

const OpenAPIVersionListItemSchema = VersionListItemSchema.extend({
  _id: ObjectIdSchema.meta({
    description: '版本记录 ID'
  }),
  appId: ObjectIdSchema.meta({
    description: '版本所属应用 ID'
  }),
  versionName: z.string().meta({
    example: '正式发布版',
    description: '版本名称'
  }),
  time: z.coerce.date().meta({
    description: '版本创建时间'
  }),
  isPublish: BoolSchema.optional().meta({
    description: '是否为已发布版本'
  }),
  tmbId: ObjectIdSchema.meta({
    description: '创建或更新该版本的团队成员 ID'
  }),
  sourceMember: VersionListItemSchema.shape.sourceMember.meta({
    description: '创建或更新该版本的成员信息'
  })
}).meta({
  description: '应用版本列表项'
});

export const PublishAppBodySchema = z.object({
  ...PublishAppBodyCommonShape,
  nodes: PublishAppNodesSchema.optional().meta({
    description: PublishAppNodesDescription
  })
});

/** 工具集 App 保存完整根配置；鉴权后按实际 App 类型选择此 schema。 */
export const PublishMcpToolSetAppBodySchema = createPublishToolSetAppBodySchema(
  AppTypeEnum.mcpToolSet
);
export const PublishHttpToolSetAppBodySchema = createPublishToolSetAppBodySchema(
  AppTypeEnum.httpToolSet
);

/** OpenAPI 入口无法读取 App 类型，同时声明普通工作流摘要和两类工具集 App 完整根配置。 */
export const PublishAppRequestBodySchema = z.union([
  PublishAppBodySchema,
  PublishMcpToolSetAppBodySchema,
  PublishHttpToolSetAppBodySchema
]);

export type PublishAppBodyType = Omit<z.input<typeof PublishAppBodySchema>, 'nodes'> & {
  nodes?: StoreNodeItemType[];
};

/* ============================================================================
 * API: 发布或保存应用版本
 * Route: POST /api/core/app/version/publish
 * Method: POST
 * Description: 保存应用版本，支持自动保存、普通保存和发布。
 * Tags: ['版本管理']
 * ============================================================================ */

export const PublishAppResponseSchema = z
  .object({
    versionId: ObjectIdSchema.optional().meta({
      description: '本次实际保存或发布生成的版本 ID'
    }),
    workflow: z
      .object({
        versionId: ObjectIdSchema.optional().meta({
          description: '本次实际保存生成的版本 ID'
        }),
        nodes: AppVersionNodesSchema,
        edges: AppVersionEdgesSchema,
        chatConfig: AppVersionChatConfigSchema,
        scheduledTasks: ScheduledTasksReadSchema,
        referenceSnapshots: WorkflowReferenceSnapshotsSchema.optional().meta({
          description: '该版本内已删除引用来源的历史展示元数据'
        })
      })
      .optional()
      .meta({
        description:
          'returnWorkflow 为 true 时返回本次实际保存的工作流，已完成迁移、模型归一化和详情补全'
      })
  })
  .optional()
  .meta({
    description: '返回本次保存生成的版本 ID；returnWorkflow 为 true 时同时返回本次保存的工作流快照'
  });
export type PublishAppResponseType = z.infer<typeof PublishAppResponseSchema>;

/* ============================================================================
 * API: 获取应用版本列表
 * Route: POST /api/core/app/version/list
 * Method: POST
 * Description: 分页获取指定应用的版本列表。
 * Tags: ['版本管理']
 * ============================================================================ */

export const AppVersionListBodySchema = createPaginationSchema({
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '应用 ID'
  }),
  isPublish: BoolSchema.optional().meta({
    example: true,
    description: '是否只查询发布版本'
  })
});
export type AppVersionListBodyType = z.infer<typeof AppVersionListBodySchema>;

export const AppVersionListResponseSchema = z.object({
  total: NumSchema.optional().default(0).meta({
    example: 100,
    description: '版本总数'
  }),
  list: z.array(OpenAPIVersionListItemSchema).optional().default([]).meta({
    description: '版本列表'
  })
});
export type AppVersionListResponseType = z.infer<typeof AppVersionListResponseSchema>;

/* ============================================================================
 * API: 获取应用版本详情
 * Route: GET /api/core/app/version/detail
 * Method: GET
 * Description: 获取指定应用版本的完整编排详情。
 * Tags: ['版本管理']
 * ============================================================================ */

export const GetAppVersionDetailQuerySchema = z.object({
  versionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '版本 ID'
  }),
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '应用 ID'
  })
});
export type GetAppVersionDetailQueryType = z.infer<typeof GetAppVersionDetailQuerySchema>;

export const GetAppVersionDetailResponseSchema = z.object({
  _id: ObjectIdSchema.meta({
    description: '版本记录 ID'
  }),
  tmbId: ObjectIdSchema.meta({
    description: '创建或更新该版本的团队成员 ID'
  }),
  appId: ObjectIdSchema.meta({
    description: '版本所属应用 ID'
  }),
  time: z.coerce.date().meta({
    description: '版本创建时间'
  }),
  nodes: AppVersionNodesSchema.default([]).meta({
    description: '版本内保存的应用节点配置'
  }),
  edges: AppVersionEdgesSchema,
  chatConfig: AppVersionChatConfigSchema,
  scheduledTasks: ScheduledTasksReadSchema,
  isPublish: BoolSchema.optional().meta({
    description: '是否为已发布版本'
  }),
  isAutoSave: BoolSchema.optional().meta({
    description: '是否为编辑器自动保存版本'
  }),
  versionName: z.string().meta({
    example: '正式发布版',
    description: '版本名称'
  }),
  referenceSnapshots: AppVersionReferenceSnapshotsSchema,
  resources: AppVersionResourcesSchema
});

export type GetAppVersionDetailResponseType = z.infer<typeof GetAppVersionDetailResponseSchema>;

/* ============================================================================
 * API: 获取应用最新版本
 * Route: GET /api/core/app/version/latest
 * Method: GET
 * Description: 获取应用最新版本的节点、连线和聊天配置。
 * Tags: ['版本管理']
 * ============================================================================ */

export const GetLatestAppVersionQuerySchema = z.object({
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '应用 ID'
  })
});
export type GetLatestAppVersionQueryType = z.infer<typeof GetLatestAppVersionQuerySchema>;

export const GetLatestAppVersionBodySchema = z.object({}).meta({
  description: '获取最新版本不需要请求体'
});
export type GetLatestAppVersionBodyType = z.infer<typeof GetLatestAppVersionBodySchema>;

export const GetLatestAppVersionResponseSchema = z.object({
  versionId: z.string().optional().meta({
    description: '当前线上版本 ID；未发布过版本时可能为空'
  }),
  versionName: z.string().optional().meta({
    description: '当前线上版本名称；未发布过版本时通常为应用名称'
  }),
  nodes: AppVersionNodesSchema.default([]).meta({
    description: '版本内保存的应用节点配置'
  }),
  edges: AppVersionEdgesSchema,
  chatConfig: AppVersionChatConfigSchema,
  scheduledTasks: ScheduledTasksReadSchema,
  referenceSnapshots: AppVersionReferenceSnapshotsSchema,
  resources: AppVersionResourcesSchema
});

export type GetLatestAppVersionResponseType = z.infer<typeof GetLatestAppVersionResponseSchema>;

/* ============================================================================
 * API: 更新应用版本名称
 * Route: PUT /api/core/app/version/update
 * Method: PUT
 * Description: 更新指定应用版本的版本名称。
 * Tags: ['版本管理']
 * ============================================================================ */

export const UpdateAppVersionBodySchema = z.object({
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '应用 ID'
  }),
  versionId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a06',
    description: '版本 ID'
  }),
  versionName: z.string().trim().min(1).meta({
    example: '正式发布版',
    description: '版本名称'
  })
});
export type UpdateAppVersionBodyType = z.infer<typeof UpdateAppVersionBodySchema>;

export const UpdateAppVersionResponseSchema = z.undefined().meta({
  description: '更新成功'
});
export type UpdateAppVersionResponseType = z.infer<typeof UpdateAppVersionResponseSchema>;
