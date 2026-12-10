import type z from 'zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';

/**
 * 模型探测健康状态枚举：
 * - green: 正常响应且延迟在合理范围内（<= 30s）
 * - yellow: 调用成功但响应时间过长（> 30s）
 * - red: 连续 4 次重试均失败，模型不可用
 */
export enum ModelStatusProbeStatusEnum {
  green = 'green',
  yellow = 'yellow',
  red = 'red'
}

/** 模型探测状态严格写契约与聚合基准 Schema */
export const ModelStatusProbeStatusSchema = strictEnum(
  [
    ModelStatusProbeStatusEnum.green,
    ModelStatusProbeStatusEnum.yellow,
    ModelStatusProbeStatusEnum.red
  ],
  { reason: '模型健康探测写路径与聚合计算基准，仅允许 green/yellow/red' }
);

/** 模型探测状态读路径回退 Schema，未探测或未知状态统一回退为 unknown */
export const ModelStatusProbeStatusReadSchema = fallbackEnum([
  ModelStatusProbeStatusEnum.green,
  ModelStatusProbeStatusEnum.yellow,
  ModelStatusProbeStatusEnum.red
]);

/** 模型探测健康状态联合类型 */
export type ModelStatusProbeStatus = z.infer<typeof ModelStatusProbeStatusSchema>;
