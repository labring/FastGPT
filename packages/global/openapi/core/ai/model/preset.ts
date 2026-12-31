import { z } from 'zod';
import { IntSchema } from '../../../../common/zod';
import { strictEnum } from '../../../../common/zod/enum';

/* ============================================================================
 * API: 获取模型预设状态
 * Route: GET /api/core/ai/model/preset/status
 * Method: GET
 * Description: 返回当前已加载模型预设的更新时间、模型与提供商数量，以及插件市场启用与最近可达状态（仅系统管理员可用）
 * Tags: ['Model', 'Admin', 'Read']
 * ============================================================================ */

export const GetModelPresetStatusResponseSchema = z.object({
  updatedAt: z.string().optional().meta({
    example: '2026-12-29T03:15:00.000Z',
    description: '最近一次预设更新的 ISO 时间；仅内置默认时为空'
  }),
  modelCount: IntSchema.meta({
    example: 402,
    description: '当前生效的模型预设总数'
  }),
  providerCount: IntSchema.meta({
    example: 38,
    description: '当前生效的模型提供商总数'
  }),
  marketplaceEnabled: z.boolean().meta({
    example: true,
    description: '当前实例是否启用了插件市场（受 MARKETPLACE_URL 与 DISABLE_MARKETPLACE 控制）'
  }),
  marketplaceReachable: z.boolean().nullable().meta({
    example: true,
    description: '最近一次同步对插件市场的可达性探测结果：true 可达，false 暂不可达，null 尚未探测'
  })
});
export type GetModelPresetStatusResponse = z.infer<typeof GetModelPresetStatusResponseSchema>;

/* ============================================================================
 * API: 从插件市场增量同步模型预设
 * Route: POST /api/core/ai/model/preset/sync
 * Method: POST
 * Description: 按提供商 ETag 对比插件市场最新版本，仅下载有变更的提供商预设包并热更新（仅系统管理员可用）
 * Tags: ['Model', 'Admin', 'Write']
 * ============================================================================ */

export const SyncModelPresetsStatusSchema = strictEnum(['updated', 'not_modified'], {
  reason: '模型预设同步结果状态仅允许 updated 或 not_modified'
});

export const SyncModelPresetsResponseSchema = z.object({
  status: SyncModelPresetsStatusSchema.meta({
    example: 'updated',
    description: '同步状态：updated 表示有提供商预设更新，not_modified 表示全部已是最新'
  }),
  updatedProviders: z.array(z.string()).meta({
    example: ['OpenAI', 'DeepSeek'],
    description: '本次增量更新的提供商标识列表'
  }),
  modelCount: IntSchema.meta({
    example: 402,
    description: '同步后生效的模型预设总数'
  }),
  providerCount: IntSchema.meta({
    example: 38,
    description: '同步后生效的模型提供商总数'
  }),
  updatedAt: z.string().optional().meta({
    example: '2026-12-29T03:15:00.000Z',
    description: '最近一次预设更新的 ISO 时间'
  })
});
export type SyncModelPresetsResponse = z.infer<typeof SyncModelPresetsResponseSchema>;

/* ============================================================================
 * API: 离线上传模型预设包
 * Route: POST /api/core/ai/model/preset/upload
 * Method: POST
 * Description: 上传单个或多个提供商 .pkg 文件或聚合 .zip 预设包并原子热更新模型预设（仅系统管理员可用）
 * Tags: ['Model', 'Admin', 'Write']
 * ============================================================================ */

export const UploadModelPresetsBodySchema = z.object({
  file: z.string().meta({
    format: 'binary',
    description:
      'multipart/form-data file 字段，支持上传聚合 .zip 或单个/多个提供商 .pkg 文件（总大小上限 30MB）'
  })
});
export type UploadModelPresetsBody = z.infer<typeof UploadModelPresetsBodySchema>;

export const UploadModelPresetsResponseSchema = z.object({
  updatedProviders: z.array(z.string()).meta({
    example: ['OpenAI', 'Anthropic'],
    description: '本次导入更新的提供商标识列表'
  }),
  modelCount: IntSchema.meta({
    example: 402,
    description: '导入后生效的模型预设总数'
  }),
  providerCount: IntSchema.meta({
    example: 38,
    description: '导入后生效的模型提供商总数'
  }),
  updatedAt: z.string().optional().meta({
    example: '2026-12-29T03:15:00.000Z',
    description: '最近一次预设更新的 ISO 时间'
  })
});
export type UploadModelPresetsResponse = z.infer<typeof UploadModelPresetsResponseSchema>;
