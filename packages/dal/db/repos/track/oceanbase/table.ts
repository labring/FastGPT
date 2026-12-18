import type { ColumnType, Generated } from 'kysely';

export const TrackTableName = 'tracks';
export const TrackShareBrandExposureUniqueKeyName = 'fg_trk_share_exposure_uq';
export const TrackWorkflowBuilderClickUniqueKeyName = 'fg_trk_wf_click_uq';
export const TrackCountBucketUniqueKeyName = 'fg_trk_count_bucket_uq';

export type TrackRow = {
  _id: string;
  event: string;
  event_id: string | null;
  uid: string | null;
  team_id: string | null;
  tmb_id: string | null;
  create_time: ColumnType<Date | null, Date | null, Date | null>;
  dataset_id: string | null;
  count_bucket_key: ColumnType<string | null, string | null | undefined, string | null>;
  data: ColumnType<unknown, string | null, string | null>;
  share_brand_exposure_event_id: Generated<string | null>;
  wf_builder_click_bucket: Generated<string | null>;
};

export type TracksDatabase = {
  tracks: TrackRow;
};

/**
 * `tracks` 表 OceanBase DDL（数据源 `main`）：
 * - 通过生成列精确映射 MongoDB 两条部分唯一索引（`app.share.brand.exposure` 非空 `eventId` 去重与
 *   `app.workflow.builder.click` 按时刻去重），避免普通事件写入或 `NULL` 键受到误拦截；
 * - 通过可空 `count_bucket_key` + `fg_trk_count_bucket_uq` 仅为 `flushCountBatch` 并发计数桶提供互斥点，
 *   普通 `create()` 写入留空 (`NULL`) 保持零冲突语义。
 */
export const TRACK_OCEANBASE_DDL = `CREATE TABLE IF NOT EXISTS \`tracks\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`event\` VARCHAR(64) NOT NULL,
  \`event_id\` VARCHAR(255) NULL,
  \`uid\` VARCHAR(255) NULL,
  \`team_id\` VARCHAR(255) NULL,
  \`tmb_id\` VARCHAR(255) NULL,
  \`create_time\` DATETIME(3) NULL,
  \`dataset_id\` VARCHAR(255) NULL,
  \`count_bucket_key\` VARCHAR(64) NULL,
  \`data\` JSON NULL,
  \`share_brand_exposure_event_id\` VARCHAR(255) GENERATED ALWAYS AS (
    IF(\`event\` = 'app.share.brand.exposure', \`event_id\`, NULL)
  ) VIRTUAL,
  \`wf_builder_click_bucket\` VARCHAR(32) GENERATED ALWAYS AS (
    IF(
      \`event\` = 'app.workflow.builder.click',
      IFNULL(DATE_FORMAT(\`create_time\`, '%Y-%m-%d %H:%i:%s.%f'), 'null'),
      NULL
    )
  ) VIRTUAL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_trk_share_exposure_uq\` (\`share_brand_exposure_event_id\`),
  UNIQUE KEY \`fg_trk_wf_click_uq\` (\`wf_builder_click_bucket\`),
  UNIQUE KEY \`fg_trk_count_bucket_uq\` (\`count_bucket_key\`),
  KEY \`fg_trk_evt\` (\`event\`),
  KEY \`fg_trk_ds_search\` (\`event\`, \`team_id\`, \`dataset_id\`, \`create_time\`),
  KEY \`fg_trk_evt_ct\` (\`event\`, \`create_time\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
