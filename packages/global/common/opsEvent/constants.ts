/**
 * 运维异常事件（Ops Events）通用常量定义。
 *
 * 按 `domain` 隔离不同业务域的运维异常、故障与治理事件（首发覆盖 `sandbox`），
 * 后续新增业务域只需扩展 `OpsEventDomainValues` 与 DAL 侧 `z.discriminatedUnion('domain', ...)` 分支。
 */

/** 运维异常事件默认保留天数（TTL = 7 天）。 */
export const OPS_EVENT_RETENTION_DAYS = 7;

/** 运维异常事件关键词搜索统一长度上限。 */
export const MAX_OPS_EVENT_KEYWORD_LENGTH = 200;

export const OpsEventDomainValues = ['sandbox', 'queue'] as const;

export const OpsEventLevelValues = ['error', 'warn'] as const;

export const OpsEventTimeRangeValues = ['1h', '24h', '7d'] as const;

export const OPS_EVENT_TIME_RANGE_MS_MAP = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000
} as const satisfies Record<(typeof OpsEventTimeRangeValues)[number], number>;
