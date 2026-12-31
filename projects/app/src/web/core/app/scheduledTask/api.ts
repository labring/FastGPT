import { POST } from '@/web/common/api/request';
import type {
  GenerateCronPromptBodyType,
  GenerateCronPromptResponseType
} from '@fastgpt/global/core/app/scheduledTask/type';

/** AI 辅助生成 Cron 表达式 */
export const postGenerateCron = (data: GenerateCronPromptBodyType) =>
  POST<GenerateCronPromptResponseType>({
    url: '/core/app/scheduledTask/generateCron',
    data
  });
