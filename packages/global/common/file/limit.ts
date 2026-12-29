import z from 'zod';
import type { FastGPTFeConfigsType } from '../system/types';
import type { TeamSubSchemaType } from '../../support/wallet/sub/type';

type UploadPlan = Pick<TeamSubSchemaType, 'maxUploadFileSize' | 'maxUploadFileCount'>;

export const FileUploadLimitsSchema = z.object({
  maxUploadFileSize: z.number().int().positive().meta({
    example: 50,
    description: '单文件上传大小上限（MB）'
  }),
  maxUploadFileCount: z.number().int().positive().meta({
    example: 10,
    description: '单次上传文件数量上限'
  })
});
export type FileUploadLimitsType = z.infer<typeof FileUploadLimitsSchema>;

/**
 * 解析用户上传额度：团队覆盖值 → 套餐配置 → 系统配置 → 默认值。
 * 大小单位为 MB。0 或空值继承下一级，非整数拒绝使用。
 * 此处只处理用户额度，工作流模块的文件数量上限仍由模块逻辑单独约束。
 */
export const getFileUploadLimits = ({
  teamPlan,
  plan,
  systemLimit
}: {
  teamPlan?: UploadPlan;
  plan?: UploadPlan;
  systemLimit?: Partial<
    Pick<FastGPTFeConfigsType['limit'], 'uploadFileMaxSize' | 'uploadFileMaxAmount'>
  >;
}): FileUploadLimitsType =>
  FileUploadLimitsSchema.parse({
    maxUploadFileSize:
      teamPlan?.maxUploadFileSize ||
      plan?.maxUploadFileSize ||
      systemLimit?.uploadFileMaxSize ||
      1000,
    maxUploadFileCount:
      teamPlan?.maxUploadFileCount ||
      plan?.maxUploadFileCount ||
      systemLimit?.uploadFileMaxAmount ||
      1000
  });

export const DATASET_MEDIA_MAX_UPLOAD_FILE_COUNT = 10;
export const DATASET_AUDIO_MAX_UPLOAD_FILE_SIZE_MB = 100;
export const DATASET_VIDEO_MAX_UPLOAD_FILE_SIZE_MB = 200;
export const DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB = 50;

/**
 * 音视频知识库独立上传限额（单独控制，不与文档上传的 uploadFileMaxSize / uploadFileMaxAmount 联动）。
 * 外部 URL 模式下单次最多 10 个文件，音频单文件 ≤ 100 MiB，视频单文件 ≤ 200 MiB；
 * 确定使用 Base64 内联提交给多模态模型时，单文件上限收紧至 50 MiB，避免建集后训练期才因内存编码上限失败。
 */
export const getDatasetMediaUploadLimits = (
  mediaType: 'audio' | 'video',
  options?: { inlineBase64?: boolean }
): FileUploadLimitsType => {
  const baseMaxSizeMB =
    mediaType === 'audio'
      ? DATASET_AUDIO_MAX_UPLOAD_FILE_SIZE_MB
      : DATASET_VIDEO_MAX_UPLOAD_FILE_SIZE_MB;

  return {
    maxUploadFileCount: DATASET_MEDIA_MAX_UPLOAD_FILE_COUNT,
    maxUploadFileSize: options?.inlineBase64
      ? Math.min(baseMaxSizeMB, DATASET_MEDIA_INLINE_MAX_UPLOAD_FILE_SIZE_MB)
      : baseMaxSizeMB
  };
};
