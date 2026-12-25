import { createOceanBaseTtlRegistry } from './types';

const MS_PER_SECOND = 1_000;
const MS_PER_HOUR = 60 * 60 * MS_PER_SECOND;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/**
 * 开源主仓（`core`）OceanBase 声明式 TTL 分批清理注册表。
 *
 * - 遵守 L0-L4 依赖 DAG 与零导入副作用红线：使用静态表名、列名与常量声明，不反向导入 `repos/.../table.ts` 或 `mongo/schema.ts`；
 * - 覆盖开源主仓全部 15 张含有效 `expireAfterSeconds` 的物理主表（`main` 11 张、`log` 4 张）：
 *   - `ops_perf_events` 挂载 ER 子表 `ops_perf_event_resources`，同短事务先锁父表复核过期、再分批删子表、最后删父表；
 *   - `llm_request_records` 已在 `#8530` 改为写入期按动态 `retentionHours` 计算每行 `expired_time`（Mongo 索引 `expireAfterSeconds: 0`），
 *     此处必须使用 `mode: 'deadline'`，避免对 `expired_time` 重复扣减保留时长；
 *   - `system_timer_locks`（5s）、`tmp_datas`（5s）、`images`（1h）显式配置 `graceMs` 对齐对应 Mongo TTL `expireAfterSeconds`；
 *   - `chat_checkpoints`（取代已移除的 `workflow_checkpoints`）仅保存活跃挂起断点且无 TTL，不纳入注册表；
 *   - `dataset_trainings`（旧 Mongo 遗留源）与 `system_plugins`（独立 plugin 仓）不在主仓 OceanBase 范围。
 */
export const coreOceanBaseTtlRegistry = createOceanBaseTtlRegistry([
  // --- main 数据源（11 张表） ---
  {
    id: 'core.buffer_tts',
    table: 'buffer_tts',
    datasource: 'main',
    timeColumn: 'create_time',
    retention: {
      mode: 'fixed_retention',
      retentionMs: 24 * MS_PER_HOUR
    },
    description: 'Clean up TTS audio cache rows 24h after create_time (matching Mongo TTL index)'
  },
  {
    id: 'core.system_timer_locks',
    table: 'system_timer_locks',
    datasource: 'main',
    timeColumn: 'expired_time',
    retention: {
      mode: 'deadline',
      graceMs: 5 * MS_PER_SECOND
    },
    description:
      'Clean up expired timer locks 5s after expired_time (matching Mongo expireAfterSeconds: 5)'
  },
  {
    id: 'core.system_count_limits',
    table: 'system_count_limits',
    datasource: 'main',
    timeColumn: 'create_time',
    retention: {
      mode: 'fixed_retention',
      retentionMs: 30 * MS_PER_DAY
    },
    description:
      'Clean up count limit rows 30d after create_time (matching Mongo expireAfterSeconds: 30d)'
  },
  {
    id: 'core.s3_download_aliases',
    table: 's3_download_aliases',
    datasource: 'main',
    timeColumn: 'purge_at',
    retention: {
      mode: 'deadline'
    },
    description:
      'Clean up expired S3 download aliases at purge_at (matching Mongo expireAfterSeconds: 0)'
  },
  {
    id: 'core.images',
    table: 'images',
    datasource: 'main',
    timeColumn: 'expired_time',
    retention: {
      mode: 'deadline',
      graceMs: MS_PER_HOUR
    },
    description:
      'Clean up expired temporary images 1h after expired_time (matching Mongo expireAfterSeconds: 3600; NULL rows retained)'
  },
  {
    id: 'core.model_status_probe_records',
    table: 'model_status_probe_records',
    datasource: 'main',
    timeColumn: 'request_ended_at',
    retention: {
      mode: 'fixed_retention',
      retentionMs: 30 * MS_PER_DAY
    },
    description:
      'Clean up model status probe records 30d after request_ended_at (matching Mongo expireAfterSeconds: 30d)'
  },
  {
    id: 'core.s3_upload_sessions',
    table: 's3_upload_sessions',
    datasource: 'main',
    timeColumn: 'expires_at',
    retention: {
      mode: 'deadline'
    },
    description:
      'Clean up expired S3 upload sessions at expires_at (matching Mongo expireAfterSeconds: 0)'
  },
  {
    id: 'core.tmp_datas',
    table: 'tmp_datas',
    datasource: 'main',
    timeColumn: 'expire_at',
    retention: {
      mode: 'deadline',
      graceMs: 5 * MS_PER_SECOND
    },
    description:
      'Clean up expired temporary data rows 5s after expire_at (matching Mongo expireAfterSeconds: 5)'
  },
  {
    id: 'core.usage_items',
    table: 'usage_items',
    datasource: 'main',
    timeColumn: 'time',
    retention: {
      mode: 'fixed_retention',
      retentionMs: 360 * MS_PER_DAY
    },
    description:
      'Clean up usage item rows 360d after time (matching Mongo expireAfterSeconds: 360d)'
  },
  {
    id: 'core.usages',
    table: 'usages',
    datasource: 'main',
    timeColumn: 'time',
    retention: {
      mode: 'fixed_retention',
      retentionMs: 360 * MS_PER_DAY
    },
    description: 'Clean up usage rows 360d after time (matching Mongo expireAfterSeconds: 360d)'
  },
  {
    id: 'core.usage_tasks',
    table: 'usage_tasks',
    datasource: 'main',
    timeColumn: 'expires_at',
    retention: {
      mode: 'deadline'
    },
    description:
      'Clean up settled usage tasks at expires_at (matching Mongo expireAfterSeconds: 0; pending/blocked NULL rows retained)'
  },

  // --- log 数据源（4 张主表 + 1 张 ER 子表） ---
  {
    id: 'core.llm_request_records',
    table: 'llm_request_records',
    datasource: 'log',
    timeColumn: 'expired_time',
    retention: {
      mode: 'deadline'
    },
    description:
      'Clean up LLM request records at per-row expired_time computed from retentionHours at write time (#8530, Mongo expireAfterSeconds: 0; legacy NULL rows retained)'
  },
  {
    id: 'core.ops_perf_buckets',
    table: 'ops_perf_buckets',
    datasource: 'log',
    timeColumn: 'expire_at',
    retention: {
      mode: 'deadline'
    },
    description:
      'Clean up expired ops perf buckets at expire_at (matching Mongo expireAfterSeconds: 0)'
  },
  {
    id: 'core.ops_perf_events',
    table: 'ops_perf_events',
    datasource: 'log',
    timeColumn: 'expire_at',
    retention: {
      mode: 'deadline'
    },
    childTables: [
      {
        table: 'ops_perf_event_resources',
        foreignKeyColumn: 'event_id',
        parentColumn: '_id'
      }
    ],
    description:
      'Clean up expired ops perf events and ER child ops_perf_event_resources atomically at expire_at (matching Mongo expireAfterSeconds: 0)'
  },
  {
    id: 'core.ops_events',
    table: 'ops_events',
    datasource: 'log',
    timeColumn: 'expire_at',
    retention: {
      mode: 'deadline'
    },
    description: 'Clean up expired ops events at expire_at (matching Mongo expireAfterSeconds: 0)'
  }
]);
