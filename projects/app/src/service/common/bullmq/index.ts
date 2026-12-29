import { initModelIssueScanWorker } from '@fastgpt/service/core/ai/model/issueScan';
import { modelDeprecationMQService } from '@fastgpt/dal/redis/bullmq/services/modelDeprecation';
import { processModelDeprecation } from '@fastgpt/service/core/ai/model/deprecation';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { initS3MQWorker } from '@fastgpt/service/common/s3';
import { initCollectionDeleteWorker } from '@fastgpt/service/core/dataset/collection/delete';
import { initDatasetDeleteWorker } from '@fastgpt/service/core/dataset/delete';
import { initAppDeleteWorker } from '@fastgpt/service/core/app/delete';
import { initTeamDeleteWorker } from '@fastgpt/service/support/user/team/delete';
import { initCollectionUpdateWorker } from '@fastgpt/service/core/dataset/collection/mq';
import { createServerTranslator } from '@fastgpt/service/common/i18n/server';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { createWechatOutlinkProvider } from '@fastgpt/service/support/outLink/wechat/provider';
import { runOutlinkRuntime } from '@fastgpt/service/support/outLink/runtime/service';
import { initWechatPollWorker } from '@fastgpt/service/support/outLink/wechat/mq';
import { initAgentSkillCreateWorker } from '@fastgpt/service/core/ai/skill/manage/creation';
import { initAgentSkillDeleteWorker } from '@fastgpt/service/core/ai/skill/delete';
import { initSandboxDiskCheckWorker } from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import { initDatasetVectorIndexWorker } from '@fastgpt/service/core/dataset/vectorData/mq';
import { initDatasetPermissionSyncWorker } from '@fastgpt/service/core/dataset/datasetPermissionSync';
import { initDatasetTrainingWorker } from '@/service/core/dataset/training/documentWorker';
import { scanModelIssues } from '@/service/core/ai/model/references/scanIssues';
import { initWorkflowAsyncWorker } from '@/service/core/workflow/asyncWorker';
import { initWorkflowRealtimeWorker } from '@/service/core/workflow/realtimeWorker';

const logger = getLogger(LogCategories.INFRA.QUEUE);

// 微信回复由后台任务执行，没有 HTTP 语言偏好，按需加载默认英文资源。
const wechatProvider = createWechatOutlinkProvider({
  onMessage: (context) =>
    runOutlinkRuntime({
      ...context,
      translateError: async (message) => {
        const { t } = await createServerTranslator({
          resourceLoaders: generatedLoaders,
          locale: 'en',
          namespaces: []
        });
        return t(message);
      }
    })
});

export const initBullMQWorkers = () => {
  logger.info('BullMQ workers initialization started');
  return Promise.all([
    initS3MQWorker(),
    initCollectionDeleteWorker(),
    initDatasetDeleteWorker(),
    initAppDeleteWorker(),
    initTeamDeleteWorker(),
    initCollectionUpdateWorker(),
    initDatasetVectorIndexWorker(),
    initDatasetTrainingWorker(),
    initWorkflowAsyncWorker(),
    initWorkflowRealtimeWorker(),
    initAgentSkillCreateWorker(),
    initAgentSkillDeleteWorker(),
    initSandboxDiskCheckWorker(),
    initDatasetPermissionSyncWorker(),
    initWechatPollWorker(wechatProvider),
    modelDeprecationMQService.getWorker(processModelDeprecation),
    initModelIssueScanWorker(scanModelIssues)
  ]);
};
