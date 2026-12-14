import type z from 'zod';
import { fallbackEnum, strictEnum, UNKNOWN_ENUM_VALUE } from '../../../common/zod/enum';
import { ModelTypeEnum } from '../constants';

/** 模型探测类型写契约：直接从 `ModelTypeEnum` 派生，写入探测记录仅接受已知模型类型。 */
export const ModelStatusProbeTypeWriteSchema = strictEnum(ModelTypeEnum, {
  reason: '模型探活写入契约仅接受已知模型类型，拒绝非法类型落库'
});
export type ModelStatusProbeType = z.infer<typeof ModelStatusProbeTypeWriteSchema>;

/** 模型探测类型读契约：直接从 `ModelTypeEnum` 派生，历史或跨版本新增模型类型回退为 `'unknown'`，避免列表/监控读路径静默丢行。 */
export const ModelStatusProbeTypeReadSchema = fallbackEnum(ModelTypeEnum);
export type ModelStatusProbeTypeRead = z.infer<typeof ModelStatusProbeTypeReadSchema>;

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

/** 判定探测状态是否为显式确认的健康态（green / yellow），排除失败 red 与跨版本 unknown。 */
export const isHealthyModelStatusProbe = (
  status?: ModelStatusProbeStatusRead
): status is ModelStatusProbeStatusEnum.green | ModelStatusProbeStatusEnum.yellow =>
  status === ModelStatusProbeStatusEnum.green || status === ModelStatusProbeStatusEnum.yellow;

/** 按归一化后的模型状态列表统计各状态数量（服务层与前端读边界共享同一口径）。 */
export const summarizeModelStatuses = (
  models: ReadonlyArray<{ status: ModelStatusProbeStatusRead }>
) =>
  models.reduce(
    (result, model) => {
      if (model.status === UNKNOWN_ENUM_VALUE) result.unknown += 1;
      else result[model.status] += 1;
      return result;
    },
    { enabledModels: models.length, green: 0, yellow: 0, red: 0, unknown: 0 }
  );
