import z from 'zod';
import {
  FolderAccessModeSchema,
  FolderPathTypeWriteSchema,
  GetPathPropsSchema,
  ParentIdSchema
} from '../../../../common/parentFolder/type';
import { strictEnum } from '../../../../common/zod/enum';
import { AppTypeEnum } from '../../../../core/app/constants';
import { AppSchemaTypeSchema } from '../../../../core/app/type';

/* ============================================================================
 * API: 创建应用文件夹
 * Route: POST /api/core/app/folder/create
 * Method: POST
 * Description: 在根目录或指定父级文件夹下创建应用文件夹或工具文件夹。
 * Tags: ['文件夹管理']
 * ============================================================================ */

export const CreateAppFolderBodySchema = z
  .object({
    parentId: ParentIdSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '父级文件夹 ID，为空时创建在根目录'
    }),
    name: z.string().min(1).meta({
      example: '默认文件夹',
      description: '文件夹名称'
    }),
    intro: z.string().nullish().meta({
      example: '文件夹介绍',
      description: '文件夹介绍'
    }),
    inheritPermission: AppSchemaTypeSchema.shape.inheritPermission.default(true).meta({
      example: true,
      description: '是否继承父级文件夹权限，默认继承'
    }),
    type: strictEnum([AppTypeEnum.folder, AppTypeEnum.toolFolder] as const, {
      reason: '创建应用目录写契约强校验，仅允许创建普通应用目录或工具目录'
    }).meta({
      example: AppTypeEnum.folder,
      description: '文件夹类型'
    })
  })
  .meta({
    example: {
      name: '默认文件夹',
      type: AppTypeEnum.folder,
      inheritPermission: true
    }
  });
export type CreateAppFolderBodyType = z.input<typeof CreateAppFolderBodySchema>;

/* ============================================================================
 * API: 获取应用文件夹路径
 * Route: GET /api/core/app/folder/path
 * Method: GET
 * Description: 获取指定应用或文件夹的父级路径。当 sourceId 是非文件夹资源（如 MCP/HTTP 工具集）且 type 为 current 时，返回其所在文件夹路径并追加资源自身。
 * Tags: ['文件夹管理']
 * ============================================================================ */

export const GetAppFolderPathQuerySchema = GetPathPropsSchema.extend({
  sourceId: ParentIdSchema.optional().meta({
    example: '68ad85a7463006c963799a05',
    description: '目标应用或文件夹 ID，为空时返回根路径'
  }),
  type: FolderPathTypeWriteSchema.optional().meta({
    example: 'current',
    description:
      '路径查询方式：current 返回当前节点路径（非文件夹资源时为所在文件夹路径加资源自身），parent 返回父级路径'
  })
}).meta({
  example: {
    sourceId: '68ad85a7463006c963799a05',
    type: 'current'
  }
});
export type GetAppFolderPathQueryType = z.infer<typeof GetAppFolderPathQuerySchema>;

const AppFolderPathItemSchema = z
  .object({
    parentId: ParentIdSchema.meta({
      description: '路径节点 ID；根目录节点为空'
    }),
    parentName: z.string().meta({
      example: '默认文件夹',
      description: '路径节点名称'
    }),
    folderAccessMode: FolderAccessModeSchema.optional().meta({
      description: '当前目录权限模式；navigate 表示仅可通过可读后代浏览'
    })
  })
  .meta({
    description: '应用文件夹路径节点'
  });

export const GetAppFolderPathResponseSchema = z.array(AppFolderPathItemSchema).meta({
  description: '应用文件夹路径'
});
export type GetAppFolderPathResponseType = z.infer<typeof GetAppFolderPathResponseSchema>;
