import z from 'zod';
import { MAX_BATCH_DOWNLOAD_MARKETPLACE_TOOLS } from '../../../../../core/plugin/marketplace/utils';
import {
  InstallPluginFromUrlResponseSchema,
  UploadPkgPluginResponseSchema,
  UploadPkgPluginResponseItemSchema
} from '../../admin/api';
import { TeamPluginEmptyResponseSchema } from '../common';

/* ============================================================================
 * API: 上传团队插件包
 * Route: POST /api/core/plugin/team/pkg/upload
 * Method: POST
 * Description: 上传 .pkg 或 .zip 并解析待安装插件，确认前不写入团队插件库
 * Tags: ['团队插件管理', 'Write']
 * ============================================================================ */

export const UploadTeamPkgPluginBodySchema = z.object({
  file: z.string().meta({
    format: 'binary',
    description:
      'multipart/form-data file 字段，可重复传入，支持 .pkg 文件或包含多个 .pkg 的 .zip 文件'
  })
});
export const UploadTeamPkgPluginResponseSchema = UploadPkgPluginResponseSchema;
export type UploadTeamPkgPluginResponseType = z.infer<typeof UploadTeamPkgPluginResponseSchema>;

const TeamInstallPluginMetaSchema = UploadPkgPluginResponseItemSchema.pick({
  pluginId: true,
  version: true,
  etag: true,
  permission: true
}).extend({
  marketplaceToolId: z.string().optional().meta({
    example: 'weather',
    description: 'Marketplace 工具 ID'
  }),
  marketplaceSource: z.string().optional().meta({
    example: 'official',
    description: 'Marketplace 来源'
  })
});

export type TeamInstallPluginMetaType = z.infer<typeof TeamInstallPluginMetaSchema>;

/* ============================================================================
 * API: 确认团队上传插件安装
 * Route: POST /api/core/plugin/team/pkg/confirm
 * Method: POST
 * Description: 确认上传解析结果，把插件安装到当前团队 source 并写入团队账本
 * Tags: ['团队插件管理', 'Write']
 * ============================================================================ */

export const ConfirmTeamUploadPkgPluginBodySchema = z.object({
  toolIds: z
    .array(TeamInstallPluginMetaSchema)
    .min(1)
    .meta({
      example: [{ pluginId: 'systemTool-weather', version: '1.0.0', etag: 'sha256:xxx' }],
      description: '待确认安装的插件唯一标识'
    })
});
export type ConfirmTeamUploadPkgPluginBodyType = z.infer<
  typeof ConfirmTeamUploadPkgPluginBodySchema
>;

/* ============================================================================
 * API: 从 Marketplace 安装团队插件
 * Route: POST /api/core/plugin/team/pkg/installWithUrl
 * Method: POST
 * Description: 从下载 URL 安装插件到当前团队 source，并写入团队账本
 * Tags: ['团队插件管理', 'Write']
 * ============================================================================ */

/**
 * 判断下载地址是否指向 .zip 插件合集包（与 fastgpt-plugin 的识别规则保持一致）。
 */
export const isZipDownloadUrl = (url: string): boolean => {
  try {
    const fileName = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
    return fileName.toLowerCase().endsWith('.zip');
  } catch {
    return false;
  }
};

export const InstallTeamPluginFromUrlBodySchema = z
  .object({
    downloadUrls: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_BATCH_DOWNLOAD_MARKETPLACE_TOOLS)
      .meta({
        example: ['https://marketplace.fastgpt.io/plugin/weather.pkg'],
        description:
          'Marketplace 插件下载 URL 列表（支持单个或多个 .pkg / .zip 合集包 URL，单次最多 100 项；超过 100 项需由调用方分批提交）'
      }),
    plugins: z
      .array(TeamInstallPluginMetaSchema)
      .min(1)
      .max(MAX_BATCH_DOWNLOAD_MARKETPLACE_TOOLS)
      .meta({
        example: [{ pluginId: 'weather', version: '1.0.0', etag: 'sha256:xxx' }],
        description:
          '待安装插件元信息，用于写入团队账本（单次最多 100 项；旧版等长 .pkg 请求超过 100 项需分批提交）'
      })
  })
  .refine(
    (data) =>
      data.downloadUrls.length === data.plugins.length || data.downloadUrls.every(isZipDownloadUrl),
    {
      message: 'downloadUrls length must match plugins length unless all URLs are .zip bundles'
    }
  );
export type InstallTeamPluginFromUrlBodyType = z.infer<typeof InstallTeamPluginFromUrlBodySchema>;

export const TeamPkgEmptyResponseSchema = TeamPluginEmptyResponseSchema;
export type TeamPkgEmptyResponseType = z.infer<typeof TeamPkgEmptyResponseSchema>;

export const InstallTeamPluginFromUrlResponseSchema = z
  .union([
    TeamPkgEmptyResponseSchema,
    InstallPluginFromUrlResponseSchema.pick({ installed: true, failed: true }).meta({
      example: {
        installed: [{ pluginId: 'weather', version: '1.0.0', etag: 'sha256:xxx' }],
        failed: [
          {
            url: 'https://marketplace.fastgpt.io/plugin/search.pkg',
            reason: { en: 'Download failed', 'zh-CN': '下载失败' }
          }
        ]
      },
      description: '批量安装部分成功时返回的成功/失败明细；全量失败时接口直接抛出 HTTP 500 业务异常'
    })
  ])
  .meta({
    description: '从 URL 安装团队插件响应（全量成功返回空数据，部分成功返回 installed/failed 明细）'
  });
export type InstallTeamPluginFromUrlResponseType = z.infer<
  typeof InstallTeamPluginFromUrlResponseSchema
>;
