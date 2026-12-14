import type z from 'zod';
import { fallbackEnum, strictEnum } from '../zod/enum';
import { OpsEventDomainValues, OpsEventLevelValues, OpsEventTimeRangeValues } from './constants';

/** 运维异常事件业务域严格契约（写路径与查询边界强校验，拒绝未声明域）。 */
export const OpsEventDomainSchema = strictEnum(OpsEventDomainValues, {
  reason: '运维异常事件按 domain 判别联合与物理隔离查询，必须拒绝未声明的业务域'
}).meta({
  description: '运维异常事件所属业务域',
  example: 'sandbox'
});
export type OpsEventDomain = z.infer<typeof OpsEventDomainSchema>;

/** 运维异常事件级别严格写/筛选契约。 */
export const OpsEventLevelWriteSchema = strictEnum(OpsEventLevelValues, {
  reason: '运维异常事件写路径与运维查询筛选的严格级别契约，读边界由 ReadSchema 显式降级'
}).meta({
  description: '异常事件级别',
  example: 'error'
});
export type OpsEventLevel = z.infer<typeof OpsEventLevelWriteSchema>;

/** 运维异常事件级别读契约（DAL、响应与前端读边界共用，未识别的跨版本级别降级为 `'unknown'`）。 */
export const OpsEventLevelReadSchema = fallbackEnum(OpsEventLevelValues).meta({
  description: '异常事件级别（未知跨版本级别降级为 unknown）',
  example: 'error'
});
export type OpsEventLevelRead = z.infer<typeof OpsEventLevelReadSchema>;

/** 运维异常事件查询有界时间范围严格契约（对齐 7 天默认 TTL，拒绝越界范围）。 */
export const OpsEventTimeRangeSchema = strictEnum(OpsEventTimeRangeValues, {
  reason: '运维异常事件查询接口的有界时间范围入参强校验，拒绝越界范围触发全表扫描'
}).meta({
  description: '异常事件查询时间范围',
  example: '24h'
});
export type OpsEventTimeRange = z.infer<typeof OpsEventTimeRangeSchema>;
