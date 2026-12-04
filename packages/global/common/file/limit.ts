import z from 'zod';
import type { FastGPTFeConfigsType } from '../system/types';
import type { TeamSubSchemaType } from '../../support/wallet/sub/type';

type UploadPlan = Pick<TeamSubSchemaType, 'maxUploadFileSize' | 'maxUploadFileCount'>;

export const FileUploadLimitsSchema = z.object({
  maxUploadFileSize: z.number().positive().meta({
    example: 50,
    description: '单文件上传大小上限（MB）'
  }),
  maxUploadFileCount: z.number().int().positive().meta({
    example: 10,
    description: '单次上传文件数量上限'
  })
});
export type FileUploadLimitsType = z.infer<typeof FileUploadLimitsSchema>;

const normalizePositiveSize = (value?: number | null) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

const normalizePositiveCount = (value?: number | null) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  // 兼容存量配置可能存在的小数数量，统一向下取整；取整后不足 1 视为未配置并继续回退。
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : undefined;
};

/**
 * 解析用户上传额度：团队覆盖值 → 套餐配置 → 系统配置 → 默认值。
 * 大小单位为 MB（支持小数）；数量向下取整为正整数以兼容存量配置；0 或非正值均视为未配置并继续回退。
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
}): FileUploadLimitsType => ({
  maxUploadFileSize:
    normalizePositiveSize(teamPlan?.maxUploadFileSize) ??
    normalizePositiveSize(plan?.maxUploadFileSize) ??
    normalizePositiveSize(systemLimit?.uploadFileMaxSize) ??
    1000,
  maxUploadFileCount:
    normalizePositiveCount(teamPlan?.maxUploadFileCount) ??
    normalizePositiveCount(plan?.maxUploadFileCount) ??
    normalizePositiveCount(systemLimit?.uploadFileMaxAmount) ??
    1000
});
