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

/** 模型探测状态写契约：探测写入与告警边沿判定仅接受已知探测状态。 */
export const ModelStatusProbeStatusSchema = strictEnum(ModelStatusProbeStatusEnum, {
  reason: '模型探活写入契约仅接受已知探测状态，拒绝非法状态落库'
});

/** 模型探测健康状态联合类型 */
export type ModelStatusProbeStatus = z.infer<typeof ModelStatusProbeStatusSchema>;

/** 模型探测状态读契约：历史或跨版本未知探测状态回退为 `'unknown'`，避免阻断状态页读取与探活落库。 */
export const ModelStatusProbeStatusReadSchema = fallbackEnum(ModelStatusProbeStatusEnum);

/** 模型探测读取健康状态联合类型（含 `'unknown'` 兜底态） */
export type ModelStatusProbeStatusRead = z.infer<typeof ModelStatusProbeStatusReadSchema>;
