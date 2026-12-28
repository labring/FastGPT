import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { getLogger, LogCategories } from '../../common/logger';

const logger = getLogger(LogCategories.MODULE.OPENAPI.TOOLS);

export function updateApiKeyUsedTime(id: string) {
  try {
    void Promise.resolve(injectRepo(OpenApiRepoToken).touchLastUsedTime({ id })).catch((err) => {
      logger.error('Failed to update API key last used time', { apiKeyId: id, error: err });
    });
  } catch (err) {
    logger.error('Failed to update API key last used time', { apiKeyId: id, error: err });
  }
}

export function updateApiKeyUsage({
  apikey,
  totalPoints
}: {
  apikey: string;
  totalPoints: number;
}) {
  try {
    void Promise.resolve(
      injectRepo(OpenApiRepoToken).incrementUsagePointsByApiKey({
        apiKey: apikey,
        delta: totalPoints
      })
    ).catch((err) => {
      logger.error('Failed to update API key usage points', { totalPoints, error: err });
    });
  } catch (err) {
    logger.error('Failed to update API key usage points', { totalPoints, error: err });
  }
}

/**
 * 按 API Key 记录 ID 回表更新积分用量（供 Worker 跨进程执行使用，避免在 Redis 载荷中透传明文 apikey）。
 */
export async function updateApiKeyUsageById({
  apiKeyId,
  totalPoints
}: {
  apiKeyId: string;
  totalPoints: number;
}): Promise<void> {
  if (!apiKeyId) return;
  try {
    const record = await injectRepo(OpenApiRepoToken).findById({ id: apiKeyId });
    if (!record?.apiKey) return;
    await injectRepo(OpenApiRepoToken).incrementUsagePointsByApiKey({
      apiKey: record.apiKey,
      delta: totalPoints
    });
  } catch (err) {
    logger.error('Failed to update API key usage points by id', {
      apiKeyId,
      totalPoints,
      error: err
    });
  }
}
