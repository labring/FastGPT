import type { MongoCollectionDefinition } from '../mongo/collection';
import { accountCancellationMongoCollection } from './accountCancellation/mongo/schema';
import { ACCOUNT_CANCELLATION_OCEANBASE_DDL } from './accountCancellation/oceanbase/table';
import { agentSkillMongoCollection } from './agentSkill/mongo/schema';
import {
  AGENT_SKILL_CATEGORY_OCEANBASE_DDL,
  AGENT_SKILL_OCEANBASE_DDL
} from './agentSkill/oceanbase/table';
import { agentSkillsVersionMongoCollection } from './agentSkillsVersion/mongo/schema';
import { AGENT_SKILLS_VERSION_OCEANBASE_DDL } from './agentSkillsVersion/oceanbase/table';
import { aiModelMongoCollection } from './aiModel/mongo/schema';
import { AI_MODEL_OCEANBASE_DDL } from './aiModel/oceanbase/table';
import { aiModelCatalogMongoCollection } from './aiModelCatalog/mongo/schema';
import {
  AI_MODEL_CATALOG_OCEANBASE_DDL,
  AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL
} from './aiModelCatalog/oceanbase/table';
import { appMongoCollection } from './app/mongo/schema';
import {
  APP_ANCESTOR_OCEANBASE_DDL,
  APP_MODEL_ISSUE_OCEANBASE_DDL,
  APP_OCEANBASE_DDL
} from './app/oceanbase/table';
import { appChatLogMongoCollection } from './appChatLog/mongo/schema';
import { APP_CHAT_LOG_OCEANBASE_DDL } from './appChatLog/oceanbase/table';
import { appLogKeysMongoCollection } from './appLogKeys/mongo/schema';
import { APP_LOG_KEYS_OCEANBASE_DDL } from './appLogKeys/oceanbase/table';
import { scheduledTaskMongoCollection } from './scheduledTask/mongo/schema';
import { SCHEDULED_TASK_OCEANBASE_DDL } from './scheduledTask/oceanbase/table';
import { appRecordMongoCollection } from './appRecord/mongo/schema';
import { APP_RECORD_OCEANBASE_DDL } from './appRecord/oceanbase/table';
import { appRegistrationMongoCollection } from './appRegistration/mongo/schema';
import { APP_REGISTRATION_OCEANBASE_DDL } from './appRegistration/oceanbase/table';
import { COUNT_LIMIT_OCEANBASE_DDL } from './countLimit/oceanbase/table';
import { IMAGE_OCEANBASE_DDL } from './image/oceanbase/table';
import { TIMER_LOCK_OCEANBASE_DDL } from './timerLock/oceanbase/table';
import { TMP_DATA_OCEANBASE_DDL } from './tmpData/oceanbase/table';
import { TTS_BUFFER_OCEANBASE_DDL } from './ttsBuffer/oceanbase/table';
import { appTemplateMongoCollection } from './appTemplate/mongo/schema';
import {
  APP_TEMPLATE_OCEANBASE_DDL,
  APP_TEMPLATE_TAG_OCEANBASE_DDL
} from './appTemplate/oceanbase/table';
import { appTemplateTypeMongoCollection } from './appTemplateType/mongo/schema';
import { APP_TEMPLATE_TYPE_OCEANBASE_DDL } from './appTemplateType/oceanbase/table';
import { appVersionMongoCollection } from './appVersion/mongo/schema';
import {
  APP_VERSION_OCEANBASE_DDL,
  APP_VERSION_RESOURCE_OCEANBASE_DDL
} from './appVersion/oceanbase/table';
import { chatMongoCollection } from './chat/mongo/schema';
import { CHAT_OCEANBASE_DDL } from './chat/oceanbase/table';
import { chatCheckpointMongoCollection } from './chatCheckpoint/mongo/schema';
import { CHAT_CHECKPOINT_OCEANBASE_DDL } from './chatCheckpoint/oceanbase/table';
import { chatFavouriteAppMongoCollection } from './chatFavouriteApp/mongo/schema';
import {
  CHAT_FAVOURITE_APP_OCEANBASE_DDL,
  CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL
} from './chatFavouriteApp/oceanbase/table';
import { chatInputGuideMongoCollection } from './chatInputGuide/mongo/schema';
import { CHAT_INPUT_GUIDE_OCEANBASE_DDL } from './chatInputGuide/oceanbase/table';
import { chatItemMongoCollection } from './chatItem/mongo/schema';
import { CHAT_ITEM_OCEANBASE_DDL } from './chatItem/oceanbase/table';
import { chatItemResponseMongoCollection } from './chatItemResponse/mongo/schema';
import { CHAT_ITEM_RESPONSE_OCEANBASE_DDL } from './chatItemResponse/oceanbase/table';
import { chatSettingMongoCollection } from './chatSetting/mongo/schema';
import {
  CHAT_SETTING_OCEANBASE_DDL,
  CHAT_SETTING_QUICK_APP_OCEANBASE_DDL
} from './chatSetting/oceanbase/table';
import { chatStepMemoMongoCollection } from './chatStepMemo/mongo/schema';
import { chatSubagentItemMongoCollection } from './chatSubagentItem/mongo/schema';
import { CHAT_SUBAGENT_ITEM_OCEANBASE_DDL } from './chatSubagentItem/oceanbase/table';
import { countLimitMongoCollection } from './countLimit/mongo/schema';
import { datasetMongoCollection } from './dataset/mongo/schema';
import { DATASET_ANCESTOR_OCEANBASE_DDL, DATASET_OCEANBASE_DDL } from './dataset/oceanbase/table';
import { datasetCollectionMongoCollection } from './datasetCollection/mongo/schema';
import {
  DATASET_COLLECTION_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_VALUE_OCEANBASE_DDL,
  DATASET_TRAINING_PAUSE_OCEANBASE_DDL
} from './datasetCollection/oceanbase/table';
import { datasetCollectionTagMongoCollection } from './datasetCollectionTag/mongo/schema';
import { datasetCollectionTagV2MongoCollection } from './datasetCollectionTagV2/mongo/schema';
import {
  DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL
} from './datasetCollectionTagV2/oceanbase/table';
import { datasetDataMongoCollection } from './datasetData/mongo/schema';
import {
  DATASET_DATA_INDEX_OCEANBASE_DDL,
  DATASET_DATA_OCEANBASE_DDL
} from './datasetData/oceanbase/table';
import { datasetParseChunkMongoCollection } from './datasetParseChunk/mongo/schema';
import { DATASET_PARSE_CHUNK_OCEANBASE_DDL } from './datasetParseChunk/oceanbase/table';
import { datasetQaTrainingMongoCollection } from './datasetQaTraining/mongo/schema';
import { DATASET_QA_TRAINING_OCEANBASE_DDL } from './datasetQaTraining/oceanbase/table';
import { datasetSynonymMongoCollection } from './datasetSynonym/mongo/schema';
import { DATASET_SYNONYM_OCEANBASE_DDL } from './datasetSynonym/oceanbase/table';
import { datasetSynonymMappingMongoCollection } from './datasetSynonymMapping/mongo/schema';
import { DATASET_SYNONYM_MAPPING_OCEANBASE_DDL } from './datasetSynonymMapping/oceanbase/table';
import { evalItemMongoCollection } from './evalItem/mongo/schema';
import { EVAL_ITEM_OCEANBASE_DDL } from './evalItem/oceanbase/table';
import { evaluationMongoCollection } from './evaluation/mongo/schema';
import { EVALUATION_OCEANBASE_DDL } from './evaluation/oceanbase/table';
import { groupMemberMongoCollection } from './groupMember/mongo/schema';
import { GROUP_MEMBER_OCEANBASE_DDL } from './groupMember/oceanbase/table';
import { imageMongoCollection } from './image/mongo/schema';
import { llmRequestRecordMongoCollection } from './llmRequestRecord/mongo/schema';
import { LLM_REQUEST_RECORD_OCEANBASE_DDL } from './llmRequestRecord/oceanbase/table';
import { mcpKeyMongoCollection } from './mcpKey/mongo/schema';
import { MCP_KEY_APP_OCEANBASE_DDL, MCP_KEY_OCEANBASE_DDL } from './mcpKey/oceanbase/table';
import { memberGroupMongoCollection } from './memberGroup/mongo/schema';
import { MEMBER_GROUP_OCEANBASE_DDL } from './memberGroup/oceanbase/table';
import { modelStatusProbeRecordMongoCollection } from './modelStatusProbeRecord/mongo/schema';
import { MODEL_STATUS_PROBE_RECORD_OCEANBASE_DDL } from './modelStatusProbeRecord/oceanbase/table';
import { moderationRecordMongoCollection } from './moderationRecord/mongo/schema';
import { MODERATION_RECORD_OCEANBASE_DDL } from './moderationRecord/oceanbase/table';
import { openApiMongoCollection } from './openApi/mongo/schema';
import { OPEN_API_KEY_TAG_OCEANBASE_DDL, OPEN_API_OCEANBASE_DDL } from './openApi/oceanbase/table';
import { openApiTagMongoCollection } from './openApiTag/mongo/schema';
import { OPEN_API_TAG_OCEANBASE_DDL } from './openApiTag/oceanbase/table';
import { opsEventMongoCollection } from './opsEvent/mongo/schema';
import { OPS_EVENT_OCEANBASE_DDL } from './opsEvent/oceanbase/table';
import { opsPerfBucketMongoCollection } from './opsPerfBucket/mongo/schema';
import { OPS_PERF_BUCKET_OCEANBASE_DDL } from './opsPerfBucket/oceanbase/table';
import { opsPerfEventMongoCollection } from './opsPerfEvent/mongo/schema';
import {
  OPS_PERF_EVENT_OCEANBASE_DDL,
  OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL
} from './opsPerfEvent/oceanbase/table';
import { orgMongoCollection } from './org/mongo/schema';
import { ORG_OCEANBASE_DDL } from './org/oceanbase/table';
import { orgMemberMongoCollection } from './orgMember/mongo/schema';
import { ORG_MEMBER_OCEANBASE_DDL } from './orgMember/oceanbase/table';
import { outLinkMongoCollection } from './outLink/mongo/schema';
import { OUT_LINK_OCEANBASE_DDL } from './outLink/oceanbase/table';
import { pluginToolSecretMongoCollection } from './pluginToolSecret/mongo/schema';
import { PLUGIN_TOOL_SECRET_OCEANBASE_DDL } from './pluginToolSecret/oceanbase/table';
import { resourcePermissionMongoCollection } from './resourcePermission/mongo/schema';
import { RESOURCE_PERMISSION_OCEANBASE_DDL } from './resourcePermission/oceanbase/table';
import { s3DownloadAliasMongoCollection } from './s3DownloadAlias/mongo/schema';
import { S3_DOWNLOAD_ALIAS_OCEANBASE_DDL } from './s3DownloadAlias/oceanbase/table';
import { vectorTaskMongoCollection } from './vectorTask/mongo/schema';
import { VECTOR_TASK_OCEANBASE_DDL } from './vectorTask/oceanbase/table';
import { s3TtlMongoCollection } from './s3Ttl/mongo/schema';
import { S3_TTL_OCEANBASE_DDL } from './s3Ttl/oceanbase/table';
import { s3UploadSessionMongoCollection } from './s3UploadSession/mongo/schema';
import { S3_UPLOAD_SESSION_OCEANBASE_DDL } from './s3UploadSession/oceanbase/table';
import { sandboxInstanceMongoCollection } from './sandboxInstance/mongo/schema';
import { SANDBOX_INSTANCE_OCEANBASE_DDL } from './sandboxInstance/oceanbase/table';
import { systemInstanceConfigMongoCollection } from './systemInstanceConfig/mongo/schema';
import { SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL } from './systemInstanceConfig/oceanbase/table';
import { systemMigrationFailedRecordMongoCollection } from './systemMigrationFailedRecord/mongo/schema';
import { SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL } from './systemMigrationFailedRecord/oceanbase/table';
import { systemMigrationStateMongoCollection } from './systemMigrationState/mongo/schema';
import { SYSTEM_MIGRATION_STATE_OCEANBASE_DDL } from './systemMigrationState/oceanbase/table';
import { systemModerationPluginMongoCollection } from './systemModerationPlugin/mongo/schema';
import { SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL } from './systemModerationPlugin/oceanbase/table';
import { systemPluginToolMongoCollection } from './systemPluginTool/mongo/schema';
import { SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL } from './systemPluginTool/oceanbase/table';
import { systemPluginToolTagMongoCollection } from './systemPluginToolTag/mongo/schema';
import { SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL } from './systemPluginToolTag/oceanbase/table';
import { teamAuditMongoCollection } from './teamAudit/mongo/schema';
import { TEAM_AUDIT_OCEANBASE_DDL } from './teamAudit/oceanbase/table';
import { teamDiscountCouponMongoCollection } from './teamDiscountCoupon/mongo/schema';
import { TEAM_DISCOUNT_COUPON_OCEANBASE_DDL } from './teamDiscountCoupon/oceanbase/table';
import { teamInstalledPluginMongoCollection } from './teamInstalledPlugin/mongo/schema';
import { TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL } from './teamInstalledPlugin/oceanbase/table';
import { teamMongoCollection } from './team/mongo/schema';
import { TEAM_OCEANBASE_DDL } from './team/oceanbase/table';
import { teamMemberMongoCollection } from './teamMember/mongo/schema';
import { TEAM_MEMBER_OCEANBASE_DDL } from './teamMember/oceanbase/table';
import { teamMemberLeaveTaskMongoCollection } from './teamMemberLeaveTask/mongo/schema';
import { teamSubCouponMongoCollection } from './teamSubCoupon/mongo/schema';
import { TEAM_SUB_COUPON_OCEANBASE_DDL } from './teamSubCoupon/oceanbase/table';
import { teamSubscriptionMongoCollection } from './teamSubscription/mongo/schema';
import { TEAM_SUBSCRIPTION_OCEANBASE_DDL } from './teamSubscription/oceanbase/table';
import { timerLockMongoCollection } from './timerLock/mongo/schema';
import { tmpDataMongoCollection } from './tmpData/mongo/schema';
import { trackMongoCollection } from './track/mongo/schema';
import { TRACK_OCEANBASE_DDL } from './track/oceanbase/table';
import { ttsBufferMongoCollection } from './ttsBuffer/mongo/schema';
import { usageMongoCollection } from './usage/mongo/schema';
import { USAGE_OCEANBASE_DDL } from './usage/oceanbase/table';
import { usageItemMongoCollection } from './usageItem/mongo/schema';
import { USAGE_ITEM_OCEANBASE_DDL } from './usageItem/oceanbase/table';
import { usageTaskMongoCollection } from './usageTask/mongo/schema';
import { USAGE_TASK_OCEANBASE_DDL } from './usageTask/oceanbase/table';
import { userMongoCollection } from './user/mongo/schema';
import { USER_OCEANBASE_DDL } from './user/oceanbase/table';
import { userAccountMongoCollection } from './userAccount/mongo/schema';
import { USER_ACCOUNT_OCEANBASE_DDL } from './userAccount/oceanbase/table';

/** 开源主仓已迁入 `@fastgpt/dal` 的全部 MongoDB 集合声明注册表（供后台异步只增索引同步使用）。 */
export const coreMongoCollections: readonly MongoCollectionDefinition<unknown>[] = [
  accountCancellationMongoCollection,
  agentSkillMongoCollection,
  agentSkillsVersionMongoCollection,
  aiModelMongoCollection,
  aiModelCatalogMongoCollection,
  appMongoCollection,
  appChatLogMongoCollection,
  appLogKeysMongoCollection,
  scheduledTaskMongoCollection,
  appRecordMongoCollection,
  appRegistrationMongoCollection,
  appTemplateMongoCollection,
  appTemplateTypeMongoCollection,
  appVersionMongoCollection,
  chatMongoCollection,
  chatCheckpointMongoCollection,
  chatFavouriteAppMongoCollection,
  chatInputGuideMongoCollection,
  chatItemMongoCollection,
  chatItemResponseMongoCollection,
  chatSettingMongoCollection,
  chatStepMemoMongoCollection,
  chatSubagentItemMongoCollection,
  countLimitMongoCollection,
  datasetMongoCollection,
  datasetCollectionMongoCollection,
  datasetCollectionTagMongoCollection,
  datasetCollectionTagV2MongoCollection,
  datasetDataMongoCollection,
  datasetParseChunkMongoCollection,
  datasetQaTrainingMongoCollection,
  datasetSynonymMongoCollection,
  datasetSynonymMappingMongoCollection,
  evalItemMongoCollection,
  evaluationMongoCollection,
  groupMemberMongoCollection,
  imageMongoCollection,
  llmRequestRecordMongoCollection,
  mcpKeyMongoCollection,
  memberGroupMongoCollection,
  modelStatusProbeRecordMongoCollection,
  moderationRecordMongoCollection,
  openApiMongoCollection,
  openApiTagMongoCollection,
  opsEventMongoCollection,
  opsPerfBucketMongoCollection,
  opsPerfEventMongoCollection,
  orgMongoCollection,
  orgMemberMongoCollection,
  outLinkMongoCollection,
  pluginToolSecretMongoCollection,
  resourcePermissionMongoCollection,
  s3DownloadAliasMongoCollection,
  s3TtlMongoCollection,
  usageTaskMongoCollection,
  vectorTaskMongoCollection,
  s3UploadSessionMongoCollection,
  sandboxInstanceMongoCollection,
  systemInstanceConfigMongoCollection,
  systemMigrationFailedRecordMongoCollection,
  systemMigrationStateMongoCollection,
  systemModerationPluginMongoCollection,
  systemPluginToolMongoCollection,
  systemPluginToolTagMongoCollection,
  teamAuditMongoCollection,
  teamDiscountCouponMongoCollection,
  teamInstalledPluginMongoCollection,
  teamMongoCollection,
  teamMemberMongoCollection,
  teamMemberLeaveTaskMongoCollection,
  teamSubCouponMongoCollection,
  teamSubscriptionMongoCollection,
  timerLockMongoCollection,
  tmpDataMongoCollection,
  trackMongoCollection,
  ttsBufferMongoCollection,
  usageMongoCollection,
  usageItemMongoCollection,
  userMongoCollection,
  userAccountMongoCollection
];

/** 开源主仓已迁入 `@fastgpt/dal` 的 OceanBase 原生建表 DDL 列表（供测试环境初始化使用）。 */
export const coreOceanBaseDdls: readonly string[] = [
  APP_REGISTRATION_OCEANBASE_DDL,
  TTS_BUFFER_OCEANBASE_DDL,
  TIMER_LOCK_OCEANBASE_DDL,
  COUNT_LIMIT_OCEANBASE_DDL,
  TMP_DATA_OCEANBASE_DDL,
  IMAGE_OCEANBASE_DDL,
  S3_DOWNLOAD_ALIAS_OCEANBASE_DDL,
  S3_UPLOAD_SESSION_OCEANBASE_DDL,
  S3_TTL_OCEANBASE_DDL,
  MODERATION_RECORD_OCEANBASE_DDL,
  PLUGIN_TOOL_SECRET_OCEANBASE_DDL,
  SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL,
  SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL,
  SYSTEM_PLUGIN_TOOL_OCEANBASE_DDL,
  SYSTEM_PLUGIN_TOOL_TAG_OCEANBASE_DDL,
  TEAM_INSTALLED_PLUGIN_OCEANBASE_DDL,
  APP_RECORD_OCEANBASE_DDL,
  APP_LOG_KEYS_OCEANBASE_DDL,
  SCHEDULED_TASK_OCEANBASE_DDL,
  APP_TEMPLATE_TYPE_OCEANBASE_DDL,
  APP_TEMPLATE_OCEANBASE_DDL,
  APP_TEMPLATE_TAG_OCEANBASE_DDL,
  CHAT_INPUT_GUIDE_OCEANBASE_DDL,
  OUT_LINK_OCEANBASE_DDL,
  OPEN_API_TAG_OCEANBASE_DDL,
  OPEN_API_OCEANBASE_DDL,
  OPEN_API_KEY_TAG_OCEANBASE_DDL,
  MCP_KEY_OCEANBASE_DDL,
  MCP_KEY_APP_OCEANBASE_DDL,
  CHAT_SETTING_OCEANBASE_DDL,
  CHAT_SETTING_QUICK_APP_OCEANBASE_DDL,
  CHAT_FAVOURITE_APP_OCEANBASE_DDL,
  CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL,
  TRACK_OCEANBASE_DDL,
  LLM_REQUEST_RECORD_OCEANBASE_DDL,
  TEAM_AUDIT_OCEANBASE_DDL,
  OPS_PERF_BUCKET_OCEANBASE_DDL,
  OPS_PERF_EVENT_OCEANBASE_DDL,
  OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL,
  APP_CHAT_LOG_OCEANBASE_DDL,
  OPS_EVENT_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_V2_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_V2_OPTION_OCEANBASE_DDL,
  DATASET_SYNONYM_OCEANBASE_DDL,
  DATASET_SYNONYM_MAPPING_OCEANBASE_DDL,
  EVAL_ITEM_OCEANBASE_DDL,
  EVALUATION_OCEANBASE_DDL,
  SANDBOX_INSTANCE_OCEANBASE_DDL,
  ACCOUNT_CANCELLATION_OCEANBASE_DDL,
  MEMBER_GROUP_OCEANBASE_DDL,
  GROUP_MEMBER_OCEANBASE_DDL,
  ORG_OCEANBASE_DDL,
  ORG_MEMBER_OCEANBASE_DDL,
  RESOURCE_PERMISSION_OCEANBASE_DDL,
  TEAM_OCEANBASE_DDL,
  TEAM_MEMBER_OCEANBASE_DDL,
  USER_OCEANBASE_DDL,
  USER_ACCOUNT_OCEANBASE_DDL,
  CHAT_OCEANBASE_DDL,
  CHAT_CHECKPOINT_OCEANBASE_DDL,
  CHAT_ITEM_OCEANBASE_DDL,
  CHAT_ITEM_RESPONSE_OCEANBASE_DDL,
  CHAT_SUBAGENT_ITEM_OCEANBASE_DDL,
  APP_VERSION_OCEANBASE_DDL,
  APP_VERSION_RESOURCE_OCEANBASE_DDL,
  APP_OCEANBASE_DDL,
  APP_ANCESTOR_OCEANBASE_DDL,
  APP_MODEL_ISSUE_OCEANBASE_DDL,
  AGENT_SKILLS_VERSION_OCEANBASE_DDL,
  AGENT_SKILL_OCEANBASE_DDL,
  AGENT_SKILL_CATEGORY_OCEANBASE_DDL,
  SYSTEM_MIGRATION_STATE_OCEANBASE_DDL,
  SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL,
  MODEL_STATUS_PROBE_RECORD_OCEANBASE_DDL,
  AI_MODEL_CATALOG_OCEANBASE_DDL,
  AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL,
  AI_MODEL_OCEANBASE_DDL,
  TEAM_DISCOUNT_COUPON_OCEANBASE_DDL,
  TEAM_SUB_COUPON_OCEANBASE_DDL,
  TEAM_SUBSCRIPTION_OCEANBASE_DDL,
  USAGE_OCEANBASE_DDL,
  USAGE_ITEM_OCEANBASE_DDL,
  USAGE_TASK_OCEANBASE_DDL,
  DATASET_OCEANBASE_DDL,
  DATASET_ANCESTOR_OCEANBASE_DDL,
  DATASET_COLLECTION_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_VALUE_OCEANBASE_DDL,
  DATASET_TRAINING_PAUSE_OCEANBASE_DDL,
  DATASET_DATA_OCEANBASE_DDL,
  DATASET_DATA_INDEX_OCEANBASE_DDL,
  DATASET_PARSE_CHUNK_OCEANBASE_DDL,
  DATASET_QA_TRAINING_OCEANBASE_DDL,
  VECTOR_TASK_OCEANBASE_DDL
];
