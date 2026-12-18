import type { MongoCollectionDefinition } from '../mongo/collection';
import { accountCancellationMongoCollection } from './accountCancellation/mongo/schema';
import { agentSkillMongoCollection } from './agentSkill/mongo/schema';
import { agentSkillsVersionMongoCollection } from './agentSkillsVersion/mongo/schema';
import { aiModelMongoCollection } from './aiModel/mongo/schema';
import { aiModelCatalogMongoCollection } from './aiModelCatalog/mongo/schema';
import { appMongoCollection } from './app/mongo/schema';
import { appChatLogMongoCollection } from './appChatLog/mongo/schema';
import { appLogKeysMongoCollection } from './appLogKeys/mongo/schema';
import { APP_LOG_KEYS_OCEANBASE_DDL } from './appLogKeys/oceanbase/table';
import { appRecordMongoCollection } from './appRecord/mongo/schema';
import { APP_RECORD_OCEANBASE_DDL } from './appRecord/oceanbase/table';
import { appRegistrationMongoCollection } from './appRegistration/mongo/schema';
import { APP_REGISTRATION_OCEANBASE_DDL } from './appRegistration/oceanbase/table';
import { appTemplateMongoCollection } from './appTemplate/mongo/schema';
import {
  APP_TEMPLATE_OCEANBASE_DDL,
  APP_TEMPLATE_TAG_OCEANBASE_DDL
} from './appTemplate/oceanbase/table';
import { appTemplateTypeMongoCollection } from './appTemplateType/mongo/schema';
import { APP_TEMPLATE_TYPE_OCEANBASE_DDL } from './appTemplateType/oceanbase/table';
import { appVersionMongoCollection } from './appVersion/mongo/schema';
import { chatMongoCollection } from './chat/mongo/schema';
import { chatCheckpointMongoCollection } from './chatCheckpoint/mongo/schema';
import { chatFavouriteAppMongoCollection } from './chatFavouriteApp/mongo/schema';
import {
  CHAT_FAVOURITE_APP_OCEANBASE_DDL,
  CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL
} from './chatFavouriteApp/oceanbase/table';
import { chatInputGuideMongoCollection } from './chatInputGuide/mongo/schema';
import { CHAT_INPUT_GUIDE_OCEANBASE_DDL } from './chatInputGuide/oceanbase/table';
import { chatItemMongoCollection } from './chatItem/mongo/schema';
import { chatItemResponseMongoCollection } from './chatItemResponse/mongo/schema';
import { chatSettingMongoCollection } from './chatSetting/mongo/schema';
import {
  CHAT_SETTING_OCEANBASE_DDL,
  CHAT_SETTING_QUICK_APP_OCEANBASE_DDL
} from './chatSetting/oceanbase/table';
import { chatSubagentItemMongoCollection } from './chatSubagentItem/mongo/schema';
import { countLimitMongoCollection } from './countLimit/mongo/schema';
import { datasetMongoCollection } from './dataset/mongo/schema';
import { datasetCollectionMongoCollection } from './datasetCollection/mongo/schema';
import { datasetCollectionTagMongoCollection } from './datasetCollectionTag/mongo/schema';
import { datasetCollectionTagV2MongoCollection } from './datasetCollectionTagV2/mongo/schema';
import { datasetDataMongoCollection } from './datasetData/mongo/schema';
import { datasetParseChunkMongoCollection } from './datasetParseChunk/mongo/schema';
import { datasetQaTrainingMongoCollection } from './datasetQaTraining/mongo/schema';
import { datasetSynonymMongoCollection } from './datasetSynonym/mongo/schema';
import { datasetSynonymMappingMongoCollection } from './datasetSynonymMapping/mongo/schema';
import { evalItemMongoCollection } from './evalItem/mongo/schema';
import { evaluationMongoCollection } from './evaluation/mongo/schema';
import { groupMemberMongoCollection } from './groupMember/mongo/schema';
import { imageMongoCollection } from './image/mongo/schema';
import { llmRequestRecordMongoCollection } from './llmRequestRecord/mongo/schema';
import { mcpKeyMongoCollection } from './mcpKey/mongo/schema';
import { MCP_KEY_APP_OCEANBASE_DDL, MCP_KEY_OCEANBASE_DDL } from './mcpKey/oceanbase/table';
import { memberGroupMongoCollection } from './memberGroup/mongo/schema';
import { modelStatusProbeRecordMongoCollection } from './modelStatusProbeRecord/mongo/schema';
import { moderationRecordMongoCollection } from './moderationRecord/mongo/schema';
import { openApiMongoCollection } from './openApi/mongo/schema';
import { OPEN_API_KEY_TAG_OCEANBASE_DDL, OPEN_API_OCEANBASE_DDL } from './openApi/oceanbase/table';
import { openApiTagMongoCollection } from './openApiTag/mongo/schema';
import { OPEN_API_TAG_OCEANBASE_DDL } from './openApiTag/oceanbase/table';
import { opsEventMongoCollection } from './opsEvent/mongo/schema';
import { opsPerfBucketMongoCollection } from './opsPerfBucket/mongo/schema';
import { opsPerfEventMongoCollection } from './opsPerfEvent/mongo/schema';
import { orgMongoCollection } from './org/mongo/schema';
import { orgMemberMongoCollection } from './orgMember/mongo/schema';
import { outLinkMongoCollection } from './outLink/mongo/schema';
import { OUT_LINK_OCEANBASE_DDL } from './outLink/oceanbase/table';
import { pluginToolSecretMongoCollection } from './pluginToolSecret/mongo/schema';
import { resourcePermissionMongoCollection } from './resourcePermission/mongo/schema';
import { s3DownloadAliasMongoCollection } from './s3DownloadAlias/mongo/schema';
import { usageTaskMongoCollection } from './usageTask/mongo/schema';
import { vectorTaskMongoCollection } from './vectorTask/mongo/schema';
import { s3TtlMongoCollection } from './s3Ttl/mongo/schema';
import { s3UploadSessionMongoCollection } from './s3UploadSession/mongo/schema';
import { sandboxInstanceMongoCollection } from './sandboxInstance/mongo/schema';
import { systemInstanceConfigMongoCollection } from './systemInstanceConfig/mongo/schema';
import { systemMigrationFailedRecordMongoCollection } from './systemMigrationFailedRecord/mongo/schema';
import { systemMigrationStateMongoCollection } from './systemMigrationState/mongo/schema';
import { systemModerationPluginMongoCollection } from './systemModerationPlugin/mongo/schema';
import { systemPluginToolMongoCollection } from './systemPluginTool/mongo/schema';
import { systemPluginToolTagMongoCollection } from './systemPluginToolTag/mongo/schema';
import { teamAuditMongoCollection } from './teamAudit/mongo/schema';
import { teamDiscountCouponMongoCollection } from './teamDiscountCoupon/mongo/schema';
import { teamInstalledPluginMongoCollection } from './teamInstalledPlugin/mongo/schema';
import { teamMongoCollection } from './team/mongo/schema';
import { teamMemberMongoCollection } from './teamMember/mongo/schema';
import { teamSubCouponMongoCollection } from './teamSubCoupon/mongo/schema';
import { teamSubscriptionMongoCollection } from './teamSubscription/mongo/schema';
import { timerLockMongoCollection } from './timerLock/mongo/schema';
import { tmpDataMongoCollection } from './tmpData/mongo/schema';
import { trackMongoCollection } from './track/mongo/schema';
import { ttsBufferMongoCollection } from './ttsBuffer/mongo/schema';
import { usageMongoCollection } from './usage/mongo/schema';
import { usageItemMongoCollection } from './usageItem/mongo/schema';
import { userMongoCollection } from './user/mongo/schema';
import { userAccountMongoCollection } from './userAccount/mongo/schema';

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
  APP_RECORD_OCEANBASE_DDL,
  APP_LOG_KEYS_OCEANBASE_DDL,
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
  CHAT_FAVOURITE_APP_TAG_OCEANBASE_DDL
];
